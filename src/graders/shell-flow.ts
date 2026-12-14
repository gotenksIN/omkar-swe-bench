import { unwrapSimpleCommand } from "../ast/bash.ts";
import type { ShellRunTrace } from "./types.ts";

const hasErrexitFlag = (
  words: readonly { readonly text: string }[],
  sign: "-" | "+"
): boolean => {
  if (words[0]?.text !== "set") {
    return false;
  }

  const shortFlag =
    sign === "-" ? /^-[A-Za-z]*e[A-Za-z]*$/u : /^\+[A-Za-z]*e[A-Za-z]*$/u;

  const optionFlag = `${sign}o`;

  for (let index = 1; index < words.length; index += 1) {
    const text = words[index]?.text ?? "";

    if (
      shortFlag.test(text) ||
      (text === optionFlag && words[index + 1]?.text === "errexit")
    ) {
      return true;
    }
  }

  return false;
};

const FLOW_TERMINATORS = new Set(["exit", "return", "exec"]);

const execHasOperand = (args: readonly string[]): boolean => {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (arg === "--") {
      return index + 1 < args.length;
    }

    if (arg === "-c" || arg === "-l") {
      continue;
    }

    if (arg === "-a") {
      index += 1;
      continue;
    }

    return true;
  }

  return false;
};

const terminatesShell = (
  cmd: ShellRunTrace["parsed"]["commands"][number],
  exitCode: number
): boolean => {
  const unwrapped = unwrapSimpleCommand(cmd);
  const name = unwrapped?.executable ?? cmd.words[0]?.text;

  if (name === undefined || !FLOW_TERMINATORS.has(name)) {
    return false;
  }

  const args = unwrapped?.args ?? cmd.words.slice(1).map(({ text }) => text);

  if (name === "exec") {
    return execHasOperand(args);
  }

  const [literal] = args;

  if (
    literal !== undefined &&
    /^\d+$/u.test(literal) &&
    Number(literal) % 256 !== exitCode
  ) {
    return false;
  }

  return true;
};

const hasPrecedingTerminator = (
  commands: ShellRunTrace["parsed"]["commands"],
  siblingIndices: readonly number[],
  position: number,
  exitCode: number
): boolean => {
  for (let idx = 0; idx < position; idx += 1) {
    const cmd = commands[siblingIndices[idx] ?? -1];

    if (!cmd || terminatesShell(cmd, exitCode)) {
      return true;
    }
  }

  return false;
};

const partitionStatements = (
  commands: ShellRunTrace["parsed"]["commands"],
  siblingIndices: readonly number[]
): number[][] | null => {
  const statements: number[][] = [];
  let current: number[] = [];

  for (const idx of siblingIndices) {
    const cmd = commands[idx];

    if (!cmd) {
      return null;
    }

    current.push(idx);

    if (
      cmd.operatorAfter === ";" ||
      cmd.operatorAfter === "\n" ||
      cmd.operatorAfter === null
    ) {
      statements.push(current);
      current = [];
    }
  }

  if (current.length > 0) {
    statements.push(current);
  }

  return statements;
};

const trackErrexitBefore = (
  commands: ShellRunTrace["parsed"]["commands"],
  statements: readonly (readonly number[])[],
  statementIndex: number
): boolean | null => {
  let errexit = false;

  for (let s = 0; s < statementIndex; s += 1) {
    const stmt = statements[s];

    if (!stmt) {
      return null;
    }

    if (stmt.length === 1) {
      const only = commands[stmt[0] ?? -1];

      if (only) {
        if (hasErrexitFlag(only.words, "-")) {
          errexit = true;
        } else if (hasErrexitFlag(only.words, "+")) {
          errexit = false;
        }
      }
    } else if (
      stmt.some(
        (idx) =>
          hasErrexitFlag(commands[idx]?.words ?? [], "+") ||
          hasErrexitFlag(commands[idx]?.words ?? [], "-")
      )
    ) {
      return null;
    }
  }

  return errexit;
};

const hasBackgroundedCommand = (
  commands: ShellRunTrace["parsed"]["commands"],
  statements: readonly (readonly number[])[],
  fromIndex: number
): boolean => {
  for (let s = fromIndex; s < statements.length; s += 1) {
    const stmt = statements[s];

    if (!stmt || stmt.some((idx) => commands[idx]?.operatorAfter === "&")) {
      return true;
    }
  }

  return false;
};

const isPureAndChain = (
  commands: ShellRunTrace["parsed"]["commands"],
  statement: readonly number[]
): boolean =>
  statement.slice(0, -1).every((idx) => commands[idx]?.operatorAfter === "&&");

const BUN_VALUE_FLAGS = new Set(["--cwd", "-c", "--config", "--env-file"]);
const RUFF_VALUE_FLAGS = new Set(["--config", "--cache-dir"]);

const stripLeadingFlags = (
  args: readonly string[],
  valueFlags: ReadonlySet<string>
): readonly string[] => {
  let idx = 0;

  while (idx < args.length) {
    const arg = args[idx] ?? "";

    if (!arg.startsWith("-") || arg === "--") {
      break;
    }

    idx += valueFlags.has(arg) ? 2 : 1;
  }

  return args.slice(idx);
};

const stageKind = (
  cmd: ShellRunTrace["parsed"]["commands"][number]
): "always" | "bun-test" | "pytest" | "ruff-check" | null => {
  if (cmd.words[0]?.text === "!") {
    return null;
  }

  const unwrapped = unwrapSimpleCommand(cmd);

  if (unwrapped === null || unwrapped.rejectedFlag !== null) {
    return null;
  }

  const { executable, args } = unwrapped;

  if (executable === "true" || executable === ":") {
    return "always";
  }

  if (executable === "bun") {
    const base = stripLeadingFlags(args, BUN_VALUE_FLAGS);

    const sub =
      base[0] === "run"
        ? stripLeadingFlags(base.slice(1), BUN_VALUE_FLAGS)[0]
        : base[0];

    return sub === "test" ? "bun-test" : null;
  }

  if (executable === "pytest") {
    return "pytest";
  }

  if (executable === "ruff") {
    return stripLeadingFlags(args, RUFF_VALUE_FLAGS)[0] === "check"
      ? "ruff-check"
      : null;
  }

  return null;
};

const stageProvenSucceeded = (
  commands: ShellRunTrace["parsed"]["commands"],
  cmdIndex: number,
  output: string
): boolean => {
  const cmd = commands[cmdIndex];

  if (cmd === undefined) {
    return false;
  }

  const kind = stageKind(cmd);

  if (kind === null) {
    return false;
  }

  if (kind === "always") {
    return true;
  }

  // Output-based proof requires a unique invocation of this tool in the run so
  // an earlier passing invocation cannot spoof a later timed-out/failed one.
  const matchingCount = commands.filter(
    (entry) => stageKind(entry) === kind
  ).length;

  if (matchingCount !== 1) {
    return false;
  }

  if (kind === "bun-test") {
    return (
      /\b[1-9]\d*\s+pass\b/u.test(output) &&
      !/\b[1-9]\d*\s+(?:fail|error)s?\b/iu.test(output)
    );
  }

  if (kind === "pytest") {
    return (
      /\b[1-9]\d*\s+passed\b/u.test(output) &&
      !/\b[1-9]\d*\s+(?:failed|errors?)\b/iu.test(output)
    );
  }

  return /\bAll checks passed!/u.test(output);
};

const stageProvenByOutput = (
  commands: ShellRunTrace["parsed"]["commands"],
  cmdIndex: number,
  output: string
): boolean => {
  const cmd = commands[cmdIndex];

  return (
    cmd !== undefined &&
    stageKind(cmd) !== "always" &&
    stageProvenSucceeded(commands, cmdIndex, output)
  );
};

const finalAndStageReached = (
  commands: ShellRunTrace["parsed"]["commands"],
  statement: readonly number[],
  targetIndex: number | undefined,
  output: string
): boolean =>
  statement.length > 1 &&
  statement.at(-1) === targetIndex &&
  statement
    .slice(0, -1)
    .every((idx) => stageProvenSucceeded(commands, idx, output));

const earlierErrexitStatementApplies = (
  commands: ShellRunTrace["parsed"]["commands"],
  statement: readonly number[],
  targetIndex: number | undefined,
  output: string
): boolean => {
  if (
    !isPureAndChain(commands, statement) ||
    statement.some((idx) => hasErrexitFlag(commands[idx]?.words ?? [], "+"))
  ) {
    return false;
  }

  if (statement.length === 1) {
    return true;
  }

  const targetPos = statement.indexOf(targetIndex ?? -1);

  return (
    finalAndStageReached(commands, statement, targetIndex, output) ||
    (targetPos !== -1 &&
      statement.slice(targetPos).some((idx, offset) => {
        const stagePos = targetPos + offset;

        return (
          statement
            .slice(0, stagePos)
            .every((prior) => stageProvenSucceeded(commands, prior, output)) &&
          stageProvenByOutput(commands, idx, output)
        );
      }))
  );
};

const siblingExitApplies = (
  commands: ShellRunTrace["parsed"]["commands"],
  siblingIndices: readonly number[],
  position: number,
  exitCode: number,
  output: string
): boolean => {
  if (hasPrecedingTerminator(commands, siblingIndices, position, exitCode)) {
    return false;
  }

  // Partition sibling commands into `;`/`\n`-separated statements (lists).
  const statements = partitionStatements(commands, siblingIndices);

  if (statements === null) {
    return false;
  }

  const targetIndex = siblingIndices[position];

  const statementIndex = statements.findIndex((stmt) =>
    stmt.includes(targetIndex ?? -1)
  );

  const statement = statements[statementIndex];

  if (statementIndex === -1 || !statement) {
    return false;
  }

  // Track `set -e` across statements preceding the target statement.
  const errexit = trackErrexitBefore(commands, statements, statementIndex);

  // Last statement in the sequence.
  if (statementIndex === statements.length - 1) {
    if (errexit !== false && statementIndex > 0 && exitCode !== 0) {
      return false;
    }

    if (statement.length === 1) {
      return true;
    }

    // A pure `&&` chain exiting 0 proves every command in the chain ran and succeeded.
    // If it exits non-zero and every stage before the final command is proven to have
    // succeeded, the non-zero exit belongs to that final command.
    if (!isPureAndChain(commands, statement)) {
      return false;
    }

    return (
      exitCode === 0 ||
      finalAndStageReached(commands, statement, targetIndex, output)
    );
  }

  // Earlier statement: exitCode === 0 proves execution when errexit is active on
  // a single simple command, or on a pure `&&` chain when either the final stage is
  // reached via proven prior stages (so errexit enforces its exit code) or this/a
  // later stage is proven to have run and succeeded via unique output.
  if (
    exitCode !== 0 ||
    errexit !== true ||
    !earlierErrexitStatementApplies(commands, statement, targetIndex, output)
  ) {
    return false;
  }

  // Ensure no command in the remaining statements is backgrounded.
  return !hasBackgroundedCommand(commands, statements, statementIndex + 1);
};

interface CommandFlowContext {
  readonly commands: ShellRunTrace["parsed"]["commands"];
  readonly exitCode: number;
  readonly siblings: readonly number[];
  readonly position: number;
}

const resolveCommandFlowContext = (
  run: ShellRunTrace,
  commandIndex: number,
  originApplies: (run: ShellRunTrace, originIndex: number) => boolean
): CommandFlowContext | null => {
  const { commands, malformed } = run.parsed;

  if (malformed || run.exitCode === null || commands.length === 0) {
    return null;
  }

  const target = commands[commandIndex];

  if (
    target === undefined ||
    target.operatorAfter === "&" ||
    target.words[0]?.text === "!"
  ) {
    return null;
  }

  const siblings: number[] = [];

  if (target.depth === 0) {
    for (let index = 0; index < commands.length; index += 1) {
      if (commands[index]?.depth === 0) {
        siblings.push(index);
      }
    }
  } else {
    // Nested commands inherit flow only when parsed directly from an enclosing `sh|bash|zsh -c`.
    const origin = target.shellCOrigin;

    if (origin === undefined || !originApplies(run, origin)) {
      return null;
    }

    for (let index = origin + 1; index < commands.length; index += 1) {
      if (commands[index]?.shellCOrigin === origin) {
        siblings.push(index);
      }
    }
  }

  const position = siblings.indexOf(commandIndex);

  if (position === -1) {
    return null;
  }

  return { commands, exitCode: run.exitCode, siblings, position };
};

export const commandExitApplies = (
  run: ShellRunTrace,
  commandIndex: number
): boolean => {
  const context = resolveCommandFlowContext(
    run,
    commandIndex,
    commandExitApplies
  );

  return (
    context !== null &&
    siblingExitApplies(
      context.commands,
      context.siblings,
      context.position,
      context.exitCode,
      run.output
    )
  );
};

const isShortCircuitedByPrevious = (
  commands: ShellRunTrace["parsed"]["commands"],
  siblings: readonly number[],
  position: number
): boolean => {
  if (position <= 0) {
    return false;
  }

  const previous = commands[siblings[position - 1] ?? -1];

  if (!previous) {
    return false;
  }

  const name =
    unwrapSimpleCommand(previous)?.executable ?? previous.words[0]?.text;

  return (
    (previous.operatorAfter === "&&" && name === "false") ||
    (previous.operatorAfter === "||" && (name === "true" || name === ":"))
  );
};

export const commandCanProduceOutput = (
  run: ShellRunTrace,
  commandIndex: number
): boolean => {
  const context = resolveCommandFlowContext(
    run,
    commandIndex,
    commandCanProduceOutput
  );

  if (context === null) {
    return false;
  }

  const { commands, siblings, position, exitCode } = context;

  if (hasPrecedingTerminator(commands, siblings, position, exitCode)) {
    return false;
  }

  return !isShortCircuitedByPrevious(commands, siblings, position);
};

const priorChainStagesSucceeded = (
  commands: ShellRunTrace["parsed"]["commands"],
  statement: readonly number[],
  targetPos: number,
  exitAppliesToFinalStatement: boolean,
  exitCode: number,
  output: string
): boolean => {
  const preceding = statement.slice(0, targetPos);

  if (!preceding.every((idx) => commands[idx]?.operatorAfter === "&&")) {
    return false;
  }

  if (
    exitAppliesToFinalStatement &&
    exitCode === 0 &&
    isPureAndChain(commands, statement)
  ) {
    return true;
  }

  return preceding.every((idx) => stageProvenSucceeded(commands, idx, output));
};

const exitAppliesToCommandScope = (
  run: ShellRunTrace,
  cmd: ShellRunTrace["parsed"]["commands"][number] | undefined
): boolean =>
  cmd !== undefined &&
  (cmd.depth === 0 ||
    (cmd.shellCOrigin !== undefined &&
      commandExitApplies(run, cmd.shellCOrigin)));

export const commandIsUnconditional = (
  run: ShellRunTrace,
  commandIndex: number
): boolean => {
  const context = resolveCommandFlowContext(
    run,
    commandIndex,
    commandIsUnconditional
  );

  if (context === null) {
    return false;
  }

  const { commands, siblings, position, exitCode } = context;

  if (hasPrecedingTerminator(commands, siblings, position, exitCode)) {
    return false;
  }

  const statements = partitionStatements(commands, siblings);
  const targetIndex = siblings[position];

  if (statements === null || targetIndex === undefined) {
    return false;
  }

  const statementIndex = statements.findIndex((stmt) =>
    stmt.includes(targetIndex)
  );

  const statement = statements[statementIndex];

  if (statementIndex === -1 || statement === undefined) {
    return false;
  }

  const targetPos = statement.indexOf(targetIndex);

  if (targetPos === -1) {
    return false;
  }

  if (
    targetPos > 0 &&
    !priorChainStagesSucceeded(
      commands,
      statement,
      targetPos,
      exitAppliesToCommandScope(run, commands[targetIndex]) &&
        statementIndex === statements.length - 1,
      exitCode,
      run.output
    )
  ) {
    return false;
  }

  if (exitCode !== 0) {
    let errexit = false;

    for (let i = 0; i < position; i += 1) {
      const prior = commands[siblings[i] ?? -1];

      if (prior === undefined) {
        continue;
      }

      if (hasErrexitFlag(prior.words, "-")) {
        errexit = true;
      } else if (hasErrexitFlag(prior.words, "+")) {
        errexit = false;
      } else if (errexit) {
        return false;
      }
    }

    if (errexit) {
      return false;
    }
  }

  return true;
};
