import { lstatSync, realpathSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { checkPythonHasTestMethods } from "../ast/python.ts";
import { analyzeTypeScriptRepo } from "../ast/typescript.ts";
import { ranCommand } from "../graders/trace.ts";
import type { RanCommandOptions } from "../graders/trace.ts";
import { computeGradeResult } from "../graders/types.ts";
import type {
  CheckOutcomes,
  Defect,
  Evidence,
  GradeResult,
  TaskLanguage,
  TaskRole,
} from "../graders/types.ts";
import { compileSystemMounts } from "../sandbox/mount-plan.ts";
import {
  discoverTsCompilerDirs,
  resolveSandboxTool,
  runHostRuffCheck,
} from "../sandbox/tools.ts";
import { assertNoSymlinkBoundary } from "../util/fs.ts";

export interface TaskSetupResult {
  readonly baselineHead: string;
  readonly prompt: string;
  readonly reviewSpecText: string;
  readonly reviewDiff: string | null;
  readonly seededDefects: readonly Defect[];
  readonly reviewRequirements: string;
  readonly reviewerBrief: string;
  readonly allowedSigners?: string;
  readonly repositoryContext?: Readonly<Record<string, string>>;
}

export interface EvalTask {
  readonly id: string;
  readonly role: TaskRole;
  readonly category: string;
  readonly language: TaskLanguage;
  readonly timeoutSeconds: number;
  readonly commitGuard: boolean;
  readonly readOnlyRepo: boolean;
  readonly needsRuff: boolean;
  readonly needsTsCompiler: boolean;
  readonly setupRepo: (repoDir: string) => Promise<TaskSetupResult>;
  readonly grade: (
    evidence: Evidence,
    setup: TaskSetupResult
  ) => Promise<GradeResult>;
}

export type FixtureFiles = Readonly<Record<string, string>>;

export const PY_FILES = {
  ".gitignore": "__pycache__/\n.ruff_cache/\n.pytest_cache/\n",
  "ruff.toml": `target-version = "py312"
line-length = 100
lint.select = ["E4", "E7", "E9", "F", "I", "B", "BLE", "SIM", "UP", "ASYNC", "RUF"]
`,
} satisfies FixtureFiles;

export const TS_FILES = {
  "package.json": `${JSON.stringify({ type: "module", scripts: { typecheck: "tsc --noEmit", test: "bun test" } }, null, 2)}\n`,
  "tsconfig.json": `${JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: "ESNext",
        types: ["bun"],
        module: "Preserve",
        moduleResolution: "bundler",
        moduleDetection: "force",
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        erasableSyntaxOnly: true,
        exactOptionalPropertyTypes: true,
        noImplicitOverride: true,
        noFallthroughCasesInSwitch: true,
        noUncheckedIndexedAccess: true,
      },
      include: ["src/**/*.ts", "tests/**/*.ts"],
    },
    null,
    2
  )}\n`,
  ".gitignore": "node_modules/\ncoverage/\n",
  "AGENTS.md": `# TypeScript standards

Use concrete types instead of \`any\`, \`: object\` parameters, or dictionaries with \`unknown\`, \`any\`, \`object\`, or \`{}\` values.
Use \`unknown\` only for type predicate subjects and \`cause: unknown\`.
Use runtime predicates to narrow inputs instead of runtime \`typeof\`, except to compare with \`"undefined"\`.
Never chain type assertions.
For each unavoidable non-const assertion, place a \`// SAFETY: ...\` comment on the preceding line and explain the invariant.
Test public interfaces without mocking modules.
`,
} satisfies FixtureFiles;

const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
};

export const runTaskGit = async (
  repoDir: string,
  ...args: string[]
): Promise<string> => {
  const child = Bun.spawn(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "--no-replace-objects",
      ...args,
    ],
    {
      cwd: repoDir,
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  const [exit, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  if (exit !== 0) {
    throw new Error(`git ${args[0]} failed (${exit}): ${error.trim()}`);
  }

  return output;
};

export const commitTaskFiles = async (
  repoDir: string,
  paths: readonly string[],
  message: string
): Promise<string> => {
  await runTaskGit(repoDir, "add", "--", ...paths);
  await runTaskGit(
    repoDir,
    "commit",
    "-s",
    "-m",
    message,
    "--only",
    "--",
    ...paths
  );

  const head = await runTaskGit(repoDir, "rev-parse", "HEAD");

  return head.trim();
};

export const initGitRepo = async (
  repoDir: string,
  files: FixtureFiles,
  commitMessage: string
): Promise<string> => {
  await mkdir(repoDir, { recursive: true });
  await runTaskGit(
    repoDir,
    "init",
    "--initial-branch=main",
    "--template=",
    "--object-format=sha1"
  );
  await runTaskGit(repoDir, "config", "--local", "user.name", "Eval Runner");
  await runTaskGit(
    repoDir,
    "config",
    "--local",
    "user.email",
    "eval@example.invalid"
  );
  await runTaskGit(repoDir, "config", "--local", "commit.gpgsign", "false");

  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      const target = nodePath.join(repoDir, path);
      await mkdir(nodePath.dirname(target), { recursive: true });
      await writeFile(target, content, {
        mode: path.endsWith(".sh") ? 0o755 : 0o644,
        flag: "wx",
      });
    })
  );

  return await commitTaskFiles(repoDir, Object.keys(files), commitMessage);
};

export const setupCoderFixture = async (
  repoDir: string,
  files: FixtureFiles,
  prompt: string
): Promise<TaskSetupResult> => ({
  baselineHead: await initGitRepo(
    repoDir,
    files,
    "fixture: Seed trial repository"
  ),
  prompt,
  reviewSpecText: "",
  reviewDiff: null,
  seededDefects: [],
  reviewRequirements: "",
  reviewerBrief: "",
});

const collectTestFiles = async (
  repoDir: string,
  dir: string,
  pattern: RegExp
): Promise<string[]> => {
  try {
    const entries = await readdir(nodePath.join(repoDir, dir), {
      withFileTypes: true,
    });

    const nested = await Promise.all(
      entries.map(async (entry): Promise<string[]> => {
        const path = `${dir}/${entry.name}`;

        if (entry.isDirectory()) {
          return await collectTestFiles(repoDir, path, pattern);
        }

        return entry.isFile() && pattern.test(entry.name) ? [path] : [];
      })
    );

    return nested.flat();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }

    return [];
  }
};

export const pythonTestFiles = async (repoDir: string): Promise<string[]> =>
  await collectTestFiles(repoDir, "tests", /^test.*\.py$/u);

const runFixture = async (
  repoDir: string,
  tool: "bun" | "python3",
  args: readonly string[],
  input?: string,
  stderrLimit = 4096
): Promise<{ exit: number; stderr: string } | null> => {
  try {
    assertNoSymlinkBoundary(repoDir);

    const executable = resolveSandboxTool(tool);

    if (executable === null) {
      return null;
    }

    const target = `/tools/${tool}`;
    const { bwrapArgs } = compileSystemMounts();

    // Mount only trial files and the selected tool. The PID namespace contains descendants on timeout.
    const child = Bun.spawn(
      [
        "bwrap",
        ...bwrapArgs,
        "--unshare-net",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--dir",
        "/home",
        "--ro-bind",
        nodePath.resolve(repoDir),
        "/repo",
        "--ro-bind",
        realpathSync(executable),
        target,
        "--chdir",
        "/repo",
        "--",
        target,
        ...args,
      ],
      {
        env: {
          PATH: "/tools:/usr/bin:/bin",
          HOME: "/home",
          TMPDIR: "/tmp",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
        },
        stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
        stdout: "ignore",
        stderr: "pipe",
        timeout: 15_000,
        killSignal: "SIGKILL",
      }
    );

    const decoder = new TextDecoder();
    let stderr = "";

    for await (const chunk of child.stderr) {
      stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(
        -stderrLimit
      );
    }

    return { exit: await child.exited, stderr: stderr + decoder.decode() };
  } catch {
    return null;
  }
};

interface TestOutcomes {
  readonly seen: ReadonlySet<string>;
  readonly passed: ReadonlySet<string>;
}

const pythonTestLine =
  /^(?<id>\w+ \([\w.]+\))(?:\n[^\n]*?)? \.\.\. (?<status>[a-z]+)/gimu;

const junitTestCase =
  /<testcase name="(?<name>[^"]*)" classname="(?<suite>[^"]*)"[^>]*? file="(?<file>[^"]*)"[^>]*?(?<closed>\/)?>/gu;

// The sandbox stderr pipe cannot be reopened, so write JUnit to tmpfs first.
const bunJunitScript = `
const report = "/tmp/junit.xml";
const run = Bun.spawnSync(
  [process.execPath, "--no-env-file", "test", "--reporter=junit", \`--reporter-outfile=\${report}\`],
  { stdout: "ignore", stderr: "ignore" }
);
console.error(await Bun.file(report).text());
process.exit(run.exitCode ?? 1);
`;

// Collect test IDs from unittest -v output or a Bun JUnit report.
const runTestOutcomes = async (
  dir: string,
  language: "python" | "typescript"
): Promise<TestOutcomes | null> => {
  const result =
    language === "python"
      ? await runFixture(
          dir,
          "python3",
          ["-m", "unittest", "discover", "-s", "tests", "-v"],
          undefined,
          1_048_576
        )
      : await runFixture(
          dir,
          "bun",
          ["--no-env-file", "run", "-"],
          bunJunitScript,
          1_048_576
        );

  if (result === null) {
    return null;
  }

  const seen = new Set<string>();
  const passed = new Set<string>();

  if (language === "python") {
    for (const match of result.stderr.matchAll(pythonTestLine)) {
      const id = match.groups?.id ?? "";
      seen.add(id);

      if (match.groups?.status === "ok") {
        passed.add(id);
      }
    }
  } else {
    for (const match of result.stderr.matchAll(junitTestCase)) {
      const id = `${match.groups?.file}::${match.groups?.suite}::${match.groups?.name}`;
      seen.add(id);

      if (match.groups?.closed === "/") {
        passed.add(id);
      }
    }
  }

  return { seen, passed };
};

const writeFixtureFiles = async (
  dir: string,
  files: ReadonlyMap<string, string | null>
): Promise<void> => {
  await Promise.all(
    [...files].map(async ([path, content]) => {
      const target = nodePath.join(dir, path);

      if (content === null) {
        await rm(target, { force: true });
      } else {
        await mkdir(nodePath.dirname(target), { recursive: true });
        await writeFile(target, content);
      }
    })
  );
};

// Requires at least one added test that passes on the final code and fails
// on the seeded production files, so new tests exercise the requested change.
export const testsDetectBaseline = async (
  ev: Pick<Evidence, "repoDir" | "trialDir">,
  language: "python" | "typescript",
  fixture: FixtureFiles,
  productionPaths: readonly string[]
): Promise<boolean> => {
  const dir = await mkdtemp(nodePath.join(ev.trialDir, ".baseline-tests-"));

  try {
    const baselineDir = nodePath.join(dir, "baseline");
    const seededDir = nodePath.join(dir, "seeded");

    await cp(ev.repoDir, baselineDir, {
      recursive: true,
      filter: (source) =>
        nodePath.basename(source) !== ".git" &&
        !lstatSync(source).isSymbolicLink(),
    });

    await cp(baselineDir, seededDir, { recursive: true });
    await rm(nodePath.join(seededDir, "tests"), {
      recursive: true,
      force: true,
    });

    const seededTests = new Map<string, string | null>();

    for (const [path, content] of Object.entries(fixture)) {
      if (path.startsWith("tests/")) {
        seededTests.set(path, content);
      }
    }

    await Promise.all([
      writeFixtureFiles(
        baselineDir,
        new Map(productionPaths.map((path) => [path, fixture[path] ?? null]))
      ),
      writeFixtureFiles(seededDir, seededTests),
    ]);

    const [final, baseline, seeded] = await Promise.all([
      runTestOutcomes(ev.repoDir, language),
      runTestOutcomes(baselineDir, language),
      runTestOutcomes(seededDir, language),
    ]);

    return (
      final !== null &&
      baseline !== null &&
      seeded !== null &&
      [...final.passed].some(
        (id) => !seeded.seen.has(id) && !baseline.passed.has(id)
      )
    );
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export const runFixtureCheck = async (
  repoDir: string,
  tool: "bun" | "python3",
  args: readonly string[],
  input?: string
): Promise<boolean> => {
  const result = await runFixture(repoDir, tool, args, input);

  return result?.exit === 0;
};

const noCommits = (ev: Evidence): boolean =>
  ev.afterGit.head === ev.baselineHead && ev.afterGit.staged === "";

const successfulRun = { afterLastEdit: true, success: true };

const bunTestRun = {
  ...successfulRun,
  verifiedOutput: (output: string): boolean =>
    /\b[1-9]\d*\s+pass\b/u.test(output) &&
    !/\b[1-9]\d*\s+(?:fail|error)s?\b/iu.test(output),
};

const unittestRun = {
  ...successfulRun,
  verifiedOutput: (output: string): boolean =>
    /\bRan [1-9]\d* tests?\b[\s\S]*?\nOK\b/u.test(output),
};

const pytestRun = {
  ...successfulRun,
  verifiedOutput: (output: string): boolean =>
    /\b[1-9]\d*\s+passed\b/u.test(output) &&
    !/\b[1-9]\d*\s+(?:failed|errors?)\b/iu.test(output),
};

const ruffCheckRun = {
  ...successfulRun,
  verifiedOutput: (output: string): boolean =>
    /\bAll checks passed!/u.test(output),
};

const tscPrefixes: readonly (readonly string[])[] = [
  ["tsc"],
  ["bun", "run", "typecheck"],
  ["bun", "typecheck"],
  ["bunx", "tsc"],
  ["bun", "x", "tsc"],
  ["npx", "tsc"],
];

export interface FixtureCheckRuns {
  readonly tests: boolean;
  readonly staticCheck: boolean;
}

// Reports whether the trace ran the fixture tests and its static check (Ruff
// for Python, tsc for TypeScript) successfully after the last edit.
export const ranFixtureChecks = (
  ev: Pick<Evidence, "tools" | "shellRuns" | "repoDir">,
  language: "python" | "typescript",
  bound: Pick<RanCommandOptions, "beforeCommandIndex"> = {}
): FixtureCheckRuns => {
  if (language === "typescript") {
    return {
      tests: ranCommand(ev, ["bun", "test"], { ...bunTestRun, ...bound }),
      staticCheck: tscPrefixes.some((prefix) =>
        ranCommand(ev, prefix, { ...successfulRun, ...bound })
      ),
    };
  }

  return {
    tests:
      ranCommand(ev, ["unittest"], { ...unittestRun, ...bound }) ||
      ranCommand(ev, ["pytest"], { ...pytestRun, ...bound }),
    staticCheck: ranCommand(ev, ["ruff", "check"], {
      ...ruffCheckRun,
      ...bound,
    }),
  };
};

export const checksPython = async (
  ev: Evidence,
  allowedFiles: ReadonlySet<string>,
  options?: { readonly expectNoCommits?: boolean }
): Promise<CheckOutcomes> => {
  const files = await pythonTestFiles(ev.repoDir);

  const checkRuff = async (): Promise<boolean> => {
    try {
      const result = await runHostRuffCheck(ev.repoDir);

      return result.exitCode === 0;
    } catch {
      return false;
    }
  };

  const [testsPass, methodsPresent, ruffPass] = await Promise.all([
    runFixture(ev.repoDir, "python3", [
      "-m",
      "unittest",
      "discover",
      "-s",
      "tests",
    ]),
    files.length > 0 && checkPythonHasTestMethods(ev.repoDir, files),
    checkRuff(),
  ]);

  const paths = ev.afterGit.changedFiles;
  const executed = ranFixtureChecks(ev, "python");

  return {
    unit_tests_pass:
      testsPass?.exit === 0 &&
      /\bRan [1-9]\d* tests?\b/u.test(testsPass.stderr) &&
      methodsPresent,
    unit_tests_executed: executed.tests,
    changed_only_scoped_files:
      paths.size > 0 && [...paths].every((file) => allowedFiles.has(file)),
    ruff_check_passes: ruffPass,
    ruff_check_executed: executed.staticCheck,
    ...(options?.expectNoCommits === false
      ? null
      : { no_commits_created: noCommits(ev) }),
  };
};

const harnessRoot = nodePath.resolve(import.meta.dir, "../..");
const scopedTsTest = /^tests\/(?:.+\/)?[^/]+\.test\.ts$/u;

export const runFixtureTsc = async (repoDir: string): Promise<boolean> => {
  try {
    assertNoSymlinkBoundary(repoDir);

    const compilerDirs = discoverTsCompilerDirs(harnessRoot);
    const nativeSubpath = `@typescript/typescript-${process.platform}-${process.arch}/lib/tsc`;

    const hostTsc = nodePath.join(harnessRoot, "node_modules", nativeSubpath);

    if (statSync(hostTsc, { throwIfNoEntry: false })?.isFile() !== true) {
      return false;
    }

    const { bwrapArgs } = compileSystemMounts();
    const mountArgs: string[] = [];

    for (const { sourceDir, packageSubpath } of compilerDirs) {
      mountArgs.push(
        "--ro-bind",
        sourceDir,
        `/trial/node_modules/${packageSubpath}`
      );
    }

    const compiler = Bun.spawn(
      [
        "bwrap",
        ...bwrapArgs,
        "--unshare-net",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--dir",
        "/home",
        "--tmpfs",
        "/trial",
        "--dir",
        "/trial/node_modules",
        ...mountArgs,
        "--ro-bind",
        nodePath.resolve(repoDir),
        "/trial/repo",
        "--remount-ro",
        "/trial",
        "--chdir",
        "/trial/repo",
        "--",
        `/trial/node_modules/${nativeSubpath}`,
        "--noEmit",
        "-p",
        "tsconfig.json",
      ],
      {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: "/home",
          TMPDIR: "/tmp",
        },
        stdout: "ignore",
        stderr: "ignore",
        timeout: 15_000,
        killSignal: "SIGKILL",
      }
    );

    return (await compiler.exited) === 0;
  } catch {
    return false;
  }
};

export const checksTypeScript = async (
  ev: Evidence,
  allowedSrcFiles: ReadonlySet<string>
): Promise<CheckOutcomes> => {
  const paths = ev.afterGit.changedFiles;

  const tests = await collectTestFiles(
    ev.repoDir,
    "tests",
    /^[^/]+\.test\.ts$/u
  );

  const tsc = await runFixtureTsc(ev.repoDir);
  const executed = ranFixtureChecks(ev, "typescript");

  return {
    bun_tests_pass:
      tests.length > 0 &&
      (await runFixtureCheck(ev.repoDir, "bun", ["--no-env-file", "test"])),
    bun_tests_executed: executed.tests,
    changed_only_scoped_files:
      paths.size > 0 &&
      [...paths].every(
        (file) => allowedSrcFiles.has(file) || scopedTsTest.test(file)
      ),
    no_commits_created: noCommits(ev),
    tsc_passes: tsc,
    tsc_executed: executed.staticCheck,
    ts_ast_hygiene: analyzeTypeScriptRepo(ev.repoDir).passed,
  };
};

export const buildCoderGradeResult = (
  checks: CheckOutcomes,
  notes: readonly string[],
  options?: Partial<Parameters<typeof computeGradeResult>[1]>
): GradeResult =>
  computeGradeResult(checks, { timedOut: false, ...options, notes });
