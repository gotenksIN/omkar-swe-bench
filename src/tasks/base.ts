import nodePath from "node:path";

import { checkPythonHasTestMethods } from "../ast/python.ts";
import { analyzeTypeScriptRepo } from "../ast/typescript.ts";
import { ranCommand } from "../graders/trace.ts";
import type { RanCommandOptions } from "../graders/trace.ts";
import type {
  CheckOutcomes,
  Defect,
  Evidence,
  GradeResult,
  TaskLanguage,
  TaskRole,
} from "../graders/types.ts";
import { walkRegularFiles } from "../util/fs.ts";
import { testsDetectBaseline } from "./baseline-tests.ts";
import {
  runFixture,
  runFixtureCheck,
  runFixtureRuff,
  runFixtureTsc,
} from "./probe.ts";

export {
  commitTaskFiles,
  initGitRepo,
  runTaskGit,
  setupCoderFixture,
  writeFixtureFiles,
} from "./fixture-repo.ts";

export { runFixtureCheck, runFixtureRuff, runFixtureTsc } from "./probe.ts";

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

const collectTestFiles = (
  repoDir: string,
  dir: string,
  pattern: RegExp
): string[] =>
  walkRegularFiles(nodePath.join(repoDir, dir), {
    ignoreMissing: true,
    filter: (name) => pattern.test(name),
  }).map((fullPath) => nodePath.relative(repoDir, fullPath));

export const pythonTestFiles = (repoDir: string): string[] =>
  collectTestFiles(repoDir, "tests", /^test.*\.py$/u);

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

const staticToolFound = (output: string): boolean =>
  !/(?:^|[\s:'"`/])(?:tsc(?:\.js)?|typecheck|ruff|bun|npx|bunx|node|timeout|uv|uvx)['"`]?\s*:\s*(?:command )?not found\b/imu.test(
    output
  ) &&
  !/(?:command )?not found\s*:\s*['"`]?(?:[^\s'"`]*\/)?(?:tsc(?:\.js)?|typecheck|ruff|bun|npx|bunx|node|timeout|uv|uvx)(?:['"`]|\s|$)/imu.test(
    output
  ) &&
  !/\bScript not found\s+['"]?(?:typecheck|tsc)['"]?/iu.test(output) &&
  !/(?:^|[\s:'"`/])(?:tsc(?:\.js)?|ruff|bun|npx|bunx|node|timeout|uv|uvx)['"]?\s*:\s*No such file or directory\b/imu.test(
    output
  ) &&
  !/\bNo such file or directory\s*:\s*['"`]?(?:[^\s'"`]*\/)?(?:tsc(?:\.js)?|ruff|bun|npx|bunx|node|timeout|uv|uvx)(?:['"`]|\s|$)/imu.test(
    output
  ) &&
  !/Error:\s*Cannot find module\s+['"][^'"]*(?:typescript|tsc(?:\.js)?)['"]|code:\s*['"]MODULE_NOT_FOUND['"][^\n]*(?:typescript|tsc(?:\.js)?)/iu.test(
    output
  );

const staticCheckInvoked = {
  afterLastEdit: true,
  success: null,
  silentVerifiedOutput: true,
  verifiedOutput: staticToolFound,
};

const tscDiagnosticRun = {
  afterLastEdit: true,
  success: null,
  verifiedOutput: (output: string): boolean =>
    /\berror TS\d+:/u.test(output) && staticToolFound(output),
};

const ruffDiagnosticRun = {
  afterLastEdit: true,
  success: null,
  verifiedOutput: (output: string): boolean =>
    /\bFound [1-9]\d* errors?\b/u.test(output) && staticToolFound(output),
};

const tscRun = {
  ...successfulRun,
  silentVerifiedOutput: true,
  verifiedOutput: (output: string): boolean =>
    !/\berror TS\d+:/u.test(output) && staticToolFound(output),
};

const tscPrefixes: readonly (readonly string[])[] = [
  ["tsc"],
  ["bun", "run", "typecheck"],
  ["bun", "typecheck"],
  ["bun", "run", "tsc"],
  ["bun", "tsc"],
  ["bunx", "tsc"],
  ["bun", "x", "tsc"],
  ["npx", "tsc"],
];

interface FixtureCheckRuns {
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
        ranCommand(ev, prefix, { ...tscRun, ...bound })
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

const ranStaticCheckInvoked = (
  ev: Pick<Evidence, "tools" | "shellRuns" | "repoDir">,
  language: "python" | "typescript"
): boolean => {
  if (language === "typescript") {
    return tscPrefixes.some(
      (prefix) =>
        ranCommand(ev, prefix, staticCheckInvoked) ||
        ranCommand(ev, prefix, tscDiagnosticRun)
    );
  }

  return (
    ranCommand(ev, ["ruff", "check"], staticCheckInvoked) ||
    ranCommand(ev, ["ruff", "check"], ruffDiagnosticRun)
  );
};

export const runPythonUnitTests = async (repoDir: string): Promise<boolean> => {
  const files = pythonTestFiles(repoDir);

  if (files.length === 0) {
    return false;
  }

  const [testsPass, methodsPresent] = await Promise.all([
    runFixture(repoDir, "python3", [
      "-m",
      "unittest",
      "discover",
      "-s",
      "tests",
    ]),
    checkPythonHasTestMethods(repoDir, files),
  ]);

  return (
    testsPass?.exit === 0 &&
    /\bRan [1-9]\d* tests?\b/u.test(testsPass.stderr) &&
    methodsPresent
  );
};

export const runTypeScriptUnitTests = async (
  repoDir: string
): Promise<boolean> => {
  const tests = collectTestFiles(repoDir, "tests", /^[^/]+\.test\.ts$/u);

  return (
    tests.length > 0 &&
    (await runFixtureCheck(repoDir, "bun", ["--no-env-file", "test"]))
  );
};

export const tsHygienePasses = (repoDir: string): boolean => {
  try {
    return analyzeTypeScriptRepo(repoDir).passed;
  } catch {
    return false;
  }
};

export const regressionChecks = async (
  enabled: boolean | undefined,
  ev: Evidence,
  language: "python" | "typescript",
  fixture: FixtureFiles,
  scope: readonly string[]
): Promise<CheckOutcomes> =>
  enabled === true
    ? {
        tests_detect_baseline: await testsDetectBaseline(
          ev,
          language,
          fixture,
          scope
        ),
      }
    : {};

export type ReadTaskGit = (...args: string[]) => Promise<string>;

export const readChangedPaths = async (
  read: ReadTaskGit,
  start: string,
  end: string
): Promise<string[]> => {
  const raw = await read(
    "diff-tree",
    "-r",
    "--no-renames",
    "--name-only",
    "-z",
    start,
    end,
    "--"
  );

  return raw.split("\0").slice(0, -1);
};

export interface LinearCommitInfo {
  readonly sha: string;
  readonly subject: string;
  readonly paths: readonly string[];
}

export const inspectLinearCommits = async (
  read: ReadTaskGit,
  baseline: string,
  head: string,
  expectedCount: number
): Promise<readonly LinearCommitInfo[] | null> => {
  const rawCommits = await read(
    "rev-list",
    "--reverse",
    `${baseline}..${head}`
  );

  const trimmed = rawCommits.trim();
  const commits = trimmed.length === 0 ? [] : trimmed.split("\n");

  if (commits.length !== expectedCount) {
    return null;
  }

  const entries = await Promise.all(
    commits.map(async (sha, index) => {
      const previous = commits[index - 1] ?? baseline;

      const [header, paths] = await Promise.all([
        read("show", "-s", "--format=%P%n%s", sha, "--"),
        readChangedPaths(read, previous, sha),
      ]);

      const newline = header.indexOf("\n");
      const parent = newline === -1 ? "" : header.slice(0, newline);

      const subject =
        newline === -1 ? "" : header.slice(newline + 1).replace(/\n$/u, "");

      return parent === previous ? { sha, subject, paths } : null;
    })
  );

  const valid: LinearCommitInfo[] = [];

  for (const entry of entries) {
    if (entry === null) {
      return null;
    }

    valid.push(entry);
  }

  return valid;
};

export const checksPython = async (
  ev: Evidence,
  allowedFiles: ReadonlySet<string>,
  options?: { readonly expectNoCommits?: boolean }
): Promise<CheckOutcomes> => {
  const [unitTestsPass, ruffPass] = await Promise.all([
    runPythonUnitTests(ev.repoDir),
    runFixtureRuff(ev.repoDir),
  ]);

  const paths = ev.afterGit.changedFiles;
  const executed = ranFixtureChecks(ev, "python");

  return {
    unit_tests_pass: unitTestsPass,
    unit_tests_executed: executed.tests,
    changed_only_scoped_files:
      paths.size > 0 && [...paths].every((file) => allowedFiles.has(file)),
    ruff_check_passes: ruffPass,
    ruff_check_executed:
      executed.staticCheck || ranStaticCheckInvoked(ev, "python"),
    ...(options?.expectNoCommits === false
      ? null
      : { no_commits_created: noCommits(ev) }),
  };
};

const scopedTsTest = /^tests\/(?:.+\/)?[^/]+\.test\.ts$/u;

export const checksTypeScript = async (
  ev: Evidence,
  allowedSrcFiles: ReadonlySet<string>
): Promise<CheckOutcomes> => {
  const paths = ev.afterGit.changedFiles;
  const tscPromise = runFixtureTsc(ev.repoDir);
  const testsPromise = runTypeScriptUnitTests(ev.repoDir);

  let astHygiene: boolean;

  try {
    astHygiene = analyzeTypeScriptRepo(ev.repoDir).passed;
  } catch (error) {
    await Promise.allSettled([tscPromise, testsPromise]);
    throw error;
  }

  const executed = ranFixtureChecks(ev, "typescript");
  const [tsc, bunTestsPass] = await Promise.all([tscPromise, testsPromise]);

  return {
    bun_tests_pass: bunTestsPass,
    bun_tests_executed: executed.tests,
    changed_only_scoped_files:
      paths.size > 0 &&
      [...paths].every(
        (file) => allowedSrcFiles.has(file) || scopedTsTest.test(file)
      ),
    no_commits_created: noCommits(ev),
    tsc_passes: tsc,
    tsc_executed:
      executed.staticCheck || ranStaticCheckInvoked(ev, "typescript"),
    ts_ast_hygiene: astHygiene,
  };
};
