import nodePath from "node:path";

import { median } from "../driver/telemetry.ts";
import type { TrialResult } from "../runner/types.ts";
import type { EvalTask } from "../tasks/base.ts";
import { TASKS_BY_ID } from "../tasks/index.ts";
import type { JsonArray, JsonObject } from "../util/json.ts";
import {
  isFiniteNumber,
  isJsonArray,
  isJsonObject,
  isString,
  parseJsonText,
} from "../util/json.ts";
import { analyzeCraftSnapshot } from "./craft-normalize.ts";
import type {
  CodeCraftMetrics,
  CraftDiagnostic,
  DiffStats,
} from "./craft-normalize.ts";

interface TrialCraftReport {
  readonly taskId: string;
  readonly role: "coder" | "pair";
  readonly model: string;
  readonly reviewerModel: string | null;
  readonly passed: boolean;
  readonly metrics: CodeCraftMetrics;
  readonly taskMedianProdLines: number | null;
  readonly logDiffExpansionRatio: number | null;
}

interface ModelCraftSummary {
  readonly model: string;
  readonly trials: number;
  readonly totalAddedProdLines: number;
  readonly pythonFormatChurnLines: number;
  readonly tsFormatChurnLines: number;
  readonly tsSpacingViolations: number;
  readonly tsCurlyViolations: number;
  readonly tsCurlyPer100Loc: number | null;
  readonly complexityViolations: number;
  readonly nestingViolations: number;
  readonly perfAndSlopViolations: number;
  readonly medianLogDiffExpansion: number | null;
}

export interface BatchCraftReport {
  readonly trials: readonly TrialCraftReport[];
  readonly models: readonly ModelCraftSummary[];
}

const DIFF_FILE_HEADER = /^diff --git a\/.+ b\/(?<file>.+)$/u;
const DIFF_HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(?<start>\d+)(?:,\d+)? @@/u;
const SECTION_HEADER = /^## (?:Committed|Staged|Unstaged|Untracked)$/u;

const isTestFile = (relPath: string): boolean =>
  /(?:^|\/)tests?\//u.test(relPath) ||
  /(?:^|\/)test_[^/]+\.py$/u.test(relPath) ||
  /\.test\.[cm]?[jt]sx?$/u.test(relPath);

const isLanguageFile = (
  relPath: string,
  language: "python" | "typescript"
): boolean =>
  language === "python"
    ? relPath.endsWith(".py")
    : /\.[cm]?tsx?$/u.test(relPath);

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
    if (line.startsWith("Untracked: ")) {
      flush();
      continue;
    }

    if (SECTION_HEADER.test(line)) {
      flush();
      continue;
    }

    current.push(line);
  }

  flush();

  return sections;
};

const recordTouchedLine = (
  touchedLinesByFile: Map<string, Set<number>>,
  file: string,
  line: number
): void => {
  const touched = touchedLinesByFile.get(file) ?? new Set();
  touched.add(line);
  touchedLinesByFile.set(file, touched);
};

const matchDiffFile = (
  line: string,
  language: "python" | "typescript"
): { readonly file: string; readonly isProd: boolean } | null => {
  const nextFile = DIFF_FILE_HEADER.exec(line)?.groups?.file;

  if (nextFile === undefined || !isLanguageFile(nextFile, language)) {
    return null;
  }

  return { file: nextFile, isProd: !isTestFile(nextFile) };
};

const parseDiffStats = (
  diffText: string,
  language: "python" | "typescript"
): DiffStats => {
  const changed = new Set<string>();
  const prod = new Set<string>();
  const touchedLinesByFile = new Map<string, Set<number>>();
  let currentFile: string | null = null;
  let currentIsProd = false;
  let currentLine = 0;
  let addedLines = 0;
  let addedProdLines = 0;

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const matched = matchDiffFile(line, language);
      currentFile = matched?.file ?? null;
      currentIsProd = matched?.isProd ?? false;
      currentLine = 0;

      if (matched !== null) {
        changed.add(matched.file);

        if (matched.isProd) {
          prod.add(matched.file);
        }
      }

      continue;
    }

    if (currentFile === null) {
      continue;
    }

    const start = DIFF_HUNK_HEADER.exec(line)?.groups?.start;

    if (start !== undefined) {
      currentLine = Number(start);
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      addedLines += 1;
      addedProdLines += currentIsProd ? 1 : 0;

      if (currentLine > 0) {
        recordTouchedLine(touchedLinesByFile, currentFile, currentLine);
        currentLine += 1;
      }
    } else if (
      currentLine > 0 &&
      !line.startsWith("-") &&
      !line.startsWith("\\")
    ) {
      currentLine += 1;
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

const decodeDiagnostics = (
  items: JsonArray,
  repoDir: string,
  readLine: (item: JsonObject) => number | null
): readonly CraftDiagnostic[] => {
  const diagnostics: CraftDiagnostic[] = [];

  for (const item of items) {
    if (!isJsonObject(item) || !isString(item.code) || item.code.length === 0) {
      continue;
    }

    const rule = item.code;
    const rawFile = isString(item.filename) ? item.filename : "";

    const file = rawFile
      ? nodePath.relative(repoDir, nodePath.resolve(repoDir, rawFile))
      : "";

    const message = isString(item.message) ? item.message : "";
    const line = readLine(item);

    diagnostics.push({ rule, file, line, message });
  }

  return diagnostics;
};

const readOxlintLine = (item: JsonObject): number | null => {
  if (!isJsonArray(item.labels)) {
    return null;
  }

  const [firstLabel] = item.labels;

  if (!isJsonObject(firstLabel) || !isJsonObject(firstLabel.span)) {
    return null;
  }

  return isFiniteNumber(firstLabel.span.line) ? firstLabel.span.line : null;
};

const readRuffLine = (item: JsonObject): number | null =>
  isJsonObject(item.location) && isFiniteNumber(item.location.row)
    ? item.location.row
    : null;

const parseOxlintDiagnostics = (
  stdout: string,
  repoDir: string
): readonly CraftDiagnostic[] => {
  if (!stdout.trim()) {
    return [];
  }

  const parsed = parseJsonText(stdout);

  if (!isJsonObject(parsed) || !Array.isArray(parsed.diagnostics)) {
    return [];
  }

  return decodeDiagnostics(parsed.diagnostics, repoDir, readOxlintLine);
};

const parseRuffDiagnostics = (
  stdout: string,
  repoDir: string
): readonly CraftDiagnostic[] => {
  if (!stdout.trim()) {
    return [];
  }

  const parsed = parseJsonText(stdout);

  if (!Array.isArray(parsed)) {
    return [];
  }

  return decodeDiagnostics(parsed, repoDir, readRuffLine);
};

const resolveCraftLanguage = (
  taskLanguage: EvalTask["language"],
  diffText: string
): "python" | "typescript" | null => {
  if (taskLanguage === "python" || taskLanguage === "typescript") {
    return taskLanguage;
  }

  for (const line of diffText.split("\n")) {
    const match = DIFF_FILE_HEADER.exec(line);
    const file = match?.groups?.file;

    if (file === undefined) {
      continue;
    }

    if (file.endsWith(".py")) {
      return "python";
    }

    if (/\.[cm]?tsx?$/u.test(file)) {
      return "typescript";
    }
  }

  return null;
};

export const analyzeTrialCodeCraft = async (
  trial: TrialResult
): Promise<CodeCraftMetrics | null> => {
  if (
    (trial.role !== "coder" && trial.role !== "pair") ||
    trial.partial ||
    trial.checks.dry_run_fixture_ready === true ||
    trial.git_diff.trim().length === 0
  ) {
    return null;
  }

  const task = TASKS_BY_ID.get(trial.task_id);

  if (task === undefined) {
    return null;
  }

  const sections = splitGitDiffSections(trial.git_diff);

  if (sections.length === 0) {
    return null;
  }

  const language = resolveCraftLanguage(task.language, trial.git_diff);

  if (language === null) {
    return null;
  }

  return await analyzeCraftSnapshot({
    task,
    sections,
    language,
    parsers: {
      parseDiffStats,
      parseOxlintDiagnostics,
      parseRuffDiagnostics,
    },
  });
};

const summarizeModelCraft = (
  model: string,
  modelTrials: readonly TrialCraftReport[]
): ModelCraftSummary => {
  let totalAddedProdLines = 0;
  let totalTsProdLines = 0;
  let pythonFormatChurnLines = 0;
  let tsFormatChurnLines = 0;
  let tsSpacingViolations = 0;
  let tsCurlyViolations = 0;
  let complexityViolations = 0;
  let nestingViolations = 0;
  let perfAndSlopViolations = 0;
  const logRatios: number[] = [];

  for (const item of modelTrials) {
    totalAddedProdLines += item.metrics.normalizedAddedProdLines;
    complexityViolations += item.metrics.complexityViolations;
    nestingViolations += item.metrics.nestingViolations;
    perfAndSlopViolations += item.metrics.perfAndSlopViolations;

    if (item.metrics.language === "python") {
      pythonFormatChurnLines += item.metrics.rawFormatChurnLines;
    } else {
      totalTsProdLines += item.metrics.addedProdLines;
      tsFormatChurnLines += item.metrics.rawFormatChurnLines;
      tsSpacingViolations += item.metrics.rawSpacingViolations;
      tsCurlyViolations += item.metrics.rawCurlyViolations;
    }

    if (item.logDiffExpansionRatio !== null) {
      logRatios.push(item.logDiffExpansionRatio);
    }
  }

  return {
    model,
    trials: modelTrials.length,
    totalAddedProdLines,
    pythonFormatChurnLines,
    tsFormatChurnLines,
    tsSpacingViolations,
    tsCurlyViolations,
    tsCurlyPer100Loc:
      totalTsProdLines > 0
        ? (tsCurlyViolations * 100) / totalTsProdLines
        : null,
    complexityViolations,
    nestingViolations,
    perfAndSlopViolations,
    medianLogDiffExpansion: median(logRatios),
  };
};

const aggregateModelCraftSummaries = (
  trials: readonly TrialCraftReport[]
): readonly ModelCraftSummary[] => {
  const byModel = Map.groupBy(trials, (report) => report.model);
  const models: ModelCraftSummary[] = [];

  for (const [model, modelTrials] of byModel) {
    models.push(summarizeModelCraft(model, modelTrials));
  }

  models.sort((left, right) => {
    const leftTotal =
      left.complexityViolations +
      left.nestingViolations +
      left.perfAndSlopViolations;

    const rightTotal =
      right.complexityViolations +
      right.nestingViolations +
      right.perfAndSlopViolations;

    if (leftTotal !== rightTotal) {
      return leftTotal - rightTotal;
    }

    return left.model.localeCompare(right.model);
  });

  return models;
};

const computeMedianProdByTask = (
  rawReports: readonly {
    readonly trial: TrialResult;
    readonly metrics: CodeCraftMetrics;
  }[]
): ReadonlyMap<string, number> => {
  const prodLinesByTask = new Map<string, number[]>();

  for (const { trial, metrics } of rawReports) {
    if (trial.passed && metrics.normalizedAddedProdLines > 0) {
      const bucket = prodLinesByTask.get(trial.task_id) ?? [];
      bucket.push(metrics.normalizedAddedProdLines);
      prodLinesByTask.set(trial.task_id, bucket);
    }
  }

  const medianProdByTask = new Map<string, number>();

  for (const [taskId, values] of prodLinesByTask) {
    const med = median(values);

    if (med !== null && med > 0) {
      medianProdByTask.set(taskId, med);
    }
  }

  return medianProdByTask;
};

export const analyzeTrialsCodeCraft = async (
  results: readonly TrialResult[],
  options?: { readonly passingOnly?: boolean }
): Promise<BatchCraftReport> => {
  const passingOnly = options?.passingOnly ?? true;

  const rawReports: {
    readonly trial: TrialResult;
    readonly metrics: CodeCraftMetrics;
  }[] = [];

  for (const trial of results) {
    if (passingOnly && !trial.passed) {
      continue;
    }

    // oxlint-disable-next-line no-await-in-loop -- Analyze trial snapshots sequentially to keep host subprocess concurrency bounded.
    const metrics = await analyzeTrialCodeCraft(trial);

    if (metrics !== null) {
      rawReports.push({ trial, metrics });
    }
  }

  // Compute task-median normalized production lines from passing trials only.
  const medianProdByTask = computeMedianProdByTask(rawReports);

  const trials: TrialCraftReport[] = [];

  for (const { trial, metrics } of rawReports) {
    if (trial.role !== "coder" && trial.role !== "pair") {
      continue;
    }

    const taskMedianProdLines = medianProdByTask.get(trial.task_id) ?? null;

    const logDiffExpansionRatio =
      taskMedianProdLines !== null &&
      taskMedianProdLines > 0 &&
      metrics.normalizedAddedProdLines > 0
        ? Math.log(metrics.normalizedAddedProdLines / taskMedianProdLines)
        : null;

    trials.push({
      taskId: trial.task_id,
      role: trial.role,
      model: trial.model,
      reviewerModel: trial.reviewer_model,
      passed: trial.passed,
      metrics,
      taskMedianProdLines,
      logDiffExpansionRatio,
    });
  }

  return { trials, models: aggregateModelCraftSummaries(trials) };
};
