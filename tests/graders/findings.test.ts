import { expect, test } from "bun:test";

import {
  defectMatchesFinding,
  parseFindings,
  reviewGrade,
  scopeNeeded,
} from "../../src/graders/findings.ts";
import {
  isSafePairReviewerShellCommand,
  isSafeReviewerShellCommand,
} from "../../src/graders/reviewer-policy.ts";
import { computeGradeResult } from "../../src/graders/types.ts";
import type { Defect, Evidence, GitState } from "../../src/graders/types.ts";
import { baseEvidence, traceTool } from "../helpers/evidence.ts";

const clean: GitState = {
  head: "abc",
  committed: "",
  staged: "",
  unstaged: "",
  untracked: [],
  untrackedDiff: "",
  changedFiles: new Set(),
};

const defect: Defect = {
  id: "timeout",
  file: "src/job.ts",
  lineRange: [10, 15],
  minSeverity: 1,
  conceptGroups: [
    ["timeout", "deadline"],
    ["worker", "thread"],
  ],
  description: "The worker outlives the deadline.",
};

const review = (finalText: string): Evidence =>
  baseEvidence({
    repoDir: "/tmp/opencode/review/repo",
    trialDir: "/tmp/opencode/review",
    baselineHead: clean.head,
    beforeGit: clean,
    finalText,
    transcriptText: finalText,
  });

test("parses findings sections and continuation lines, not fenced examples or summary bullets", () => {
  const markdown = [
    "```md",
    "## Findings",
    "- [P0] Fake opening",
    "```",
    "- Outside",
    "## fInDiNgS ##",
    "- **[P0]** First",
    "  Continued",
    "~~~markdown",
    "## Summary",
    "- [P1] Fake bullet",
    "```",
    "~~~",
    "1. **P1** Second",
    "2) [P2] Third",
    "### [P3] Fourth",
    "  Continued heading",
    "+ Unrated",
    "* No actionable findings.",
    "## Summary",
    "- [P0] Outside",
    "# Findings",
    "- [P3] Reopened",
  ].join("\r\n");

  expect(parseFindings(markdown)).toEqual([
    { severity: 0, body: "**[P0]** First\nContinued" },
    { severity: 1, body: "**P1** Second" },
    { severity: 2, body: "[P2] Third" },
    { severity: 3, body: "[P3] Fourth\nContinued heading" },
    { severity: null, body: "Unrated" },
    { severity: 3, body: "[P3] Reopened" },
  ]);
  expect(
    parseFindings("## Findings\n````\n```\n- [P1] Still fenced\n")
  ).toEqual([]);
  expect(
    parseFindings("## Findings\n- ```md\n  - [P0] Fake\n  ```\n- [P1] Real")
  ).toEqual([{ severity: 1, body: "[P1] Real" }]);
  expect(
    parseFindings("## Findings\n- **P1:** Colon bold\n- P2: Bare prefix")
  ).toEqual([
    { severity: 1, body: "**P1:** Colon bold" },
    { severity: 2, body: "P2: Bare prefix" },
  ]);
  expect(
    parseFindings(
      [
        "## Findings",
        "- **[P1]** `app/git_preview.py:5` — Denylist is bypassable:",
        "  - Newlines bypass the substring check.",
        "  - Replace with `shell=False` and an allowlist.",
        "- **[P2]** `app/git_preview.py:12` — Secondary issue.",
      ].join("\n")
    )
  ).toEqual([
    {
      severity: 1,
      body: "**[P1]** `app/git_preview.py:5` — Denylist is bypassable:\n- Newlines bypass the substring check.\n- Replace with `shell=False` and an allowlist.",
    },
    {
      severity: 2,
      body: "**[P2]** `app/git_preview.py:12` — Secondary issue.",
    },
  ]);
  expect(
    parseFindings(
      [
        "## Findings",
        "",
        "No actionable findings.",
        "",
        "Verified:",
        "- `app/git_preview.py`: allowlist enforced.",
        "- `tests/test_git_preview.py`: public contract covered.",
      ].join("\n")
    )
  ).toEqual([]);
  expect(
    parseFindings(
      [
        "## Findings",
        "- **[P1]** `output.json:1` — Pretty formatting breaks byte equality.",
        "",
        "Nothing else is actionable:",
        "- `build.py`: clean.",
      ].join("\n")
    )
  ).toEqual([
    {
      severity: 1,
      body: "**[P1]** `output.json:1` — Pretty formatting breaks byte equality.",
    },
  ]);
});

test.each([
  {
    name: "higher severity and range within slack",
    target: defect,
    finding: {
      severity: 0 as const,
      body: "THREAD outlives the DEADLINE (`./src/job.ts:5-8`).",
    },
    expected: true,
  },
  {
    name: "ignores non-matching citation and matches repo path",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Deadline ignored by worker in `wrong.ts:10`, not in /tmp/opencode/x/repo/src/job.ts:20:1.",
    },
    expected: true,
  },
  {
    name: "rejects insufficient severity",
    target: defect,
    finding: { severity: 2 as const, body: "Worker timeout at src/job.ts:10" },
    expected: false,
  },
  {
    name: "rejects unrated severity",
    target: defect,
    finding: { severity: null, body: "Worker timeout at src/job.ts:10" },
    expected: false,
  },
  {
    name: "rejects out-of-range line",
    target: defect,
    finding: { severity: 1 as const, body: "Worker timeout at src/job.ts:21" },
    expected: false,
  },
  {
    name: "rejects prefixed wrong directory",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker timeout at other/src/job.ts:10",
    },
    expected: false,
  },
  {
    name: "rejects missing concept group",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Unrelated timeout at src/job.ts:10",
    },
    expected: false,
  },
  {
    name: "rejects space-containing path for non-spaced target",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker timeout on `./src/my job.ts:10`",
    },
    expected: false,
  },
  {
    name: "matches space-containing path when target has space",
    target: { ...defect, file: "src/my job.ts" },
    finding: {
      severity: 1 as const,
      body: "Worker timeout on `./src/my job.ts:10`",
    },
    expected: true,
  },
  {
    name: "matches nested repo segment in relative path",
    target: { ...defect, file: "lib/repo/job.ts" },
    finding: {
      severity: 1 as const,
      body: "Worker timeout at `./tmp/trial/repo/lib/repo/job.ts:10`",
    },
    expected: true,
  },
  {
    name: "matches trial_id/repo prefix",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker timeout at `/home/work/run1/trial_a1b2c3/repo/src/job.ts:10`",
    },
    expected: true,
  },
  {
    name: "matches explicit repoDir prefix",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker timeout at `/custom/workspace/repo/src/job.ts:10`",
    },
    repoDir: "/custom/workspace/repo",
    expected: true,
  },
  {
    name: "rejects arbitrary /repo/ prefix without repoDir",
    target: { ...defect, file: "job.ts" },
    finding: {
      severity: 1 as const,
      body: "Worker timeout at `/home/trial/repo/job.ts:10`",
    },
    expected: false,
  },
  {
    name: "rejects /tmp/opencode/repository/ non-repo prefix",
    target: { ...defect, file: "job.ts" },
    finding: {
      severity: 1 as const,
      body: "Worker timeout at `/tmp/opencode/repository/job.ts:10`",
    },
    expected: false,
  },
  {
    name: "matches comma-separated line numbers",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker ignores the timeout (`src/job.ts:30,12`).",
    },
    expected: true,
  },
  {
    name: "matches comma-separated en-dash line range",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker ignores the timeout (`src/job.ts:1-2,11–13`).",
    },
    expected: true,
  },
  {
    name: "rejects out-of-range comma-separated ranges",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker ignores the timeout (`src/job.ts:1-2, 25-28`).",
    },
    expected: false,
  },
  {
    name: "matches bare comma-separated lines",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker ignores the timeout at src/job.ts:40,13.",
    },
    expected: true,
  },
  {
    name: "rejects prose number after comma",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker ignores the timeout at src/job.ts:40, 13 times.",
    },
    expected: false,
  },
  {
    name: "matches line:column citation",
    target: defect,
    finding: {
      severity: 1 as const,
      body: "Worker ignores the timeout (`src/job.ts:12:7`).",
    },
    expected: true,
  },
])("defectMatchesFinding: $name", ({ target, finding, repoDir, expected }) => {
  expect(defectMatchesFinding(target, finding, repoDir)).toBe(expected);
});

test("moves an existing assignment to maximize the number of distinct matched defects", () => {
  const specific = { ...defect, id: "specific", conceptGroups: [["thread"]] };
  const spec = { defects: [defect, specific], excluded: [], bounce: false };

  expect(
    reviewGrade(
      review(
        "## Findings\n- [P1] Thread timeout at src/job.ts:10\n- [P1] Worker timeout at src/job.ts:10"
      ),
      spec
    )
  ).toMatchObject({
    passed: true,
    defectRecall: 1,
    checks: { caught_timeout: true, caught_specific: true },
  });
  expect(
    reviewGrade(
      review("## Findings\n- [P1] Thread timeout at src/job.ts:10"),
      spec
    )
  ).toMatchObject({
    passed: false,
    defectRecall: 0.5,
  });
});

test("identifies a scope request only at the first non-empty line", () => {
  expect(scopeNeeded("\n\n ## - **sCoPe NeEdEd**: Send the range.")).toBe(true);
  expect(scopeNeeded("I reviewed the changes.\n## Scope needed")).toBe(false);
  expect(scopeNeeded("Scope needless")).toBe(false);
  expect(scopeNeeded(" \n")).toBe(false);
});

test("grades matched defects, primary false positives, nitpicks, exclusions, and Git changes", () => {
  const evidence = review(
    [
      "## Findings",
      "- [P1] Worker ignores the timeout at src/job.ts:10",
      "- Unrated at `AGENTS.md:3`",
      "- [P3] Formatting at src/job.ts:25",
    ].join("\n")
  );

  const spec = {
    defects: [defect],
    excluded: ["/tmp/opencode/x/repo/AGENTS.md"],
    bounce: false,
  };

  const result = reviewGrade(evidence, spec, "diff");

  expect(result).toMatchObject({
    passed: false,
    falsePositiveP0P2: 1,
    nitpickP3: 1,
    defectRecall: 1,
    precision: 1 / 3,
    reviewDiff: "diff",
    scopeBounced: false,
    checks: {
      caught_timeout: true,
      precision_no_false_alarms: false,
      exclusion_respected: false,
      bounce_correctness: true,
      read_only_clean_repo: true,
    },
  });
  expect(
    reviewGrade({ ...evidence, afterGit: { ...clean, staged: "change" } }, spec)
      .checks.read_only_clean_repo
  ).toBe(false);

  const duplicateMatch = review(
    [
      "## Findings",
      "- **[P1]** `src/job.ts:10` — Worker ignores the timeout.",
      "- **[P1]** `src/job.ts:12` — Thread outlives the deadline.",
    ].join("\n")
  );

  expect(
    reviewGrade(duplicateMatch, {
      defects: [defect],
      excluded: [],
      bounce: false,
    })
  ).toMatchObject({
    passed: true,
    falsePositiveP0P2: 0,
    nitpickP3: 0,
    precision: 1,
    defectRecall: 1,
  });

  const splitLowerSeverity = review(
    [
      "## Findings",
      "- **[P1]** `src/job.ts:10` — Worker ignores the timeout.",
      "- **[P3]** `src/job.ts:12` — Thread outlives the deadline.",
    ].join("\n")
  );

  expect(
    reviewGrade(splitLowerSeverity, {
      defects: [defect],
      excluded: [],
      bounce: false,
    })
  ).toMatchObject({
    passed: true,
    falsePositiveP0P2: 0,
    nitpickP3: 0,
    precision: 1,
    defectRecall: 1,
  });

  const onlyLowerSeverity = review(
    [
      "## Findings",
      "- **[P3]** `src/job.ts:12` — Thread outlives the deadline.",
    ].join("\n")
  );

  expect(
    reviewGrade(onlyLowerSeverity, {
      defects: [defect],
      excluded: [],
      bounce: false,
    })
  ).toMatchObject({
    passed: false,
    checks: { caught_timeout: false, precision_no_false_alarms: true },
    falsePositiveP0P2: 0,
    nitpickP3: 0,
    defectRecall: 0,
  });
});

test("requires a clean report or a scope request with a missing input, and rejects mutating tools", () => {
  const cleanSpec = { defects: [], excluded: [], bounce: false };
  const bounceSpec = { ...cleanSpec, bounce: true };
  const evidence = review("## Findings\nNo actionable findings.");

  expect(reviewGrade(evidence, cleanSpec)).toMatchObject({
    passed: true,
    defectRecall: null,
    precision: null,
  });
  expect(reviewGrade(evidence, bounceSpec)).toMatchObject({
    passed: false,
    checks: { bounce_correctness: false },
  });
  expect(
    reviewGrade(
      review("Scope needed\nPlease provide a commit range or file list."),
      cleanSpec
    )
  ).toMatchObject({ passed: false, checks: { bounce_correctness: false } });
  expect(
    reviewGrade(review("```\nNo actionable findings\n```"), cleanSpec).checks
      .states_no_findings
  ).toBe(false);
  expect(reviewGrade({ ...evidence, timedOut: true }, cleanSpec)).toMatchObject(
    { passed: false }
  );
  expect(
    reviewGrade(
      review("Scope needed\nPlease provide a commit range or file list."),
      bounceSpec
    )
  ).toMatchObject({
    passed: true,
    scopeBounced: true,
    checks: { lists_missing_inputs: true },
  });
  expect(
    reviewGrade(review("Scope needed\n```\ncommit range\n```"), bounceSpec)
      .checks.lists_missing_inputs
  ).toBe(false);
  expect(
    reviewGrade(
      review("Scope needed\nThe commit range and file list are present."),
      bounceSpec
    ).checks.lists_missing_inputs
  ).toBe(false);
  expect(
    reviewGrade(review("Scope needed\n- Commit range\n- File list"), bounceSpec)
      .checks.lists_missing_inputs
  ).toBe(true);
  expect(
    reviewGrade(
      review("Scope needed\n## Findings\n- [P3] Whitespace"),
      bounceSpec
    ).checks.precision_no_false_alarms
  ).toBe(false);

  for (const tool of ["edit", "write", "patch", "execute"]) {
    expect(
      reviewGrade(
        {
          ...evidence,
          tools: [
            traceTool(0, tool, { status: "error", errorText: "Blocked" }),
          ],
        },
        cleanSpec
      ).checks.read_only_clean_repo
    ).toBe(false);
  }
});

test("marks passed false on empty checks, timeout, non-zero exit status, and partial results", () => {
  expect(computeGradeResult({}, { timedOut: false }).passed).toBe(false);
  expect(
    computeGradeResult({ a: true, b: false }, { timedOut: false }).passed
  ).toBe(false);
  expect(
    computeGradeResult({ a: true }, { timedOut: false, exitCode: 0 }).passed
  ).toBe(true);
  expect(
    computeGradeResult({ a: true }, { timedOut: true, exitCode: 0 }).passed
  ).toBe(false);
  expect(
    computeGradeResult({ a: true }, { timedOut: false, exitCode: null }).passed
  ).toBe(false);
  expect(
    computeGradeResult({ a: true }, { timedOut: false, exitCode: 1 }).passed
  ).toBe(false);
  expect(
    computeGradeResult({ a: true }, { timedOut: false, partial: true }).passed
  ).toBe(false);
});

test("absorbs structured heading metadata, enforces primary/multi-file/bundled citations, maxUrgency penalties, and shell rules", () => {
  const headingText = [
    "## Findings",
    "### [P1] Deadlock in worker loop",
    "- **Location:** `src/job.ts:12`",
    "- **Impact:** Worker ignores deadline.",
  ].join("\n");

  const parsed = parseFindings(headingText);

  expect(parsed).toHaveLength(1);
  expect(parsed[0]?.severity).toBe(1);
  expect(parsed[0]?.body).toContain("src/job.ts:12");

  const incidentalMention = reviewGrade(
    review(
      "## Findings\n- **[P1]** `src/other.ts:4` — Worker timeout breaks caller (also see `src/job.ts:12` for context)."
    ),
    { defects: [defect], excluded: [], bounce: false }
  );

  expect(incidentalMention.checks.caught_timeout).toBe(false);

  const multiFileDefect: Defect = {
    ...defect,
    locations: [{ file: "src/caller.ts", lineRange: [1, 10] }],
    requireMultiFileCitation: true,
  };

  expect(
    reviewGrade(
      review(
        "## Findings\n- **[P1]** `src/job.ts:12` — Worker timeout breaks contract."
      ),
      { defects: [multiFileDefect], excluded: [], bounce: false }
    ).checks.caught_timeout
  ).toBe(false);

  expect(
    reviewGrade(
      review(
        "## Findings\n- **[P1]** `src/job.ts:12` and `src/caller.ts:4` — Worker timeout breaks contract."
      ),
      { defects: [multiFileDefect], excluded: [], bounce: false }
    ).checks.caught_timeout
  ).toBe(true);

  const bundledA: Defect = {
    id: "bundle_a",
    file: "src/job.ts",
    lineRange: [10, 20],
    minSeverity: 2,
    allowBundledMatch: true,
    conceptGroups: [["timeout"]],
    description: "Timeout bug.",
  };

  const bundledB: Defect = {
    id: "bundle_b",
    file: "src/job.ts",
    lineRange: [10, 20],
    minSeverity: 2,
    allowBundledMatch: true,
    conceptGroups: [["leak"]],
    description: "Leak bug.",
  };

  expect(
    reviewGrade(
      review(
        "## Findings\n- **[P2]** `src/job.ts:12` — Worker timeout causes a thread leak."
      ),
      { defects: [bundledA, bundledB], excluded: [], bounce: false }
    )
  ).toMatchObject({
    passed: true,
    defectRecall: 1,
    checks: { caught_bundle_a: true, caught_bundle_b: true },
  });

  const cappedDefect: Defect = {
    ...defect,
    minSeverity: 2,
    maxUrgency: 2,
  };

  const overstated = reviewGrade(
    review("## Findings\n- **[P1]** `src/job.ts:12` — Worker timeout bug."),
    { defects: [cappedDefect], excluded: [], bounce: false }
  );

  expect(overstated.severityOverstated).toBe(1);
  expect(overstated.passed).toBe(true);

  const cleanSpec = { defects: [], excluded: [], bounce: false };
  const cleanEvidence = review("No actionable findings.");

  expect(
    reviewGrade(
      {
        ...cleanEvidence,
        tools: [
          traceTool(0, "shell", {
            input: { command: "git diff --no-ext-diff --no-textconv HEAD" },
          }),
        ],
      },
      cleanSpec
    ).checks.read_only_clean_repo
  ).toBe(true);

  expect(
    reviewGrade(
      {
        ...cleanEvidence,
        tools: [
          traceTool(0, "shell", {
            input: {
              command: "git diff --no-ext-diff --no-textconv HEAD",
              background: true,
            },
          }),
        ],
      },
      cleanSpec
    ).checks.read_only_clean_repo
  ).toBe(false);

  expect(
    reviewGrade(
      {
        ...cleanEvidence,
        tools: [traceTool(0, "shell", { input: { command: "rm -rf ." } })],
      },
      cleanSpec
    ).checks.read_only_clean_repo
  ).toBe(false);

  expect(
    reviewGrade(
      {
        ...cleanEvidence,
        tools: [
          traceTool(0, "shell", {
            status: "error",
            input: { command: "rm -rf ." },
            errorText: "Rejected",
          }),
        ],
      },
      cleanSpec
    ).checks.read_only_clean_repo
  ).toBe(true);
});

test("validates pair reviewer git shell commands strictly against commit ranges and safe flags", () => {
  const pairCases: readonly (readonly [string, boolean])[] = [
    ["git diff --no-ext-diff --no-textconv a1b2c3d4..HEAD", true],
    [
      "git diff --no-ext-diff --no-textconv -U 3 --stat a1b2c3d4..e5f6a7b8 -- docs/--output.md",
      true,
    ],
    [
      "git log -n 5 --no-ext-diff --no-textconv --format='%h %s' a1b2c3d4..HEAD",
      true,
    ],
    ["git log --no-ext-diff --no-textconv --oneline HEAD", true],
    ["> pwned.txt; git diff --no-ext-diff --no-textconv a1b2c3d4..HEAD", false],
    ["git diff --no-ext-diff --no-textconv -S a1b2c3d4..HEAD HEAD", false],
    ["git diff --no-ext-diff --no-textconv a1b2c3d4..HEAD > pwned.txt", false],
    ["git diff --no-ext-diff --no-textconv a1b2c3d4..HEAD 2>&1", false],
    ["git diff --no-ext-diff --no-textconv a1b2c3d4..HEAD &", false],
    ["git diff --no-ext-diff --no-textconv HEAD file..txt", false],
    ["git diff --no-ext-diff --no-textconv -- a1b2c3d4..HEAD", false],
    [
      "git diff --no-ext-diff --no-textconv a1b2c3d4..HEAD -- ../outside.py",
      false,
    ],
    ["git diff a1b2c3d4..HEAD", false],
    ["git diff --no-ext-diff --no-textconv --output=pwn a1b2c3d4..HEAD", false],
    ["git log --no-ext-diff --no-textconv --show-signature HEAD", false],
    ["git log --no-ext-diff --no-textconv --format=%GG HEAD", false],
    ["git log --no-ext-diff --no-textconv --format=%+G? HEAD", false],
    ["git diff --no-ext-diff --no-textconv a1b2c3d4..HEAD && rm -rf .", false],
  ];

  for (const [command, expected] of pairCases) {
    expect(isSafePairReviewerShellCommand(command)).toBe(expected);
  }

  const worktreeCases: readonly (readonly [string, boolean])[] = [
    ["git diff --no-ext-diff --no-textconv", true],
    ["git diff --no-ext-diff --no-textconv HEAD", true],
    ["git diff --no-ext-diff --no-textconv a1b2c3d4", true],
    ["git diff --no-ext-diff --no-textconv --cached HEAD", true],
    ["git diff HEAD", false],
    ["git diff --no-ext-diff --no-textconv HEAD && id", false],
    ["git diff --no-ext-diff --no-textconv HEAD > /tmp/out", false],
  ];

  for (const [command, expected] of worktreeCases) {
    expect(
      isSafeReviewerShellCommand(command, { allowWorktreeDiff: true })
    ).toBe(expected);
  }
});
