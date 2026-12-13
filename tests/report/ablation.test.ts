import { expect, test } from "bun:test";

import {
  evaluateAblation,
  exactMcNemarPValue,
  renderAblationMarkdown,
} from "../../src/report/ablation.ts";
import { scheduleTrials } from "../../src/runner/pool.ts";
import { TASKS_BY_ID } from "../../src/tasks/index.ts";
import { makeTrial } from "../helpers/trial.ts";

test("scheduleTrials interleaves ablation conditions across repetitions", () => {
  const task = TASKS_BY_ID.get("coder-convention-autonomy");

  if (!task) {
    throw new Error("Missing coder-convention-autonomy");
  }

  const jobs = scheduleTrials({
    tasks: [task],
    coderModels: ["openai/gpt-6.3-astra#medium"],
    reviewerModels: [],
    pairReviewerModels: [],
    trialsPerCell: 2,
    conditions: [
      { label: "minimal" },
      { label: "full", agentsFile: "/tmp/full.json" },
    ],
  });

  expect(
    jobs.map((job) => `${job.repetition}:${job.agentProfile ?? "default"}`)
  ).toEqual(["1:minimal", "1:full", "2:minimal", "2:full"]);
});

test("exactMcNemarPValue computes exact two-sided binomial p-values", () => {
  expect(exactMcNemarPValue(0, 0)).toBe(1);
  expect(exactMcNemarPValue(6, 0)).toBeCloseTo(2 / 64, 4);
  expect(exactMcNemarPValue(5, 5)).toBe(1);
  expect(exactMcNemarPValue(8, 1)).toBeCloseTo((2 * (1 + 9)) / 512, 4);
});

test("evaluateAblation uses paired cluster bootstrap, McNemar + Holm-Bonferroni, and does not saturate at median 100", () => {
  // 6 tasks: 4 tasks saturate at 100 in both arms (67% > 50%), 2 tasks improve from 50 -> 100
  // Pooled marginal median would be 100 vs 100 (delta = 0), but paired mean deltaQ = +16.7 -> keep!
  const saturatedTasks = ["t1", "t2", "t3", "t4"];
  const improvedTasks = ["t5", "t6"];

  const results = [
    ...saturatedTasks.flatMap((taskId) => [
      makeTrial({
        task_id: taskId,
        agent_profile: "minimal",
        passed: true,
        checks: { unit_tests_pass: true },
        agent_text_bytes: { system_bytes: 400, repo_docs_bytes: 200 },
        opened_docs: ["AGENTS.md"],
      }),
      makeTrial({
        task_id: taskId,
        agent_profile: "verbose-keep",
        passed: true,
        checks: { unit_tests_pass: true },
        agent_text_bytes: { system_bytes: 1800, repo_docs_bytes: 200 },
        opened_docs: ["AGENTS.md", "docs/style.md"],
      }),
      makeTrial({
        task_id: taskId,
        agent_profile: "bloated-prune",
        passed: true,
        checks: { unit_tests_pass: true },
        agent_text_bytes: { system_bytes: 3200, repo_docs_bytes: 200 },
        opened_docs: [],
      }),
    ]),
    ...improvedTasks.flatMap((taskId) => [
      makeTrial({
        task_id: taskId,
        agent_profile: "minimal",
        passed: false,
        checks: { unit_tests_pass: true, ruff_check_passes: false },
        agent_text_bytes: { system_bytes: 400, repo_docs_bytes: 200 },
        opened_docs: ["AGENTS.md"],
      }),
      makeTrial({
        task_id: taskId,
        agent_profile: "verbose-keep",
        passed: true,
        checks: { unit_tests_pass: true, ruff_check_passes: true },
        agent_text_bytes: { system_bytes: 1800, repo_docs_bytes: 200 },
        opened_docs: ["AGENTS.md"],
      }),
      makeTrial({
        task_id: taskId,
        agent_profile: "bloated-prune",
        passed: false,
        checks: { unit_tests_pass: true, ruff_check_passes: false },
        agent_text_bytes: { system_bytes: 3200, repo_docs_bytes: 200 },
        opened_docs: [],
      }),
    ]),
  ];

  const scorecard = evaluateAblation(results, 2);
  expect(scorecard).not.toBeNull();

  if (scorecard === null) {
    throw new Error("Expected ablation scorecard.");
  }

  expect(scorecard.baselineProfile).toBe("minimal");

  const keepCmp = scorecard.comparisons.find(
    (entry) => entry.candidateProfile === "verbose-keep"
  );

  const pruneCmp = scorecard.comparisons.find(
    (entry) => entry.candidateProfile === "bloated-prune"
  );

  expect(keepCmp?.verdict).toBe("keep");
  expect(keepCmp?.deltaQ).toBeCloseTo(16.7, 1);
  expect(keepCmp?.ciLower5).toBeGreaterThanOrEqual(0);
  expect(keepCmp?.n01).toBe(2);
  expect(keepCmp?.n10).toBe(0);
  // Holm-Bonferroni scales smallest p across 2 candidate arms: 0.5 * 2 = 1.0
  expect(keepCmp?.mcnemarP).toBe(0.5);
  expect(keepCmp?.mcnemarPHolm).toBe(1);

  expect(pruneCmp?.verdict).toBe("prune");
  expect(pruneCmp?.deltaQ).toBe(0);

  // Deterministic across repeated invocations
  const repeat = evaluateAblation(results, 2);
  expect(repeat?.comparisons).toEqual(scorecard.comparisons);

  const markdown = renderAblationMarkdown(scorecard);
  expect(markdown).toContain("## Ablation scorecard");
  expect(markdown).toContain("ΔQ [95% CI]");
  expect(markdown).toContain("`bloated-prune`");
  expect(markdown).toContain("never opened `AGENTS.md`, `docs/style.md`");
});

const makeAblationPair = (
  taskId: string,
  basePass: boolean,
  candPass: boolean,
  candProfile: string
) => [
  makeTrial({
    task_id: taskId,
    agent_profile: "base",
    passed: basePass,
    checks: { unit_tests_pass: basePass },
    agent_text_bytes: { system_bytes: 200, repo_docs_bytes: 100 },
  }),
  makeTrial({
    task_id: taskId,
    agent_profile: candProfile,
    passed: candPass,
    checks: { unit_tests_pass: candPass },
    agent_text_bytes: { system_bytes: 800, repo_docs_bytes: 100 },
  }),
];

test("evaluateAblation enforces n10 <= floor(0.25 * n01) and bidirectional unmatched cell rejection", () => {
  // 8 improvements (n01=8) + 1 regression (n10=1 <= floor(0.25*8)=2) -> keep
  const eightToOne = evaluateAblation(
    [
      ...makeAblationPair("g1", false, true, "cand-8-1"),
      ...makeAblationPair("g2", false, true, "cand-8-1"),
      ...makeAblationPair("g3", false, true, "cand-8-1"),
      ...makeAblationPair("g4", false, true, "cand-8-1"),
      ...makeAblationPair("g5", false, true, "cand-8-1"),
      ...makeAblationPair("g6", false, true, "cand-8-1"),
      ...makeAblationPair("g7", false, true, "cand-8-1"),
      ...makeAblationPair("g8", false, true, "cand-8-1"),
      ...makeAblationPair("r1", true, false, "cand-8-1"),
    ],
    2
  );

  expect(eightToOne?.comparisons[0]?.n01).toBe(8);
  expect(eightToOne?.comparisons[0]?.n10).toBe(1);
  expect(eightToOne?.comparisons[0]?.ciLower5).toBeGreaterThanOrEqual(0);
  expect(eightToOne?.comparisons[0]?.verdict).toBe("keep");

  // 3 improvements (n01=3) + 1 regression (n10=1 > floor(0.25*3)=0) -> prune
  const threeToOne = evaluateAblation(
    [
      ...makeAblationPair("g1", false, true, "cand-3-1"),
      ...makeAblationPair("g2", false, true, "cand-3-1"),
      ...makeAblationPair("g3", false, true, "cand-3-1"),
      ...makeAblationPair("r1", true, false, "cand-3-1"),
    ],
    2
  );

  expect(threeToOne?.comparisons[0]?.n01).toBe(3);
  expect(threeToOne?.comparisons[0]?.n10).toBe(1);
  expect(threeToOne?.comparisons[0]?.verdict).toBe("prune");

  // Unmatched workload coverage in either direction must not receive a keep verdict,
  // even when all matched cells improve.
  const unmatched = evaluateAblation(
    [
      ...makeAblationPair("g1", false, true, "partial-candidate"),
      ...makeAblationPair("g2", false, true, "partial-candidate"),
      ...makeAblationPair("g3", false, true, "partial-candidate"),
      ...makeAblationPair("g4", false, true, "partial-candidate"),
      ...makeAblationPair("g5", false, true, "partial-candidate"),
      ...makeAblationPair("g6", false, true, "partial-candidate"),
      makeTrial({
        task_id: "base-only",
        agent_profile: "base",
        passed: false,
        checks: { unit_tests_pass: false },
        agent_text_bytes: { system_bytes: 200, repo_docs_bytes: 100 },
      }),
      makeTrial({
        task_id: "candidate-only",
        agent_profile: "partial-candidate",
        passed: true,
        checks: { unit_tests_pass: true },
        agent_text_bytes: { system_bytes: 900, repo_docs_bytes: 100 },
      }),
    ],
    2
  );

  expect(unmatched?.comparisons[0]?.unmatchedCells).toBe(2);
  expect(unmatched?.comparisons[0]?.verdict).toBe("prune");
});
