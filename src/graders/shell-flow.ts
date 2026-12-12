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

const siblingExitApplies = (
  commands: ShellRunTrace["parsed"]["commands"],
  siblingIndices: readonly number[],
  position: number,
  exitCode: number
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

  if (errexit === null) {
    return false;
  }

  // Last statement in the sequence.
  if (statementIndex === statements.length - 1) {
    if (errexit && statementIndex > 0 && exitCode !== 0) {
      return false;
    }

    if (statement.length === 1) {
      return true;
    }

    // A pure `&&` chain exiting 0 proves every command in the chain ran and succeeded.
    const pureAnd = statement
      .slice(0, -1)
      .every((idx) => commands[idx]?.operatorAfter === "&&");

    return pureAnd && exitCode === 0;
  }

  // Earlier statement: exitCode === 0 proves execution only when errexit is active on a single simple command.
  if (exitCode !== 0 || !errexit || statement.length !== 1) {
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
      context.exitCode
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

  if (statementIndex === -1 || statement?.[0] !== targetIndex) {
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
