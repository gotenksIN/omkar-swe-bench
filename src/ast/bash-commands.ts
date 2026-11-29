import path from "node:path";

export type ShellOperator = "|" | "||" | "&&" | ";" | "&" | "\n";

export interface ShellWord {
  readonly text: string;
  readonly quoted: boolean;
}

export interface SimpleCommand {
  readonly envAssignments: readonly string[];
  readonly words: readonly ShellWord[];
  readonly operatorAfter: ShellOperator | null;
  readonly depth: number;
  readonly shellCOrigin?: number;
  readonly hasRedirection?: boolean;
}

export interface UnwrappedCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly rejectedFlag: string | null;
  readonly rawWords: readonly string[];
}

export interface GitCommitInvocation {
  readonly amend: boolean;
  readonly noEdit: boolean;
  readonly args: readonly string[];
}

export interface ParsedShellScript {
  readonly commands: readonly SimpleCommand[];
  readonly unwrapped: readonly UnwrappedCommand[];
  readonly gitCommits: readonly GitCommitInvocation[];
  readonly malformed: boolean;
}

export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const PREFIXES = new Set([
  "if",
  "elif",
  "then",
  "else",
  "do",
  "while",
  "until",
  "!",
  "time",
  "command",
  "builtin",
  "nohup",
]);

export const SHELLS = new Set(["sh", "bash", "zsh"]);

const NON_EXECUTION_FLAGS = new Set([
  "-h",
  "--help",
  "-V",
  "--version",
  "--dry-run",
  "--collect-only",
]);

const UV_TOOL_FLAGS = new Set([
  "--offline",
  "--no-cache",
  "--isolated",
  "--no-env-file",
]);

const UV_TOOL_OPTIONS = new Set([
  "--from",
  "-w",
  "--with",
  "--python",
  "-c",
  "--constraints",
]);

const UV_RUN_FLAGS = new Set([
  "--offline",
  "--no-sync",
  "--no-project",
  "--isolated",
  "--locked",
  "--frozen",
  "--no-dev",
  "--no-env-file",
]);

const UV_RUN_OPTIONS = new Set(["--with", "--python", "--package"]);
const GIT_OPTIONS = new Set(["-c", "-C", "--git-dir", "--work-tree"]);

export const quotedNonAssignments = new WeakSet<ShellWord>();

export const isAssignment = (word: ShellWord | undefined): boolean =>
  word !== undefined &&
  !quotedNonAssignments.has(word) &&
  ASSIGNMENT.test(word.text);

const skipOptions = (
  words: readonly string[],
  start: number,
  flags: Set<string>,
  options: Set<string>
): number => {
  let index = start;

  while (index < words.length) {
    const word = words[index] ?? "";
    const equals = word.indexOf("=");

    if (word === "--") {
      return index + 1;
    }

    if (flags.has(word)) {
      index += 1;
    } else if (options.has(word)) {
      index += 2;
    } else if (equals > 0 && options.has(word.slice(0, equals))) {
      index += 1;
    } else {
      break;
    }
  }

  return index;
};

export const skipShellFlags = (args: readonly string[]): number => {
  let index = 0;

  while (index < args.length) {
    const arg = args[index];

    if (
      arg === undefined ||
      arg === "-c" ||
      !arg.startsWith("-") ||
      arg === "-"
    ) {
      break;
    }

    index += 1;

    if (arg === "--") {
      break;
    }
  }

  return index;
};

export const normalizeExecutable = (word: string): string =>
  path.posix.basename(word).replace(/(?:===?|!=|<=?|>=?|~=|@).+$/u, "");

const skipEnvOptions = (rawWords: readonly string[], start: number): number => {
  let index = start;

  while (index < rawWords.length) {
    const option = rawWords[index] ?? "";

    if (option === "-i" || ASSIGNMENT.test(option)) {
      index += 1;
    } else if (option === "-u") {
      index += 2;
    } else {
      break;
    }
  }

  return index;
};

const skipCommandPrefixes = (
  cmd: SimpleCommand,
  rawWords: readonly string[]
): number => {
  let index = 0;

  while (index < rawWords.length) {
    const word = rawWords[index] ?? "";

    if (
      (PREFIXES.has(word) && cmd.words[index]?.quoted !== true) ||
      isAssignment(cmd.words[index])
    ) {
      index += 1;
    } else if (path.posix.basename(word) === "env") {
      index = skipEnvOptions(rawWords, index + 1);
    } else {
      break;
    }
  }

  return index;
};

const skipPythonModuleWrapper = (
  rawWords: readonly string[],
  start: number
): number => {
  if (
    !/^python(?:\d+(?:\.\d+)?)?$/u.test(
      path.posix.basename(rawWords[start] ?? "")
    )
  ) {
    return start;
  }

  let flag = start + 1;

  while (/^-[BEsSuO]+$/u.test(rawWords[flag] ?? "")) {
    flag += 1;
  }

  return rawWords[flag] === "-m" ? flag + 1 : start;
};

export const unwrapSimpleCommand = (
  cmd: SimpleCommand
): UnwrappedCommand | null => {
  const rawWords = cmd.words.map(({ text }) => text);
  let index = skipCommandPrefixes(cmd, rawWords);
  const wrapper = path.posix.basename(rawWords[index] ?? "");

  if (wrapper === "uvx") {
    index = skipOptions(rawWords, index + 1, UV_TOOL_FLAGS, UV_TOOL_OPTIONS);
  } else if (
    wrapper === "uv" &&
    rawWords[index + 1] === "tool" &&
    rawWords[index + 2] === "run"
  ) {
    index = skipOptions(rawWords, index + 3, UV_TOOL_FLAGS, UV_TOOL_OPTIONS);
  } else if (wrapper === "uv" && rawWords[index + 1] === "run") {
    index = skipOptions(rawWords, index + 2, UV_RUN_FLAGS, UV_RUN_OPTIONS);
  }

  index = skipPythonModuleWrapper(rawWords, index);
  const executable = normalizeExecutable(rawWords[index] ?? "");

  if (!executable) {
    return null;
  }

  const args = rawWords.slice(index + 1);

  return {
    executable,
    args,
    rejectedFlag: args.find((arg) => NON_EXECUTION_FLAGS.has(arg)) ?? null,
    rawWords,
  };
};

const parseShortCommitFlags = (arg: string): "abort" | "consumeNext" | "ok" => {
  for (let short = 1; short < arg.length; short += 1) {
    const option = arg.charAt(short);

    if (option === "h" || option === "V") {
      return "abort";
    }

    if ("mFCct".includes(option)) {
      return short + 1 === arg.length ? "consumeNext" : "ok";
    }

    if (option === "S") {
      return "ok";
    }
  }

  return "ok";
};

export const extractGitCommit = ({
  executable,
  args,
}: UnwrappedCommand): GitCommitInvocation | null => {
  if (executable !== "git") {
    return null;
  }

  let index = 0;

  while (index < args.length) {
    const option = args[index] ?? "";

    if (GIT_OPTIONS.has(option)) {
      index += 2;
    } else if (
      option === "--no-pager" ||
      /^--(?:git-dir|work-tree)=/u.test(option)
    ) {
      index += 1;
    } else {
      break;
    }
  }

  if (args[index] !== "commit") {
    return null;
  }

  const commitArgs = args.slice(index + 1);
  let amend = false;
  let noEdit = false;

  for (let flag = 0; flag < commitArgs.length; flag += 1) {
    const arg = commitArgs[flag] ?? "";

    if (arg === "--") {
      break;
    }

    if (NON_EXECUTION_FLAGS.has(arg)) {
      return null;
    }

    if (arg === "--amend") {
      amend = true;
    }

    if (arg === "--no-edit") {
      noEdit = true;
    }

    if (
      /^--(?:message|file|reuse-message|reedit-message|template|author|date|fixup|squash|trailer|pathspec-from-file)$/u.test(
        arg
      )
    ) {
      flag += 1;
    } else if (/^-[^-]/u.test(arg)) {
      const status = parseShortCommitFlags(arg);

      if (status === "abort") {
        return null;
      }

      if (status === "consumeNext") {
        flag += 1;
      }
    }
  }

  return { amend, noEdit, args: commitArgs };
};
