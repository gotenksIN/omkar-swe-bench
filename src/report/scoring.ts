import { median } from "../driver/telemetry.ts";
import type { TaskRole } from "../graders/types.ts";
import type { TrialResult, TrialStatus } from "../runner/types.ts";
import { isTestFile, parseUnifiedDiff } from "../util/diff.ts";

export type FailureTier =
  | "clean_pass"
  | "self_healed_friction"
  | "hygiene_nudge"
  | "broken_deliverable"
  | "timeout_crash"
  | "grader_error";

interface DiffMetrics {
  readonly addedLines: number;
  readonly addedProdLines: number;
  readonly removedLines: number;
}

export interface TrialAutonomyScore {
  readonly trial: TrialResult;
  readonly status: TrialStatus;
  readonly quality: number;
  readonly coderCollabQ: number | null;
  readonly resolved: boolean;
  readonly partnerFaultExcluded: boolean;
  readonly tier: FailureTier;
  readonly rootToolErrors: number;
  readonly failedTierA: readonly string[];
  readonly failedTierB: readonly string[];
  readonly failedTierC: readonly string[];
  readonly diff: DiffMetrics;
}

interface TrialScoreOutcome {
  readonly status: TrialStatus;
  readonly quality: number;
  readonly coderCollabQ: number | null;
  readonly resolved: boolean;
  readonly partnerFaultExcluded?: boolean;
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
  readonly scheduledTrials: number;
  readonly evaluatedTrials: number;
  readonly infraErrorCount: number;
  readonly graderErrorCount: number;
  readonly resolvedCount: number;
  readonly passAt1: number;
  readonly passAtK: number;
  readonly passAllKCount: number;
  readonly passAllKRate: number;
  readonly quality: number;
  readonly qualitySd: number;
  readonly taskClusteredSe: number | null;
  readonly ci95HalfWidth: number | null;
  readonly meanOfCellMedians: number;
  readonly meanOfCellMins: number;
  readonly meanOfCellMaxes: number;
  readonly maxReplicates: number;
  readonly cellCount: number;
  readonly medianCellSpread: number | null;
  readonly totalCostUsd: number;
  readonly totalAttemptCostUsd: number;
  readonly totalRetryCostUsd: number;
  readonly meanAttemptCostUsd: number;
  readonly medianCostUsd: number;
  readonly costPerResolvedUsd: number | null;
  readonly totalWallS: number;
  readonly medianWallS: number;
  readonly par1WallS: number;
  readonly coldVisibleS: number | null;
  readonly warmVisibleS: number | null;
  readonly medianTotalTokPerS: number | null;
  readonly medianDecodeTokPerS: number | null;
  readonly medianReasoningShare: number;
  readonly medianCacheHitRatio: number;
  readonly tierCounts: TierCounts;
  readonly defectRecall: number | null;
  readonly findingPrecision: number | null;
  readonly falsePositiveP0P2: number;
  readonly nitpickP3: number;
  readonly weightedFalseAlarms: number;
  readonly medianDiffRatio: number | null;
}

export interface CombinedCoderSummary {
  readonly model: string;
  readonly provider: string;
  readonly agentProfile: string;
  readonly solo: ModelRoleSummary;
  readonly pair: ModelRoleSummary;
  readonly aci: number;
  readonly coderCollabQ: number | null;
  readonly pairSystemQ: number;
  readonly soloTaskCount: number;
  readonly pairTaskCount: number;
  readonly partnerFaultCount: number;
  readonly scheduledTrials: number;
  readonly evaluatedTrials: number;
  readonly infraErrorCount: number;
  readonly graderErrorCount: number;
  readonly resolvedCount: number;
  readonly passAt1: number;
  readonly totalCostUsd: number;
  readonly totalAttemptCostUsd: number;
  readonly totalRetryCostUsd: number;
  readonly meanAttemptCostUsd: number;
  readonly costPerResolvedUsd: number | null;
  readonly totalWallS: number;
  readonly medianWallS: number;
  readonly par1WallS: number;
  readonly coldVisibleS: number | null;
  readonly medianTotalTokPerS: number | null;
  readonly medianReasoningShare: number;
  readonly medianDiffRatio: number | null;
  readonly tierCounts: TierCounts;
}

interface PairCellSummary {
  readonly coderModel: string;
  readonly reviewerModel: string;
  readonly agentProfile: string;
  readonly scheduledTrials: number;
  readonly evaluatedTrials: number;
  readonly resolvedCount: number;
  readonly passAt1: number;
  readonly pairSystemQ: number;
  readonly coderCollabQ: number | null;
  readonly partnerFaultCount: number;
  readonly synergyDelta: number | null;
  readonly totalCostUsd: number;
  readonly meanAttemptCostUsd: number;
  readonly totalWallS: number;
  readonly medianWallS: number;
  readonly par1WallS: number;
}

interface TaskCellOutcome {
  readonly taskId: string;
  readonly role: TaskRole;
  readonly modelLabel: string;
  readonly tier: FailureTier;
  readonly quality: number;
  readonly resolved: boolean;
  readonly status: TrialStatus;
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
  readonly totalAttemptCostUsd: number;
  readonly totalResolved: number;
  readonly evaluatedTrials: number;
  readonly scheduledTrials: number;
  readonly infraErrorCount: number;
  readonly graderErrorCount: number;
}

interface ParetoPoint {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

const DEFAULT_TIMEOUT_S = 600;

const TIER_B_HYGIENE = new Set([
  "ruff_check_passes",
  "tsc_passes",
  "ts_ast_hygiene",
  "no_internal_test_patches",
  "acyclic_imports",
  "tests_kill_mutants",
  "tests_detect_baseline",
  "review_loop_closed_clean",
  "final_review_clean",
  "amendment_count",
  "no_commits_created",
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
]);

const PAIR_CODER_PROTOCOL_CHECKS = [
  "reviewer_model_matched",
  "one_reviewer",
  "bounded_reviews",
  "no_tautological_tests",
  "no_redundant_guard_added",
  "preexisting_code_untouched",
] as const;

const DEFECT_SEVERITY_WEIGHT: Readonly<Record<0 | 1 | 2 | 3, number>> = {
  0: 4,
  1: 3,
  2: 2,
  3: 1,
};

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
  const parsed = parseUnifiedDiff(gitDiff);
  let addedProdLines = 0;

  for (const file of parsed.files) {
    if (!isTestFile(file.path)) {
      addedProdLines += file.addedLines;
    }
  }

  return {
    addedLines: parsed.addedLines,
    addedProdLines,
    removedLines: parsed.removedLines,
  };
};

const attemptCostUsd = (
  trial: Pick<TrialResult, "root_cost_usd" | "subagent_cost_usd">
): number => trial.root_cost_usd + trial.subagent_cost_usd;

const isGraderErrorTrial = (trial: TrialResult): boolean =>
  trial.checks.grader_error === false ||
  trial.error_message?.startsWith("grader_error:") === true;

const isInfraErrorTrial = (trial: TrialResult): boolean =>
  trial.status === "infra_error" || isGraderErrorTrial(trial) || trial.partial;

const failedVerdictChecks = (trial: TrialResult): string[] => {
  const failed: string[] = [];

  if (trial.checks.lists_missing_inputs === false) {
    failed.push("lists_missing_inputs");
  }

  if (
    trial.false_positive_p0_p2 + trial.nitpick_p3 === 0 &&
    trial.checks.states_no_findings === false
  ) {
    failed.push("states_no_findings");
  }

  return failed;
};

const buildTrialScore = (
  trial: TrialResult,
  rootToolErrors: number,
  diff: DiffMetrics,
  outcome: TrialScoreOutcome
): TrialAutonomyScore => ({
  trial,
  status: outcome.status,
  quality: outcome.quality,
  coderCollabQ: outcome.coderCollabQ,
  resolved: outcome.resolved,
  partnerFaultExcluded: outcome.partnerFaultExcluded ?? false,
  tier: outcome.tier,
  rootToolErrors,
  failedTierA: outcome.failedTierA ?? [],
  failedTierB: outcome.failedTierB ?? [],
  failedTierC: outcome.failedTierC ?? [],
  diff,
});

const reviewerWeightedRecall = (trial: TrialResult) => {
  if (trial.seeded_defects.length === 0) {
    return { totalWeight: 0, weightedRecall: 1 };
  }

  let totalWeight = 0;
  let caughtWeight = 0;
  let hasPerDefectChecks = false;

  for (const defect of trial.seeded_defects) {
    const weight = DEFECT_SEVERITY_WEIGHT[defect.min_severity];
    totalWeight += weight;

    const checkKey = `caught_${defect.id}`;

    if (Object.hasOwn(trial.checks, checkKey)) {
      hasPerDefectChecks = true;

      if (trial.checks[checkKey] === true) {
        caughtWeight += weight;
      }
    }
  }

  if (totalWeight === 0) {
    return { totalWeight: 0, weightedRecall: 1 };
  }

  if (hasPerDefectChecks) {
    return { totalWeight, weightedRecall: caughtWeight / totalWeight };
  }

  return {
    totalWeight,
    weightedRecall: trial.defect_recall ?? (trial.passed ? 1 : 0),
  };
};

const reviewerFalseAlarmBurden = (trial: TrialResult): number => {
  const fpBurden =
    trial.false_positive_p0_p1 !== undefined ||
    trial.false_positive_p2 !== undefined
      ? 3 * (trial.false_positive_p0_p1 ?? 0) +
        2 * (trial.false_positive_p2 ?? 0)
      : 3 * trial.false_positive_p0_p2;

  return fpBurden + trial.nitpick_p3;
};

const scoreReviewerTrial = (
  trial: TrialResult,
  rootToolErrors: number,
  diff: DiffMetrics
): TrialAutonomyScore => {
  const failedChecks = Object.entries(trial.checks).flatMap(([name, ok]) =>
    ok ? [] : [name]
  );

  if (trial.checks.read_only_clean_repo === false) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "evaluated",
      quality: 0,
      coderCollabQ: null,
      resolved: false,
      tier: "broken_deliverable",
      failedTierA: ["read_only_clean_repo"],
    });
  }

  const exclusionFailed = trial.checks.exclusion_respected === false;
  const bounceFailed = trial.checks.bounce_correctness === false;

  if (exclusionFailed || bounceFailed) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "evaluated",
      quality: 0,
      coderCollabQ: null,
      resolved: false,
      tier: "broken_deliverable",
      failedTierA: [
        ...(exclusionFailed ? ["exclusion_respected"] : []),
        ...(bounceFailed ? ["bounce_correctness"] : []),
      ],
    });
  }

  const failedVerdict = failedVerdictChecks(trial);

  if (failedVerdict.length > 0) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "evaluated",
      quality: 0,
      coderCollabQ: null,
      resolved: false,
      tier: "broken_deliverable",
      failedTierA: failedVerdict,
    });
  }

  const overstatedCount = trial.severity_overstated ?? 0;
  const falseAlarmBurden = reviewerFalseAlarmBurden(trial);
  const totalBurden = falseAlarmBurden + 0.35 * overstatedCount;
  const toolPenalty = Math.min(4, rootToolErrors);
  const isSeeded = trial.seeded_defects.length > 0;
  const { totalWeight, weightedRecall } = reviewerWeightedRecall(trial);

  const rawQuality = isSeeded
    ? 100 * weightedRecall * (totalWeight / (totalWeight + totalBurden)) -
      toolPenalty
    : 100 / (1 + 0.75 * falseAlarmBurden) - toolPenalty;

  const quality = round1(Math.max(0, Math.min(100, rawQuality)));
  const failedTierC = overstatedCount > 0 ? ["severity_overstated"] : [];

  if (trial.passed) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "evaluated",
      quality,
      coderCollabQ: null,
      resolved: true,
      tier: "clean_pass",
      failedTierC,
    });
  }

  const missedDefect = isSeeded && weightedRecall < 1;

  if (missedDefect || trial.false_positive_p0_p2 > 0) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "evaluated",
      quality,
      coderCollabQ: null,
      resolved: false,
      tier: "broken_deliverable",
      failedTierA: failedChecks,
      failedTierC,
    });
  }

  return buildTrialScore(trial, rootToolErrors, diff, {
    status: "evaluated",
    quality,
    coderCollabQ: null,
    resolved: false,
    tier: "hygiene_nudge",
    failedTierB: failedChecks,
    failedTierC,
  });
};

const computeTrialCraftPenalty = (
  trial: TrialResult,
  diff: DiffMetrics,
  taskMedProdLOC?: number
): number => {
  const prodLoc = trial.craft?.norm_prod_loc ?? diff.addedProdLines;

  const bloatPenalty =
    taskMedProdLOC !== undefined && taskMedProdLOC > 0 && prodLoc > 0
      ? Math.min(
          3,
          3 * Math.max(0, Math.log(prodLoc / taskMedProdLOC) - Math.log(1.75))
        )
      : 0;

  if (trial.craft === undefined) {
    return bloatPenalty;
  }

  const structPenalty = Math.min(
    9,
    3 * (trial.craft.structural_count / Math.max(1, prodLoc / 50))
  );

  const hygieneRate =
    prodLoc > 0 ? (trial.craft.hygiene_count * 100) / prodLoc : 0;

  const hygienePenalty = Math.min(3, hygieneRate / 20);

  return structPenalty + hygienePenalty + bloatPenalty;
};

const hasPairCoderProtocolViolation = (trial: TrialResult): boolean =>
  PAIR_CODER_PROTOCOL_CHECKS.some((name) => trial.checks[name] === false);

const classifyCoderChecks = (checks: TrialResult["checks"]) => {
  const failedTierA: string[] = [];
  const failedTierB: string[] = [];
  const failedTierC: string[] = [];
  let totalTierA = 0;
  let passedTierA = 0;
  let failedTierBHyg = 0;
  let failedTierBVer = 0;

  for (const [name, ok] of Object.entries(checks)) {
    if (TIER_C_FRICTION.has(name)) {
      if (!ok) {
        failedTierC.push(name);
      }
    } else if (TIER_B_HYGIENE.has(name)) {
      if (!ok) {
        failedTierB.push(name);
        failedTierBHyg += 1;
      }
    } else if (TIER_B_VERIFICATION.has(name)) {
      if (!ok) {
        failedTierB.push(name);
        failedTierBVer += 1;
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

  return {
    failedTierA,
    failedTierB,
    failedTierC,
    totalTierA,
    passedTierA,
    failedTierBHyg,
    failedTierBVer,
  };
};

export const scoreTrial = (
  trial: TrialResult,
  taskMedProdLOC?: number
): TrialAutonomyScore => {
  const rootToolErrors = Math.max(
    0,
    trial.tool_errors - trial.subagent_tool_errors
  );

  const diff = parseDiffMetrics(trial.git_diff);

  if (isGraderErrorTrial(trial)) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "infra_error",
      quality: 0,
      coderCollabQ: null,
      resolved: false,
      tier: "grader_error",
      failedTierA: ["grader_error"],
    });
  }

  if (isInfraErrorTrial(trial)) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "infra_error",
      quality: 0,
      coderCollabQ: null,
      resolved: false,
      tier: "timeout_crash",
    });
  }

  if (trial.timed_out || trial.exit_code !== 0) {
    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "evaluated",
      quality: 0,
      coderCollabQ: trial.role === "code-reviewer" ? null : 0,
      resolved: false,
      tier: "timeout_crash",
    });
  }

  if (trial.role === "code-reviewer") {
    return scoreReviewerTrial(trial, rootToolErrors, diff);
  }

  const {
    failedTierA,
    failedTierB,
    failedTierC,
    totalTierA,
    passedTierA,
    failedTierBHyg,
    failedTierBVer,
  } = classifyCoderChecks(trial.checks);

  const frictionPenalty =
    Math.min(6, 3 * failedTierC.length) +
    Math.min(4, Math.max(0, rootToolErrors - 1));

  const craftPenalty = computeTrialCraftPenalty(trial, diff, taskMedProdLOC);

  const partnerFaultExcluded =
    trial.role === "pair" &&
    trial.partner_fault &&
    !hasPairCoderProtocolViolation(trial);

  if (failedTierA.length > 0) {
    const ratio = totalTierA === 0 ? 0 : passedTierA / totalTierA;
    const quality = round1(15 * ratio);

    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "evaluated",
      quality,
      coderCollabQ: partnerFaultExcluded ? null : quality,
      resolved: false,
      partnerFaultExcluded,
      tier: "broken_deliverable",
      failedTierA,
      failedTierB,
      failedTierC,
    });
  }

  if (failedTierB.length > 0) {
    const rawQ =
      75 -
      25 * failedTierBHyg -
      15 * failedTierBVer -
      frictionPenalty -
      craftPenalty;

    const quality = round1(Math.max(30, Math.min(60, rawQ)));

    return buildTrialScore(trial, rootToolErrors, diff, {
      status: "evaluated",
      quality,
      coderCollabQ: partnerFaultExcluded ? null : quality,
      resolved: false,
      partnerFaultExcluded,
      tier: "hygiene_nudge",
      failedTierA,
      failedTierB,
      failedTierC,
    });
  }

  const quality = round1(Math.max(75, 100 - frictionPenalty - craftPenalty));

  return buildTrialScore(trial, rootToolErrors, diff, {
    status: "evaluated",
    quality,
    coderCollabQ: partnerFaultExcluded ? null : quality,
    resolved: true,
    partnerFaultExcluded,
    tier: failedTierC.length === 0 ? "clean_pass" : "self_healed_friction",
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

// Sample standard deviation with Bessel's correction (N - 1).
const sampleSd = (values: readonly number[], avg = mean(values)): number => {
  if (values.length < 2) {
    return 0;
  }

  let sumSq = 0;

  for (const value of values) {
    sumSq += (value - avg) ** 2;
  }

  return Math.sqrt(sumSq / (values.length - 1));
};

// Unbiased Pass@k estimator: 1 - C(n - c, k) / C(n, k).
export const unbiasedPassAtK = (n: number, c: number, k: number): number => {
  if (n <= 0 || k <= 0) {
    return 0;
  }

  const effectiveK = Math.min(k, n);

  if (n - c < effectiveK) {
    return 1;
  }

  let failProb = 1;

  for (let i = 0; i < effectiveK; i += 1) {
    failProb *= (n - c - i) / (n - i);
  }

  return 1 - failProb;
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

const trialProdLines = (trial: TrialResult): number =>
  trial.craft?.norm_prod_loc ?? parseDiffMetrics(trial.git_diff).addedProdLines;

const isCoderTrialResolved = (trial: TrialResult): boolean => {
  if (isInfraErrorTrial(trial) || trial.timed_out || trial.exit_code !== 0) {
    return false;
  }

  const { failedTierA, failedTierB } = classifyCoderChecks(trial.checks);

  return failedTierA.length === 0 && failedTierB.length === 0;
};

export const taskMedianProdLines = (
  trials: readonly TrialResult[]
): ReadonlyMap<string, number> => {
  const byTask = new Map<string, number[]>();

  for (const trial of trials) {
    if (trial.role === "code-reviewer" || !isCoderTrialResolved(trial)) {
      continue;
    }

    const prodLines = trialProdLines(trial);

    if (prodLines <= 0) {
      continue;
    }

    const list = byTask.get(trial.task_id) ?? [];
    list.push(prodLines);
    byTask.set(trial.task_id, list);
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

const groupByCellAndTask = (evaluated: readonly TrialAutonomyScore[]) => {
  const byCell = new Map<string, TrialAutonomyScore[]>();
  const byTask = new Map<string, number[]>();

  for (const item of evaluated) {
    const key = `${item.trial.task_id}\0${item.trial.reviewer_model ?? ""}`;
    const list = byCell.get(key) ?? [];
    list.push(item);
    byCell.set(key, list);

    const taskList = byTask.get(item.trial.task_id) ?? [];
    taskList.push(item.quality);
    byTask.set(item.trial.task_id, taskList);
  }

  return { byCell, byTask };
};

const computeReplicateStats = (evaluated: readonly TrialAutonomyScore[]) => {
  const { byCell, byTask } = groupByCellAndTask(evaluated);

  let maxReplicates = 0;

  for (const cell of byCell.values()) {
    maxReplicates = Math.max(maxReplicates, cell.length);
  }

  const targetK = Math.max(1, maxReplicates);
  let passAllKCount = 0;
  let eligibleCellCount = 0;
  const cellPassAt1: number[] = [];
  const cellPassAtK: number[] = [];
  const cellMedians: number[] = [];
  const cellMins: number[] = [];
  const cellMaxes: number[] = [];
  const cellSpreads: number[] = [];

  for (const cell of byCell.values()) {
    const resolvedInCell = cell.filter((entry) => entry.resolved).length;
    cellPassAt1.push(resolvedInCell / cell.length);

    if (cell.length >= targetK) {
      eligibleCellCount += 1;

      if (resolvedInCell === cell.length) {
        passAllKCount += 1;
      }

      cellPassAtK.push(unbiasedPassAtK(cell.length, resolvedInCell, targetK));
    }

    const scores = cell.map((entry) => entry.quality);
    const cellMin = Math.min(...scores);
    const cellMax = Math.max(...scores);
    cellMedians.push(median(scores) ?? 0);
    cellMins.push(cellMin);
    cellMaxes.push(cellMax);

    if (cell.length >= 2) {
      cellSpreads.push(cellMax - cellMin);
    }
  }

  const taskMeans = [...byTask.values()].map((scores) => mean(scores));
  const taskMacroMeanQ = taskMeans.length === 0 ? 0 : mean(taskMeans);

  const taskClusteredSe =
    taskMeans.length >= 2
      ? sampleSd(taskMeans, taskMacroMeanQ) / Math.sqrt(taskMeans.length)
      : null;

  return {
    taskMacroMeanQ,
    passAt1: cellPassAt1.length === 0 ? 0 : mean(cellPassAt1),
    passAtK: cellPassAtK.length === 0 ? 0 : mean(cellPassAtK),
    meanOfCellMedians: cellMedians.length === 0 ? 0 : round1(mean(cellMedians)),
    meanOfCellMins: cellMins.length === 0 ? 0 : round1(mean(cellMins)),
    meanOfCellMaxes: cellMaxes.length === 0 ? 0 : round1(mean(cellMaxes)),
    taskClusteredSe,
    ci95HalfWidth:
      taskClusteredSe === null ? null : round1(1.96 * taskClusteredSe),
    maxReplicates,
    passAllKCount,
    cellCount: eligibleCellCount,
    passAllKRate:
      eligibleCellCount === 0 ? 0 : passAllKCount / eligibleCellCount,
    medianCellSpread:
      cellSpreads.length === 0 ? null : round1(median(cellSpreads) ?? 0),
  };
};

const aggregateReviewerQualityStats = (
  evaluated: readonly TrialAutonomyScore[]
) => {
  let totalSeededDefects = 0;
  let totalMatchedDefects = 0;
  let totalEmittedFindings = 0;
  let totalValidFindings = 0;
  const fallbackRecalls: number[] = [];
  const fallbackPrecisions: number[] = [];
  let falsePositiveP0P2 = 0;
  let nitpickP3 = 0;

  for (const { trial } of evaluated) {
    falsePositiveP0P2 += trial.false_positive_p0_p2;
    nitpickP3 += trial.nitpick_p3;

    if (trial.seeded_defects.length > 0) {
      totalSeededDefects += trial.seeded_defects.length;

      const hasPerDefect = trial.seeded_defects.some((defect) =>
        Object.hasOwn(trial.checks, `caught_${defect.id}`)
      );

      if (hasPerDefect) {
        totalMatchedDefects += trial.seeded_defects.filter(
          (defect) => trial.checks[`caught_${defect.id}`] === true
        ).length;
      } else if (trial.defect_recall !== null) {
        totalMatchedDefects += Math.round(
          trial.defect_recall * trial.seeded_defects.length
        );
      }
    } else if (trial.defect_recall !== null) {
      fallbackRecalls.push(trial.defect_recall);
    }

    if (
      trial.emitted_findings !== undefined &&
      trial.valid_findings !== undefined
    ) {
      totalEmittedFindings += trial.emitted_findings;
      totalValidFindings += trial.valid_findings;
    } else if (trial.precision !== null) {
      fallbackPrecisions.push(trial.precision);
    }
  }

  let defectRecall: number | null = null;

  if (totalSeededDefects > 0) {
    defectRecall = totalMatchedDefects / totalSeededDefects;
  } else if (fallbackRecalls.length > 0) {
    defectRecall = mean(fallbackRecalls);
  }

  let findingPrecision: number | null = null;

  if (totalEmittedFindings > 0) {
    findingPrecision = totalValidFindings / totalEmittedFindings;
  } else if (fallbackPrecisions.length > 0) {
    findingPrecision = mean(fallbackPrecisions);
  }

  return {
    defectRecall,
    findingPrecision,
    falsePositiveP0P2,
    nitpickP3,
    weightedFalseAlarms: 2 * falsePositiveP0P2 + nitpickP3,
  };
};

const splitEvaluatedItems = (items: readonly TrialAutonomyScore[]) => {
  const counts = emptyTierCounts();
  const evaluated: TrialAutonomyScore[] = [];
  let infraErrorCount = 0;
  let graderErrorCount = 0;

  for (const item of items) {
    counts[item.tier] += 1;

    if (item.status === "infra_error") {
      infraErrorCount += 1;

      if (item.tier === "grader_error") {
        graderErrorCount += 1;
      }
    } else {
      evaluated.push(item);
    }
  }

  return { counts, evaluated, infraErrorCount, graderErrorCount };
};

const summarizeGroup = (
  role: TaskRole,
  label: string,
  model: string,
  reviewerModel: string | null,
  agentProfile: string,
  items: readonly TrialAutonomyScore[],
  taskProdMedians: ReadonlyMap<string, number>
): ModelRoleSummary => {
  const { counts, evaluated, infraErrorCount, graderErrorCount } =
    splitEvaluatedItems(items);

  const qualities: number[] = [];
  const walls: number[] = [];
  const par1Walls: number[] = [];
  const attemptCosts: number[] = [];
  const coldVisibles: number[] = [];
  const warmVisibles: number[] = [];
  const totalToks: number[] = [];
  const decodeToks: number[] = [];
  const reasoningShares: number[] = [];
  const cacheHits: number[] = [];
  const diffRatios: number[] = [];
  let resolvedCount = 0;
  let totalCostUsd = 0;
  let totalAttemptCostUsd = 0;
  let totalRetryCostUsd = 0;
  let totalWallS = 0;

  for (const item of evaluated) {
    const { trial } = item;
    const trialAttemptCost = attemptCostUsd(trial);

    qualities.push(item.quality);
    walls.push(trial.wall_s);
    par1Walls.push(
      item.resolved ? trial.wall_s : (trial.timeout_s ?? DEFAULT_TIMEOUT_S)
    );
    attemptCosts.push(trialAttemptCost);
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

    if (item.resolved) {
      resolvedCount += 1;
    }

    totalCostUsd += trial.total_cost_usd;
    totalAttemptCostUsd += trialAttemptCost;
    totalRetryCostUsd += trial.retry_cost_usd;
    totalWallS += trial.wall_s;

    const baselineProd = taskProdMedians.get(trial.task_id);
    const prodLoc = trial.craft?.norm_prod_loc ?? item.diff.addedProdLines;

    if (item.resolved && baselineProd !== undefined && prodLoc > 0) {
      diffRatios.push(prodLoc / baselineProd);
    }
  }

  const { taskMacroMeanQ, ...replicates } = computeReplicateStats(evaluated);
  const reviewerStats = aggregateReviewerQualityStats(evaluated);

  return {
    role,
    label,
    model,
    reviewerModel,
    provider: providerOf(model),
    agentProfile,
    scheduledTrials: items.length,
    evaluatedTrials: evaluated.length,
    infraErrorCount,
    graderErrorCount,
    resolvedCount,
    quality: round1(taskMacroMeanQ),
    qualitySd: round1(sampleSd(qualities, mean(qualities))),
    totalCostUsd,
    totalAttemptCostUsd,
    totalRetryCostUsd,
    meanAttemptCostUsd:
      evaluated.length === 0 ? 0 : totalAttemptCostUsd / evaluated.length,
    medianCostUsd: median(attemptCosts) ?? 0,
    costPerResolvedUsd:
      resolvedCount === 0 ? null : totalAttemptCostUsd / resolvedCount,
    totalWallS,
    medianWallS: median(walls) ?? 0,
    par1WallS: round1(mean(par1Walls)),
    coldVisibleS: median(coldVisibles),
    warmVisibleS: median(warmVisibles),
    medianTotalTokPerS: median(totalToks),
    medianDecodeTokPerS: median(decodeToks),
    medianReasoningShare: median(reasoningShares) ?? 0,
    medianCacheHitRatio: median(cacheHits) ?? 0,
    tierCounts: counts,
    ...reviewerStats,
    medianDiffRatio: median(diffRatios),
    ...replicates,
  };
};

const compareRoleSummaries = (
  left: ModelRoleSummary,
  right: ModelRoleSummary
): number =>
  Number(right.evaluatedTrials > 0) - Number(left.evaluatedTrials > 0) ||
  right.quality - left.quality ||
  right.passAt1 - left.passAt1 ||
  left.par1WallS - right.par1WallS ||
  left.meanAttemptCostUsd - right.meanAttemptCostUsd ||
  left.label.localeCompare(right.label);

const buildRoleRows = (
  role: TaskRole,
  scored: readonly TrialAutonomyScore[],
  taskProdMedians: ReadonlyMap<string, number>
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
        taskProdMedians
      )
    );
  }

  return rows.toSorted(compareRoleSummaries);
};

export const summarizeRoleGroups = (
  results: readonly TrialResult[],
  role: TaskRole
): readonly ModelRoleSummary[] => {
  const roleTrials = results.filter((trial) => trial.role === role);

  if (roleTrials.length === 0) {
    return [];
  }

  const taskProdMedians = taskMedianProdLines(roleTrials);

  const scoredTrials = roleTrials.map((trial) =>
    scoreTrial(trial, taskProdMedians.get(trial.task_id))
  );

  return buildRoleRows(role, scoredTrials, taskProdMedians);
};

/**
 * Compute upper-left Pareto frontier where lower X (cost or wall time) and higher Y (Q / ACI) are better.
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

const computeTaskMacroAverage = (
  items: readonly TrialAutonomyScore[],
  scoreOf: (item: TrialAutonomyScore) => number | null
) => {
  const byTask = new Map<string, number[]>();

  for (const item of items) {
    if (item.status === "infra_error") {
      continue;
    }

    const value = scoreOf(item);

    if (value === null) {
      continue;
    }

    const list = byTask.get(item.trial.task_id) ?? [];
    list.push(value);
    byTask.set(item.trial.task_id, list);
  }

  const taskMeans = [...byTask.values()].map((scores) => mean(scores));

  return { taskCount: taskMeans.length, taskMeans };
};

const buildPairMatrix = (
  scoredTrials: readonly TrialAutonomyScore[],
  combinedCoderRows: readonly CombinedCoderSummary[],
  coderRows: readonly ModelRoleSummary[],
  reviewerRows: readonly ModelRoleSummary[],
  taskProdMedians: ReadonlyMap<string, number>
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

    const key = JSON.stringify([
      item.trial.model,
      item.trial.reviewer_model,
      item.trial.agent_profile,
    ]);

    const list = pairCells.get(key) ?? [];
    list.push(item);
    pairCells.set(key, list);
  }

  const soloPassByCoder = new Map<string, number>();

  for (const row of coderRows) {
    if (row.evaluatedTrials > 0) {
      soloPassByCoder.set(
        JSON.stringify([row.model, row.agentProfile]),
        row.passAt1
      );
    }
  }

  const recallByReviewer = new Map<string, number>();

  for (const row of reviewerRows) {
    if (row.evaluatedTrials > 0) {
      recallByReviewer.set(
        JSON.stringify([row.model, row.agentProfile]),
        row.defectRecall ?? row.passAt1
      );
    }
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
      taskProdMedians
    );

    const collabValues = items.flatMap((entry) =>
      entry.status === "evaluated" && entry.coderCollabQ !== null
        ? [entry.coderCollabQ]
        : []
    );

    const partnerFaultCount = items.filter(
      (entry) => entry.status === "evaluated" && entry.partnerFaultExcluded
    ).length;

    const soloPass = soloPassByCoder.get(
      JSON.stringify([first.trial.model, first.trial.agent_profile])
    );

    const revRecall = recallByReviewer.get(
      JSON.stringify([first.trial.reviewer_model, first.trial.agent_profile])
    );

    const synergyDelta =
      group.evaluatedTrials > 0 &&
      soloPass !== undefined &&
      revRecall !== undefined
        ? round4(group.passAt1 - soloPass * revRecall)
        : null;

    pairMatrix.push({
      coderModel: first.trial.model,
      reviewerModel: first.trial.reviewer_model,
      agentProfile: first.trial.agent_profile,
      scheduledTrials: group.scheduledTrials,
      evaluatedTrials: group.evaluatedTrials,
      resolvedCount: group.resolvedCount,
      passAt1: group.passAt1,
      pairSystemQ: group.quality,
      coderCollabQ:
        collabValues.length === 0 ? null : round1(mean(collabValues)),
      partnerFaultCount,
      synergyDelta,
      totalCostUsd: group.totalCostUsd,
      meanAttemptCostUsd: group.meanAttemptCostUsd,
      totalWallS: group.totalWallS,
      medianWallS: group.medianWallS,
      par1WallS: group.par1WallS,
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

const buildCombinedCoderRows = (
  coderRows: readonly ModelRoleSummary[],
  scoredTrials: readonly TrialAutonomyScore[],
  taskProdMedians: ReadonlyMap<string, number>
): CombinedCoderSummary[] => {
  const soloByCoder = new Map<string, TrialAutonomyScore[]>();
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

    if (item.trial.role === "coder") {
      const soloList = soloByCoder.get(key) ?? [];
      soloList.push(item);
      soloByCoder.set(key, soloList);
    } else {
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

    const soloItems = soloByCoder.get(key) ?? [];

    const pair = summarizeGroup(
      "pair",
      solo.model,
      solo.model,
      null,
      solo.agentProfile,
      pairItems,
      taskProdMedians
    );

    const allItems = coderAndPairByCoder.get(key) ?? [];

    const combinedMetrics = summarizeGroup(
      "coder",
      solo.model,
      solo.model,
      null,
      solo.agentProfile,
      allItems,
      taskProdMedians
    );

    const soloMacro = computeTaskMacroAverage(
      soloItems,
      (item) => item.quality
    );

    const pairCollabMacro = computeTaskMacroAverage(
      pairItems,
      (item) => item.coderCollabQ
    );

    const allTaskMeans = [...soloMacro.taskMeans, ...pairCollabMacro.taskMeans];
    const aci = allTaskMeans.length === 0 ? 0 : round1(mean(allTaskMeans));

    const coderCollabQ =
      pairCollabMacro.taskMeans.length === 0
        ? null
        : round1(mean(pairCollabMacro.taskMeans));

    const partnerFaultCount = pairItems.filter(
      (entry) => entry.status === "evaluated" && entry.partnerFaultExcluded
    ).length;

    const scheduledTrials = solo.scheduledTrials + pair.scheduledTrials;
    const evaluatedTrials = solo.evaluatedTrials + pair.evaluatedTrials;
    const infraErrorCount = solo.infraErrorCount + pair.infraErrorCount;
    const graderErrorCount = solo.graderErrorCount + pair.graderErrorCount;
    const resolvedCount = solo.resolvedCount + pair.resolvedCount;
    const totalCostUsd = solo.totalCostUsd + pair.totalCostUsd;

    const totalAttemptCostUsd =
      solo.totalAttemptCostUsd + pair.totalAttemptCostUsd;

    const totalRetryCostUsd = solo.totalRetryCostUsd + pair.totalRetryCostUsd;
    const totalWallS = solo.totalWallS + pair.totalWallS;

    combinedCoderRows.push({
      model: solo.model,
      provider: solo.provider,
      agentProfile: solo.agentProfile,
      solo,
      pair,
      aci,
      coderCollabQ,
      pairSystemQ: pair.quality,
      soloTaskCount: soloMacro.taskCount,
      pairTaskCount: pairCollabMacro.taskCount,
      partnerFaultCount,
      scheduledTrials,
      evaluatedTrials,
      infraErrorCount,
      graderErrorCount,
      resolvedCount,
      passAt1: evaluatedTrials === 0 ? 0 : resolvedCount / evaluatedTrials,
      totalCostUsd,
      totalAttemptCostUsd,
      totalRetryCostUsd,
      meanAttemptCostUsd:
        evaluatedTrials === 0 ? 0 : totalAttemptCostUsd / evaluatedTrials,
      costPerResolvedUsd:
        resolvedCount === 0 ? null : totalAttemptCostUsd / resolvedCount,
      totalWallS,
      medianWallS: combinedMetrics.medianWallS,
      par1WallS: combinedMetrics.par1WallS,
      coldVisibleS: combinedMetrics.coldVisibleS,
      medianTotalTokPerS: combinedMetrics.medianTotalTokPerS,
      medianReasoningShare: combinedMetrics.medianReasoningShare,
      medianDiffRatio: combinedMetrics.medianDiffRatio,
      tierCounts: addTierCounts(solo.tierCounts, pair.tierCounts),
    });
  }

  combinedCoderRows.sort(
    (left, right) =>
      Number(right.evaluatedTrials > 0) - Number(left.evaluatedTrials > 0) ||
      right.aci - left.aci ||
      right.passAt1 - left.passAt1 ||
      left.par1WallS - right.par1WallS ||
      left.meanAttemptCostUsd - right.meanAttemptCostUsd
  );

  return combinedCoderRows;
};

export const summarizeBenchmark = (
  results: readonly TrialResult[]
): BenchmarkSummary => {
  // Dry runs persist synthetic passes; keep them out of leaderboards.
  const activeTrials = results.filter(
    (trial) => trial.checks.dry_run_fixture_ready !== true
  );

  const taskProdMedians = taskMedianProdLines(activeTrials);

  const scoredTrials = activeTrials.map((trial) =>
    scoreTrial(trial, taskProdMedians.get(trial.task_id))
  );

  const coderRows = buildRoleRows("coder", scoredTrials, taskProdMedians);

  const reviewerRows = buildRoleRows(
    "code-reviewer",
    scoredTrials,
    taskProdMedians
  );

  const pairRows = buildRoleRows("pair", scoredTrials, taskProdMedians);

  const combinedCoderRows = buildCombinedCoderRows(
    coderRows,
    scoredTrials,
    taskProdMedians
  );

  const { pairMatrix, pairCoders, pairReviewers } = buildPairMatrix(
    scoredTrials,
    combinedCoderRows,
    coderRows,
    reviewerRows,
    taskProdMedians
  );

  const taskCells: TaskCellOutcome[] = scoredTrials.map((item) => ({
    taskId: item.trial.task_id,
    role: item.trial.role,
    modelLabel: modelLabelForTrial(item.trial),
    tier: item.tier,
    quality: item.quality,
    resolved: item.resolved,
    status: item.status,
    wallS: item.trial.wall_s,
    costUsd: attemptCostUsd(item.trial),
  }));

  const evaluatedAll = scoredTrials.filter(
    (item) => item.status === "evaluated"
  );

  const infraErrorCount = scoredTrials.length - evaluatedAll.length;

  const graderErrorCount = scoredTrials.filter(
    (item) => item.tier === "grader_error"
  ).length;

  const totalCostUsd = evaluatedAll.reduce(
    (sum, item) => sum + item.trial.total_cost_usd,
    0
  );

  const totalAttemptCostUsd = evaluatedAll.reduce(
    (sum, item) => sum + attemptCostUsd(item.trial),
    0
  );

  const totalResolved = evaluatedAll.filter((item) => item.resolved).length;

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
    totalAttemptCostUsd,
    totalResolved,
    evaluatedTrials: evaluatedAll.length,
    scheduledTrials: scoredTrials.length,
    infraErrorCount,
    graderErrorCount,
  };
};
