import { parseShellScript } from "../ast/bash.ts";
import { isString } from "../util/json.ts";
import type { ToolTraceEntry } from "./types.ts";

export const REVIEWER_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "patch",
  "execute",
]);

const safeReviewerGitFlags = new Set([
  "--stat",
  "--numstat",
  "--shortstat",
  "--name-only",
  "--name-status",
  "--summary",
  "--patch",
  "-p",
  "-u",
  "--raw",
  "--oneline",
  "--graph",
  "--decorate",
  "--no-decorate",
  "--abbrev-commit",
  "--no-abbrev-commit",
  "--no-renames",
  "-M",
  "-C",
  "-B",
  "--find-renames",
  "--find-copies",
  "--full-index",
  "--color=never",
  "--no-color",
]);

const commitRangeArg = /^[0-9a-fA-F]{4,40}\.\.(?:HEAD|[0-9a-fA-F]{4,40})$/u;
const singleRevisionArg = /^(?:HEAD|[0-9a-fA-F]{4,40})$/u;
const safeFormatValue = /^[A-Za-z0-9%x\t _:-]+$/u;

const isSafeReviewerPathspec = (arg: string): boolean =>
  arg.length > 0 &&
  !arg.startsWith("/") &&
  !arg.startsWith(":(") &&
  !arg.split("/").includes("..");

const isSafeFormatString = (value: string): boolean =>
  safeFormatValue.test(value) && !/%[^A-Za-z]*G/u.test(value);

const consumeReviewerLogFlag = (
  arg: string,
  nextValue: string | undefined
): "invalid" | "skip1" | "skip2" | "unhandled" => {
  if (/^(?:-\d+|-n\d+|--max-count=\d+)$/u.test(arg)) {
    return "skip1";
  }

  if (arg === "-n" || arg === "--max-count") {
    return nextValue !== undefined && /^\d+$/u.test(nextValue)
      ? "skip2"
      : "invalid";
  }

  const inlineFormat = /^--(?:format|pretty)=(?<format>.*)$/u.exec(arg);
  const inlineValue = inlineFormat?.groups?.format;

  if (inlineValue !== undefined) {
    return isSafeFormatString(inlineValue) ? "skip1" : "invalid";
  }

  if (arg === "--format" || arg === "--pretty") {
    return nextValue !== undefined && isSafeFormatString(nextValue)
      ? "skip2"
      : "invalid";
  }

  return "unhandled";
};

const isValidReviewerRevisions = (
  subcommand: "diff" | "log",
  revisions: readonly string[],
  allowWorktreeDiff: boolean
): boolean => {
  const [first, second] = revisions;

  if (subcommand === "diff") {
    if (!allowWorktreeDiff) {
      return revisions.length === 1 && commitRangeArg.test(first ?? "");
    }

    return (
      revisions.length === 0 ||
      (revisions.length === 1 &&
        (commitRangeArg.test(first ?? "") ||
          singleRevisionArg.test(first ?? ""))) ||
      (revisions.length === 2 &&
        singleRevisionArg.test(first ?? "") &&
        singleRevisionArg.test(second ?? ""))
    );
  }

  return (
    revisions.length === 0 ||
    (revisions.length === 1 &&
      (commitRangeArg.test(first ?? "") || singleRevisionArg.test(first ?? "")))
  );
};

const consumeSafeReviewerArg = (
  subcommand: "diff" | "log",
  arg: string,
  nextValue: string | undefined,
  revisions: string[],
  allowWorktreeDiff: boolean
): "invalid" | "skip1" | "skip2" => {
  if (
    safeReviewerGitFlags.has(arg) ||
    /^(?:-U\d+|--unified=\d+)$/u.test(arg) ||
    (allowWorktreeDiff &&
      subcommand === "diff" &&
      (arg === "--cached" || arg === "--staged"))
  ) {
    return "skip1";
  }

  if (arg === "-U") {
    return nextValue !== undefined && /^\d+$/u.test(nextValue)
      ? "skip2"
      : "invalid";
  }

  if (subcommand === "log") {
    const logResult = consumeReviewerLogFlag(arg, nextValue);

    if (logResult !== "unhandled") {
      return logResult;
    }
  }

  if (arg.startsWith("-")) {
    return "invalid";
  }

  revisions.push(arg);

  return "skip1";
};

const extractSafeReviewerGitCommand = (
  command: string
): { readonly subcommand: "diff" | "log"; readonly rest: string[] } | null => {
  const parsed = parseShellScript(command);

  if (
    parsed.malformed ||
    parsed.commands.length !== 1 ||
    parsed.unwrapped.length !== 1
  ) {
    return null;
  }

  const [cmd] = parsed.commands;

  if (
    !cmd ||
    cmd.depth !== 0 ||
    cmd.operatorAfter !== null ||
    cmd.envAssignments.length > 0 ||
    cmd.hasRedirection === true ||
    cmd.words[0]?.text !== "git"
  ) {
    return null;
  }

  const subcommand = cmd.words[1]?.text;

  if (subcommand !== "diff" && subcommand !== "log") {
    return null;
  }

  return { subcommand, rest: cmd.words.slice(2).map(({ text }) => text) };
};

export const isSafeReviewerShellCommand = (
  command: string,
  options?: { readonly allowWorktreeDiff?: boolean }
): boolean => {
  const allowWorktreeDiff = options?.allowWorktreeDiff === true;
  const extracted = extractSafeReviewerGitCommand(command);

  if (extracted === null) {
    return false;
  }

  const { subcommand, rest } = extracted;
  let hasNoExtDiff = false;
  let hasNoTextconv = false;
  let afterDoubleDash = false;
  const revisions: string[] = [];

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";

    if (afterDoubleDash) {
      if (!isSafeReviewerPathspec(arg)) {
        return false;
      }

      continue;
    }

    if (arg === "--") {
      afterDoubleDash = true;
    } else if (arg === "--no-ext-diff") {
      hasNoExtDiff = true;
    } else if (arg === "--no-textconv") {
      hasNoTextconv = true;
    } else {
      const outcome = consumeSafeReviewerArg(
        subcommand,
        arg,
        rest[index + 1],
        revisions,
        allowWorktreeDiff
      );

      if (outcome === "invalid") {
        return false;
      }

      if (outcome === "skip2") {
        index += 1;
      }
    }
  }

  return (
    hasNoExtDiff &&
    hasNoTextconv &&
    isValidReviewerRevisions(subcommand, revisions, allowWorktreeDiff)
  );
};

export const isSafePairReviewerShellCommand = (command: string): boolean =>
  isSafeReviewerShellCommand(command, { allowWorktreeDiff: false });

export const isDisallowedReviewerToolEntry = (
  entry: Pick<ToolTraceEntry, "tool" | "status" | "input">,
  options?: { readonly allowWorktreeDiff?: boolean }
): boolean =>
  REVIEWER_MUTATING_TOOLS.has(entry.tool) ||
  (entry.tool === "shell" &&
    entry.status === "completed" &&
    (entry.input.background === true ||
      !isString(entry.input.command) ||
      !isSafeReviewerShellCommand(entry.input.command, options)));
