import { Effect } from "effect";

import { median } from "../driver/telemetry.ts";
import { analyzeCodeCraft } from "../graders/craft.ts";
import type { CodeCraftMetrics } from "../graders/craft.ts";
import type { TrialResult } from "../runner/types.ts";
import { TASKS_BY_ID } from "../tasks/index.ts";
import { detailsBlock, tableHeader, tableRow } from "./markdown.ts";
import { displayModelLabel, formatNumber } from "./scoring.ts";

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

export const analyzeTrialCodeCraft = async (
  trial: TrialResult
): Promise<CodeCraftMetrics | null> => {
  if (
    (trial.role !== "coder" && trial.role !== "pair") ||
    trial.status === "infra_error" ||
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

  return await analyzeCodeCraft({
    setupRepo: task.setupRepo,
    language: task.language,
    gitDiff: trial.git_diff,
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
  const models: ModelCraftSummary[] = [];

  for (const [model, modelTrials] of Map.groupBy(trials, (r) => r.model)) {
    models.push(summarizeModelCraft(model, modelTrials));
  }

  const totalStructural = (row: ModelCraftSummary): number =>
    row.complexityViolations +
    row.nestingViolations +
    row.perfAndSlopViolations;

  models.sort(
    (left, right) =>
      totalStructural(left) - totalStructural(right) ||
      left.model.localeCompare(right.model)
  );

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

  const eligible = passingOnly
    ? results.filter((trial) => trial.passed)
    : results;

  const analyzed = await Effect.runPromise(
    Effect.forEach(
      eligible,
      (trial) =>
        Effect.promise(async () => ({
          trial,
          metrics: await analyzeTrialCodeCraft(trial),
        })),
      { concurrency: 4 }
    )
  );

  const rawReports = analyzed.flatMap(({ trial, metrics }) =>
    metrics === null ? [] : [{ trial, metrics }]
  );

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

export const renderCraftMarkdown = (report: BatchCraftReport): string => {
  const passingCount = report.trials.filter((trial) => trial.passed).length;

  const summaryLine =
    passingCount === report.trials.length
      ? `Evaluated **${report.trials.length}** passing coder/pair diffs with host-side Ruff, Oxfmt, and Oxlint anti-slop checks (never mounted into trial sandboxes).`
      : `Evaluated **${report.trials.length}** coder/pair diffs (**${passingCount}** passing) with host-side Ruff, Oxfmt, and Oxlint anti-slop checks (never mounted into trial sandboxes).`;

  const lines = [
    "# Host-Side Code Craft Summary",
    "",
    summaryLine,
    "",
    "Back to [`summary.md`](summary.md) or [`report.html`](report.html).",
    "",
    ...tableHeader(
      ["Model", "Trials", "Norm +LOC", "Hygiene", "Structural", "Diff Ratio"],
      "lrrrrr"
    ),
  ];

  const detailedLines = [
    ...tableHeader(
      [
        "Model",
        "Trials",
        "Norm +LOC",
        "Py Churn",
        "TS Spacing",
        "TS Curly",
        "Curly / 100 LOC",
        "Complexity",
        "Nesting",
        "Perf / Slop",
        "Med Log Ratio",
      ],
      "lrrrrrrrrrr"
    ),
  ];

  for (const row of report.models) {
    const hygiene =
      row.pythonFormatChurnLines +
      row.tsSpacingViolations +
      row.tsCurlyViolations;

    const structural =
      row.complexityViolations +
      row.nestingViolations +
      row.perfAndSlopViolations;

    const diffRatio =
      row.medianLogDiffExpansion === null
        ? "—"
        : `${Math.exp(row.medianLogDiffExpansion).toFixed(2)}×`;

    lines.push(
      tableRow([
        displayModelLabel(row.model),
        String(row.trials),
        String(row.totalAddedProdLines),
        String(hygiene),
        String(structural),
        diffRatio,
      ])
    );

    detailedLines.push(
      tableRow([
        `\`${row.model}\``,
        String(row.trials),
        String(row.totalAddedProdLines),
        String(row.pythonFormatChurnLines),
        String(row.tsSpacingViolations),
        String(row.tsCurlyViolations),
        formatNumber(row.tsCurlyPer100Loc, 1),
        String(row.complexityViolations),
        String(row.nestingViolations),
        String(row.perfAndSlopViolations),
        formatNumber(row.medianLogDiffExpansion, 2),
      ])
    );
  }

  lines.push(
    "",
    ...detailsBlock("Detailed craft metrics (11 columns)", detailedLines)
  );

  return `${lines.join("\n").trimEnd()}\n`;
};
