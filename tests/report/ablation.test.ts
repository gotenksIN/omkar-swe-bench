import { expect, test } from "bun:test";

import {
  evaluateAblation,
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

test("evaluateAblation applies pre-registered prune threshold, regression gate, and unopened doc audit", () => {
  const results = [
    // Minimal baseline (smaller byte budget): median LSAS = 90
    makeTrial({
      task_id: "t1",
      agent_profile: "minimal",
      repetition: 1,
      passed: true,
      checks: { unit_tests_pass: true, no_rejected_commits: false },
      agent_text_bytes: { system_bytes: 400, repo_docs_bytes: 200 },
      opened_docs: ["AGENTS.md"],
    }),
    makeTrial({
      task_id: "t1",
      agent_profile: "minimal",
      repetition: 2,
      passed: true,
      checks: { unit_tests_pass: true, no_rejected_commits: false },
      agent_text_bytes: { system_bytes: 400, repo_docs_bytes: 200 },
      opened_docs: ["AGENTS.md"],
    }),
    // Verbose arm (larger byte budget): median LSAS = 100 (+8 >= +2, 0 regressions -> keep)
    makeTrial({
      task_id: "t1",
      agent_profile: "verbose-keep",
      repetition: 1,
      passed: true,
      checks: { unit_tests_pass: true },
      agent_text_bytes: { system_bytes: 1800, repo_docs_bytes: 200 },
      opened_docs: ["AGENTS.md", "docs/style.md"],
    }),
    makeTrial({
      task_id: "t1",
      agent_profile: "verbose-keep",
      repetition: 2,
      passed: true,
      checks: { unit_tests_pass: true },
      agent_text_bytes: { system_bytes: 1800, repo_docs_bytes: 200 },
      opened_docs: ["AGENTS.md"],
    }),
    // Bloated arm: ties minimal LSAS (+0 < +2 -> prune)
    makeTrial({
      task_id: "t1",
      agent_profile: "bloated-prune",
      repetition: 1,
      passed: true,
      checks: { unit_tests_pass: true, no_rejected_commits: false },
      agent_text_bytes: { system_bytes: 3200, repo_docs_bytes: 200 },
      opened_docs: [],
    }),
    makeTrial({
      task_id: "t1",
      agent_profile: "bloated-prune",
      repetition: 2,
      passed: true,
      checks: { unit_tests_pass: true, no_rejected_commits: false },
      agent_text_bytes: { system_bytes: 3200, repo_docs_bytes: 200 },
      opened_docs: [],
    }),
  ];

  const scorecard = evaluateAblation(results, 2);
  expect(scorecard).not.toBeNull();

  if (scorecard === null) {
    throw new Error("Expected ablation scorecard.");
  }

  expect(scorecard.baselineProfile).toBe("minimal");
  expect(
    scorecard.comparisons.map((entry) => [
      entry.candidateProfile,
      entry.verdict,
    ])
  ).toEqual([
    ["verbose-keep", "keep"],
    ["bloated-prune", "prune"],
  ]);

  const markdown = renderAblationMarkdown(scorecard);
  expect(markdown).toContain("## Ablation scorecard");
  expect(markdown).toContain("`bloated-prune`");
  expect(markdown).toContain("never opened `AGENTS.md`, `docs/style.md`");

  // Unmatched workload coverage must not receive a keep verdict.
  const unmatched = evaluateAblation(
    [
      makeTrial({
        task_id: "easy",
        agent_profile: "base",
        passed: true,
        checks: { unit_tests_pass: true },
        agent_text_bytes: { system_bytes: 200, repo_docs_bytes: 100 },
      }),
      makeTrial({
        task_id: "hard",
        agent_profile: "base",
        passed: false,
        checks: { unit_tests_pass: false },
        agent_text_bytes: { system_bytes: 200, repo_docs_bytes: 100 },
      }),
      makeTrial({
        task_id: "easy",
        agent_profile: "partial-candidate",
        passed: true,
        checks: { unit_tests_pass: true },
        agent_text_bytes: { system_bytes: 900, repo_docs_bytes: 100 },
      }),
    ],
    2
  );

  expect(unmatched?.comparisons[0]?.verdict).toBe("prune");

  // Extra easy tasks in candidate (bidirectional coverage mismatch) must not receive keep.
  const extraCandidateCells = evaluateAblation(
    [
      makeTrial({
        task_id: "hard",
        agent_profile: "base",
        passed: false,
        checks: { unit_tests_pass: false },
        agent_text_bytes: { system_bytes: 200, repo_docs_bytes: 100 },
      }),
      makeTrial({
        task_id: "hard",
        agent_profile: "padded-candidate",
        passed: false,
        checks: { unit_tests_pass: false },
        agent_text_bytes: { system_bytes: 900, repo_docs_bytes: 100 },
      }),
      makeTrial({
        task_id: "easy-extra-1",
        agent_profile: "padded-candidate",
        passed: true,
        checks: { unit_tests_pass: true },
        agent_text_bytes: { system_bytes: 900, repo_docs_bytes: 100 },
      }),
      makeTrial({
        task_id: "easy-extra-2",
        agent_profile: "padded-candidate",
        passed: true,
        checks: { unit_tests_pass: true },
        agent_text_bytes: { system_bytes: 900, repo_docs_bytes: 100 },
      }),
    ],
    2
  );

  expect(extraCandidateCells?.comparisons[0]?.verdict).toBe("prune");
});
