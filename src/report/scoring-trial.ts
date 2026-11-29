import type { TrialResult } from "../runner/types.ts";

export type FailureTier =
  | "clean_pass"
  | "self_healed_friction"
  | "hygiene_nudge"
  | "broken_deliverable"
  | "timeout_crash";

interface DiffMetrics {
  readonly addedLines: number;
  readonly removedLines: number;
}

export interface TrialAutonomyScore {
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

export const parseDiffMetrics = (gitDiff: string): DiffMetrics => {
  let addedLines = 0;
  let removedLines = 0;
  let inHunk = false;

  for (const line of gitDiff.split("\n")) {
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }

    if (line.startsWith("diff --git ") || line.startsWith("## ")) {
      inHunk = false;
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      addedLines += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removedLines += 1;
    }
  }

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
