import { lstatSync, mkdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import ultraciteOxfmt from "ultracite/oxfmt";
import antiSlop from "ultracite/oxlint/anti-slop";

import { requireGlobalRuff } from "../sandbox/tools.ts";
import type { EvalTask } from "../tasks/base.ts";
import { assertNoSymlinkBoundary } from "../util/fs.ts";
import { runBufferedProcess } from "../util/process.ts";
import type { BufferedProcessResult } from "../util/process.ts";

export interface CraftDiagnostic {
  readonly rule: string;
  readonly file: string;
  readonly line: number | null;
  readonly message: string;
}

export interface CodeCraftMetrics {
  readonly language: "python" | "typescript";
  readonly changedFiles: readonly string[];
  readonly prodFiles: readonly string[];
  readonly addedLines: number;
  readonly addedProdLines: number;
  readonly normalizedAddedProdLines: number;
  readonly rawFormatChurnLines: number;
  readonly rawFormatChurnRatio: number;
  readonly rawSpacingViolations: number;
  readonly rawCurlyViolations: number;
  readonly rawHygienePer100Loc: number;
  readonly normalizedDiff: string;
  readonly structuralViolationCount: number;
  readonly complexityViolations: number;
  readonly nestingViolations: number;
  readonly perfAndSlopViolations: number;
  readonly structuralViolations: readonly CraftDiagnostic[];
}

export interface DiffStats {
  readonly changedFiles: readonly string[];
  readonly prodFiles: readonly string[];
  readonly addedLines: number;
  readonly addedProdLines: number;
  readonly touchedLinesByFile: ReadonlyMap<string, ReadonlySet<number>>;
}

interface LanguageAnalysisParsers {
  readonly parseDiffStats: (
    diffText: string,
    language: "python" | "typescript"
  ) => DiffStats;
  readonly parseOxlintDiagnostics: (
    stdout: string,
    repoDir: string
  ) => readonly CraftDiagnostic[];
  readonly parseRuffDiagnostics: (
    stdout: string,
    repoDir: string
  ) => readonly CraftDiagnostic[];
}

interface LanguageAnalysisContext {
  readonly repoDir: string;
  readonly configDir: string;
  readonly preTrialSha: string;
  readonly stats: DiffStats;
  readonly existingFiles: readonly string[];
  readonly existingProdFiles: readonly string[];
  readonly parsers: LanguageAnalysisParsers;
}

interface CraftSnapshotInput {
  readonly task: EvalTask;
  readonly sections: readonly string[];
  readonly language: "python" | "typescript";
  readonly parsers: LanguageAnalysisParsers;
}

interface NormalizedBaselineDiff {
  readonly baselineFormatChurnLines: number;
  readonly normalizedDiff: string;
  readonly normalizedAddedProdLines: number;
}

const harnessRoot = nodePath.resolve(import.meta.dir, "../..");
const oxlintBin = nodePath.join(harnessRoot, "node_modules/.bin/oxlint");
const oxfmtBin = nodePath.join(harnessRoot, "node_modules/.bin/oxfmt");

const PYTHON_STRUCTURAL_RULES = "C901,PLR0911,PLR0912,PLR0915,PLR1702,PERF";
const RUFF_CONFIG_TOML = 'target-version = "py312"\nline-length = 100\n';

const DISABLED_CATEGORIES = {
  correctness: "off",
  suspicious: "off",
  pedantic: "off",
  perf: "off",
  style: "off",
  restriction: "off",
  nursery: "off",
};

const isSafeRepoRelPath = (relPath: string): boolean => {
  if (
    relPath.length === 0 ||
    nodePath.isAbsolute(relPath) ||
    relPath.startsWith("-") ||
    relPath.startsWith("!")
  ) {
    return false;
  }

  return !relPath.split(/[\\/]/u).includes("..");
};

const countDiffChurnLines = (diffText: string): number => {
  let count = 0;

  for (const line of diffText.split("\n")) {
    if (
      (line.startsWith("+") && !line.startsWith("+++")) ||
      (line.startsWith("-") && !line.startsWith("---"))
    ) {
      count += 1;
    }
  }

  return count;
};

const runHostProcess = async (
  command: readonly string[],
  cwd: string,
  stdinText?: string
): Promise<BufferedProcessResult> =>
  await runBufferedProcess(command, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      NO_COLOR: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    ...(stdinText === undefined ? null : { stdin: stdinText }),
  });

const runSnapshotGit = async (
  repoDir: string,
  args: readonly string[],
  stdinText?: string
): Promise<BufferedProcessResult> =>
  await runHostProcess(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "user.name=OmkarCraft",
      "-c",
      "user.email=craft@omkar.local",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    repoDir,
    stdinText
  );

const resolveSafeRegularFiles = (
  repoDir: string,
  relPaths: readonly string[]
): readonly string[] | null => {
  const files: string[] = [];

  for (const rel of relPaths) {
    if (!isSafeRepoRelPath(rel)) {
      return null;
    }

    const fullPath = nodePath.join(repoDir, rel);
    const entry = lstatSync(fullPath, { throwIfNoEntry: false });

    if (entry === undefined) {
      continue;
    }

    try {
      assertNoSymlinkBoundary(fullPath, repoDir);
    } catch {
      return null;
    }

    if (!entry.isFile()) {
      return null;
    }

    files.push(rel);
  }

  return files;
};

const hasSymlinkInWorkingTree = async (repoDir: string): Promise<boolean> => {
  const lsFiles = await runSnapshotGit(repoDir, ["ls-files", "-s"]);

  for (const line of lsFiles.stdout.split("\n")) {
    if (line.startsWith("120000 ")) {
      return true;
    }
  }

  return false;
};

const commitSnapshot = async (
  repoDir: string,
  message: string
): Promise<string | null> => {
  const addRun = await runSnapshotGit(repoDir, ["add", "-A"]);

  if (addRun.exitCode !== 0) {
    return null;
  }

  const commitRun = await runSnapshotGit(repoDir, [
    "commit",
    "--allow-empty",
    "-m",
    message,
  ]);

  if (commitRun.exitCode !== 0) {
    return null;
  }

  const revRun = await runSnapshotGit(repoDir, ["rev-parse", "HEAD"]);

  return revRun.exitCode === 0 ? revRun.stdout.trim() : null;
};

const checkoutSnapshot = async (
  repoDir: string,
  sha: string
): Promise<boolean> => {
  const checkoutRun = await runSnapshotGit(repoDir, [
    "checkout",
    "--force",
    "--detach",
    sha,
  ]);

  if (checkoutRun.exitCode !== 0) {
    return false;
  }

  const cleanRun = await runSnapshotGit(repoDir, ["clean", "-fd"]);

  return cleanRun.exitCode === 0;
};

const computeNormalizedBaselineDiff = async (
  ctx: LanguageAnalysisContext,
  language: "python" | "typescript",
  formatBaselineFiles: (files: readonly string[]) => Promise<number>
): Promise<NormalizedBaselineDiff | null> => {
  const postNormSha = await commitSnapshot(ctx.repoDir, "post-normalized");

  if (
    postNormSha === null ||
    !(await checkoutSnapshot(ctx.repoDir, ctx.preTrialSha))
  ) {
    return null;
  }

  const baselineFiles = resolveSafeRegularFiles(
    ctx.repoDir,
    ctx.stats.changedFiles
  );

  if (baselineFiles === null) {
    return null;
  }

  const baselineFormatChurnLines = await formatBaselineFiles(baselineFiles);
  const preNormSha = await commitSnapshot(ctx.repoDir, "pre-normalized");

  if (preNormSha === null) {
    return null;
  }

  const normalizedDiffRun = await runSnapshotGit(ctx.repoDir, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    preNormSha,
    postNormSha,
    "--",
    ...ctx.stats.changedFiles,
  ]);

  const normalizedDiff = normalizedDiffRun.stdout;

  const normalizedAddedProdLines = ctx.parsers.parseDiffStats(
    normalizedDiff,
    language
  ).addedProdLines;

  return {
    baselineFormatChurnLines,
    normalizedDiff,
    normalizedAddedProdLines,
  };
};

const formatAndMeasurePython = async (
  ruff: string,
  ruffConfigPath: string,
  repoDir: string,
  files: readonly string[]
): Promise<number> => {
  if (files.length === 0) {
    return 0;
  }

  const diffRun = await runHostProcess(
    [
      ruff,
      "format",
      "--config",
      ruffConfigPath,
      "--diff",
      "--no-cache",
      "--",
      ...files,
    ],
    repoDir
  );

  const churnLines = countDiffChurnLines(diffRun.stdout);

  await runHostProcess(
    [ruff, "format", "--config", ruffConfigPath, "--no-cache", "--", ...files],
    repoDir
  );

  return churnLines;
};

const formatAndMeasureTypeScript = async (
  oxfmtConfigPath: string,
  spacingFixConfigPath: string,
  repoDir: string,
  files: readonly string[]
): Promise<number> => {
  if (files.length === 0) {
    return 0;
  }

  await runHostProcess(
    [
      oxfmtBin,
      "-c",
      oxfmtConfigPath,
      "--disable-nested-config",
      "--write",
      "--",
      ...files,
    ],
    repoDir
  );
  await runHostProcess(
    [
      oxlintBin,
      "-c",
      spacingFixConfigPath,
      "--disable-nested-config",
      "--fix",
      "--",
      ...files,
    ],
    repoDir
  );

  const churnDiffRun = await runSnapshotGit(repoDir, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--",
    ...files,
  ]);

  return countDiffChurnLines(churnDiffRun.stdout);
};

const analyzePythonSnapshot = async (
  ctx: LanguageAnalysisContext
): Promise<Omit<CodeCraftMetrics, "changedFiles" | "prodFiles"> | null> => {
  const ruff = requireGlobalRuff();
  const ruffConfigPath = nodePath.join(ctx.configDir, "ruff.toml");
  await writeFile(ruffConfigPath, RUFF_CONFIG_TOML);

  // Step 1-2: Measure raw mechanical formatting churn, then normalize post-trial files.
  const postFormatChurnLines = await formatAndMeasurePython(
    ruff,
    ruffConfigPath,
    ctx.repoDir,
    ctx.existingFiles
  );

  let structuralViolations: readonly CraftDiagnostic[] = [];

  if (ctx.existingProdFiles.length > 0) {
    // Step 3: Measure structural complexity & performance on normalized production files.
    const checkRun = await runHostProcess(
      [
        ruff,
        "check",
        "--config",
        ruffConfigPath,
        "--no-cache",
        "--preview",
        "--output-format",
        "json",
        `--select=${PYTHON_STRUCTURAL_RULES}`,
        "--",
        ...ctx.existingProdFiles,
      ],
      ctx.repoDir
    );

    structuralViolations = ctx.parsers.parseRuffDiagnostics(
      checkRun.stdout,
      ctx.repoDir
    );
  }

  const baselineDiff = await computeNormalizedBaselineDiff(
    ctx,
    "python",
    async (baselineFiles) =>
      await formatAndMeasurePython(
        ruff,
        ruffConfigPath,
        ctx.repoDir,
        baselineFiles
      )
  );

  if (baselineDiff === null) {
    return null;
  }

  let complexityViolations = 0;
  let nestingViolations = 0;
  let perfAndSlopViolations = 0;

  for (const diag of structuralViolations) {
    if (diag.rule === "PLR1702") {
      nestingViolations += 1;
    } else if (diag.rule.startsWith("PERF")) {
      perfAndSlopViolations += 1;
    } else {
      complexityViolations += 1;
    }
  }

  const rawFormatChurnLines = Math.max(
    0,
    postFormatChurnLines - baselineDiff.baselineFormatChurnLines
  );

  const rawFormatChurnRatio =
    ctx.stats.addedLines > 0 ? rawFormatChurnLines / ctx.stats.addedLines : 0;

  return {
    language: "python",
    addedLines: ctx.stats.addedLines,
    addedProdLines: ctx.stats.addedProdLines,
    normalizedAddedProdLines: baselineDiff.normalizedAddedProdLines,
    rawFormatChurnLines,
    rawFormatChurnRatio,
    rawSpacingViolations: 0,
    rawCurlyViolations: 0,
    rawHygienePer100Loc: rawFormatChurnRatio * 100,
    normalizedDiff: baselineDiff.normalizedDiff,
    structuralViolationCount: structuralViolations.length,
    complexityViolations,
    nestingViolations,
    perfAndSlopViolations,
    structuralViolations,
  };
};

const isTouchedDiagnostic = (
  diag: CraftDiagnostic,
  touchedLinesByFile: ReadonlyMap<string, ReadonlySet<number>>
): boolean => {
  if (diag.line === null) {
    return true;
  }

  const touched = touchedLinesByFile.get(diag.file);

  return touched === undefined ? false : touched.has(diag.line);
};

const analyzeTypeScriptSnapshot = async (
  ctx: LanguageAnalysisContext
): Promise<Omit<CodeCraftMetrics, "changedFiles" | "prodFiles"> | null> => {
  const hygieneConfigPath = nodePath.join(ctx.configDir, "oxlint-hygiene.json");

  const spacingFixConfigPath = nodePath.join(
    ctx.configDir,
    "oxlint-spacing.json"
  );

  const structuralConfigPath = nodePath.join(
    ctx.configDir,
    "oxlint-structural.json"
  );

  const oxfmtConfigPath = nodePath.join(ctx.configDir, "oxfmt.json");

  await Promise.all([
    writeFile(
      oxfmtConfigPath,
      JSON.stringify({ ...ultraciteOxfmt, proseWrap: "preserve" })
    ),
    writeFile(
      hygieneConfigPath,
      JSON.stringify({
        jsPlugins: antiSlop.jsPlugins,
        categories: DISABLED_CATEGORIES,
        rules: {
          "anti-slop/require-readable-spacing": "error",
          "eslint/curly": "error",
        },
      })
    ),
    writeFile(
      spacingFixConfigPath,
      JSON.stringify({
        jsPlugins: antiSlop.jsPlugins,
        categories: DISABLED_CATEGORIES,
        rules: {
          "anti-slop/require-readable-spacing": "error",
        },
      })
    ),
    writeFile(
      structuralConfigPath,
      JSON.stringify({
        jsPlugins: antiSlop.jsPlugins,
        categories: DISABLED_CATEGORIES,
        rules: {
          "eslint/complexity": ["error", { max: 15 }],
          "eslint/max-depth": ["error", { max: 4 }],
          "oxc/no-accumulating-spread": "error",
          "anti-slop/no-array-filter-map": "error",
          "anti-slop/no-reduce-accumulator-copy": "error",
        },
      })
    ),
  ]);

  let rawSpacingViolations = 0;
  let rawCurlyViolations = 0;

  if (ctx.existingProdFiles.length > 0) {
    // Step 1: Measure raw mechanical hygiene on lines touched by the trial diff.
    const hygieneRun = await runHostProcess(
      [
        oxlintBin,
        "-c",
        hygieneConfigPath,
        "--disable-nested-config",
        "--format",
        "json",
        "--",
        ...ctx.existingProdFiles,
      ],
      ctx.repoDir
    );

    for (const diag of ctx.parsers.parseOxlintDiagnostics(
      hygieneRun.stdout,
      ctx.repoDir
    )) {
      if (!isTouchedDiagnostic(diag, ctx.stats.touchedLinesByFile)) {
        continue;
      }

      if (diag.rule === "anti-slop(require-readable-spacing)") {
        rawSpacingViolations += 1;
      } else if (diag.rule === "eslint(curly)") {
        rawCurlyViolations += 1;
      }
    }
  }

  // Step 2: Normalize formatting in the isolated post-trial snapshot and measure churn.
  const postFormatChurnLines = await formatAndMeasureTypeScript(
    oxfmtConfigPath,
    spacingFixConfigPath,
    ctx.repoDir,
    ctx.existingFiles
  );

  let structuralViolations: readonly CraftDiagnostic[] = [];

  if (ctx.existingProdFiles.length > 0) {
    // Step 3: Measure structural complexity & anti-slop patterns on normalized production files.
    const structuralRun = await runHostProcess(
      [
        oxlintBin,
        "-c",
        structuralConfigPath,
        "--disable-nested-config",
        "--format",
        "json",
        "--",
        ...ctx.existingProdFiles,
      ],
      ctx.repoDir
    );

    structuralViolations = ctx.parsers.parseOxlintDiagnostics(
      structuralRun.stdout,
      ctx.repoDir
    );
  }

  const baselineDiff = await computeNormalizedBaselineDiff(
    ctx,
    "typescript",
    async (baselineFiles) =>
      await formatAndMeasureTypeScript(
        oxfmtConfigPath,
        spacingFixConfigPath,
        ctx.repoDir,
        baselineFiles
      )
  );

  if (baselineDiff === null) {
    return null;
  }

  let complexityViolations = 0;
  let nestingViolations = 0;
  let perfAndSlopViolations = 0;

  for (const diag of structuralViolations) {
    if (diag.rule === "eslint(complexity)") {
      complexityViolations += 1;
    } else if (diag.rule === "eslint(max-depth)") {
      nestingViolations += 1;
    } else {
      perfAndSlopViolations += 1;
    }
  }

  const rawFormatChurnLines = Math.max(
    0,
    postFormatChurnLines - baselineDiff.baselineFormatChurnLines
  );

  const rawFormatChurnRatio =
    ctx.stats.addedLines > 0 ? rawFormatChurnLines / ctx.stats.addedLines : 0;

  const rawHygienePer100Loc =
    ctx.stats.addedProdLines > 0
      ? ((rawSpacingViolations + rawCurlyViolations) * 100) /
        ctx.stats.addedProdLines
      : 0;

  return {
    language: "typescript",
    addedLines: ctx.stats.addedLines,
    addedProdLines: ctx.stats.addedProdLines,
    normalizedAddedProdLines: baselineDiff.normalizedAddedProdLines,
    rawFormatChurnLines,
    rawFormatChurnRatio,
    rawSpacingViolations,
    rawCurlyViolations,
    rawHygienePer100Loc,
    normalizedDiff: baselineDiff.normalizedDiff,
    structuralViolationCount: structuralViolations.length,
    complexityViolations,
    nestingViolations,
    perfAndSlopViolations,
    structuralViolations,
  };
};

export const analyzeCraftSnapshot = async (
  input: CraftSnapshotInput
): Promise<CodeCraftMetrics | null> => {
  mkdirSync("/tmp/opencode", { recursive: true });
  const tempRoot = await mkdtemp("/tmp/opencode/craft-");

  try {
    const repoDir = nodePath.join(tempRoot, "repo");
    const configDir = nodePath.join(tempRoot, "config");
    mkdirSync(configDir, { recursive: true });

    const setup = await input.task.setupRepo(repoDir);

    // Record the exact pre-trial working tree (including pre-seeded unstaged edits like NOTES.md).
    const preTrialSha = await commitSnapshot(repoDir, "pre-trial-snapshot");

    if (
      preTrialSha === null ||
      !(await checkoutSnapshot(repoDir, setup.baselineHead))
    ) {
      return null;
    }

    // Apply Committed, Staged, and Unstaged sections sequentially onto baselineHead.
    for (const section of input.sections) {
      // oxlint-disable-next-line no-await-in-loop -- Patch sections must apply sequentially in order.
      const applyRun = await runSnapshotGit(
        repoDir,
        ["apply", "--whitespace=nowarn", "-"],
        section
      );

      if (applyRun.exitCode !== 0) {
        return null;
      }
    }

    const postRawSha = await commitSnapshot(repoDir, "post-trial-raw");

    if (postRawSha === null || (await hasSymlinkInWorkingTree(repoDir))) {
      return null;
    }

    // Diff pre-trial working tree against post-trial raw tree so pre-seeded edits cancel out.
    const netRawDiffRun = await runSnapshotGit(repoDir, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      preTrialSha,
      postRawSha,
      "--",
    ]);

    const stats = input.parsers.parseDiffStats(
      netRawDiffRun.stdout,
      input.language
    );

    if (stats.changedFiles.length === 0) {
      return null;
    }

    const existingFiles = resolveSafeRegularFiles(repoDir, stats.changedFiles);
    const existingProdFiles = resolveSafeRegularFiles(repoDir, stats.prodFiles);

    if (existingFiles === null || existingProdFiles === null) {
      return null;
    }

    const ctx: LanguageAnalysisContext = {
      repoDir,
      configDir,
      preTrialSha,
      stats,
      existingFiles,
      existingProdFiles,
      parsers: input.parsers,
    };

    const result =
      input.language === "python"
        ? await analyzePythonSnapshot(ctx)
        : await analyzeTypeScriptSnapshot(ctx);

    if (result === null) {
      return null;
    }

    return {
      ...result,
      changedFiles: stats.changedFiles,
      prodFiles: stats.prodFiles,
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
};
