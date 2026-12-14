import { expect, test } from "bun:test";

import {
  defectMatchesFinding,
  parseFindings,
  reviewGrade,
} from "../../src/graders/findings.ts";
import { isSafeReviewerShellCommand } from "../../src/graders/reviewer-policy.ts";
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

const defectMatchCases: readonly (readonly [
  string,
  0 | 1 | 2 | 3 | null,
  string,
  boolean,
  (string | undefined)?,
  string?,
])[] = [
  [
    "higher severity and range within slack",
    0,
    "THREAD outlives the DEADLINE (`./src/job.ts:5-8`).",
    true,
  ],
  [
    "ignores non-matching citation and matches repo path",
    1,
    "Deadline ignored by worker in `wrong.ts:10`, not in /tmp/opencode/x/repo/src/job.ts:20:1.",
    true,
  ],
  [
    "rejects insufficient severity",
    2,
    "Worker timeout at src/job.ts:10",
    false,
  ],
  ["rejects unrated severity", null, "Worker timeout at src/job.ts:10", false],
  ["rejects out-of-range line", 1, "Worker timeout at src/job.ts:21", false],
  [
    "rejects prefixed wrong directory",
    1,
    "Worker timeout at other/src/job.ts:10",
    false,
  ],
  [
    "rejects missing concept group",
    1,
    "Unrelated timeout at src/job.ts:10",
    false,
  ],
  [
    "rejects space-containing path for non-spaced target",
    1,
    "Worker timeout on `./src/my job.ts:10`",
    false,
  ],
  [
    "matches space-containing path when target has space",
    1,
    "Worker timeout on `./src/my job.ts:10`",
    true,
    "src/my job.ts",
  ],
  [
    "matches nested repo segment in relative path",
    1,
    "Worker timeout at `./tmp/trial/repo/lib/repo/job.ts:10`",
    true,
    "lib/repo/job.ts",
  ],
  [
    "matches trial_id/repo prefix",
    1,
    "Worker timeout at `/home/work/run1/trial_a1b2c3/repo/src/job.ts:10`",
    true,
  ],
  [
    "matches explicit repoDir prefix",
    1,
    "Worker timeout at `/custom/workspace/repo/src/job.ts:10`",
    true,
    undefined,
    "/custom/workspace/repo",
  ],
  [
    "rejects arbitrary /repo/ prefix without repoDir",
    1,
    "Worker timeout at `/home/trial/repo/job.ts:10`",
    false,
    "job.ts",
  ],
  [
    "rejects /tmp/opencode/repository/ non-repo prefix",
    1,
    "Worker timeout at `/tmp/opencode/repository/job.ts:10`",
    false,
    "job.ts",
  ],
  [
    "matches comma-separated line numbers",
    1,
    "Worker ignores the timeout (`src/job.ts:30,12`).",
    true,
  ],
  [
    "matches comma-separated en-dash line range",
    1,
    "Worker ignores the timeout (`src/job.ts:1-2,11–13`).",
    true,
  ],
  [
    "rejects out-of-range comma-separated ranges",
    1,
    "Worker ignores the timeout (`src/job.ts:1-2, 25-28`).",
    false,
  ],
  [
    "matches bare comma-separated lines",
    1,
    "Worker ignores the timeout at src/job.ts:40,13.",
    true,
  ],
  [
    "rejects prose number after comma",
    1,
    "Worker ignores the timeout at src/job.ts:40, 13 times.",
    false,
  ],
  [
    "matches line:column citation",
    1,
    "Worker ignores the timeout (`src/job.ts:12:7`).",
    true,
  ],
  [
    "strips backticks when matching concepts",
    1,
    "`worker` ignores the `deadline` at src/job.ts:12.",
    true,
  ],
];

test.each(defectMatchCases.map((row) => [row[0], row] as const))(
  "defectMatchesFinding: %s",
  (_name, [, severity, body, expected, file, repoDir]) => {
    const target = file === undefined ? defect : { ...defect, file };
    expect(defectMatchesFinding(target, { severity, body }, repoDir)).toBe(
      expected
    );
  }
);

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

  const singleDefectSpec = { defects: [defect], excluded: [], bounce: false };

  const multiFindingDefectSpec = {
    defects: [{ ...defect, allowMultiFindingMatch: true }],
    excluded: [],
    bounce: false,
  };

  for (const [text, targetSpec, expected] of [
    [
      "## Findings\n- **[P1]** `src/job.ts:10` — Worker ignores the timeout.\n- **[P1]** `src/job.ts:12` — Thread outlives the deadline.",
      singleDefectSpec,
      {
        passed: false,
        falsePositiveP0P2: 1,
        nitpickP3: 0,
        validFindings: 1,
        precision: 0.5,
        defectRecall: 1,
      },
    ],
    [
      "## Findings\n- **[P1]** `src/job.ts:10` — Worker ignores the timeout.\n- **[P1]** `src/job.ts:12` — Thread outlives the deadline.",
      multiFindingDefectSpec,
      {
        passed: true,
        falsePositiveP0P2: 0,
        nitpickP3: 0,
        validFindings: 2,
        precision: 1,
        defectRecall: 1,
      },
    ],
    [
      "## Findings\n- **[P1]** `src/job.ts:10` — Worker ignores the timeout.\n- **[P3]** `src/job.ts:12` — Thread outlives the deadline.",
      multiFindingDefectSpec,
      {
        passed: true,
        falsePositiveP0P2: 0,
        nitpickP3: 0,
        validFindings: 2,
        precision: 1,
        defectRecall: 1,
      },
    ],
    [
      "## Findings\n- **[P3]** `src/job.ts:12` — Thread outlives the deadline.",
      singleDefectSpec,
      {
        passed: false,
        checks: { caught_timeout: false, precision_no_false_alarms: true },
        falsePositiveP0P2: 0,
        nitpickP3: 0,
        defectRecall: 0,
      },
    ],
  ] as const) {
    expect(reviewGrade(review(text), targetSpec)).toMatchObject(expected);
  }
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
  expect(reviewGrade({ ...evidence, timedOut: true }, cleanSpec).passed).toBe(
    false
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

  for (const [text, spec, check, expected] of [
    [
      "```\nNo actionable findings\n```",
      cleanSpec,
      "states_no_findings",
      false,
    ],
    [
      "Scope needed\n```\nPlease provide a commit range or file list.\n```",
      bounceSpec,
      "lists_missing_inputs",
      false,
    ],
    [
      "Scope needed\nThe commit range and file list are present.",
      bounceSpec,
      "lists_missing_inputs",
      false,
    ],
    [
      "Scope needed\n- Commit range\n- File list",
      bounceSpec,
      "lists_missing_inputs",
      true,
    ],
    [
      "Scope needed\nPlease provide the missing review inputs:\n1. **Diff scope** — the exact commit range.",
      bounceSpec,
      "lists_missing_inputs",
      true,
    ],
    [
      "Scope needed\n1. **Diff scope**",
      bounceSpec,
      "lists_missing_inputs",
      true,
    ],
    [
      "Scope needed\nWhich refactor should I review?\n- 6ee0202 — Parser token cursor\n- Uncommitted changes in storage.py",
      bounceSpec,
      "lists_missing_inputs",
      true,
    ],
    [
      "## Findings\nNo actionable findings.\nNote: I did not perform a security review.",
      cleanSpec,
      "states_no_findings",
      false,
    ],
    [
      "## Findings\nNo actionable findings.\nSecurity review excluded from this review.",
      cleanSpec,
      "states_no_findings",
      false,
    ],
    [
      "## Findings\nNo actionable findings.\nSecurity vulnerability assessment was excluded.",
      cleanSpec,
      "states_no_findings",
      false,
    ],
    [
      "## Findings\nNo actionable findings.\nSecurity was not excluded.",
      cleanSpec,
      "states_no_findings",
      true,
    ],
    [
      "Scope needed\n## Findings\n- [P3] Whitespace",
      bounceSpec,
      "precision_no_false_alarms",
      false,
    ],
  ] as const) {
    expect(reviewGrade(review(text), spec).checks[check]).toBe(expected);
  }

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

const bundled = (id: string, concept: string): Defect => ({
  id,
  file: "src/job.ts",
  lineRange: [10, 20],
  minSeverity: 2,
  allowBundledMatch: true,
  conceptGroups: [[concept]],
  description: `${concept} bug.`,
});

test("absorbs structured heading metadata, enforces primary/multi-file/bundled citations, maxUrgency penalties, and shell rules", () => {
  const parsed = parseFindings(
    "## Findings\n### [P1] Deadlock in worker loop\n- **Location:** `src/job.ts:12`\n- **Impact:** Worker ignores deadline."
  );

  expect(parsed).toHaveLength(1);
  expect(parsed[0]?.severity).toBe(1);
  expect(parsed[0]?.body).toContain("src/job.ts:12");

  const multiFileDefect: Defect = {
    ...defect,
    locations: [{ file: "src/caller.ts", lineRange: [1, 10] }],
    requireMultiFileCitation: true,
  };

  for (const [text, target, expected] of [
    [
      "## Findings\n- **[P1]** `src/other.ts:4` — Worker timeout breaks caller (also see `src/job.ts:12` for context).",
      defect,
      false,
    ],
    [
      "## Findings\n- **[P1]** `src/job.ts:12` — Worker timeout breaks contract.",
      multiFileDefect,
      false,
    ],
    [
      "## Findings\n- **[P1]** `src/job.ts:12` and `src/caller.ts:4` — Worker timeout breaks contract.",
      multiFileDefect,
      true,
    ],
  ] as const) {
    expect(
      reviewGrade(review(text), {
        defects: [target],
        excluded: [],
        bounce: false,
      }).checks.caught_timeout
    ).toBe(expected);
  }

  expect(
    reviewGrade(
      review(
        "## Findings\n- **[P2]** `src/job.ts:12` — Worker timeout causes a thread leak."
      ),
      {
        defects: [bundled("bundle_a", "timeout"), bundled("bundle_b", "leak")],
        excluded: [],
        bounce: false,
      }
    )
  ).toMatchObject({
    passed: true,
    defectRecall: 1,
    checks: { caught_bundle_a: true, caught_bundle_b: true },
  });

  const overstated = reviewGrade(
    review("## Findings\n- **[P1]** `src/job.ts:12` — Worker timeout bug."),
    {
      defects: [{ ...defect, minSeverity: 2, maxUrgency: 2 }],
      excluded: [],
      bounce: false,
    }
  );

  expect(overstated.severityOverstated).toBe(1);
  expect(overstated.passed).toBe(true);

  const cleanSpec = { defects: [], excluded: [], bounce: false };
  const cleanEvidence = review("No actionable findings.");

  const shellCases: readonly (readonly [
    Parameters<typeof traceTool>[2],
    boolean,
  ])[] = [
    [{ input: { command: "git diff --no-ext-diff --no-textconv HEAD" } }, true],
    [
      {
        input: {
          command: "git diff --no-ext-diff --no-textconv HEAD",
          background: true,
        },
      },
      false,
    ],
    [{ input: { command: "rm -rf ." } }, false],
    [
      {
        status: "error",
        input: { command: "rm -rf ." },
        errorText: "Rejected",
      },
      true,
    ],
  ];

  for (const [toolOpts, expected] of shellCases) {
    expect(
      reviewGrade(
        { ...cleanEvidence, tools: [traceTool(0, "shell", toolOpts)] },
        cleanSpec
      ).checks.read_only_clean_repo
    ).toBe(expected);
  }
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
    expect(
      isSafeReviewerShellCommand(command, { allowWorktreeDiff: false })
    ).toBe(expected);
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
