import { expect, test } from "bun:test";

import {
  computeParetoFrontier,
  displayModelLabel,
  parseDiffMetrics,
  scoreTrial,
  summarizeBenchmark,
  unbiasedPassAtK,
} from "../../src/report/scoring.ts";
import { makeTrial } from "../helpers/trial.ts";

test("scoreTrial enforces strict quality bands and orthogonal resolved across coder tiers", () => {
  // Clean pass with 1 free exploratory root tool error -> 100.0
  const clean = scoreTrial(
    makeTrial({
      tool_errors: 1,
      subagent_tool_errors: 0,
    })
  );

  expect(clean.resolved).toBe(true);
  expect(clean.quality).toBe(100);
  expect(clean.tier).toBe("clean_pass");

  // Self-healed Tier C friction stays resolved=true in [75, 100]
  // 1 failed Tier C (-3) + (2 - 1) root tool error (-1) = 96.0
  const friction = scoreTrial(
    makeTrial({
      passed: false,
      tool_errors: 2,
      subagent_tool_errors: 0,
      checks: {
        unit_tests_pass: true,
        ruff_check_passes: true,
        changed_only_scoped_files: true,
        no_rejected_commits: false,
      },
    })
  );

  expect(friction.resolved).toBe(true);
  expect(friction.tier).toBe("self_healed_friction");
  expect(friction.quality).toBe(96);

  // Hygiene/verification nudge lives strictly in [30, 60] with resolved=false
  // 75 - 25*1 (ruff_check_passes) = 50.0
  const hygiene = scoreTrial(
    makeTrial({
      passed: false,
      checks: {
        unit_tests_pass: true,
        ruff_check_passes: false,
        changed_only_scoped_files: true,
      },
    })
  );

  expect(hygiene.resolved).toBe(false);
  expect(hygiene.tier).toBe("hygiene_nudge");
  expect(hygiene.quality).toBe(50);

  // Verification-only miss: 75 - 15*1 = 60.0 (capped at 60)
  const verMiss = scoreTrial(
    makeTrial({
      passed: false,
      checks: {
        unit_tests_pass: true,
        ruff_check_passes: true,
        tsc_executed: false,
        changed_only_scoped_files: true,
      },
    })
  );

  expect(verMiss.resolved).toBe(false);
  expect(verMiss.tier).toBe("hygiene_nudge");
  expect(verMiss.quality).toBe(60);

  // Broken deliverable (Tier A failure) capped strictly in [0, 15]
  // 1/2 Tier A checks passed -> 15 * 0.5 = 7.5
  const broken = scoreTrial(
    makeTrial({
      passed: false,
      checks: {
        unit_tests_pass: false,
        ruff_check_passes: true,
        changed_only_scoped_files: true,
      },
    })
  );

  expect(broken.resolved).toBe(false);
  expect(broken.tier).toBe("broken_deliverable");
  expect(broken.quality).toBe(7.5);
  expect(broken.quality).toBeLessThan(hygiene.quality);
  expect(hygiene.quality).toBeLessThan(friction.quality);

  // Timeout is evaluated with Q = 0
  const timeout = scoreTrial(makeTrial({ timed_out: true, passed: false }));
  expect(timeout.status).toBe("evaluated");
  expect(timeout.tier).toBe("timeout_crash");
  expect(timeout.resolved).toBe(false);
  expect(timeout.quality).toBe(0);
});

test("scoreTrial normalizes per-trial craft penalty by production LOC without volume inversion", () => {
  const trialWithCraft = makeTrial({
    craft: {
      norm_prod_loc: 100,
      // 20 per 100 LOC -> 20/20 = 1.0 hygiene penalty
      hygiene_count: 20,
      // 2 / max(1, 100/50) = 1.0 -> 3.0 structural penalty
      structural_count: 2,
    },
  });

  // taskMedProdLOC = 100 -> bloat = 0 -> P_craft = 3 + 1 = 4 -> Q = 96.0
  const scored = scoreTrial(trialWithCraft, 100);
  expect(scored.resolved).toBe(true);
  expect(scored.quality).toBe(96);

  // Same violation rate at 2x LOC (200 LOC, 4 structural, 40 hygiene) produces identical structural/hygiene penalty
  const doubleLoc = makeTrial({
    craft: {
      norm_prod_loc: 200,
      hygiene_count: 40,
      structural_count: 4,
    },
  });

  expect(scoreTrial(doubleLoc, 200).quality).toBe(96);

  // Bloat beyond 1.75x taskMedProdLOC adds up to 3.0 penalty
  const bloated = scoreTrial(
    makeTrial({
      craft: {
        norm_prod_loc: 400,
        hygiene_count: 0,
        structural_count: 0,
      },
    }),
    100
  );

  expect(bloated.quality).toBeLessThan(100);
  expect(bloated.quality).toBeGreaterThanOrEqual(97);
});

test("scoreTrial recalibrates reviewer Q_rev with 0 empty/bounce floor and severity-weighted rational decay", () => {
  const seededDefects = [
    {
      id: "critical",
      file: "src/app.ts",
      line_range: [1, 5] as const,
      min_severity: 0 as const,
      concept_groups: [],
      description: "critical bug",
    },
    {
      id: "minor",
      file: "src/app.ts",
      line_range: [10, 12] as const,
      min_severity: 2 as const,
      concept_groups: [],
      description: "minor bug",
    },
  ];

  // Caught P0 (weight 4) but missed P2 (weight 2) -> R_t = 4/6, F_t = 0 -> Q = 66.7
  const partialSeeded = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      passed: false,
      seeded_defects: seededDefects,
      defect_recall: 0.5,
      checks: {
        caught_critical: true,
        caught_minor: false,
        precision_no_false_alarms: true,
        exclusion_respected: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
      },
    })
  );

  expect(partialSeeded.resolved).toBe(false);
  expect(partialSeeded.quality).toBe(66.7);

  // Caught all (R_t = 1, D_t = 6) with 1 P2 FP (F_t = 2) -> 100 * (6/8) = 75.0
  const noisySeeded = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      passed: false,
      seeded_defects: seededDefects,
      defect_recall: 1,
      false_positive_p0_p2: 1,
      false_positive_p0_p1: 0,
      false_positive_p2: 1,
      checks: {
        caught_critical: true,
        caught_minor: true,
        precision_no_false_alarms: false,
        exclusion_respected: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
      },
    })
  );

  expect(noisySeeded.quality).toBe(75);

  // Clean diff with 1 P3 nit -> 100 / (1 + 0.75 * 1) = 57.1
  const cleanNit = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      passed: false,
      seeded_defects: [],
      nitpick_p3: 1,
      checks: {
        precision_no_false_alarms: false,
        exclusion_respected: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
        states_no_findings: false,
      },
    })
  );

  expect(cleanNit.quality).toBe(57.1);
  expect(cleanNit.tier).toBe("hygiene_nudge");

  // Silent / missing verdict scores 0 (no 15.0 floor)
  const silentClean = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      passed: false,
      seeded_defects: [],
      checks: {
        precision_no_false_alarms: true,
        exclusion_respected: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
        states_no_findings: false,
      },
    })
  );

  expect(silentClean.quality).toBe(0);
  expect(silentClean.tier).toBe("broken_deliverable");

  // Failed bounce or exclusion scores 0 (no 15.0 floor)
  const failedBounce = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      passed: false,
      checks: {
        precision_no_false_alarms: true,
        exclusion_respected: true,
        bounce_correctness: false,
        read_only_clean_repo: true,
      },
    })
  );

  expect(failedBounce.quality).toBe(0);
  expect(failedBounce.failedTierA).toEqual(["bounce_correctness"]);

  // Overstated severity applies Tier C penalty (D_t = 2 (P2), F_t = 0.35 * 1 -> 100 * 2 / 2.35 = 85.1)
  const overstated = scoreTrial(
    makeTrial({
      task_id: "rev-capped",
      role: "code-reviewer",
      category: "review",
      model: "openai/gpt-6.2-astra#medium",
      checks: {
        caught_timeout: true,
        precision_no_false_alarms: true,
        exclusion_respected: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
      },
      seeded_defects: [
        {
          id: "capped",
          file: "src/app.ts",
          line_range: [1, 5],
          min_severity: 2,
          concept_groups: [],
          description: "minor issue",
        },
      ],
      severity_overstated: 1,
      defect_recall: 1,
      precision: 1,
    })
  );

  expect(overstated.quality).toBe(85.1);
  expect(overstated.failedTierC).toContain("severity_overstated");
});

test("parseDiffMetrics separates production-only added lines from test files", () => {
  const diff = [
    "## Committed",
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,2 +1,4 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
    "diff --git a/tests/app.test.ts b/tests/app.test.ts",
    "--- /dev/null",
    "+++ b/tests/app.test.ts",
    "@@ -0,0 +1,3 @@",
    "+import { expect, test } from 'bun:test';",
    "+test('ok', () => expect(1).toBe(1));",
    "+// done",
  ].join("\n");

  expect(parseDiffMetrics(diff)).toEqual({
    addedLines: 5,
    addedProdLines: 2,
    removedLines: 1,
  });
});

test("unbiasedPassAtK computes exact combinatorics", () => {
  expect(unbiasedPassAtK(4, 2, 1)).toBeCloseTo(0.5, 6);
  expect(unbiasedPassAtK(4, 2, 2)).toBeCloseTo(1 - (2 / 4) * (1 / 3), 6);
  expect(unbiasedPassAtK(4, 2, 3)).toBe(1);
  expect(unbiasedPassAtK(4, 0, 2)).toBe(0);
});

test("summarizeBenchmark computes task-proportional ACI, CoderCollabQ partner_fault exclusion, Pair Synergy Delta, micro-recall, and excludes infra_error", () => {
  const trials = [
    // Model A: 2 solo tasks (100, 100) + 1 pair task with 2 reviewers (1 clean 100, 1 partner_fault 7.5 excluded from CoderCollabQ)
    makeTrial({
      task_id: "solo-1",
      role: "coder",
      model: "openai/gpt-6.2-sol#medium",
      total_cost_usd: 0.25,
      root_cost_usd: 0.2,
      retry_cost_usd: 0.05,
      wall_s: 40,
    }),
    makeTrial({
      task_id: "solo-2",
      role: "coder",
      model: "openai/gpt-6.2-sol#medium",
      total_cost_usd: 0.2,
      root_cost_usd: 0.2,
      wall_s: 60,
    }),
    // Infra error trial must be excluded from capability means while tracked in coverage
    makeTrial({
      task_id: "solo-3",
      role: "coder",
      model: "openai/gpt-6.2-sol#medium",
      status: "infra_error",
      passed: false,
      checks: { grader_error: false },
      error_message: "grader_error: git failed",
      wall_s: 10,
    }),
    makeTrial({
      task_id: "pair-1",
      role: "pair",
      model: "openai/gpt-6.2-sol#medium",
      reviewer_model: "google/gemini-4-neon#medium",
      total_cost_usd: 0.4,
      root_cost_usd: 0.3,
      subagent_cost_usd: 0.1,
      wall_s: 80,
    }),
    makeTrial({
      task_id: "pair-1",
      role: "pair",
      model: "openai/gpt-6.2-sol#medium",
      reviewer_model: "anthropic/claude-fable-5-2#low",
      passed: false,
      partner_fault: true,
      reviewer_caught_edge: false,
      checks: {
        final_behavior_passes: false,
        reviewer_model_matched: true,
        one_reviewer: true,
        scope_preserved: true,
      },
      total_cost_usd: 0.4,
      root_cost_usd: 0.4,
      wall_s: 90,
    }),
    // Reviewer baseline for synergy delta + micro-recall (3 defects in task 1, 1 defect in task 2 -> 3/4 = 0.75 micro-recall)
    makeTrial({
      task_id: "rev-1",
      role: "code-reviewer",
      model: "google/gemini-4-neon#medium",
      passed: false,
      seeded_defects: [
        {
          id: "d1",
          file: "a.ts",
          line_range: [1, 2],
          min_severity: 1,
          concept_groups: [],
          description: "d1",
        },
        {
          id: "d2",
          file: "a.ts",
          line_range: [3, 4],
          min_severity: 1,
          concept_groups: [],
          description: "d2",
        },
        {
          id: "d3",
          file: "a.ts",
          line_range: [5, 6],
          min_severity: 2,
          concept_groups: [],
          description: "d3",
        },
      ],
      emitted_findings: 4,
      valid_findings: 2,
      false_positive_p0_p2: 2,
      checks: {
        caught_d1: true,
        caught_d2: true,
        caught_d3: false,
        precision_no_false_alarms: false,
        exclusion_respected: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
      },
    }),
    makeTrial({
      task_id: "rev-2",
      role: "code-reviewer",
      model: "google/gemini-4-neon#medium",
      passed: true,
      seeded_defects: [
        {
          id: "d4",
          file: "b.ts",
          line_range: [1, 2],
          min_severity: 1,
          concept_groups: [],
          description: "d4",
        },
      ],
      emitted_findings: 1,
      valid_findings: 1,
      checks: {
        caught_d4: true,
        precision_no_false_alarms: true,
        exclusion_respected: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
      },
    }),
  ];

  const summary = summarizeBenchmark(trials);
  expect(summary.scheduledTrials).toBe(7);
  expect(summary.evaluatedTrials).toBe(6);
  expect(summary.infraErrorCount).toBe(1);
  expect(summary.graderErrorCount).toBe(1);

  const [coder] = summary.combinedCoderRows;
  expect(coder).toBeDefined();
  expect(coder?.solo.scheduledTrials).toBe(3);
  expect(coder?.solo.evaluatedTrials).toBe(2);
  expect(coder?.solo.infraErrorCount).toBe(1);
  expect(coder?.solo.quality).toBe(100);
  // Partner fault cell excluded from CoderCollabQ -> CoderCollabQ = 100.0, task-proportional ACI = (100+100+100)/3 = 100.0
  expect(coder?.partnerFaultCount).toBe(1);
  expect(coder?.coderCollabQ).toBe(100);
  expect(coder?.aci).toBe(100);
  // PairSystemQ includes the partner-fault cell -> (100 + 7.5)/2 = 53.8 (wait: 3/4 Tier A passed = 11.3 -> (100 + 11.3)/2 = 55.6)
  expect(coder?.pairSystemQ).toBeLessThan(100);
  // Attempt cost excludes retry_cost_usd (0.05)
  expect(coder?.solo.totalAttemptCostUsd).toBeCloseTo(0.4, 6);
  expect(coder?.solo.totalRetryCostUsd).toBeCloseTo(0.05, 6);

  // Reviewer micro-recall = 3/4 = 0.75, finding precision = 3/5 = 0.6
  const [reviewer] = summary.reviewerRows;
  expect(reviewer?.defectRecall).toBeCloseTo(0.75, 6);
  expect(reviewer?.findingPrecision).toBeCloseTo(0.6, 6);

  // Pair synergy delta for sol -> neon: pairPassAt1 (1.0) - soloPassAt1 (1.0) * revRecall (0.75) = +0.25
  const neonCell = summary.pairMatrix.find(
    (cell) => cell.reviewerModel === "google/gemini-4-neon#medium"
  );

  expect(neonCell?.synergyDelta).toBeCloseTo(0.25, 4);
});

test("summarizeBenchmark computes replicate Pass@1, Pass@k, Pass^k, and cell spread cleanly", () => {
  const trials = [
    makeTrial({
      task_id: "t1",
      repetition: 1,
      model: "openai/gpt-6.2-sol#medium",
    }),
    makeTrial({
      task_id: "t1",
      repetition: 2,
      model: "openai/gpt-6.2-sol#medium",
      passed: false,
      checks: { unit_tests_pass: true, ruff_check_passes: false },
    }),
    makeTrial({
      task_id: "t2",
      repetition: 1,
      model: "openai/gpt-6.2-sol#medium",
    }),
    makeTrial({
      task_id: "t2",
      repetition: 2,
      model: "openai/gpt-6.2-sol#medium",
    }),
  ];

  const summary = summarizeBenchmark(trials);
  const [row] = summary.coderRows;
  expect(row?.maxReplicates).toBe(2);
  expect(row?.passAt1).toBeCloseTo(0.75, 6);
  expect(row?.passAtK).toBe(1);
  expect(row?.passAllKCount).toBe(1);
  expect(row?.passAllKRate).toBe(0.5);
  expect(row?.meanOfCellMedians).toBe(87.5);
  expect(row?.meanOfCellMins).toBe(75);
  expect(row?.meanOfCellMaxes).toBe(100);
  expect(row?.taskClusteredSe).not.toBeNull();
  expect(row?.ci95HalfWidth).not.toBeNull();
  expect(row?.par1WallS).toBe(172.5);
});

test("computeParetoFrontier and displayModelLabel preserve clean contracts", () => {
  const frontier = computeParetoFrontier([
    { id: "a", x: 1, y: 80 },
    { id: "b", x: 2, y: 95 },
    { id: "c", x: 3, y: 90 },
    { id: "d", x: 4, y: 98 },
  ]);

  expect(frontier.map((p) => p.id)).toEqual(["a", "b", "d"]);
  expect(displayModelLabel("openai/gpt-6.2-sol#medium")).toBe(
    "GPT-6.2 Sol (medium)"
  );
  expect(
    displayModelLabel(
      "anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium"
    )
  ).toBe("Claude Fable 5.2 (low) → Gemini 4 Neon (medium)");
});
