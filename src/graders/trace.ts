import { realpathSync } from "node:fs";
import path from "node:path";

import type {
  SessionMessageAssistantTool,
  SessionMessageInfo,
} from "@opencode/client";
import { Option, Predicate, Schema } from "effect";

import {
  parseShellScript,
  skipShellFlags,
  unwrapSimpleCommand,
} from "../ast/bash.ts";
import type { SimpleCommand, UnwrappedCommand } from "../ast/bash.ts";
import { mapSandboxRepoPath } from "../sandbox/mount-plan.ts";
import { scopeNeeded, statesNoFindings } from "./findings.ts";
import {
  commandCanProduceOutput,
  commandExitApplies,
  commandIsUnconditional,
} from "./shell-flow.ts";
import type { Evidence, ShellRunTrace, ToolTraceEntry } from "./types.ts";

interface ExtractedSessionTrace {
  readonly tools: readonly ToolTraceEntry[];
  readonly shellRuns: readonly ShellRunTrace[];
  readonly transcriptText: string;
  readonly finalText: string;
}

interface TraceOptions {
  readonly timedOut: boolean;
  readonly isSubagent?: boolean;
  readonly sessionId?: string;
}

type ToolDetails = Omit<ToolTraceEntry, "index" | "sessionId" | "isSubagent">;

const NestedToolCallSchema = Schema.Struct({
  tool: Schema.NonEmptyString,
  status: Schema.Literals([
    "pending",
    "running",
    "completed",
    "error",
    "interrupted",
  ]),
  input: Schema.optionalKey(Schema.Json),
  textOutput: Schema.optionalKey(Schema.Json),
  output: Schema.optionalKey(Schema.Json),
  errorText: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Json),
  metadata: Schema.optionalKey(Schema.Json),
});

const decodeNestedToolCall = Schema.decodeUnknownOption(NestedToolCallSchema);
const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject);

const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json));

const stringValue = (value: Schema.Json | undefined): string | null =>
  Predicate.isString(value) ? value : null;

const toolDetails = (part: SessionMessageAssistantTool): ToolDetails => {
  const { state } = part;

  if (state.status === "streaming") {
    return {
      tool: part.name,
      status: "pending",
      input: {},
      textOutput: "",
      errorText: null,
      metadata: null,
    };
  }

  return {
    tool: part.name,
    status: state.status,
    input: state.input,
    textOutput:
      ("content" in state ? state.content : undefined)
        ?.flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("") ?? "",
    errorText: state.status === "error" ? state.error.message : null,
    metadata: state.metadata ?? null,
  };
};

const nestedTool = (rawCall: Schema.Json): ToolDetails | null => {
  const decoded = decodeNestedToolCall(rawCall);

  if (Option.isNone(decoded)) {
    return null;
  }

  const call = decoded.value;
  const input = Option.getOrElse(decodeJsonObject(call.input), () => ({}));
  const metadata = Option.getOrNull(decodeJsonObject(call.metadata));

  const textOutput =
    stringValue(call.textOutput) ??
    stringValue(call.output) ??
    Option.getOrElse(
      Option.map(decodeJsonObject(call.output), (output) =>
        JSON.stringify(output)
      ),
      () => ""
    );

  return {
    tool: call.tool,
    status: call.status,
    input,
    textOutput,
    errorText: stringValue(call.errorText) ?? stringValue(call.error),
    metadata,
  };
};

const shellRun = (
  entry: ToolTraceEntry,
  nested: boolean
): ShellRunTrace | null => {
  const { index, tool, status, input, metadata } = entry;
  const command = stringValue(input.command);

  if (
    tool !== "shell" ||
    (status !== "completed" && status !== "error") ||
    command === null
  ) {
    return null;
  }

  const exit = metadata?.exit;
  let exitCode: number | null;

  if (Predicate.isNumber(exit) && Number.isInteger(exit)) {
    exitCode = exit;
  } else if (nested || input.background === true) {
    exitCode = null;
  } else {
    exitCode = status === "completed" ? 0 : 1;
  }

  const output =
    entry.textOutput.length > 0 ? entry.textOutput : (entry.errorText ?? "");

  return {
    index,
    command,
    workdir: stringValue(input.workdir),
    exitCode,
    status,
    output,
    parsed: parseShellScript(command),
  };
};

const isReviewText = (text: string): boolean =>
  /^\s*##\s+findings\s*$/imu.test(text) || scopeNeeded(text);

export const extractSessionEvidence = (
  messages: readonly SessionMessageInfo[],
  options: TraceOptions
): ExtractedSessionTrace => {
  const tools: ToolTraceEntry[] = [];
  const shellRuns: ShellRunTrace[] = [];
  const transcript: string[] = [];
  let finalText = "";
  let precedingReview = "";

  const record = (details: ToolDetails, nestedCall = false): void => {
    const entry = {
      ...details,
      index: tools.length,
      sessionId: options.sessionId ?? "",
      isSubagent: options.isSubagent ?? false,
    };

    tools.push(entry);

    const shell = shellRun(entry, nestedCall);

    if (shell) {
      shellRuns.push(shell);
    }

    if (entry.tool !== "execute") {
      return;
    }

    const nested = decodeJsonArray(entry.metadata?.toolCalls);

    if (Option.isNone(nested)) {
      return;
    }

    for (const call of nested.value) {
      const tool = nestedTool(call);

      if (tool) {
        record(tool, true);
      }
    }
  };

  for (const message of messages) {
    if (message.type !== "assistant") {
      continue;
    }

    const parts: string[] = [];

    for (const part of message.content) {
      if (part.type === "text") {
        parts.push(part.text);
      } else if (part.type === "tool") {
        record(toolDetails(part));
      }
    }

    const text = parts.join("\n").trim();

    if (text) {
      transcript.push(text);
    }

    if (!text || (options.timedOut && message.time.completed === undefined)) {
      continue;
    }

    if (isReviewText(text) || statesNoFindings(text)) {
      precedingReview = text;
    }

    if (message.finish === "stop") {
      finalText = text.length < 40 && precedingReview ? precedingReview : text;
    }
  }

  return { tools, shellRuns, transcriptText: transcript.join("\n"), finalText };
};

export interface RanCommandOptions {
  readonly afterLastEdit?: boolean;
  readonly beforeCommandIndex?: number;
  readonly outputPattern?: RegExp;
  readonly success?: boolean | null;
  readonly verifiedOutput?: (output: string) => boolean;
  readonly silentVerifiedOutput?: boolean;
}

const ruffValueFlags = new Set(["--config", "--cache-dir", "--output-format"]);

const bunValueFlags = new Set([
  "-c",
  "--config",
  "--cwd",
  "--env-file",
  "--preload",
  "-r",
  "--conditions",
  "--main-fields",
  "--define",
  "-d",
  "--loader",
]);

const stripLeadingFlags = (
  args: readonly string[],
  valueFlags: ReadonlySet<string>
): readonly string[] => {
  let idx = 0;

  while (idx < args.length) {
    const arg = args[idx] ?? "";

    if (!arg.startsWith("-") || arg === "-") {
      break;
    }

    idx += 1;

    if (valueFlags.has(arg)) {
      idx += 1;
    }
  }

  return args.slice(idx);
};

const normalizeCommandArgs = (command: UnwrappedCommand): readonly string[] => {
  if (command.executable === "ruff") {
    return stripLeadingFlags(command.args, ruffValueFlags);
  }

  if (command.executable === "bun") {
    const base = stripLeadingFlags(command.args, bunValueFlags);

    if (base[0] === "run" || base[0] === "x") {
      return [base[0], ...stripLeadingFlags(base.slice(1), bunValueFlags)];
    }

    return base;
  }

  if (command.executable === "bunx" || command.executable === "npx") {
    return stripLeadingFlags(command.args, bunValueFlags);
  }

  return command.args;
};

const matchesPrefix = (
  command: UnwrappedCommand,
  prefix: readonly string[]
): boolean => {
  if (command.rejectedFlag !== null) {
    return false;
  }

  const [wanted, ...args] = prefix;

  if (wanted === undefined) {
    return false;
  }

  const executableMatches =
    command.executable === wanted ||
    command.executable === path.posix.basename(wanted);

  if (!executableMatches) {
    return false;
  }

  const normalizedArgs = normalizeCommandArgs(command);

  if (args.every((arg, index) => normalizedArgs[index] === arg)) {
    return true;
  }

  // Treat `bun run [--bun] test` as executing `bun test`.
  if (
    wanted === "bun" &&
    args.length === 1 &&
    args[0] === "test" &&
    normalizedArgs[0] === "run"
  ) {
    let idx = 1;

    while (
      idx < normalizedArgs.length &&
      normalizedArgs[idx]?.startsWith("-") === true
    ) {
      idx += 1;
    }

    return normalizedArgs[idx] === "test";
  }

  return false;
};

const sameDirectory = (workdir: string | null, repoDir: string): boolean => {
  if (workdir === null) {
    return true;
  }

  const mapped = mapSandboxRepoPath(workdir, repoDir);

  try {
    return (
      realpathSync(path.resolve(repoDir, mapped)) === realpathSync(repoDir)
    );
  } catch {
    return false;
  }
};

const matchesStage = (
  stage: SimpleCommand,
  prefix: readonly string[]
): boolean => {
  const command = unwrapSimpleCommand(stage);

  if (!command) {
    return false;
  }

  if (matchesPrefix(command, prefix)) {
    return true;
  }

  if (!/^(?:sh|bash|zsh)$/u.test(command.executable)) {
    return false;
  }

  const idx = skipShellFlags(command.args);
  const script = command.args[idx];

  return (
    script !== undefined &&
    script.endsWith(".sh") &&
    !script.startsWith("-") &&
    matchesPrefix(
      {
        ...command,
        executable: path.posix.basename(script),
        args: command.args.slice(idx + 1),
      },
      prefix
    )
  );
};

const matchesPipeline = (
  run: ShellRunTrace,
  prefix: readonly string[],
  commandLimit = run.parsed.commands.length
): boolean => {
  const preceding = new Map<number, SimpleCommand>();

  for (let cmdIndex = 0; cmdIndex < commandLimit; cmdIndex += 1) {
    const stage = run.parsed.commands[cmdIndex];

    if (!stage) {
      continue;
    }

    const left = preceding.get(stage.depth);

    if (
      left?.operatorAfter === "|" &&
      (matchesStage(left, prefix) || matchesStage(stage, prefix))
    ) {
      return true;
    }

    preceding.set(stage.depth, stage);
  }

  return false;
};

const matchesUncheckedOutput = (
  run: ShellRunTrace,
  candidateCommands: readonly SimpleCommand[],
  wantedPrefix: readonly string[],
  options: RanCommandOptions
): boolean => {
  if (options.verifiedOutput === undefined) {
    return true;
  }

  return (
    options.verifiedOutput(run.output) &&
    candidateCommands.some(
      (stage, cmdIndex) =>
        matchesStage(stage, wantedPrefix) &&
        (options.silentVerifiedOutput === true
          ? commandIsUnconditional(run, cmdIndex)
          : commandCanProduceOutput(run, cmdIndex))
    )
  );
};

export const ranCommand = (
  evidence: Pick<Evidence, "tools" | "shellRuns" | "repoDir">,
  wantedPrefix: readonly string[],
  options: RanCommandOptions = {}
): boolean => {
  let lastEdit = -Infinity;

  if (options.afterLastEdit === true) {
    for (const { index, tool, status } of evidence.tools) {
      if (
        status === "completed" &&
        (tool === "edit" || tool === "write" || tool === "patch")
      ) {
        lastEdit = Math.max(lastEdit, index);
      }
    }
  }

  return evidence.shellRuns.some((run) => {
    if (
      run.index <= lastEdit ||
      run.parsed.malformed ||
      !sameDirectory(run.workdir, evidence.repoDir)
    ) {
      return false;
    }

    const bounded = options.beforeCommandIndex !== undefined;

    const commandLimit = bounded
      ? Math.min(options.beforeCommandIndex, run.parsed.commands.length)
      : run.parsed.commands.length;

    const candidateCommands = bounded
      ? run.parsed.commands.slice(0, commandLimit)
      : run.parsed.commands;

    const matched = bounded
      ? candidateCommands.some((stage) => matchesStage(stage, wantedPrefix))
      : run.parsed.unwrapped.some((command) =>
          matchesPrefix(command, wantedPrefix)
        );

    if (!matched) {
      return false;
    }

    if (
      options.outputPattern &&
      !new RegExp(
        options.outputPattern.source,
        options.outputPattern.flags
      ).test(run.output)
    ) {
      return false;
    }

    if (options.success === undefined || options.success === null) {
      return matchesUncheckedOutput(
        run,
        candidateCommands,
        wantedPrefix,
        options
      );
    }

    const directStatus = candidateCommands.some(
      (stage, cmdIndex) =>
        matchesStage(stage, wantedPrefix) &&
        commandExitApplies(run, cmdIndex) &&
        (run.exitCode === 0) === options.success
    );

    const hasLaterMatch =
      bounded &&
      run.parsed.commands
        .slice(commandLimit)
        .some((stage) => matchesStage(stage, wantedPrefix));

    const verifiedOutput =
      options.verifiedOutput !== undefined &&
      !hasLaterMatch &&
      options.verifiedOutput(run.output) &&
      candidateCommands.some(
        (stage, cmdIndex) =>
          matchesStage(stage, wantedPrefix) &&
          !commandExitApplies(run, cmdIndex) &&
          (options.silentVerifiedOutput === true
            ? commandIsUnconditional(run, cmdIndex)
            : commandCanProduceOutput(run, cmdIndex))
      );

    return (
      directStatus ||
      verifiedOutput ||
      (options.outputPattern !== undefined &&
        matchesPipeline(run, wantedPrefix, commandLimit))
    );
  });
};

const READ_TOOLS = new Set(["read", "grep", "glob"]);

const SHELL_READ_EXECUTABLES = new Set([
  "cat",
  "head",
  "tail",
  "sed",
  "less",
  "more",
  "rg",
  "grep",
  "bat",
  "nl",
  "wc",
  "awk",
]);

const SHELL_READ_VALUE_FLAGS = new Set([
  "-e",
  "-f",
  "-m",
  "-A",
  "-B",
  "-C",
  "-g",
  "--glob",
  "-t",
  "--type",
  "-F",
]);

const HEAD_TAIL_VALUE_FLAGS = new Set(["-n", "-c"]);

const normalizeRepoRelativePath = (
  rawPath: string,
  baseDir: string,
  repoDir: string
): string | null => {
  if (rawPath.length === 0 || rawPath.startsWith("-")) {
    return null;
  }

  const resolvedRepo = path.resolve(repoDir);
  const mappedBase = mapSandboxRepoPath(baseDir, resolvedRepo);
  const mappedPath = mapSandboxRepoPath(rawPath, resolvedRepo);
  const resolved = path.resolve(mappedBase, mappedPath);
  const rel = path.relative(resolvedRepo, resolved);

  if (
    rel.length === 0 ||
    rel === "." ||
    rel.startsWith("..") ||
    path.isAbsolute(rel)
  ) {
    return null;
  }

  const posixRel = rel.split(path.sep).join("/");

  return posixRel === ".git" || posixRel.startsWith(".git/") ? null : posixRel;
};

const collectGitShowPaths = (
  args: readonly string[],
  baseDir: string,
  repoDir: string,
  opened: Set<string>
): void => {
  for (const arg of args) {
    const colon = arg.indexOf(":");

    if (colon > 0 && !arg.startsWith("-")) {
      const rel = normalizeRepoRelativePath(
        arg.slice(colon + 1),
        baseDir,
        repoDir
      );

      if (rel !== null) {
        opened.add(rel);
      }
    }
  }
};

const addPathIfRepoRelative = (
  rawPath: string,
  baseDir: string,
  repoDir: string,
  opened: Set<string>
): void => {
  const rel = normalizeRepoRelativePath(rawPath, baseDir, repoDir);

  if (rel !== null) {
    opened.add(rel);
  }
};

const shellReadFlagTakesValue = (executable: string, arg: string): boolean =>
  SHELL_READ_VALUE_FLAGS.has(arg) ||
  ((executable === "head" || executable === "tail") &&
    HEAD_TAIL_VALUE_FLAGS.has(arg));

const collectShellReadArgs = (
  command: UnwrappedCommand,
  baseDir: string,
  repoDir: string,
  opened: Set<string>
): void => {
  if (command.executable === "git" && command.args[0] === "show") {
    collectGitShowPaths(command.args.slice(1), baseDir, repoDir, opened);

    return;
  }

  if (!SHELL_READ_EXECUTABLES.has(command.executable)) {
    return;
  }

  const isPatternCommand =
    command.executable === "rg" ||
    command.executable === "grep" ||
    command.executable === "sed" ||
    command.executable === "awk";

  let skippedPattern = !isPatternCommand;
  let idx = 0;

  while (idx < command.args.length) {
    const arg = command.args[idx] ?? "";

    if (arg === "--") {
      idx += 1;
      break;
    }

    if (arg.startsWith("-") && arg !== "-") {
      if (arg === "-e" || arg === "-f") {
        skippedPattern = true;
      }

      idx += shellReadFlagTakesValue(command.executable, arg) ? 2 : 1;
      continue;
    }

    if (!skippedPattern) {
      skippedPattern = true;
      idx += 1;
      continue;
    }

    addPathIfRepoRelative(arg, baseDir, repoDir, opened);
    idx += 1;
  }

  while (idx < command.args.length) {
    addPathIfRepoRelative(command.args[idx] ?? "", baseDir, repoDir, opened);
    idx += 1;
  }
};

const shouldRecordShellReadStage = (
  run: ShellRunTrace,
  cmdIndex: number,
  stage: SimpleCommand
): boolean => {
  if (!commandCanProduceOutput(run, cmdIndex) || stage.operatorAfter === "||") {
    return false;
  }

  if (commandExitApplies(run, cmdIndex) && run.exitCode !== 0) {
    return false;
  }

  const previousStage =
    cmdIndex > 0 ? run.parsed.commands[cmdIndex - 1] : undefined;

  if (previousStage?.operatorAfter !== "||") {
    return true;
  }

  return (
    unwrapSimpleCommand(previousStage)?.executable === "false" &&
    commandIsUnconditional(run, cmdIndex - 1) &&
    stage.operatorAfter === null &&
    run.exitCode === 0
  );
};

const collectShellRunOpenedPaths = (
  run: ShellRunTrace,
  repoDir: string,
  opened: Set<string>
): void => {
  const baseDir =
    run.workdir === null ? repoDir : path.resolve(repoDir, run.workdir);

  for (const [cmdIndex, stage] of run.parsed.commands.entries()) {
    if (!shouldRecordShellReadStage(run, cmdIndex, stage)) {
      continue;
    }

    const command = unwrapSimpleCommand(stage);

    if (command === null) {
      continue;
    }

    const before = new Set(opened);
    collectShellReadArgs(command, baseDir, repoDir, opened);

    if (/No such file or directory/iu.test(run.output)) {
      for (const candidate of opened) {
        if (!before.has(candidate) && run.output.includes(candidate)) {
          opened.delete(candidate);
        }
      }
    }
  }
};

export const extractOpenedPaths = (
  tools: readonly ToolTraceEntry[],
  shellRuns: readonly ShellRunTrace[],
  repoDir: string
): readonly string[] => {
  const opened = new Set<string>();

  for (const entry of tools) {
    if (!READ_TOOLS.has(entry.tool) || entry.status !== "completed") {
      continue;
    }

    const candidate =
      stringValue(entry.input.path) ??
      stringValue(entry.input.filePath) ??
      stringValue(entry.input.file);

    if (candidate !== null) {
      const rel = normalizeRepoRelativePath(candidate, repoDir, repoDir);

      if (rel !== null) {
        opened.add(rel);
      }
    }
  }

  for (const run of shellRuns) {
    collectShellRunOpenedPaths(run, repoDir, opened);
  }

  return [...opened].toSorted();
};
