import { lstatSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { Schema } from "effect";
import ultraciteOxfmt from "ultracite/oxfmt";
import antiSlop from "ultracite/oxlint/anti-slop";

import { requireGlobalRuff } from "../sandbox/tools.ts";
import { isTestFile, parseUnifiedDiff } from "../util/diff.ts";
import {
  assertNoSymlinkBoundary,
  HARNESS_ROOT,
  withTempDir,
} from "../util/fs.ts";
import {
  BASE_GIT_ARGS,
  BASE_GIT_ENV,
  runBufferedProcess,
} from "../util/process.ts";
import type { BufferedProcessResult } from "../util/process.ts";

interface CraftDiagnostic {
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

export interface CraftDiffInput {
  readonly setupRepo: (
    repoDir: string
  ) => Promise<{ readonly baselineHead: string }>;
  readonly language: string;
  readonly gitDiff: string;
}

interface DiffStats {
  readonly changedFiles: readonly string[];
  readonly prodFiles: readonly string[];
  readonly addedLines: number;
  readonly addedProdLines: number;
  readonly touchedLinesByFile: ReadonlyMap<string, ReadonlySet<number>>;
}

interface LanguageAnalysisContext {
  readonly repoDir: string;
  readonly configDir: string;
  readonly preTrialSha: string;
  readonly stats: DiffStats;
  readonly existingFiles: readonly string[];
  readonly existingProdFiles: readonly string[];
}

interface NormalizedBaselineDiff {
  readonly baselineFormatChurnLines: number;
  readonly normalizedDiff: string;
  readonly normalizedAddedProdLines: number;
}

const oxlintBin = nodePath.join(HARNESS_ROOT, "node_modules/.bin/oxlint");
const oxfmtBin = nodePath.join(HARNESS_ROOT, "node_modules/.bin/oxfmt");

const SECTION_HEADER = /^## (?:Committed|Staged|Unstaged|Untracked)$/u;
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

const OxlintOutputSchema = Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        code: Schema.optionalKey(Schema.NullOr(Schema.String)),
        filename: Schema.optionalKey(Schema.NullOr(Schema.String)),
        message: Schema.optionalKey(Schema.NullOr(Schema.String)),
        labels: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              span: Schema.optionalKey(
                Schema.Struct({
                  line: Schema.optionalKey(Schema.Finite),
                })
              ),
            })
          )
        ),
      })
    ),
  })
);

const RuffOutputSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      code: Schema.optionalKey(Schema.NullOr(Schema.String)),
      filename: Schema.optionalKey(Schema.NullOr(Schema.String)),
      message: Schema.optionalKey(Schema.NullOr(Schema.String)),
      location: Schema.optionalKey(
        Schema.Struct({
          row: Schema.optionalKey(Schema.Finite),
        })
      ),
    })
  )
);

const decodeOxlintOutput = Schema.decodeUnknownSync(OxlintOutputSchema);
const decodeRuffOutput = Schema.decodeUnknownSync(RuffOutputSchema);

const isLanguageFile = (
  relPath: string,
  language: "python" | "typescript"
): boolean =>
  language === "python"
    ? relPath.endsWith(".py")
    : /\.[cm]?tsx?$/u.test(relPath);

const isSafeRepoRelPath = (relPath: string): boolean =>
  relPath.length > 0 &&
  !nodePath.isAbsolute(relPath) &&
  !relPath.startsWith("-") &&
  !relPath.startsWith("!") &&
  !relPath.split(/[\\/]/u).includes("..");

export const splitGitDiffSections = (rawDiff: string): readonly string[] => {
  const sections: string[] = [];
  let current: string[] = [];

  const flush = (): void => {
    const joined = current.join("\n").trim();

    if (joined.length > 0) {
      sections.push(`${joined}\n`);
    }

    current = [];
  };

  for (const line of rawDiff.split("\n")) {
    if (line.startsWith("Untracked: ") || SECTION_HEADER.test(line)) {
      flush();
      continue;
    }

    current.push(line);
  }

  flush();

  return sections;
};

const parseDiffStats = (
  diffText: string,
  language: "python" | "typescript"
): DiffStats => {
  const changed = new Set<string>();
  const prod = new Set<string>();
  const touchedLinesByFile = new Map<string, Set<number>>();
  let addedLines = 0;
  let addedProdLines = 0;

  for (const file of parseUnifiedDiff(diffText).files) {
    if (!isLanguageFile(file.path, language)) {
      continue;
    }

    const isProd = !isTestFile(file.path);
    changed.add(file.path);

    if (isProd) {
      prod.add(file.path);
    }

    addedLines += file.addedLines;
    addedProdLines += isProd ? file.addedLines : 0;

    let touched = touchedLinesByFile.get(file.path);

    for (const hunk of file.hunks) {
      for (const line of hunk.touchedNewLines) {
        if (touched === undefined) {
          touched = new Set();
          touchedLinesByFile.set(file.path, touched);
        }

        touched.add(line);
      }
    }
  }

  return {
    changedFiles: [...changed],
    prodFiles: [...prod],
    addedLines,
    addedProdLines,
    touchedLinesByFile,
  };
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

const formatDiagnostic = (
  item: {
    readonly code?: string | null;
    readonly filename?: string | null;
    readonly message?: string | null;
  },
  repoDir: string,
  line: number | null
): CraftDiagnostic | null => {
  if (item.code === undefined || item.code === null || item.code.length === 0) {
    return null;
  }

  const rawFile = item.filename ?? "";

  const file = rawFile
    ? nodePath.relative(repoDir, nodePath.resolve(repoDir, rawFile))
    : "";

  return {
    rule: item.code,
    file,
    line,
    message: item.message ?? "",
  };
};

const parseOxlintDiagnostics = (
  stdout: string,
  repoDir: string
): readonly CraftDiagnostic[] =>
  stdout.trim()
    ? decodeOxlintOutput(stdout).diagnostics.flatMap((item) => {
        const diag = formatDiagnostic(
          item,
          repoDir,
          item.labels?.[0]?.span?.line ?? null
        );

        return diag === null ? [] : [diag];
      })
    : [];

const parseRuffDiagnostics = (
  stdout: string,
  repoDir: string
): readonly CraftDiagnostic[] =>
  stdout.trim()
    ? decodeRuffOutput(stdout).flatMap((item) => {
        const diag = formatDiagnostic(
          item,
          repoDir,
          item.location?.row ?? null
        );

        return diag === null ? [] : [diag];
      })
    : [];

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
      ...BASE_GIT_ENV,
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
      ...BASE_GIT_ARGS,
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

  return lsFiles.stdout.split("\n").some((line) => line.startsWith("120000 "));
};

const runSnapshotGitOk = async (
  repoDir: string,
  args: readonly string[]
): Promise<boolean> => {
  const result = await runSnapshotGit(repoDir, args);

  return result.exitCode === 0;
};

const commitSnapshot = async (
  repoDir: string,
  message: string
): Promise<string | null> => {
  if (
    !(await runSnapshotGitOk(repoDir, ["add", "-A"])) ||
    !(await runSnapshotGitOk(repoDir, [
      "commit",
      "--allow-empty",
      "-m",
      message,
    ]))
  ) {
    return null;
  }

  const revRun = await runSnapshotGit(repoDir, ["rev-parse", "HEAD"]);

  return revRun.exitCode === 0 ? revRun.stdout.trim() : null;
};

const checkoutSnapshot = async (
  repoDir: string,
  sha: string
): Promise<boolean> =>
  (await runSnapshotGitOk(repoDir, ["checkout", "--force", "--detach", sha])) &&
  (await runSnapshotGitOk(repoDir, ["clean", "-fd"]));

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

  return {
    baselineFormatChurnLines,
    normalizedDiff,
    normalizedAddedProdLines: parseDiffStats(normalizedDiff, language)
      .addedProdLines,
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

  const base = [ruff, "format", "--config", ruffConfigPath, "--no-cache"];

  const diffRun = await runHostProcess(
    [...base, "--diff", "--", ...files],
    repoDir
  );

  await runHostProcess([...base, "--", ...files], repoDir);

  return countDiffChurnLines(diffRun.stdout);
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

const buildCraftMetrics = (params: {
  readonly language: "python" | "typescript";
  readonly ctx: LanguageAnalysisContext;
  readonly postFormatChurnLines: number;
  readonly baselineDiff: NormalizedBaselineDiff;
  readonly rawSpacingViolations: number;
  readonly rawCurlyViolations: number;
  readonly structuralViolations: readonly CraftDiagnostic[];
  readonly classifyRule: (rule: string) => "complexity" | "nesting" | "perf";
}): CodeCraftMetrics => {
  let complexityViolations = 0;
  let nestingViolations = 0;
  let perfAndSlopViolations = 0;

  for (const diag of params.structuralViolations) {
    const bucket = params.classifyRule(diag.rule);

    if (bucket === "complexity") {
      complexityViolations += 1;
    } else if (bucket === "nesting") {
      nestingViolations += 1;
    } else {
      perfAndSlopViolations += 1;
    }
  }

  const rawFormatChurnLines = Math.max(
    0,
    params.postFormatChurnLines - params.baselineDiff.baselineFormatChurnLines
  );

  const rawFormatChurnRatio =
    params.ctx.stats.addedLines > 0
      ? rawFormatChurnLines / params.ctx.stats.addedLines
      : 0;

  let rawHygienePer100Loc = 0;

  if (params.language === "python") {
    rawHygienePer100Loc = rawFormatChurnRatio * 100;
  } else if (params.ctx.stats.addedProdLines > 0) {
    rawHygienePer100Loc =
      ((params.rawSpacingViolations + params.rawCurlyViolations) * 100) /
      params.ctx.stats.addedProdLines;
  }

  return {
    language: params.language,
    changedFiles: params.ctx.stats.changedFiles,
    prodFiles: params.ctx.stats.prodFiles,
    addedLines: params.ctx.stats.addedLines,
    addedProdLines: params.ctx.stats.addedProdLines,
    normalizedAddedProdLines: params.baselineDiff.normalizedAddedProdLines,
    rawFormatChurnLines,
    rawFormatChurnRatio,
    rawSpacingViolations: params.rawSpacingViolations,
    rawCurlyViolations: params.rawCurlyViolations,
    rawHygienePer100Loc,
    normalizedDiff: params.baselineDiff.normalizedDiff,
    structuralViolationCount: params.structuralViolations.length,
    complexityViolations,
    nestingViolations,
    perfAndSlopViolations,
    structuralViolations: params.structuralViolations,
  };
};

const analyzePythonSnapshot = async (
  ctx: LanguageAnalysisContext
): Promise<CodeCraftMetrics | null> => {
  const ruff = requireGlobalRuff();
  const ruffConfigPath = nodePath.join(ctx.configDir, "ruff.toml");
  await writeFile(ruffConfigPath, RUFF_CONFIG_TOML);

  const postFormatChurnLines = await formatAndMeasurePython(
    ruff,
    ruffConfigPath,
    ctx.repoDir,
    ctx.existingFiles
  );

  let structuralViolations: readonly CraftDiagnostic[] = [];

  if (ctx.existingProdFiles.length > 0) {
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

    structuralViolations = parseRuffDiagnostics(checkRun.stdout, ctx.repoDir);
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

  return buildCraftMetrics({
    language: "python",
    ctx,
    postFormatChurnLines,
    baselineDiff,
    rawSpacingViolations: 0,
    rawCurlyViolations: 0,
    structuralViolations,
    classifyRule: (rule) => {
      if (rule === "PLR1702") {
        return "nesting";
      }

      return rule.startsWith("PERF") ? "perf" : "complexity";
    },
  });
};

const isTouchedDiagnostic = (
  diag: CraftDiagnostic,
  touchedLinesByFile: ReadonlyMap<string, ReadonlySet<number>>
): boolean =>
  diag.line === null ||
  (touchedLinesByFile.get(diag.file)?.has(diag.line) ?? false);

const writeOxlintConfig = async (
  configPath: string,
  rules: Readonly<
    Record<string, string | readonly [string, Readonly<Record<string, number>>]>
  >
): Promise<void> => {
  await writeFile(
    configPath,
    JSON.stringify({
      jsPlugins: antiSlop.jsPlugins,
      categories: DISABLED_CATEGORIES,
      rules,
    })
  );
};

const runOxlintJson = async (
  configPath: string,
  ctx: LanguageAnalysisContext
): Promise<readonly CraftDiagnostic[]> => {
  if (ctx.existingProdFiles.length === 0) {
    return [];
  }

  const run = await runHostProcess(
    [
      oxlintBin,
      "-c",
      configPath,
      "--disable-nested-config",
      "--format",
      "json",
      "--",
      ...ctx.existingProdFiles,
    ],
    ctx.repoDir
  );

  return parseOxlintDiagnostics(run.stdout, ctx.repoDir);
};

const analyzeTypeScriptSnapshot = async (
  ctx: LanguageAnalysisContext
): Promise<CodeCraftMetrics | null> => {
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
    writeOxlintConfig(hygieneConfigPath, {
      "anti-slop/require-readable-spacing": "error",
      "eslint/curly": "error",
    }),
    writeOxlintConfig(spacingFixConfigPath, {
      "anti-slop/require-readable-spacing": "error",
    }),
    writeOxlintConfig(structuralConfigPath, {
      "eslint/complexity": ["error", { max: 15 }],
      "eslint/max-depth": ["error", { max: 4 }],
      "oxc/no-accumulating-spread": "error",
      "anti-slop/no-array-filter-map": "error",
      "anti-slop/no-reduce-accumulator-copy": "error",
    }),
  ]);

  let rawSpacingViolations = 0;
  let rawCurlyViolations = 0;

  for (const diag of await runOxlintJson(hygieneConfigPath, ctx)) {
    if (!isTouchedDiagnostic(diag, ctx.stats.touchedLinesByFile)) {
      continue;
    }

    if (diag.rule === "anti-slop(require-readable-spacing)") {
      rawSpacingViolations += 1;
    } else if (diag.rule === "eslint(curly)") {
      rawCurlyViolations += 1;
    }
  }

  const postFormatChurnLines = await formatAndMeasureTypeScript(
    oxfmtConfigPath,
    spacingFixConfigPath,
    ctx.repoDir,
    ctx.existingFiles
  );

  const structuralViolations = await runOxlintJson(structuralConfigPath, ctx);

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

  return buildCraftMetrics({
    language: "typescript",
    ctx,
    postFormatChurnLines,
    baselineDiff,
    rawSpacingViolations,
    rawCurlyViolations,
    structuralViolations,
    classifyRule: (rule) => {
      if (rule === "eslint(complexity)") {
        return "complexity";
      }

      return rule === "eslint(max-depth)" ? "nesting" : "perf";
    },
  });
};

const resolveCraftLanguage = (
  taskLanguage: CraftDiffInput["language"],
  diffText: string
): "python" | "typescript" | null => {
  if (taskLanguage === "python" || taskLanguage === "typescript") {
    return taskLanguage;
  }

  for (const file of parseUnifiedDiff(diffText).files) {
    if (file.path.endsWith(".py")) {
      return "python";
    }

    if (/\.[cm]?tsx?$/u.test(file.path)) {
      return "typescript";
    }
  }

  return null;
};

export const analyzeCodeCraft = async (
  input: CraftDiffInput
): Promise<CodeCraftMetrics | null> => {
  if (input.gitDiff.trim().length === 0) {
    return null;
  }

  const sections = splitGitDiffSections(input.gitDiff);

  if (sections.length === 0) {
    return null;
  }

  const language = resolveCraftLanguage(input.language, input.gitDiff);

  if (language === null) {
    return null;
  }

  mkdirSync("/tmp/opencode", { recursive: true });

  return await withTempDir("/tmp/opencode/craft-", async (tempRoot) => {
    const repoDir = nodePath.join(tempRoot, "repo");
    const configDir = nodePath.join(tempRoot, "config");
    mkdirSync(configDir, { recursive: true });

    const setup = await input.setupRepo(repoDir);

    // Record the exact pre-trial working tree (including pre-seeded unstaged edits like NOTES.md).
    const preTrialSha = await commitSnapshot(repoDir, "pre-trial-snapshot");

    if (
      preTrialSha === null ||
      !(await checkoutSnapshot(repoDir, setup.baselineHead))
    ) {
      return null;
    }

    // Apply Committed, Staged, and Unstaged sections sequentially onto baselineHead.
    for (const section of sections) {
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

    const stats = parseDiffStats(netRawDiffRun.stdout, language);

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
    };

    return language === "python"
      ? await analyzePythonSnapshot(ctx)
      : await analyzeTypeScriptSnapshot(ctx);
  });
};
