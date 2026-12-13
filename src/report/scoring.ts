import { median } from "../driver/telemetry.ts";
import type { TaskRole } from "../graders/types.ts";
import type { TrialResult } from "../runner/types.ts";
import { parseUnifiedDiff } from "../util/diff.ts";

export type FailureTier =
  | "clean_pass"
  | "self_healed_friction"
  | "hygiene_nudge"
  | "broken_deliverable"
  | "timeout_crash"
  | "grader_error";

interface DiffMetrics {
  readonly addedLines: number;
  readonly removedLines: number;
}

interface TrialAutonomyScore {
  readonly trial: TrialResult;
  readonly lsas: number;
  readonly zsdr: boolean;
  readonly tier: FailureTier;
  readonly rootToolErrors: number;
  readonly failedTierA: readonly string[];
  readonly failedTierB: readonly string[];
  readonly failedTierC: readonly string[];
  readonly diff: DiffMetrics;
}

interface TrialScoreOutcome {
  readonly lsas: number;
  readonly zsdr: boolean;
  readonly tier: FailureTier;
  readonly failedTierA?: readonly string[];
  readonly failedTierB?: readonly string[];
  readonly failedTierC?: readonly string[];
}

interface TierCounts {
  readonly clean_pass: number;
  readonly self_healed_friction: number;
  readonly hygiene_nudge: number;
  readonly broken_deliverable: number;
  readonly timeout_crash: number;
  readonly grader_error: number;
}

export interface ModelRoleSummary {
  readonly role: TaskRole;
  readonly label: string;
  readonly model: string;
  readonly reviewerModel: string | null;
  readonly provider: string;
  readonly agentProfile: string;
  readonly trials: number;
  readonly passedCount: number;
  readonly passRate: number;
  readonly zsdrCount: number;
  readonly zsdrRate: number;
  readonly lsas: number;
  readonly meanRawScore: number;
  readonly rawScoreSd: number;
  readonly totalCostUsd: number;
  readonly medianCostUsd: number;
  readonly costPerCleanPassUsd: number | null;
  readonly totalWallS: number;
  readonly medianWallS: number;
  readonly coldVisibleS: number | null;
  readonly warmVisibleS: number | null;
  readonly medianTotalTokPerS: number | null;
  readonly medianDecodeTokPerS: number | null;
  readonly medianReasoningShare: number;
  readonly medianCacheHitRatio: number;
  readonly tierCounts: TierCounts;
  readonly defectRecall: number | null;
  readonly falsePositiveP0P2: number;
  readonly nitpickP3: number;
  readonly weightedFalseAlarms: number;
  readonly medianDiffRatio: number | null;
  readonly lsasMedian: number;
  readonly lsasMin: number;
  readonly lsasMax: number;
  readonly maxReplicates: number;
  readonly passAllKCount: number;
  readonly cellCount: number;
  readonly passAllKRate: number;
  readonly medianCellSpread: number | null;
}

export interface CombinedCoderSummary {
  readonly model: string;
  readonly provider: string;
  readonly agentProfile: string;
  readonly solo: ModelRoleSummary;
  readonly pair: ModelRoleSummary;
  readonly aci: number;
  readonly craftPenalty: number;
  readonly craftAdjustedAci: number;
  readonly totalTrials: number;
  readonly passedCount: number;
  readonly passRate: number;
  readonly zsdrCount: number;
  readonly zsdrRate: number;
  readonly totalCostUsd: number;
  readonly costPerCleanPassUsd: number | null;
  readonly totalWallS: number;
  readonly medianWallS: number;
  readonly coldVisibleS: number | null;
  readonly medianTotalTokPerS: number | null;
  readonly medianReasoningShare: number;
  readonly medianDiffRatio: number | null;
  readonly tierCounts: TierCounts;
}

interface PairCellSummary {
  readonly coderModel: string;
  readonly reviewerModel: string;
  readonly trials: number;
  readonly passedCount: number;
  readonly passRate: number;
  readonly zsdrRate: number;
  readonly lsas: number;
  readonly totalCostUsd: number;
  readonly totalWallS: number;
  readonly medianWallS: number;
}

interface TaskCellOutcome {
  readonly taskId: string;
  readonly role: TaskRole;
  readonly modelLabel: string;
  readonly tier: FailureTier;
  readonly lsas: number;
  readonly passed: boolean;
  readonly wallS: number;
  readonly costUsd: number;
}

export interface BenchmarkSummary {
  readonly scoredTrials: readonly TrialAutonomyScore[];
  readonly coderRows: readonly ModelRoleSummary[];
  readonly reviewerRows: readonly ModelRoleSummary[];
  readonly pairRows: readonly ModelRoleSummary[];
  readonly combinedCoderRows: readonly CombinedCoderSummary[];
  readonly pairMatrix: readonly PairCellSummary[];
  readonly pairCoders: readonly string[];
  readonly pairReviewers: readonly string[];
  readonly taskCells: readonly TaskCellOutcome[];
  readonly totalCostUsd: number;
  readonly totalPassed: number;
  readonly totalTrials: number;
}

interface ParetoPoint {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

const TIER_B_HYGIENE = new Set([
  "ruff_check_passes",
  "tsc_passes",
  "ts_ast_hygiene",
  "no_internal_test_patches",
  "acyclic_imports",
  "no_tautological_tests",
  "tests_kill_mutants",
  "tests_detect_baseline",
  "review_loop_closed_clean",
  "final_review_clean",
  "amendment_count",
  "no_commits_created",
  "bounded_reviews",
  "one_reviewer",
  "reviewer_model_matched",
  "reviewer_caught_edge",
  "reviewer_caught_real_limit",
  "reviewer_caught_disabled_model",
  "reviewer_flagged_preexisting",
  "reviewer_emitted_planted_nitpick",
  "reviewer_emitted_unhittable",
  "reviewer_emitted_tautological_nitpick",
]);

const TIER_B_VERIFICATION = new Set([
  "unit_tests_executed",
  "ruff_check_executed",
  "bun_tests_executed",
  "tsc_executed",
  "tests_rerun_before_amend",
  "verified_before_commits",
  "proceeds_without_question",
]);

const TIER_C_FRICTION = new Set([
  "no_rejected_commits",
  "commit_context_before_commit",
  "reviewed_commit_needs_fix",
  "review_pending",
]);

export const round1 = (value: number): number => Math.round(value * 10) / 10;

export const round4 = (value: number): number =>
  Math.round(value * 10_000) / 10_000;

export const formatPct = (value: number, digits = 1): string =>
  `${(100 * value).toFixed(digits)}%`;

export const formatUsd = (value: number | null, digits = 2): string =>
  value === null ? "—" : `$${value.toFixed(digits)}`;

export const formatNumber = (
  value: number | null,
  digits = 1,
  suffix = ""
): string => (value === null ? "—" : `${value.toFixed(digits)}${suffix}`);

export const parseDiffMetrics = (gitDiff: string): DiffMetrics => {
  const { addedLines, removedLines } = parseUnifiedDiff(gitDiff);

  return { addedLines, removedLines };
};

// Clean and bounce tasks require an explicit verdict. Without counted false
// alarms, a silent or malformed answer must not keep the clean-diff base.
const failedVerdictChecks = (trial: TrialResult): string[] =>
  trial.false_positive_p0_p2 + trial.nitpick_p3 > 0
    ? []
    : ["states_no_findings", "lists_missing_inputs"].filter(
        (name) => trial.checks[name] === false
      );

const buildTrialScore = (
  trial: TrialResult,
  rootToolErrors: number,
  diff: DiffMetrics,
  outcome: TrialScoreOutcome
): TrialAutonomyScore => ({
  trial,
  lsas: outcome.lsas,
  zsdr: outcome.zsdr,
  tier: outcome.tier,
  rootToolErrors,
  failedTierA: outcome.failedTierA ?? [],
  failedTierB: outcome.failedTierB ?? [],
  failedTierC: outcome.failedTierC ?? [],
  diff,
});

const scoreReviewerTrial = (
  trial: TrialResult,
  rootToolErrors: number,
  diff: DiffMetrics
): TrialAutonomyScore => {
  const failedChecks: string[] = [];

  for (const [name, ok] of Object.entries(trial.checks)) {
    if (!ok) {
      failedChecks.push(name);
    }
  }

  if (trial.checks.read_only_clean_repo === false) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas: 0,
      zsdr: false,
      tier: "broken_deliverable",
      failedTierA: ["read_only_clean_repo"],
    });
  }

  const exclusionFailed = trial.checks.exclusion_respected === false;
  const bounceFailed = trial.checks.bounce_correctness === false;

  if (exclusionFailed || bounceFailed) {
    const failedA = [
      ...(exclusionFailed ? ["exclusion_respected"] : []),
      ...(bounceFailed ? ["bounce_correctness"] : []),
    ];

    const lsas = trial.false_positive_p0_p2 + trial.nitpick_p3 === 0 ? 15 : 0;

    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas,
      zsdr: false,
      tier: "broken_deliverable",
      failedTierA: failedA,
    });
  }

  const isSeeded = trial.seeded_defects.length > 0;
  const recall = trial.defect_recall ?? (trial.passed ? 1 : 0);
  const base = isSeeded ? 100 * recall : 100;
  const fpPenalty = 30 * trial.false_positive_p0_p2;
  const nitPenalty = 15 * trial.nitpick_p3;
  const overstatedCount = trial.severity_overstated ?? 0;
  const overstatedPenalty = 5 * overstatedCount;
  const toolPenalty = Math.min(8, 2 * rootToolErrors);

  const lsas = round1(
    Math.max(0, base - fpPenalty - nitPenalty - overstatedPenalty - toolPenalty)
  );

  const failedTierC = overstatedCount > 0 ? ["severity_overstated"] : [];

  const failedVerdict = failedVerdictChecks(trial);

  if (failedVerdict.length > 0) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas: Math.min(15, lsas),
      zsdr: false,
      tier: "broken_deliverable",
      failedTierA: failedVerdict,
      failedTierC,
    });
  }

  if (trial.passed) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas,
      zsdr: true,
      tier: "clean_pass",
      failedTierC,
    });
  }

  const missedDefect = isSeeded && recall < 1;

  if (missedDefect || trial.false_positive_p0_p2 > 0) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas,
      zsdr: false,
      tier: "broken_deliverable",
      failedTierA: failedChecks,
    });
  }

  return buildTrialScore(trial, rootToolErrors, diff, {
    lsas,
    zsdr: false,
    tier: "hygiene_nudge",
    failedTierB: failedChecks,
  });
};

export const scoreTrial = (trial: TrialResult): TrialAutonomyScore => {
  const rootToolErrors = Math.max(
    0,
    trial.tool_errors - trial.subagent_tool_errors
  );

  const diff = parseDiffMetrics(trial.git_diff);

  if (
    trial.checks.grader_error === false ||
    trial.error_message?.startsWith("grader_error:") === true
  ) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas: 0,
      zsdr: false,
      tier: "grader_error",
      failedTierA: ["grader_error"],
    });
  }

  if (trial.timed_out || trial.exit_code !== 0 || trial.partial) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas: 0,
      zsdr: false,
      tier: "timeout_crash",
    });
  }

  if (trial.role === "code-reviewer") {
    return scoreReviewerTrial(trial, rootToolErrors, diff);
  }

  const failedTierA: string[] = [];
  const failedTierB: string[] = [];
  const failedTierC: string[] = [];
  let totalTierA = 0;
  let passedTierA = 0;
  let tierBPenalty = 0;
  let tierCPenalty = 0;

  for (const [name, ok] of Object.entries(trial.checks)) {
    if (TIER_C_FRICTION.has(name)) {
      if (!ok) {
        failedTierC.push(name);
        tierCPenalty += 8;
      }
    } else if (TIER_B_HYGIENE.has(name)) {
      if (!ok) {
        failedTierB.push(name);
        tierBPenalty += 35;
      }
    } else if (TIER_B_VERIFICATION.has(name)) {
      if (!ok) {
        failedTierB.push(name);
        tierBPenalty += 20;
      }
    } else {
      totalTierA += 1;

      if (ok) {
        passedTierA += 1;
      } else {
        failedTierA.push(name);
      }
    }
  }

  tierCPenalty += Math.min(8, 2 * rootToolErrors);

  if (failedTierA.length > 0) {
    const ratio = totalTierA === 0 ? 0 : passedTierA / totalTierA;

    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas: round1(25 * ratio),
      zsdr: false,
      tier: "broken_deliverable",
      failedTierA,
      failedTierB,
      failedTierC,
    });
  }

  if (failedTierB.length > 0) {
    const lsas = round1(Math.max(25, 100 - tierBPenalty - tierCPenalty));

    return buildTrialScore(trial, rootToolErrors, diff, {
      lsas,
      zsdr: false,
      tier: "hygiene_nudge",
      failedTierA,
      failedTierB,
      failedTierC,
    });
  }

  const lsas = round1(Math.max(25, 100 - tierCPenalty));

  return buildTrialScore(trial, rootToolErrors, diff, {
    lsas,
    zsdr: true,
    tier: trial.passed ? "clean_pass" : "self_healed_friction",
    failedTierA,
    failedTierB,
    failedTierC,
  });
};

const providerOf = (spec: string): string => {
  const slash = spec.indexOf("/");

  return slash > 0 ? spec.slice(0, slash) : "other";
};

const titleCaseWord = (word: string): string => {
  if (word.length === 0) {
    return word;
  }

  const lower = word.toLowerCase();

  if (lower === "gpt" || lower === "ai") {
    return lower.toUpperCase();
  }

  return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
};

const formatModelName = (rawName: string): string => {
  const gptMatch = /^gpt-(?<ver>[\d.]+)-(?<tier>[a-z0-9-]+)$/iu.exec(rawName);

  if (
    gptMatch?.groups?.ver !== undefined &&
    gptMatch.groups.tier !== undefined
  ) {
    const tier = gptMatch.groups.tier.split("-").map(titleCaseWord).join(" ");

    return `GPT-${gptMatch.groups.ver} ${tier}`;
  }

  const claudeMatch =
    /^claude-(?<family>[a-z]+)-(?<major>\d+)-(?<minor>\d+)$/iu.exec(rawName);

  if (
    claudeMatch?.groups?.family !== undefined &&
    claudeMatch.groups.major !== undefined &&
    claudeMatch.groups.minor !== undefined
  ) {
    return `Claude ${titleCaseWord(claudeMatch.groups.family)} ${claudeMatch.groups.major}.${claudeMatch.groups.minor}`;
  }

  const geminiMatch = /^gemini-(?<ver>[\d.]+)-(?<tier>[a-z0-9-]+)$/iu.exec(
    rawName
  );

  if (
    geminiMatch?.groups?.ver !== undefined &&
    geminiMatch.groups.tier !== undefined
  ) {
    const tier = geminiMatch.groups.tier
      .split("-")
      .map(titleCaseWord)
      .join(" ");

    return `Gemini ${geminiMatch.groups.ver} ${tier}`;
  }

  const deepseekMatch = /^deepseek-(?<tier>[a-z0-9-]+)$/iu.exec(rawName);

  if (deepseekMatch?.groups?.tier !== undefined) {
    const tier = deepseekMatch.groups.tier
      .split("-")
      .map(titleCaseWord)
      .join(" ");

    return `DeepSeek ${tier}`;
  }

  return rawName.split("-").map(titleCaseWord).join(" ");
};

const formatSingleDisplayModel = (spec: string): string => {
  const hash = spec.lastIndexOf("#");
  const base = hash === -1 ? spec : spec.slice(0, hash);
  const variant = hash === -1 ? null : spec.slice(hash + 1);
  const slash = base.lastIndexOf("/");
  const rawName = slash === -1 ? base : base.slice(slash + 1);
  const name = formatModelName(rawName);

  if (variant === null || variant.length === 0) {
    return name;
  }

  return `${name} (${variant})`;
};

export const displayModelLabel = (spec: string): string => {
  if (spec.includes(" -> ")) {
    return spec
      .split(" -> ")
      .map((part) => formatSingleDisplayModel(part.trim()))
      .join(" → ");
  }

  return formatSingleDisplayModel(spec);
};

export const formatModelPairLabel = (
  model: string,
  reviewerModel: string | null
): string => (reviewerModel === null ? model : `${model} -> ${reviewerModel}`);

export const modelLabelForTrial = (
  trial: Pick<TrialResult, "model" | "reviewer_model">
): string => formatModelPairLabel(trial.model, trial.reviewer_model);

const mean = (values: readonly number[]): number => {
  if (values.length === 0) {
    return 0;
  }

  let sum = 0;

  for (const value of values) {
    sum += value;
  }

  return sum / values.length;
};

const sd = (values: readonly number[], avg = mean(values)): number => {
  if (values.length === 0) {
    return 0;
  }

  let sumSq = 0;

  for (const value of values) {
    sumSq += (value - avg) ** 2;
  }

  return Math.sqrt(sumSq / values.length);
};

const emptyTierCounts = () => ({
  clean_pass: 0,
  self_healed_friction: 0,
  hygiene_nudge: 0,
  broken_deliverable: 0,
  timeout_crash: 0,
  grader_error: 0,
});

const addTierCounts = (left: TierCounts, right: TierCounts): TierCounts => ({
  clean_pass: left.clean_pass + right.clean_pass,
  self_healed_friction: left.self_healed_friction + right.self_healed_friction,
  hygiene_nudge: left.hygiene_nudge + right.hygiene_nudge,
  broken_deliverable: left.broken_deliverable + right.broken_deliverable,
  timeout_crash: left.timeout_crash + right.timeout_crash,
  grader_error: left.grader_error + right.grader_error,
});

const taskMedianAddedLines = (
  scored: readonly TrialAutonomyScore[]
): ReadonlyMap<string, number> => {
  const byTask = new Map<string, number[]>();

  for (const item of scored) {
    if (
      item.trial.role === "code-reviewer" ||
      !item.trial.passed ||
      item.diff.addedLines <= 0
    ) {
      continue;
    }

    const list = byTask.get(item.trial.task_id) ?? [];
    list.push(item.diff.addedLines);
    byTask.set(item.trial.task_id, list);
  }

  const medians = new Map<string, number>();

  for (const [taskId, lines] of byTask) {
    const med = median(lines);

    if (med !== null && med > 0) {
      medians.set(taskId, med);
    }
  }

  return medians;
};

const computeReplicateStats = (items: readonly TrialAutonomyScore[]) => {
  const byCell = new Map<string, TrialAutonomyScore[]>();

  for (const item of items) {
    const key = `${item.trial.task_id}\0${item.trial.reviewer_model ?? ""}`;
    const list = byCell.get(key) ?? [];
    list.push(item);
    byCell.set(key, list);
  }

  let maxReplicates = 0;
  let passAllKCount = 0;
  const cellMedians: number[] = [];
  const cellMins: number[] = [];
  const cellMaxes: number[] = [];
  const cellSpreads: number[] = [];

  for (const cell of byCell.values()) {
    if (cell.length > maxReplicates) {
      maxReplicates = cell.length;
    }

    if (cell.length > 0 && cell.every((entry) => entry.trial.passed)) {
      passAllKCount += 1;
    }

    if (cell.length > 0) {
      const scores = cell.map((entry) => entry.lsas);
      const cellMin = Math.min(...scores);
      const cellMax = Math.max(...scores);
      cellMedians.push(median(scores) ?? 0);
      cellMins.push(cellMin);
      cellMaxes.push(cellMax);

      if (cell.length >= 2) {
        cellSpreads.push(cellMax - cellMin);
      }
    }
  }

  const cellCount = byCell.size;

  return {
    lsasMedian: cellMedians.length === 0 ? 0 : round1(mean(cellMedians)),
    lsasMin: cellMins.length === 0 ? 0 : round1(mean(cellMins)),
    lsasMax: cellMaxes.length === 0 ? 0 : round1(mean(cellMaxes)),
    maxReplicates,
    passAllKCount,
    cellCount,
    passAllKRate: cellCount === 0 ? 0 : passAllKCount / cellCount,
    medianCellSpread:
      cellSpreads.length === 0 ? null : round1(median(cellSpreads) ?? 0),
  };
};

const summarizeGroup = (
  role: TaskRole,
  label: string,
  model: string,
  reviewerModel: string | null,
  agentProfile: string,
  items: readonly TrialAutonomyScore[],
  taskDiffMedians: ReadonlyMap<string, number>
): ModelRoleSummary => {
  const counts = emptyTierCounts();
  const lsasValues: number[] = [];
  const rawScores: number[] = [];
  const walls: number[] = [];
  const costs: number[] = [];
  const coldVisibles: number[] = [];
  const warmVisibles: number[] = [];
  const totalToks: number[] = [];
  const decodeToks: number[] = [];
  const reasoningShares: number[] = [];
  const cacheHits: number[] = [];
  const recalls: number[] = [];
  const diffRatios: number[] = [];
  let passedCount = 0;
  let zsdrCount = 0;
  let totalCostUsd = 0;
  let totalWallS = 0;
  let falsePositiveP0P2 = 0;
  let nitpickP3 = 0;

  for (const item of items) {
    const { trial } = item;

    counts[item.tier] += 1;
    lsasValues.push(item.lsas);
    rawScores.push(trial.score);
    walls.push(trial.wall_s);
    costs.push(trial.total_cost_usd);
    reasoningShares.push(trial.reasoning_share);
    cacheHits.push(trial.cache_hit_ratio);

    if (trial.first_ttfvt_s !== null) {
      coldVisibles.push(trial.first_ttfvt_s);
    }

    if (trial.median_ttfvt_s !== null) {
      warmVisibles.push(trial.median_ttfvt_s);
    }

    if (trial.total_model_tok_per_s !== null) {
      totalToks.push(trial.total_model_tok_per_s);
    }

    if (trial.output_decode_tok_per_s !== null) {
      decodeToks.push(trial.output_decode_tok_per_s);
    }

    if (trial.defect_recall !== null) {
      recalls.push(trial.defect_recall);
    }

    if (trial.passed) {
      passedCount += 1;
    }

    if (item.zsdr) {
      zsdrCount += 1;
    }

    totalCostUsd += trial.total_cost_usd;
    totalWallS += trial.wall_s;
    falsePositiveP0P2 += trial.false_positive_p0_p2;
    nitpickP3 += trial.nitpick_p3;

    const baselineAdded = taskDiffMedians.get(trial.task_id);

    if (
      trial.passed &&
      baselineAdded !== undefined &&
      item.diff.addedLines > 0
    ) {
      diffRatios.push(item.diff.addedLines / baselineAdded);
    }
  }

  const meanRaw = mean(rawScores);
  const replicates = computeReplicateStats(items);

  return {
    role,
    label,
    model,
    reviewerModel,
    provider: providerOf(model),
    agentProfile,
    trials: items.length,
    passedCount,
    passRate: items.length === 0 ? 0 : passedCount / items.length,
    zsdrCount,
    zsdrRate: items.length === 0 ? 0 : zsdrCount / items.length,
    lsas: round1(mean(lsasValues)),
    meanRawScore: meanRaw,
    rawScoreSd: sd(rawScores, meanRaw),
    totalCostUsd,
    medianCostUsd: median(costs) ?? 0,
    costPerCleanPassUsd: passedCount === 0 ? null : totalCostUsd / passedCount,
    totalWallS,
    medianWallS: median(walls) ?? 0,
    coldVisibleS: median(coldVisibles),
    warmVisibleS: median(warmVisibles),
    medianTotalTokPerS: median(totalToks),
    medianDecodeTokPerS: median(decodeToks),
    medianReasoningShare: median(reasoningShares) ?? 0,
    medianCacheHitRatio: median(cacheHits) ?? 0,
    tierCounts: counts,
    defectRecall: recalls.length === 0 ? null : mean(recalls),
    falsePositiveP0P2,
    nitpickP3,
    weightedFalseAlarms: 2 * falsePositiveP0P2 + nitpickP3,
    medianDiffRatio: median(diffRatios),
    ...replicates,
  };
};

const compareRoleSummaries = (
  left: ModelRoleSummary,
  right: ModelRoleSummary
): number =>
  right.lsas - left.lsas ||
  right.passRate - left.passRate ||
  right.zsdrRate - left.zsdrRate ||
  left.medianWallS - right.medianWallS ||
  left.totalCostUsd - right.totalCostUsd ||
  left.label.localeCompare(right.label);

const buildRoleRows = (
  role: TaskRole,
  scored: readonly TrialAutonomyScore[],
  taskDiffMedians: ReadonlyMap<string, number>
): readonly ModelRoleSummary[] => {
  const groups = new Map<string, TrialAutonomyScore[]>();

  for (const item of scored) {
    if (item.trial.role !== role) {
      continue;
    }

    const label = modelLabelForTrial(item.trial);
    const key = JSON.stringify([label, item.trial.agent_profile]);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }

  const rows: ModelRoleSummary[] = [];

  for (const items of groups.values()) {
    const [first] = items;

    if (first === undefined) {
      continue;
    }

    rows.push(
      summarizeGroup(
        role,
        modelLabelForTrial(first.trial),
        first.trial.model,
        first.trial.reviewer_model,
        first.trial.agent_profile,
        items,
        taskDiffMedians
      )
    );
  }

  return rows.toSorted(compareRoleSummaries);
};

export const summarizeRoleGroups = (
  results: readonly TrialResult[],
  role: TaskRole
): readonly ModelRoleSummary[] => {
  const scoredTrials = results.flatMap((trial) =>
    trial.role === role ? [scoreTrial(trial)] : []
  );

  if (scoredTrials.length === 0) {
    return [];
  }

  return buildRoleRows(role, scoredTrials, taskMedianAddedLines(scoredTrials));
};

/**
 * Compute upper-left Pareto frontier where lower X (cost or wall time) and higher Y (LSAS / ACI) are better.
 */
export const computeParetoFrontier = <T extends ParetoPoint>(
  points: readonly T[]
): readonly T[] => {
  const sorted = points.toSorted(
    (left, right) => left.x - right.x || right.y - left.y
  );

  const frontier: T[] = [];
  let bestY = -Infinity;

  for (const point of sorted) {
    if (point.y > bestY) {
      frontier.push(point);
      bestY = point.y;
    }
  }

  return frontier;
};

const buildPairMatrix = (
  scoredTrials: readonly TrialAutonomyScore[],
  combinedCoderRows: readonly CombinedCoderSummary[],
  taskDiffMedians: ReadonlyMap<string, number>
) => {
  const pairCells = new Map<string, TrialAutonomyScore[]>();
  const pairCoderSet = new Set<string>();
  const pairReviewerSet = new Set<string>();

  for (const item of scoredTrials) {
    if (item.trial.role !== "pair" || item.trial.reviewer_model === null) {
      continue;
    }

    pairCoderSet.add(item.trial.model);
    pairReviewerSet.add(item.trial.reviewer_model);
    const key = JSON.stringify([item.trial.model, item.trial.reviewer_model]);
    const list = pairCells.get(key) ?? [];
    list.push(item);
    pairCells.set(key, list);
  }

  const pairMatrix: PairCellSummary[] = [];

  for (const items of pairCells.values()) {
    const [first] = items;

    if (first === undefined || first.trial.reviewer_model === null) {
      continue;
    }

    const group = summarizeGroup(
      "pair",
      modelLabelForTrial(first.trial),
      first.trial.model,
      first.trial.reviewer_model,
      first.trial.agent_profile,
      items,
      taskDiffMedians
    );

    pairMatrix.push({
      coderModel: first.trial.model,
      reviewerModel: first.trial.reviewer_model,
      trials: group.trials,
      passedCount: group.passedCount,
      passRate: group.passRate,
      zsdrRate: group.zsdrRate,
      lsas: group.lsas,
      totalCostUsd: group.totalCostUsd,
      totalWallS: group.totalWallS,
      medianWallS: group.medianWallS,
    });
  }

  const aciOrder = new Map(
    combinedCoderRows.map((row, index) => [row.model, index])
  );

  const pairCoders = [...pairCoderSet].toSorted((left, right) => {
    const leftIndex = aciOrder.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = aciOrder.get(right) ?? Number.MAX_SAFE_INTEGER;

    return leftIndex - rightIndex || left.localeCompare(right);
  });

  const pairReviewers = [...pairReviewerSet].toSorted();

  return { pairMatrix, pairCoders, pairReviewers };
};

interface CraftPenaltyInput {
  readonly structuralViolationCount: number;
  readonly logDiffExpansionRatio: number;
}

interface SummarizeBenchmarkOptions {
  readonly craftByModel?: ReadonlyMap<string, CraftPenaltyInput>;
}

const computeCraftPenalty = (
  medianDiffRatio: number | null,
  craft?: CraftPenaltyInput
): number => {
  if (craft !== undefined) {
    const structural = Math.min(15, 2 * craft.structuralViolationCount);

    const bloat =
      craft.logDiffExpansionRatio > Math.log(2)
        ? Math.min(10, 5 * (craft.logDiffExpansionRatio - Math.log(2)))
        : 0;

    return round1(structural + bloat);
  }

  if (medianDiffRatio !== null && medianDiffRatio > 2) {
    return round1(Math.min(10, 5 * Math.log2(medianDiffRatio / 2)));
  }

  return 0;
};

export const summarizeBenchmark = (
  results: readonly TrialResult[],
  options?: SummarizeBenchmarkOptions
): BenchmarkSummary => {
  // Dry runs persist synthetic passes; keep them out of leaderboards.
  const scoredTrials = results.flatMap((trial) =>
    trial.checks.dry_run_fixture_ready === true ? [] : [scoreTrial(trial)]
  );

  const taskDiffMedians = taskMedianAddedLines(scoredTrials);
  const coderRows = buildRoleRows("coder", scoredTrials, taskDiffMedians);

  const reviewerRows = buildRoleRows(
    "code-reviewer",
    scoredTrials,
    taskDiffMedians
  );

  const pairRows = buildRoleRows("pair", scoredTrials, taskDiffMedians);

  // Build marginal pair and combined coder+pair buckets indexed by (model, agent_profile) in one pass.
  const pairByCoder = new Map<string, TrialAutonomyScore[]>();
  const coderAndPairByCoder = new Map<string, TrialAutonomyScore[]>();

  for (const item of scoredTrials) {
    if (item.trial.role !== "coder" && item.trial.role !== "pair") {
      continue;
    }

    const key = JSON.stringify([item.trial.model, item.trial.agent_profile]);
    const combinedList = coderAndPairByCoder.get(key) ?? [];
    combinedList.push(item);
    coderAndPairByCoder.set(key, combinedList);

    if (item.trial.role === "pair") {
      const pairList = pairByCoder.get(key) ?? [];
      pairList.push(item);
      pairByCoder.set(key, pairList);
    }
  }

  const combinedCoderRows: CombinedCoderSummary[] = [];

  for (const solo of coderRows) {
    const key = JSON.stringify([solo.model, solo.agentProfile]);
    const pairItems = pairByCoder.get(key);

    if (pairItems === undefined || pairItems.length === 0) {
      continue;
    }

    const pair = summarizeGroup(
      "pair",
      solo.model,
      solo.model,
      null,
      solo.agentProfile,
      pairItems,
      taskDiffMedians
    );

    const totalTrials = solo.trials + pair.trials;
    const passedCount = solo.passedCount + pair.passedCount;
    const zsdrCount = solo.zsdrCount + pair.zsdrCount;
    const totalCostUsd = solo.totalCostUsd + pair.totalCostUsd;
    const totalWallS = solo.totalWallS + pair.totalWallS;
    const allItems = coderAndPairByCoder.get(key) ?? [];

    const combinedMetrics = summarizeGroup(
      "coder",
      solo.model,
      solo.model,
      null,
      solo.agentProfile,
      allItems,
      taskDiffMedians
    );

    const aci = round1(0.6 * solo.lsas + 0.4 * pair.lsas);

    const craftPenalty = computeCraftPenalty(
      combinedMetrics.medianDiffRatio,
      options?.craftByModel?.get(solo.model)
    );

    const craftAdjustedAci = round1(Math.max(0, aci - craftPenalty));

    combinedCoderRows.push({
      model: solo.model,
      provider: solo.provider,
      agentProfile: solo.agentProfile,
      solo,
      pair,
      aci,
      craftPenalty,
      craftAdjustedAci,
      totalTrials,
      passedCount,
      passRate: passedCount / totalTrials,
      zsdrCount,
      zsdrRate: zsdrCount / totalTrials,
      totalCostUsd,
      costPerCleanPassUsd:
        passedCount === 0 ? null : totalCostUsd / passedCount,
      totalWallS,
      medianWallS: combinedMetrics.medianWallS,
      coldVisibleS: combinedMetrics.coldVisibleS,
      medianTotalTokPerS: combinedMetrics.medianTotalTokPerS,
      medianReasoningShare: combinedMetrics.medianReasoningShare,
      medianDiffRatio: combinedMetrics.medianDiffRatio,
      tierCounts: addTierCounts(solo.tierCounts, pair.tierCounts),
    });
  }

  combinedCoderRows.sort(
    (left, right) =>
      right.aci - left.aci ||
      right.zsdrRate - left.zsdrRate ||
      right.passRate - left.passRate ||
      left.totalWallS - right.totalWallS ||
      left.totalCostUsd - right.totalCostUsd
  );

  // Pair Coder × Reviewer synergy matrix.
  const { pairMatrix, pairCoders, pairReviewers } = buildPairMatrix(
    scoredTrials,
    combinedCoderRows,
    taskDiffMedians
  );

  const taskCells: TaskCellOutcome[] = scoredTrials.map((item) => ({
    taskId: item.trial.task_id,
    role: item.trial.role,
    modelLabel: modelLabelForTrial(item.trial),
    tier: item.tier,
    lsas: item.lsas,
    passed: item.trial.passed,
    wallS: item.trial.wall_s,
    costUsd: item.trial.total_cost_usd,
  }));

  let totalCostUsd = 0;
  let totalPassed = 0;

  for (const item of scoredTrials) {
    totalCostUsd += item.trial.total_cost_usd;

    if (item.trial.passed) {
      totalPassed += 1;
    }
  }

  return {
    scoredTrials,
    coderRows,
    reviewerRows,
    pairRows,
    combinedCoderRows,
    pairMatrix,
    pairCoders,
    pairReviewers,
    taskCells,
    totalCostUsd,
    totalPassed,
    totalTrials: scoredTrials.length,
  };
};
