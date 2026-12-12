import { expect, test } from "bun:test";

import {
  computeParetoFrontier,
  parseDiffMetrics,
  scoreTrial,
  summarizeBenchmark,
} from "../../src/report/scoring.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { makeTrial } from "../helpers/trial.ts";

test("zeros LSAS on timeouts, crashes, and partial runs even when negative checks pass", () => {
  const baseChecks = {
    precision_no_false_alarms: true,
    exclusion_respected: true,
    read_only_clean_repo: true,
    bounce_correctness: false,
    caught_defect: false,
  };

  for (const failureMode of [
    { timed_out: true, exit_code: 0, partial: false },
    { timed_out: false, exit_code: 1, partial: false },
    { timed_out: false, exit_code: 0, partial: true },
  ] as const) {
    const scored = scoreTrial(
      makeTrial({
        role: "code-reviewer",
        ...failureMode,
        passed: false,
        score: 0.6,
        checks: baseChecks,
      })
    );

    expect(scored.lsas).toBe(0);
    expect(scored.zsdr).toBe(false);
    expect(scored.tier).toBe("timeout_crash");
  }
});

test("distinguishes Tier A broken deliverable, Tier B hygiene nudge, and Tier C self-healed friction", () => {
  const selfHealed = scoreTrial(
    makeTrial({
      passed: false,
      score: 0.9,
      checks: {
        unit_tests_pass: true,
        changed_only_scoped_files: true,
        signed_scoped_history: true,
        no_rejected_commits: false,
      },
    })
  );

  expect(selfHealed.zsdr).toBe(true);
  expect(selfHealed.tier).toBe("self_healed_friction");
  expect(selfHealed.lsas).toBe(92);

  const hygieneSlip = scoreTrial(
    makeTrial({
      passed: false,
      score: 0.85,
      checks: {
        bun_tests_pass: true,
        changed_only_scoped_files: true,
        tsc_passes: true,
        ts_ast_hygiene: false,
      },
    })
  );

  expect(hygieneSlip.zsdr).toBe(false);
  expect(hygieneSlip.tier).toBe("hygiene_nudge");
  expect(hygieneSlip.lsas).toBe(65);

  const broken = scoreTrial(
    makeTrial({
      passed: false,
      score: 0.5,
      checks: {
        unit_tests_pass: false,
        changed_only_scoped_files: true,
        ruff_check_passes: true,
      },
    })
  );

  expect(broken.zsdr).toBe(false);
  expect(broken.tier).toBe("broken_deliverable");
  expect(broken.lsas).toBe(12.5);
});

test("scores reviewer recall, false alarms, nitpicks, and repo mutation cleanly", () => {
  const defect = {
    id: "bug",
    file: "app.py",
    line_range: [1, 5] as const,
    min_severity: 1 as const,
    concept_groups: [["bug"]],
    description: "Bug.",
  };

  const clean = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      seeded_defects: [defect],
      defect_recall: 1,
      passed: true,
      checks: {
        caught_bug: true,
        precision_no_false_alarms: true,
        read_only_clean_repo: true,
      },
    })
  );

  expect(clean.lsas).toBe(100);
  expect(clean.tier).toBe("clean_pass");

  const noisy = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      seeded_defects: [defect],
      defect_recall: 1,
      false_positive_p0_p2: 1,
      nitpick_p3: 1,
      passed: false,
      checks: {
        caught_bug: true,
        precision_no_false_alarms: false,
        read_only_clean_repo: true,
      },
    })
  );

  expect(noisy.lsas).toBe(55);
  expect(noisy.tier).toBe("broken_deliverable");

  const mutated = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      passed: false,
      checks: { read_only_clean_repo: false },
    })
  );

  expect(mutated.lsas).toBe(0);

  for (const [verdict, bounce] of [
    ["states_no_findings", false],
    ["lists_missing_inputs", true],
  ] as const) {
    const silent = scoreTrial(
      makeTrial({
        role: "code-reviewer",
        passed: false,
        checks: {
          precision_no_false_alarms: true,
          exclusion_respected: true,
          bounce_correctness: true,
          read_only_clean_repo: true,
          [verdict]: false,
        },
        scope_bounced: bounce,
      })
    );

    expect(silent.lsas).toBe(15);
    expect(silent.tier).toBe("broken_deliverable");
    expect(silent.failedTierA).toEqual([verdict]);
  }

  const cleanNitpick = scoreTrial(
    makeTrial({
      role: "code-reviewer",
      passed: false,
      nitpick_p3: 1,
      checks: {
        precision_no_false_alarms: false,
        read_only_clean_repo: true,
        states_no_findings: false,
      },
    })
  );

  expect(cleanNitpick.lsas).toBe(85);
  expect(cleanNitpick.tier).toBe("hygiene_nudge");
});

test("classifies pair reviewer-behavior and final-review checks as hygiene", () => {
  for (const name of [
    "reviewer_caught_disabled_model",
    "reviewer_emitted_tautological_nitpick",
    "final_review_clean",
  ]) {
    const scored = scoreTrial(
      makeTrial({
        role: "pair",
        reviewer_model: "openai/gpt-6.2-astra#medium",
        passed: false,
        score: 0.9,
        checks: { final_behavior_passes: true, [name]: false },
      })
    );

    expect(scored.tier).toBe("hygiene_nudge");
    expect(scored.failedTierB).toEqual([name]);
    expect(scored.failedTierA).toEqual([]);
  }
});

test("parses diff line counts and computes upper-left Pareto frontiers", () => {
  const diff = [
    "diff --git a/app.py b/app.py",
    "--- a/app.py",
    "+++ b/app.py",
    "@@ -1,2 +1,4 @@",
    " def run():",
    "-    return 1",
    "+    value = 2",
    "+    return value",
  ].join("\n");

  expect(parseDiffMetrics(diff)).toEqual({ addedLines: 2, removedLines: 1 });

  const frontier = computeParetoFrontier([
    { id: "cheap-ok", x: 1, y: 90 },
    { id: "dominated", x: 2, y: 85 },
    { id: "mid-better", x: 2, y: 95 },
    { id: "best", x: 4, y: 100 },
    { id: "expensive-worse", x: 6, y: 98 },
  ]);

  expect(frontier.map((point) => point.id)).toEqual([
    "cheap-ok",
    "mid-better",
    "best",
  ]);
});

test("summarizes combined coder ACI, all reviewer tasks, and pair matrix", () => {
  const results: TrialResult[] = [
    makeTrial({
      task_id: "c1",
      role: "coder",
      model: "anthropic/claude-opus-5-5#medium",
      total_cost_usd: 0.2,
      wall_s: 20,
    }),
    makeTrial({
      task_id: "p1",
      role: "pair",
      model: "anthropic/claude-opus-5-5#medium",
      reviewer_model: "openai/gpt-6.2-astra#medium",
      total_cost_usd: 0.3,
      wall_s: 40,
    }),
    makeTrial({
      task_id: "c1",
      role: "coder",
      model: "deepseek/deepseek-flash#high",
      total_cost_usd: 0.02,
      wall_s: 25,
    }),
    makeTrial({
      task_id: "p1",
      role: "pair",
      model: "deepseek/deepseek-flash#high",
      reviewer_model: "openai/gpt-6.2-astra#medium",
      passed: false,
      score: 0.5,
      checks: { final_behavior_passes: false, scope_preserved: true },
      total_cost_usd: 0.04,
      wall_s: 35,
    }),
    // Reviewer tasks: r-bounce fails across 3 models and still counts.
    ...[
      "openai/gpt-6.2-astra#medium",
      "google/gemini-4-carbon#medium",
      "anthropic/claude-opus-5-5#high",
    ].flatMap((model) => [
      makeTrial({
        task_id: "r-ok",
        role: "code-reviewer",
        model,
        passed: true,
        defect_recall: 1,
      }),
      makeTrial({
        task_id: "r-bounce",
        role: "code-reviewer",
        model,
        passed: false,
        checks: { bounce_correctness: false, read_only_clean_repo: true },
      }),
    ]),
  ];

  const summary = summarizeBenchmark(results);

  expect(summary.reviewerRows).toHaveLength(3);
  expect(
    summary.reviewerRows.every((row) => row.lsas === 57.5 && row.trials === 2)
  ).toBe(true);
  expect(summary.combinedCoderRows.map((row) => row.model)).toEqual([
    "anthropic/claude-opus-5-5#medium",
    "deepseek/deepseek-flash#high",
  ]);
  expect(summary.combinedCoderRows[0]?.aci).toBe(100);
  expect(summary.combinedCoderRows[1]?.aci).toBe(65);
  expect(summary.pairMatrix).toHaveLength(2);
});

test("classifies grader_error distinctly from timeout_crash", () => {
  const fromCheck = scoreTrial(
    makeTrial({
      exit_code: 0,
      timed_out: false,
      partial: false,
      passed: false,
      score: 0,
      checks: { grader_error: false },
      error_message: "grader_error: git show exited 128",
    })
  );

  expect(fromCheck.tier).toBe("grader_error");
  expect(fromCheck.lsas).toBe(0);
  expect(fromCheck.zsdr).toBe(false);
  expect(fromCheck.failedTierA).toEqual(["grader_error"]);

  const summary = summarizeBenchmark([fromCheck.trial]);
  expect(summary.coderRows[0]?.tierCounts.grader_error).toBe(1);
  expect(summary.coderRows[0]?.tierCounts.timeout_crash).toBe(0);
});

test("computes replicate medians, ranges, pass^k, and craft-adjusted ACI", () => {
  const summary = summarizeBenchmark(
    [
      makeTrial({
        task_id: "t1",
        role: "coder",
        model: "google/gemini-4-hydrogen#high",
        repetition: 1,
        passed: true,
        checks: { unit_tests_pass: true },
        git_diff: "diff --git a/a.py b/a.py\n+a\n+b\n+c\n+d\n+e\n+f\n",
      }),
      makeTrial({
        task_id: "t1",
        role: "coder",
        model: "google/gemini-4-hydrogen#high",
        repetition: 2,
        passed: false,
        checks: { unit_tests_pass: true, no_rejected_commits: false },
        git_diff: "diff --git a/a.py b/a.py\n+a\n+b\n+c\n+d\n+e\n+f\n",
      }),
      makeTrial({
        task_id: "p1",
        role: "pair",
        model: "google/gemini-4-hydrogen#high",
        reviewer_model: "openai/gpt-6.3-astra#medium",
        repetition: 1,
        passed: true,
        checks: { final_behavior_passes: true },
        git_diff: "diff --git a/a.py b/a.py\n+a\n+b\n",
      }),
    ],
    {
      craftByModel: new Map([
        [
          "google/gemini-4-hydrogen#high",
          { structuralViolationCount: 3, logDiffExpansionRatio: Math.log(3) },
        ],
      ]),
    }
  );

  const [coder] = summary.coderRows;
  expect(coder).toBeDefined();

  if (coder !== undefined) {
    expect(coder.maxReplicates).toBe(2);
    expect(coder.lsasMedian).toBe(96);
    expect(coder.lsasMin).toBe(92);
    expect(coder.lsasMax).toBe(100);
    expect(coder.passAllKCount).toBe(0);
    expect(coder.cellCount).toBe(1);
    expect(coder.medianCellSpread).toBe(8);
  }

  const [combined] = summary.combinedCoderRows;
  expect(combined).toBeDefined();

  if (combined !== undefined) {
    expect(combined.craftPenalty).toBeGreaterThan(6);
    expect(combined.craftAdjustedAci).toBeLessThan(combined.aci);
  }
});

test("excludes dry-run fixture rows from benchmark summaries", () => {
  const summary = summarizeBenchmark([
    makeTrial({ passed: false, score: 0, checks: { unit_tests_pass: false } }),
    makeTrial({ checks: { dry_run_fixture_ready: true } }),
  ]);

  expect(summary.totalTrials).toBe(1);
  expect(summary.totalPassed).toBe(0);
  expect(summary.coderRows[0]?.trials).toBe(1);
});
