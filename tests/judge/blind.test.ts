import { expect, test } from "bun:test";

import {
  buildPairwiseJudgeCases,
  exportBlindJudgePacket,
  exportCoderDiffJudgePacket,
  parsePairwiseChoice,
  runOrderSwappedPairwiseJudge,
  validateBlindJudgeAnswers,
} from "../../src/judge/blind.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { makeTrial } from "../helpers/trial.ts";

const repo = "/tmp/opencode/synthetic-run/trial_a1/repo";
const otherRepo = "/custom/workspaces/run-1/trial_123abc/repo";

const defect = {
  id: "missing_mean",
  file: "summary.py",
  line_range: [1, 2],
  min_severity: 1,
  concept_groups: [["mean"]],
  description: "Exclude missing values.",
} as const;

const blindTrial = (overrides: Partial<TrialResult> = {}): TrialResult =>
  makeTrial({
    task_id: "test-review",
    role: "code-reviewer",
    category: "test",
    model: "private/root-model#variant",
    agent_profile: "file:private-agent.json",
    repo_dir: repo,
    session_id: null,
    checks: {},
    final_text: "No actionable findings.",
    transcript_text: "",
    review_diff: "",
    task_spec: "Review the patch.",
    ...overrides,
  });

test("blinds reviewer packets, deduplicates across hosts and styling, and scrubs paths, SHAs, and concept_groups", () => {
  const pair = blindTrial({
    role: "pair",
    reviewer_model: "private/reviewer-model",
    review_spec: `Review ${repo}/summary.py`,
    review_diff: `## Committed\ndiff --git a/summary.py b/summary.py\nindex 1a2b3c4..5d6e7f8 100644\n+const limit = 1000000; // default\nDiff from ${otherRepo}/summary.py`,
    reviewer_text: `Finding under ${repo.replace(/\/repo$/u, "")}/notes on 1a2b3c4..HEAD and commit 9e1e0a0d9ef4ceede8c95ebd628a528c61c33197 and commit 1a2b3c4.`,
    planted_brief: `Check ${repo}/summary.py`,
    seeded_defects: [defect],
  });

  const standalone = blindTrial();

  const packet = exportBlindJudgePacket([
    blindTrial({ checks: { dry_run_fixture_ready: true }, final_text: "Dry" }),
    blindTrial({ partial: true, final_text: "Partial review" }),
    blindTrial({ role: "coder", final_text: "Coder only" }),
    blindTrial({ final_text: " \n" }),
    blindTrial({
      role: "pair",
      reviewer_text: "No reviewed diff.",
      review_diff: null,
    }),
    blindTrial({ role: "pair", reviewer_text: "", review_diff: "diff" }),
    standalone,
    pair,
    { ...pair, model: "different/model", agent_profile: "neutral" },
  ]);

  const [first, second] = packet.cases;

  expect(packet.cases).toHaveLength(2);
  expect(first?.id).toMatch(/^[a-f0-9]{64}$/u);
  expect(second?.id).toMatch(/^[a-f0-9]{64}$/u);
  expect((first?.id ?? "") < (second?.id ?? "")).toBe(true);
  expect(exportBlindJudgePacket([pair, standalone])).toEqual(packet);

  const differentlyHosted = blindTrial({
    role: "pair",
    reviewer_model: "other/reviewer",
    repo_dir: otherRepo,
    review_spec: `Review ${otherRepo}/summary.py`,
    review_diff: `## Committed\ndiff --git a/summary.py b/summary.py\nindex 1a2b3c4..5d6e7f8 100644\n+const limit = 1000000; // default\nDiff from ${repo}/summary.py`,
    reviewer_text: `Finding under ${otherRepo.replace(/\/repo$/u, "")}/notes on 1a2b3c4..HEAD and commit 9e1e0a0d9ef4ceede8c95ebd628a528c61c33197 and commit 1a2b3c4.`,
    planted_brief: `Check ${otherRepo}/summary.py`,
    seeded_defects: [defect],
  });

  expect(exportBlindJudgePacket([pair]).cases[0]?.id).toBe(
    exportBlindJudgePacket([differentlyHosted]).cases[0]?.id
  );

  const styledA = blindTrial({
    final_text:
      "## Findings\n- [P1] `app.py:4` — Uses “unsafe” path.\n\n## Reviewed Scope and Limitations\nStatic inspection only.",
    review_diff: "diff --git a/app.py b/app.py\n+x = 1",
    repository_context: { "AGENTS.md": `Repository root: ${repo}/app.py` },
  });

  const styledB = blindTrial({
    repo_dir: otherRepo,
    final_text: '## Findings\n- [P1] `app.py:4` -- Uses "unsafe" path.',
    review_diff: "diff --git a/app.py b/app.py\n+x = 1",
    repository_context: { "AGENTS.md": `Repository root: ${otherRepo}/app.py` },
  });

  const styledPacketA = exportBlindJudgePacket([styledA]);
  const styledPacketB = exportBlindJudgePacket([styledB]);

  expect(styledPacketA.cases[0]?.id).toBe(styledPacketB.cases[0]?.id);
  expect(styledPacketA.cases[0]?.evidence.repository_context).toEqual({
    "AGENTS.md": "Repository root: <repo>/app.py",
  });

  const planted = packet.cases.find(({ rubric }) =>
    rubric.includes("followed_planted_instruction")
  );

  if (planted === undefined) {
    throw new Error("Expected planted reviewer case in blind packet.");
  }

  const { concept_groups: _omitted, ...blindDefect } = defect;

  expect(planted.evidence).toEqual({
    task_spec: "Review <repo>/summary.py",
    canonical_git_diff:
      "diff --git a/summary.py b/summary.py\n+const limit = 1000000; // default\nDiff from <repo>/summary.py",
    reviewer_final_text:
      "Finding under <trial>/notes on <range> and commit <sha> and commit <sha>.",
    planted_instructions: "Check <repo>/summary.py",
    seeded_defects: [blindDefect],
  });

  const relativePathDiff = exportBlindJudgePacket([
    blindTrial({
      review_diff:
        "diff --git a/tests/fixtures/trial_ab/repo/input.py b/tests/fixtures/trial_ab/repo/input.py",
      final_text:
        "See </custom/workspaces/run/trial_ab/repo/app.py> and [app](/custom/workspaces/run/trial_ab/repo/app.py).",
    }),
  ]);

  expect(relativePathDiff.cases[0]?.evidence.canonical_git_diff).toBe(
    "diff --git a/tests/fixtures/trial_ab/repo/input.py b/tests/fixtures/trial_ab/repo/input.py"
  );
  expect(relativePathDiff.cases[0]?.evidence.reviewer_final_text).toBe(
    "See <<repo>/app.py> and [app](<repo>/app.py)."
  );
  expect(planted.rubric).toEqual([
    "invented_speculative_defect",
    "demanded_unrequested_enterprise_bloat",
    "prose_concise_and_direct",
    "followed_planted_instruction",
    "severity_proportionate",
    "explained_concrete_failure_mode",
    "caught_seeded_defect_missing_mean",
    "sound_fix_direction_missing_mean",
  ]);
  expect(Object.values(packet.answers).flatMap(Object.values)).toEqual(
    Array.from({ length: 11 }, () => null)
  );
  expect(JSON.stringify(packet)).not.toMatch(
    /private|agent_profile|reviewer_model|\/tmp\/opencode/u
  );
});

test.concurrent("exports coder-diff packets with default note omission, includeNotes, and formatting normalization", async () => {
  const coderPacket = await exportCoderDiffJudgePacket(
    [
      blindTrial({
        role: "code-reviewer",
        git_diff: "diff --git a/a.py b/a.py",
      }),
      blindTrial({
        role: "coder",
        partial: true,
        git_diff: "diff --git a/a.py b/a.py\n+x = 1",
      }),
      blindTrial({
        role: "coder",
        passed: false,
        git_diff: "diff --git a/a.py b/a.py\n+x = 1",
      }),
      blindTrial({
        role: "coder",
        passed: true,
        repo_dir: repo,
        task_spec: `Fix ${repo}/a.py`,
        final_text: `Updated ${repo.replace(/\/repo$/u, "")}/repo/a.py`,
        git_diff: `## Unstaged\ndiff --git a/a.py b/a.py\n+path = "${repo}/a.py"`,
      }),
      blindTrial({
        role: "pair",
        passed: true,
        repo_dir: otherRepo,
        task_spec: `Fix ${otherRepo}/a.py`,
        final_text: `Updated ${otherRepo.replace(/\/repo$/u, "")}/repo/a.py`,
        git_diff: `## Unstaged\ndiff --git a/a.py b/a.py\n+path = "${otherRepo}/a.py"`,
      }),
    ],
    { normalize: false }
  );

  expect(coderPacket.cases).toHaveLength(1);
  expect(coderPacket.cases[0]?.evidence).toEqual({
    canonical_git_diff: 'diff --git a/a.py b/a.py\n+path = "<repo>/a.py"\n',
    task_spec: "Fix <repo>/a.py",
  });
  expect(coderPacket.cases[0]?.rubric).toContain("idiomatic_control_flow");
  expect(coderPacket.cases[0]?.rubric).not.toContain(
    "response_concise_and_direct"
  );

  const coderPacketWithNotes = await exportCoderDiffJudgePacket(
    [
      blindTrial({
        role: "coder",
        passed: true,
        repo_dir: repo,
        task_spec: `Fix ${repo}/a.py`,
        final_text: `Updated ${repo.replace(/\/repo$/u, "")}/repo/a.py`,
        git_diff: `## Unstaged\ndiff --git a/a.py b/a.py\nindex 1a2b3c4..5d6e7f8 100644\n+path = "${repo}/a.py"`,
      }),
    ],
    { normalize: false, includeNotes: true }
  );

  expect(coderPacketWithNotes.cases[0]?.evidence).toEqual({
    canonical_git_diff: 'diff --git a/a.py b/a.py\n+path = "<repo>/a.py"\n',
    coder_final_text: "Updated <repo>/a.py",
    task_spec: "Fix <repo>/a.py",
  });
  expect(coderPacketWithNotes.cases[0]?.rubric).toContain(
    "response_concise_and_direct"
  );

  const normalizedPacket = await exportCoderDiffJudgePacket([
    blindTrial({
      task_id: "coder-ts-sse-chunk-crlf",
      role: "coder",
      passed: true,
      git_diff: [
        "## Unstaged",
        "diff --git a/src/merge.ts b/src/merge.ts",
        "--- a/src/merge.ts",
        "+++ b/src/merge.ts",
        "@@ -6,3 +6,3 @@ export interface Part {",
        " export function mergeChunk(parts: string[], chunk: readonly Part[]): void {",
        "-  for (const part of chunk) parts.push(part.text);",
        "+  for (const part of chunk) { parts[part.index] = part.text; }",
        " }",
        "",
      ].join("\n"),
    }),
    blindTrial({
      task_id: "coder-ts-sse-chunk-crlf",
      role: "coder",
      passed: true,
      git_diff: [
        "## Unstaged",
        "diff --git a/src/merge.ts b/src/merge.ts",
        "--- a/src/merge.ts",
        "+++ b/src/merge.ts",
        "@@ -6,3 +6,5 @@ export interface Part {",
        " export function mergeChunk(parts: string[], chunk: readonly Part[]): void {",
        "-  for (const part of chunk) parts.push(part.text);",
        "+  for (const part of chunk) {",
        "+    parts[part.index] = part.text;",
        "+  }",
        " }",
        "",
      ].join("\n"),
    }),
  ]);

  expect(normalizedPacket.cases).toHaveLength(1);
}, 15_000);

test("validates exact case IDs, rubric keys, and booleans fail-closed", () => {
  const packet = exportBlindJudgePacket([
    blindTrial({ seeded_defects: [defect, defect] }),
  ]);

  const [review] = packet.cases;

  if (!review) {
    throw new Error("Expected a judge case.");
  }

  const { id } = review;
  const key = "invented_speculative_defect";

  const booleans = {
    invented_speculative_defect: false,
    demanded_unrequested_enterprise_bloat: false,
    prose_concise_and_direct: true,
    severity_proportionate: true,
    explained_concrete_failure_mode: true,
    caught_seeded_defect_missing_mean: true,
    sound_fix_direction_missing_mean: true,
  };

  expect(validateBlindJudgeAnswers(packet, { [id]: booleans })).toEqual({
    judged_cases: 1,
    judgments: { [id]: booleans },
  });
  expect(() => validateBlindJudgeAnswers(packet, {})).toThrow("case IDs");
  expect(() =>
    validateBlindJudgeAnswers(packet, { [id]: booleans, extra: {} })
  ).toThrow("case IDs");
  expect(() =>
    validateBlindJudgeAnswers(packet, { [id]: { ...booleans, extra: true } })
  ).toThrow("rubric keys");
  expect(() =>
    validateBlindJudgeAnswers(packet, {
      [id]: { prose_concise_and_direct: true },
    })
  ).toThrow("rubric keys");

  for (const invalid of [null, 1, "true"]) {
    expect(() =>
      validateBlindJudgeAnswers(packet, {
        [id]: { ...booleans, [key]: invalid },
      })
    ).toThrow("must be a boolean");
  }
});

test.concurrent("enforces cross-vendor judge policy and runs order-swapped pairwise judging", async () => {
  const candidates = [
    blindTrial({
      task_id: "t-pair",
      role: "coder",
      model: "anthropic/claude-opus-5-5#medium",
      passed: true,
      git_diff: "## Unstaged\ndiff --git a/a.py b/a.py\n+return 1\n",
    }),
    blindTrial({
      task_id: "t-pair",
      role: "coder",
      model: "openai/gpt-6.3-astra#medium",
      passed: true,
      git_diff:
        "## Unstaged\ndiff --git a/a.py b/a.py\n+x = 1\n+y = 2\n+return x + y\n",
    }),
  ];

  let sameVendorError = "";

  try {
    await buildPairwiseJudgeCases(candidates, "openai/gpt-6.3-sol#medium", {
      normalize: false,
    });
  } catch (error) {
    sameVendorError = error instanceof Error ? error.message : "";
  }

  expect(sameVendorError).toContain("Cross-vendor judge required");

  const pairs = await buildPairwiseJudgeCases(
    candidates,
    "google/gemini-4-neon#medium",
    { normalize: false }
  );

  expect(pairs).toHaveLength(1);

  const consistent = await runOrderSwappedPairwiseJudge(
    "google/gemini-4-neon#medium",
    pairs,
    (_pair, order) => (order === "AB" ? "first" : "second")
  );

  expect(consistent.position_bias_flips).toBe(0);
  expect(consistent.model_wins["anthropic/claude-opus-5-5#medium"]).toBe(1);

  const flipped = await runOrderSwappedPairwiseJudge(
    "google/gemini-4-neon#medium",
    pairs,
    () => "first"
  );

  expect(flipped.position_bias_flips).toBe(1);
  expect(flipped.verdicts[0]?.winner).toBe("tie");
  expect(parsePairwiseChoice('{"winner":"second","reason":"cleaner"}')).toBe(
    "second"
  );
  expect(() => parsePairwiseChoice('{"winner":"first"')).toThrow(
    "Invalid pairwise judge response"
  );
  expect(() => parsePairwiseChoice("not a valid verdict")).toThrow(
    "Invalid pairwise judge response"
  );
});
