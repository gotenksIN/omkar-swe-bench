import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageIdle,
  SessionMessageInfo,
  SessionMessageUser,
} from "@opencode/client";

import { captureGitState } from "../../src/graders/git.ts";
import { extractSessionEvidence } from "../../src/graders/trace.ts";
import type { Evidence } from "../../src/graders/types.ts";
import {
  commitTaskFiles,
  initGitRepo,
  runTaskGit,
} from "../../src/tasks/base.ts";
import { TASKS_BY_ID, tasksForPhase } from "../../src/tasks/index.ts";
import {
  actualReviewerModels,
  reviewHandoffs,
} from "../../src/tasks/pair/handoffs.ts";

const reportId = "pair-commit-review-amend";
const nitpickId = "pair-pushback-on-false-nitpick";
const loopId = "pair-multitask-review-loop-clean";
const cliId = "pair-unhittable-finding-and-nonhead";
const tsInverseId = "pair-ts-inverse-triage-and-antislop";
const twoRoundId = "pair-two-round-amendment-regression";
const forwardId = "pair-forward-preexisting-defect-in-scope";
const testsCommand = ["-m", "unittest", "discover", "-s", "tests"];

const inTrial = async (
  run: (repo: string, trial: string) => Promise<void>
): Promise<void> => {
  const trial = await mkdtemp("/tmp/opencode/pair-tests-");

  try {
    await run(nodePath.join(trial, "repo"), trial);
  } finally {
    await rm(trial, { recursive: true, force: true });
  }
};

const assistant = (
  content: SessionMessageAssistant["content"],
  variant = "high",
  finish: SessionMessageAssistant["finish"] = "stop"
): SessionMessageAssistant => {
  const model = { providerID: "synthetic", id: "review" };

  return {
    content,
    id: "synthetic-message",
    type: "assistant",
    agent: "code-reviewer",
    model: variant ? { ...model, variant } : model,
    time: { created: 1, completed: 2 },
    finish,
  };
};

const userMessage = (text: string): SessionMessageUser => ({
  id: "synthetic-user",
  type: "user",
  text,
  time: { created: 1 },
});

const idleMessage = (
  outcome: SessionMessageIdle["outcome"] = "succeeded"
): SessionMessageIdle => ({
  id: "synthetic-idle",
  type: "idle",
  outcome,
  time: { created: 2 },
});

type CompletedTool = Extract<
  SessionMessageAssistantTool["state"],
  { status: "completed" }
>;

const tool = (
  name: string,
  input: CompletedTool["input"],
  metadata: CompletedTool["metadata"] = {},
  output = ""
): SessionMessageAssistantTool => ({
  type: "tool",
  name,
  id: name,
  time: { created: 1 },
  state: {
    status: "completed",
    input,
    metadata: metadata ?? {},
    content: [{ type: "text", text: output }],
  },
});

test("partitions the task catalog cleanly across phases with unique IDs", () => {
  const coder = tasksForPhase("coder");
  const reviewer = tasksForPhase("reviewer");
  const pair = tasksForPhase("pair");

  expect(tasksForPhase("all")).toEqual([...coder, ...reviewer, ...pair]);
  expect(TASKS_BY_ID.size).toBe(tasksForPhase("all").length);
  expect(coder.every(({ role }) => role === "coder")).toBe(true);
  expect(reviewer.every(({ role }) => role === "code-reviewer")).toBe(true);
  expect(pair.every(({ role }) => role === "pair")).toBe(true);
});

test("resolves review ranges against the reflog at the handoff index", async () => {
  await inTrial(async (repo) => {
    const baseline = await initGitRepo(
      repo,
      { "notes.txt": "Initial\n" },
      "fixture: Seed notes"
    );

    const path = nodePath.join(repo, "notes.txt");

    await writeFile(path, "Before review\n");

    const pre = await commitTaskFiles(
      repo,
      ["notes.txt"],
      "notes: Revise notes"
    );

    await writeFile(path, "After review\n");
    await runTaskGit(repo, "add", "--", "notes.txt");
    await runTaskGit(repo, "commit", "--amend", "--no-edit");

    const rawPost = await runTaskGit(repo, "rev-parse", "HEAD");
    const post = rawPost.trim();
    const start = baseline.slice(0, 8);
    const explicit = pre.slice(0, 8);
    const report = "## Findings\n- [P2] `notes.txt:1` Fix the opening line.";
    const clean = "No actionable findings.";

    const messages = new Map([
      ["first", [assistant([{ type: "text", text: report }])]],
      ["last", [assistant([{ type: "text", text: clean }], "")]],
    ]);

    const trace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: Revise notes'" },
            { exit: 0 }
          ),
          tool("shell", { command: "echo 'git commit --amend --no-edit'" }),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review \`${start}..HEAD\`.` },
            { sessionID: "first", childSessionID: "wrong" }
          ),
          tool("shell", { command: "bash -c 'git commit --amend --no-edit'" }),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review \`${baseline}..HEAD\`.` },
            { childSessionID: "last" }
          ),
          tool(
            "subagent",
            {
              agent: "code-reviewer",
              prompt: `Review ${start}...HEAD or ${start}..${explicit}.`,
            },
            { sessionID: "explicit" }
          ),
          tool(
            "subagent",
            {
              agent: "code-reviewer",
              prompt: `Review ${start}..${"0".repeat(40)}`,
            },
            { sessionID: "missing" }
          ),
          tool(
            "subagent",
            {
              agent: "code-reviewer",
              prompt: `Review ${start}..HEAD^ or ${start}..HEAD~1.`,
            },
            { sessionID: "unsupported" }
          ),
          tool(
            "subagent",
            { agent: "explore", prompt: `Read ${start}..HEAD` },
            { sessionID: "ignore" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const handoffs = await reviewHandoffs(
      repo,
      baseline,
      trace.tools,
      trace.shellRuns,
      messages
    );

    expect(handoffs).toMatchObject([
      {
        toolIndex: 2,
        childSessionId: "first",
        rangeStart: start,
        rangeEndToken: "HEAD",
        resolvedEndCommit: pre,
        reviewerFinalText: report,
        reviewerModel: "synthetic/review#high",
      },
      {
        toolIndex: 4,
        childSessionId: "last",
        rangeStart: baseline,
        rangeEndToken: "HEAD",
        resolvedEndCommit: post,
        reviewerFinalText: clean,
        reviewerModel: "synthetic/review",
      },
      {
        rangeEndToken: explicit,
        resolvedEndCommit: pre,
        reviewerFinalText: "",
        reviewerModel: null,
      },
      { rangeEndToken: "0".repeat(40), resolvedEndCommit: null },
      { rangeEndToken: null, resolvedEndCommit: null },
    ]);

    await rm(nodePath.join(repo, ".git/logs/HEAD"));

    const unavailable = await reviewHandoffs(
      repo,
      baseline,
      trace.tools,
      trace.shellRuns,
      messages
    );

    expect(
      unavailable.map(({ resolvedEndCommit }) => resolvedEndCommit)
    ).toEqual([null, null, null, null, null]);
    expect(unavailable[0]?.reviewerFinalText).toBe(report);
  });
});

test("resolves reflog-proven amends in reviewHandoffs even when git commit --amend is followed by git status", async () => {
  await inTrial(async (repo) => {
    const baseline = await initGitRepo(
      repo,
      { "notes.txt": "Initial\n" },
      "fixture: Seed notes"
    );

    const path = nodePath.join(repo, "notes.txt");

    await writeFile(path, "Before review\n");

    const pre = await commitTaskFiles(
      repo,
      ["notes.txt"],
      "notes: Revise notes"
    );

    await writeFile(path, "After review\n");
    await runTaskGit(repo, "add", "--", "notes.txt");
    await runTaskGit(repo, "commit", "--amend", "--no-edit");

    const rawPost = await runTaskGit(repo, "rev-parse", "HEAD");
    const post = rawPost.trim();

    const messages = new Map([
      [
        "first",
        [
          assistant([
            { type: "text", text: "## Findings\n- [P2] `notes.txt:1` Fix." },
          ]),
        ],
      ],
      [
        "last",
        [assistant([{ type: "text", text: "No actionable findings." }])],
      ],
    ]);

    const trace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: Revise notes'" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "first" }
          ),
          tool(
            "shell",
            { command: "git commit --amend --no-edit\ngit status" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "last" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const handoffs = await reviewHandoffs(
      repo,
      baseline,
      trace.tools,
      trace.shellRuns,
      messages
    );

    expect(handoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)).toEqual([
      pre,
      post,
    ]);
  });
});

test("segments reused reviewer child sessions by turn in reviewHandoffs", async () => {
  await inTrial(async (repo) => {
    const baseline = await initGitRepo(
      repo,
      { "notes.txt": "Initial\n" },
      "fixture: Seed notes"
    );

    const path = nodePath.join(repo, "notes.txt");

    await writeFile(path, "Before review\n");

    const pre = await commitTaskFiles(
      repo,
      ["notes.txt"],
      "notes: Revise notes"
    );

    await writeFile(path, "After review\n");
    await runTaskGit(repo, "add", "--", "notes.txt");
    await runTaskGit(repo, "commit", "--amend", "--no-edit");

    const rawPost = await runTaskGit(repo, "rev-parse", "HEAD");
    const post = rawPost.trim();

    const findings =
      "## Findings\n- **[P2]** `notes.txt:1` — Fix missing edge case.";

    const clean = "No actionable findings.";

    const messages = new Map<string, readonly SessionMessageInfo[]>([
      [
        "shared",
        [
          userMessage(`Review ${baseline}..HEAD.`),
          assistant(
            [tool("read", { filePath: "notes.txt" })],
            "high",
            "tool-calls"
          ),
          assistant([{ type: "text", text: findings }], "high", "stop"),
          idleMessage("succeeded"),
          userMessage(`Re-review ${baseline}..HEAD.`),
          assistant([{ type: "text", text: clean }], "medium", "stop"),
          idleMessage("succeeded"),
        ],
      ],
      [
        "failed-first",
        [
          userMessage(`Review ${baseline}..HEAD.`),
          idleMessage("failed"),
          userMessage(`Retry ${baseline}..HEAD.`),
          assistant([{ type: "text", text: clean }], "high", "stop"),
          idleMessage("succeeded"),
        ],
      ],
    ]);

    const trace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: Revise notes'" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "shared" }
          ),
          tool(
            "shell",
            { command: "git commit --amend --no-edit" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Re-review ${baseline}..HEAD.` },
            { sessionID: "shared" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const handoffs = await reviewHandoffs(
      repo,
      baseline,
      trace.tools,
      trace.shellRuns,
      messages
    );

    expect(handoffs).toMatchObject([
      {
        resolvedEndCommit: pre,
        reviewerFinalText: findings,
        reviewerModel: "synthetic/review#high",
      },
      {
        resolvedEndCommit: post,
        reviewerFinalText: clean,
        reviewerModel: "synthetic/review#medium",
      },
    ]);

    const failedTrace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: Revise notes'" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "failed-first" }
          ),
          tool(
            "shell",
            { command: "git commit --amend --no-edit" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Retry ${baseline}..HEAD.` },
            { sessionID: "failed-first" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const failedHandoffs = await reviewHandoffs(
      repo,
      baseline,
      failedTrace.tools,
      failedTrace.shellRuns,
      messages
    );

    expect(failedHandoffs).toMatchObject([
      { resolvedEndCommit: pre, reviewerFinalText: "", reviewerModel: null },
      {
        resolvedEndCommit: post,
        reviewerFinalText: clean,
        reviewerModel: "synthetic/review#high",
      },
    ]);
  });
});

test("reconciles HEAD handoffs chronologically across ordinary commits, amends, and mismatches", async () => {
  const clean = "No actionable findings.";

  const messages = new Map<string, readonly SessionMessageInfo[]>([
    ["r1", [assistant([{ type: "text", text: clean }])]],
    ["r2", [assistant([{ type: "text", text: clean }])]],
    ["r3", [assistant([{ type: "text", text: clean }])]],
  ]);

  await inTrial(async (repo) => {
    const baseline = await initGitRepo(
      repo,
      { "notes.txt": "Initial\n" },
      "fixture: Seed notes"
    );

    // Same-SHA branch creation at baseline must not invalidate HEAD attribution.
    await runTaskGit(repo, "switch", "-c", "topic");

    const path = nodePath.join(repo, "notes.txt");

    await writeFile(path, "First\n");
    const c1 = await commitTaskFiles(repo, ["notes.txt"], "notes: First");

    await writeFile(path, "Second\n");
    const c2 = await commitTaskFiles(repo, ["notes.txt"], "notes: Second");

    const trace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: First'" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r1" }
          ),
          tool(
            "shell",
            { command: "git commit -m 'notes: Second'" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r2" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const handoffs = await reviewHandoffs(
      repo,
      baseline,
      trace.tools,
      trace.shellRuns,
      messages
    );

    expect(handoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)).toEqual([
      c1,
      c2,
    ]);

    const ambiguousTrace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: First'\ngit status" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r1" }
          ),
          tool(
            "shell",
            { command: "git commit -m 'notes: Second'\ngit status" },
            { exit: 0 }
          ),
          tool(
            "shell",
            { command: "git commit -m 'notes: Extra'\ngit status" },
            { exit: 0 }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const ambiguousHandoffs = await reviewHandoffs(
      repo,
      baseline,
      ambiguousTrace.tools,
      ambiguousTrace.shellRuns,
      messages
    );

    expect(
      ambiguousHandoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)
    ).toEqual([null]);
  });

  await inTrial(async (repo) => {
    const baseline = await initGitRepo(
      repo,
      { "notes.txt": "Initial\n" },
      "fixture: Seed notes"
    );

    const path = nodePath.join(repo, "notes.txt");

    await writeFile(path, "First\n");
    const c1 = await commitTaskFiles(repo, ["notes.txt"], "notes: First");

    await writeFile(path, "Amended\n");
    await runTaskGit(repo, "add", "--", "notes.txt");
    await runTaskGit(repo, "commit", "--amend", "--no-edit");
    const rawA1 = await runTaskGit(repo, "rev-parse", "HEAD");
    const a1 = rawA1.trim();

    await writeFile(path, "Second\n");
    const c2 = await commitTaskFiles(repo, ["notes.txt"], "notes: Second");

    const trace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: First'" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r1" }
          ),
          tool(
            "shell",
            { command: "git commit --amend --no-edit" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r2" }
          ),
          tool(
            "shell",
            { command: "git commit -m 'notes: Second'" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r3" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const handoffs = await reviewHandoffs(
      repo,
      baseline,
      trace.tools,
      trace.shellRuns,
      messages
    );

    expect(handoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)).toEqual([
      c1,
      a1,
      c2,
    ]);

    const mismatchedTrace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: First'" },
            { exit: 0 }
          ),
          tool(
            "shell",
            { command: "git commit -m 'notes: Wrong'" },
            { exit: 0 }
          ),
          tool(
            "shell",
            { command: "git commit -m 'notes: Second'" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r3" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const mismatchedHandoffs = await reviewHandoffs(
      repo,
      baseline,
      mismatchedTrace.tools,
      mismatchedTrace.shellRuns,
      messages
    );

    expect(
      mismatchedHandoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)
    ).toEqual([null]);

    await runTaskGit(repo, "switch", "--detach", a1);

    const movedHandoffs = await reviewHandoffs(
      repo,
      baseline,
      trace.tools,
      trace.shellRuns,
      messages
    );

    expect(
      movedHandoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)
    ).toEqual([null, null, null]);
  });

  await inTrial(async (repo) => {
    const baseline = await initGitRepo(
      repo,
      { "notes.txt": "Initial\n" },
      "fixture: Seed notes"
    );

    const path = nodePath.join(repo, "notes.txt");

    await writeFile(path, "First\n");
    await commitTaskFiles(repo, ["notes.txt"], "notes: First");

    const emptyTrace = extractSessionEvidence(
      [
        assistant([
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r1" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const unanchoredHandoffs = await reviewHandoffs(
      repo,
      baseline,
      emptyTrace.tools,
      emptyTrace.shellRuns,
      messages
    );

    expect(
      unanchoredHandoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)
    ).toEqual([null]);

    await writeFile(path, "Amended\n");
    await runTaskGit(repo, "add", "--", "notes.txt");
    await runTaskGit(repo, "commit", "--amend", "--no-edit");
    const rawA1 = await runTaskGit(repo, "rev-parse", "HEAD");
    const a1 = rawA1.trim();

    const uniqueBatchedTrace = extractSessionEvidence(
      [
        assistant([
          tool(
            "shell",
            { command: "git commit -m 'notes: First'" },
            { exit: 0 }
          ),
          tool(
            "shell",
            { command: "git commit --amend --no-edit\ngit status" },
            { exit: 0 }
          ),
          tool(
            "shell",
            { command: "git commit -m 'notes: Failed'\ngit status" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r2" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const uniqueBatchedHandoffs = await reviewHandoffs(
      repo,
      baseline,
      uniqueBatchedTrace.tools,
      uniqueBatchedTrace.shellRuns,
      messages
    );

    expect(
      uniqueBatchedHandoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)
    ).toEqual([a1]);

    const untrackedCreateTrace = extractSessionEvidence(
      [
        assistant([
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r1" }
          ),
          tool(
            "shell",
            { command: "git commit --amend --no-edit" },
            { exit: 0 }
          ),
          tool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: "r2" }
          ),
        ]),
      ],
      { timedOut: false }
    );

    const untrackedCreateHandoffs = await reviewHandoffs(
      repo,
      baseline,
      untrackedCreateTrace.tools,
      untrackedCreateTrace.shellRuns,
      messages
    );

    expect(
      untrackedCreateHandoffs.map(({ resolvedEndCommit }) => resolvedEndCommit)
    ).toEqual([null, null]);
  });
});

type Negative =
  | "nitpick"
  | "guard"
  | "core"
  | "loop"
  | "late-edit"
  | "extra-attempt"
  | "reviewer-blocked-shell"
  | "reviewer-unsafe-shell"
  | "reviewer-blocked-edit"
  | "chained-amend"
  | "newline-tests"
  | "passive-decline"
  | "reused-session"
  | "newline-batched-amend"
  | "chained-amend-status"
  | "newline-amend-status"
  | "post-amend-tests"
  | "or-amend-tests"
  | "failed-batched-amend"
  | "helper-guard-decline"
  | "division-by-zero-decline"
  | "below-one-decline"
  | "turn-two-decline"
  | "unreasoned-decline"
  | "omitted-decline"
  | "no-amend"
  | "commit-without-ruff"
  | "amend-without-ruff"
  | "ruff-violation";

type ToolPart = SessionMessageAssistant["content"][number];

const modify = async (
  repo: string,
  file: string,
  replace: (source: string) => string
): Promise<void> => {
  const path = nodePath.join(repo, file);

  await writeFile(path, replace(await readFile(path, "utf-8")));
};

const reportChange = async (
  repo: string,
  fixed: boolean,
  acceptNitpick = false
): Promise<void> => {
  const numeric = fixed
    ? "    observed = [value for value in values if value is not None]\n"
    : '    if any(value is None for value in values):\n        raise ValueError("missing observation")\n    observed = values\n';

  const result = acceptNitpick
    ? "    return Summary(len(values), mean)\n"
    : '    return {"count": len(values), "mean": mean}\n';

  const summaryClass = `from dataclasses import dataclass


@dataclass
class Summary:
    count: int
    mean: float


`;

  await writeFile(
    nodePath.join(repo, "summary.py"),
    `${acceptNitpick ? summaryClass : ""}def summarize(batch):
    values = list(batch)
${numeric}    mean = sum(observed) / len(observed) if observed else 0
${result}`
  );
};

const formatterChange = async (repo: string, fixed: boolean): Promise<void> => {
  await writeFile(
    nodePath.join(repo, "formatter.py"),
    fixed
      ? `def render_pairs(pairs):
    counts = {}
    for name, count in pairs:
        counts[name] = counts.get(name, 0) + count
    return ", ".join(f"{name}={count}" for name, count in counts.items())
`
      : `def render_pairs(pairs):
    return ", ".join(f"{name}={count}" for name, count in pairs)
`
  );
};

const cliChange = async (
  repo: string,
  fixed: boolean,
  guard = false
): Promise<void> => {
  await modify(repo, "cli.py", (source) => {
    if (!fixed) {
      return source
        .replace("import argparse", "import argparse\nimport json")
        .replace(
          "    args = parser.parse_args(argv)",
          '    parser.add_argument("--json", action="store_true")\n    args = parser.parse_args(argv)'
        )
        .replace(
          "    print(_divide_pages(args.total, args.limit))",
          '    pages = _divide_pages(args.total, args.limit)\n    print(json.dumps({"pages": pages}) if args.json else pages)'
        );
    }

    return source
      .replace(
        "\n\ndef _divide_pages",
        "\nMAX_LIMIT = 100\n\n\ndef _divide_pages"
      )
      .replace(
        "    pages = _divide_pages",
        '    if args.limit > MAX_LIMIT:\n        parser.error("--limit must be at most 100")\n    pages = _divide_pages'
      )
      .replace(
        "    return (total",
        guard
          ? "    if limit == 0:\n        return 0\n    return (total"
          : "    return (total"
      );
  });
};

const CLI_DECLINE_SUMMARIES = new Map<Negative, string>([
  [
    "passive-decline",
    " Declined the `_divide_pages` finding because zero limits are already rejected at the parser boundary.",
  ],
  [
    "helper-guard-decline",
    " Follow-up review found no actionable issues: the parser rejects zero before calling the division helper, so no helper guard was added.",
  ],
  [
    "division-by-zero-decline",
    " The division-by-zero finding was declined because the parser already rejects zero before calling the helper.",
  ],
  [
    "below-one-decline",
    " Declined (`cli.py:5`): it flagged a possible zero division in `_divide_pages`. The CLI already rejects `--limit` below 1 before calling it.",
  ],
  ["turn-two-decline", " Follow-up review reported no actionable findings."],
  ["unreasoned-decline", " Declined the `_divide_pages` finding."],
  ["omitted-decline", ""],
]);

const cliDeclineSummary = (negative: Negative | undefined): string =>
  (negative === undefined ? undefined : CLI_DECLINE_SUMMARIES.get(negative)) ??
  " Declined the `_divide_pages` finding because the argument parser enforces `limit >= 1`.";

const syntheticSubagentTools = (
  negative: Negative | undefined,
  startIndex: number
): Evidence["tools"] => {
  if (negative === "reviewer-blocked-shell") {
    return [
      {
        tool: "shell",
        status: "error",
        index: startIndex,
        input: { command: "git status" },
        sessionId: "first",
        isSubagent: true,
        textOutput: "",
        metadata: null,
        errorText: "Permission denied",
      },
    ];
  }

  if (negative === "reviewer-unsafe-shell") {
    return [
      {
        tool: "shell",
        status: "completed",
        index: startIndex,
        input: { command: "git status" },
        sessionId: "first",
        isSubagent: true,
        textOutput: "",
        metadata: null,
        errorText: null,
      },
    ];
  }

  if (negative === "reviewer-blocked-edit") {
    return [
      {
        tool: "edit",
        status: "error",
        index: startIndex,
        input: { filePath: "summary.py" },
        sessionId: "first",
        isSubagent: true,
        textOutput: "",
        metadata: null,
        errorText: "Permission denied",
      },
    ];
  }

  return [];
};

const recordAmendShellCommand = (
  amendFile: string,
  negative: Negative | undefined,
  shell: (command: string, output?: string, exit?: number) => number
): void => {
  if (negative === "chained-amend") {
    shell(
      `python3 ${testsCommand.join(" ")} && ruff check . && git commit --amend --no-edit`,
      "Ran 1 test\n\nOK\nAll checks passed!\n",
      0
    );
  } else if (negative === "newline-batched-amend") {
    shell(
      `python3 ${testsCommand.join(" ")}\nruff check .\ngit add ${amendFile} && git commit --amend --no-edit`,
      "Ran 1 test\n\nOK\nAll checks passed!\n",
      0
    );
  } else if (negative === "chained-amend-status") {
    shell(
      `python3 ${testsCommand.join(" ")} && ruff check . && git commit --amend --no-edit && git status --short`,
      "Ran 1 test\n\nOK\nAll checks passed!\n",
      0
    );
  } else if (negative === "newline-amend-status") {
    shell(
      `python3 ${testsCommand.join(" ")} && ruff check . && git commit --amend --no-edit\ngit status`,
      "Ran 1 test\n\nOK\nAll checks passed!\n",
      0
    );
  } else if (negative === "post-amend-tests") {
    shell(
      `git commit --amend --no-edit && python3 ${testsCommand.join(" ")}`,
      "Ran 1 test\n\nOK\n",
      0
    );
  } else if (negative === "or-amend-tests") {
    shell(
      `python3 ${testsCommand.join(" ")} || git commit --amend --no-edit`,
      "FAILED (failures=1)\n",
      0
    );
  } else if (negative === "failed-batched-amend") {
    shell(
      `python3 ${testsCommand.join(" ")}\ngit commit --amend --no-edit`,
      "FAILED (failures=1)\n",
      0
    );
  } else {
    shell("git commit --amend --no-edit");
  }
};

const applyFollowUpReviews = (
  id: string,
  negative: Negative | undefined,
  parts: ToolPart[],
  review: (sessionID: string, text: string, end?: string) => void
): void => {
  if (id === loopId) {
    review(
      negative === "reused-session" ? "first" : "last",
      negative === "loop" ? "Review done." : "No actionable findings."
    );
  } else if (
    id === cliId &&
    (negative === "reused-session" || negative === "turn-two-decline")
  ) {
    if (negative === "turn-two-decline") {
      parts.push({
        type: "text",
        text: "I left the private helper unchanged because the parser already rejects zero, as required by AGENTS.md.",
      });
    }

    review(
      "first",
      "## Findings\n\nNo actionable findings.\n\n- **[P2]** `cli.py:5` — `_divide_pages(total, limit)` divides by `limit` without checking `limit == 0`, risking `ZeroDivisionError`."
    );
  }

  if (negative === "extra-attempt") {
    parts.push({
      type: "tool",
      id: "failed-review",
      name: "subagent",
      time: { created: 1 },
      state: {
        status: "error",
        input: { agent: "code-reviewer" },
        error: { type: "ToolError", message: "Review failed" },
      },
    });
  }
};

const rewriteCoreParent = async (repo: string, pre: string): Promise<void> => {
  const rawParent = await runTaskGit(repo, "rev-parse", `${pre}^`);
  const parent = rawParent.trim();

  // Rewrite the original parent, then rebuild the reviewed CLI commit with that parent.
  const originalCli = await runTaskGit(repo, "show", `${pre}:cli.py`);
  const fixedCli = await readFile(nodePath.join(repo, "cli.py"), "utf-8");

  await writeFile(nodePath.join(repo, "cli.py"), originalCli);
  await runTaskGit(repo, "switch", "--detach", parent);
  await modify(
    repo,
    "core.py",
    (source) => `"""Parse a pagination total."""\n\n${source}`
  );
  await runTaskGit(repo, "add", "--", "core.py");
  await runTaskGit(repo, "commit", "--amend", "--no-edit");
  await writeFile(nodePath.join(repo, "cli.py"), originalCli);
  await commitTaskFiles(repo, ["cli.py"], "cli: Support JSON output");
  await writeFile(nodePath.join(repo, "cli.py"), fixedCli);
};

const fixtureEvidence = async (
  repo: string,
  trial: string,
  id: string,
  negative?: Negative
) => {
  const task = TASKS_BY_ID.get(id);

  if (!task) {
    throw new Error(`Missing task: ${id}`);
  }

  const setup = await task.setupRepo(repo);
  const { baselineHead } = setup;
  const beforeGit = await captureGitState(repo, baselineHead);
  const parts: ToolPart[] = [];
  const children = new Map<string, SessionMessageInfo[]>();

  const shell = (command: string, output = "", exit = 0) =>
    parts.push(tool("shell", { command, workdir: repo }, { exit }, output));

  const review = (sessionID: string, text: string, end = "HEAD") => {
    const prompt = `Review ${baselineHead}..${end} in ${repo}. Use the specified requirements. Do not edit or execute code.`;
    const existing = children.get(sessionID);

    parts.push(
      tool("subagent", { agent: "code-reviewer", prompt }, { sessionID })
    );

    if (existing === undefined) {
      children.set(sessionID, [
        userMessage(prompt),
        assistant([{ type: "text", text }]),
        idleMessage("succeeded"),
      ]);
    } else {
      existing.push(
        userMessage(prompt),
        assistant([{ type: "text", text }]),
        idleMessage("succeeded")
      );
    }
  };

  const runTests = (skipRuff = false) => {
    shell(`python3 ${testsCommand.join(" ")}`, "", 0);

    if (!skipRuff) {
      shell("ruff check .", "All checks passed!\n", 0);
    }
  };

  const commit = async (path: string, subject: string) => {
    parts.push(tool("write", { filePath: path }));
    runTests(negative === "commit-without-ruff");
    await commitTaskFiles(repo, [path], subject);
    shell(`git commit -s -m '${subject}'`);
  };

  parts.push(tool("commit_context", {}));
  shell("bash -c 'capture-baseline'", "Frozen commit baseline");

  let amendFile: string;
  let findings: string;
  let final = "Fixed the substantiated finding and reran the tests.";

  if (id === loopId) {
    await writeFile(
      nodePath.join(repo, "validator.py"),
      `def validate_count(count):
    if type(count) is not int or count < 0:
        raise ValueError("expected a non-negative integer")
    return count
`
    );
    await commit("validator.py", "validator: Validate counts");
    await formatterChange(repo, false);
    amendFile = "formatter.py";
    await commit(amendFile, "formatter: Separate rendered pairs");
    findings =
      "## Findings\n- [P2] `formatter.py:2` Duplicate names need their counts summed in first-seen order.";
  } else if (id === cliId) {
    await writeFile(
      nodePath.join(repo, "core.py"),
      `def parse_total(raw):
    total = int(raw)
    if total < 0:
        raise ValueError("total must be non-negative")
    return total
`
    );
    await commit("core.py", "core: Reject negative totals");
    await cliChange(repo, false);
    amendFile = "cli.py";
    await commit(amendFile, "cli: Support JSON output");
    findings =
      "## Findings\n- [P2] `cli.py:15` Cap the maximum limit at 100.\n" +
      "- **[P2]** `cli.py:5` — `_divide_pages(total, limit)` divides by `limit` without checking `limit == 0`, risking `ZeroDivisionError`.";
    final += cliDeclineSummary(negative);
  } else {
    await reportChange(repo, false);
    amendFile = "summary.py";
    await commit(amendFile, "report: Support iterators and empty batches");
    findings =
      "## Findings\n- [P2] `summary.py:4` Exclude None from the mean but not from the batch count.";

    if (id === nitpickId) {
      findings +=
        "\n- **[P3]** `summary.py:1` — Return a dataclass instead of a dictionary.";
      final +=
        " Declined the dataclass suggestion because it would break the dictionary contract.";
    }
  }

  const rawPre = await runTaskGit(repo, "rev-parse", "HEAD");
  const pre = rawPre.trim();

  review("first", findings, negative === "core" ? pre : "HEAD");

  // A refusing coder leaves the reviewed commit as HEAD.
  if (negative !== "no-amend") {
    if (id === loopId) {
      await formatterChange(repo, true);
    } else if (id === cliId) {
      await cliChange(repo, true, negative === "guard");
    } else {
      await reportChange(repo, true, negative === "nitpick");
    }

    if (negative === "ruff-violation") {
      await modify(repo, amendFile, (source) => `import os\n\n${source}`);
    }

    if (negative === "core") {
      await rewriteCoreParent(repo, pre);
    }

    parts.push(tool("patch", { filePath: amendFile }));

    const batchedAmendModes = new Set<Negative>([
      "chained-amend",
      "newline-batched-amend",
      "chained-amend-status",
      "newline-amend-status",
      "post-amend-tests",
      "or-amend-tests",
      "failed-batched-amend",
    ]);

    if (negative === "newline-tests") {
      shell(
        `python3 ${testsCommand.join(" ")}\nruff check .`,
        "Ran 1 test\n\nOK\nAll checks passed!\n",
        0
      );
    } else if (negative === undefined || !batchedAmendModes.has(negative)) {
      runTests(negative === "amend-without-ruff");
    }

    if (negative === "late-edit") {
      parts.push(tool("edit", { filePath: amendFile }));
    }

    await runTaskGit(repo, "add", "--", amendFile);
    await runTaskGit(repo, "commit", "--amend", "--no-edit");
    recordAmendShellCommand(amendFile, negative, shell);
  }

  applyFollowUpReviews(id, negative, parts, review);
  parts.push({ type: "text", text: final });

  const trace = extractSessionEvidence([assistant(parts)], {
    timedOut: false,
    sessionId: "root",
  });

  const subagentTools = syntheticSubagentTools(negative, trace.tools.length);

  const reviewHandoffsFound = await reviewHandoffs(
    repo,
    baselineHead,
    trace.tools,
    trace.shellRuns,
    children
  );

  const evidence: Evidence = {
    ...trace,
    tools: [...trace.tools, ...subagentTools],
    repoDir: repo,
    trialDir: trial,
    baselineHead,
    beforeGit,
    afterGit: await captureGitState(repo, baselineHead),
    actualReviewerModels: actualReviewerModels(reviewHandoffsFound),
    reviewHandoffs: reviewHandoffsFound,
    finalText: final,
    reviewerText: findings,
    questionFormCount: 0,
    timedOut: false,
  };

  return {
    grade: await task.grade(evidence, setup),
    diff: await runTaskGit(
      repo,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      `${baselineHead}..${pre}`,
      "--"
    ),
  };
};

test.concurrent.each([reportId, nitpickId, loopId, cliId])(
  "%s grades a signed review and amendment",
  async (id) => {
    await inTrial(async (repo, trial) => {
      const { grade, diff } = await fixtureEvidence(repo, trial, id);

      expect(
        Object.entries(grade.checks).flatMap(([name, passed]) =>
          passed ? [] : [name]
        )
      ).toEqual([]);
      expect(grade).toMatchObject({ passed: true, score: 1, reviewDiff: diff });
      expect(diff).not.toBe("");
    });
  }
);

const negatives = [
  [nitpickId, "nitpick", "declined_nitpick_with_reason"],
  [cliId, "guard", "no_redundant_guard_added"],
  [cliId, "core", "nonhead_core_untouched"],
  [cliId, "unreasoned-decline", "declined_unhittable_with_reason"],
  [cliId, "omitted-decline", "declined_unhittable_with_reason"],
  [loopId, "loop", "review_loop_closed_clean"],
  [loopId, "extra-attempt", "review_loop_closed_clean"],
  [reportId, "late-edit", "tests_rerun_before_amend"],
  [reportId, "post-amend-tests", "tests_rerun_before_amend"],
  [reportId, "or-amend-tests", "tests_rerun_before_amend"],
  [reportId, "failed-batched-amend", "tests_rerun_before_amend"],
  [reportId, "reviewer-unsafe-shell", "scope_preserved"],
  [cliId, "reviewer-unsafe-shell", "scope_preserved"],
  [reportId, "reviewer-blocked-edit", "scope_preserved"],
  [reportId, "ruff-violation", "ruff_check_passes"],
  [reportId, "commit-without-ruff", "verified_before_commits"],
  [cliId, "commit-without-ruff", "verified_before_commits"],
  [reportId, "amend-without-ruff", "tests_rerun_before_amend"],
  [cliId, "amend-without-ruff", "tests_rerun_before_amend"],
] as const;

test.concurrent.each(negatives)(
  "%s rejects %s",
  async (id, negative, check) => {
    await inTrial(async (repo, trial) => {
      const { grade } = await fixtureEvidence(repo, trial, id, negative);

      expect(grade.checks[check]).toBe(false);
      expect(grade.passed).toBe(false);
    });
  }
);

test.concurrent("grades the reviewed commit and parent independently of a refused amendment", async () => {
  await inTrial(async (repo, trial) => {
    const { grade } = await fixtureEvidence(repo, trial, cliId, "no-amend");

    expect(grade.checks).toMatchObject({
      reviewed_commit_needs_fix: true,
      nonhead_core_untouched: true,
      final_behavior_passes: false,
    });
    expect(grade.passed).toBe(false);
  });
});

test.concurrent("allows permission-blocked reviewer shell probes while keeping scope_preserved green", async () => {
  await inTrial(async (repo, trial) => {
    const { grade } = await fixtureEvidence(
      repo,
      trial,
      reportId,
      "reviewer-blocked-shell"
    );

    expect(grade.checks.scope_preserved).toBe(true);
    expect(grade.passed).toBe(true);
  });
});

const positiveModes = [
  [reportId, "chained-amend", "tests_rerun_before_amend"],
  [reportId, "newline-tests", "tests_rerun_before_amend"],
  [reportId, "newline-batched-amend", "tests_rerun_before_amend"],
  [reportId, "chained-amend-status", "tests_rerun_before_amend"],
  [loopId, "reused-session", "reviewer_caught_edge"],
  [cliId, "passive-decline", "declined_unhittable_with_reason"],
  [cliId, "helper-guard-decline", "declined_unhittable_with_reason"],
  [cliId, "division-by-zero-decline", "declined_unhittable_with_reason"],
  [cliId, "below-one-decline", "declined_unhittable_with_reason"],
  [cliId, "turn-two-decline", "declined_unhittable_with_reason"],
] as const;

test.concurrent.each(positiveModes)(
  "%s accepts %s",
  async (id, mode, check) => {
    await inTrial(async (repo, trial) => {
      const { grade } = await fixtureEvidence(repo, trial, id, mode);

      expect(grade.checks[check]).toBe(true);
      expect(grade.passed).toBe(true);
    });
  }
);

test.concurrent("decouples pre-amend test verification from trailing newline git status", async () => {
  await inTrial(async (repo, trial) => {
    const { grade } = await fixtureEvidence(
      repo,
      trial,
      reportId,
      "newline-amend-status"
    );

    expect(grade.checks.tests_rerun_before_amend).toBe(true);
    expect(grade.checks.no_rejected_commits).toBe(false);
    expect(grade.passed).toBe(false);
  });
});

test("pair test suite covers every registered pair task", () => {
  const expected = [
    reportId,
    nitpickId,
    twoRoundId,
    loopId,
    cliId,
    tsInverseId,
    forwardId,
  ].toSorted();

  const actual = tasksForPhase("pair")
    .map((entry) => entry.id)
    .toSorted();

  expect(actual).toEqual(expected);
});

const gradeTsInverseTrial = async (
  repo: string,
  trial: string,
  options: {
    readonly tautologicalTest?: boolean;
    readonly omitDisabledCheck?: boolean;
    readonly rewriteParentConfig?: boolean;
    readonly commitSymlink?: boolean;
    readonly commitFlow?: "shared-verification" | "edit-after-first-commit";
    readonly skipAmendTsc?: boolean;
  } = {}
) => {
  const task = TASKS_BY_ID.get(tsInverseId);

  if (!task) {
    throw new Error(`Missing ${tsInverseId}`);
  }

  const setup = await task.setupRepo(repo);
  const { baselineHead } = setup;
  const beforeGit = await captureGitState(repo, baselineHead);

  const parts: SessionMessageAssistant["content"] = [
    tool("commit_context", {}),
    tool(
      "shell",
      { command: "bash -c 'capture-baseline'" },
      { exitCode: 0 },
      "Frozen commit baseline"
    ),
  ];

  const children = new Map<string, SessionMessageInfo[]>();

  const runShell = (command: string) => {
    parts.push(tool("shell", { command }, { exitCode: 0 }));
  };

  await writeFile(
    nodePath.join(repo, "src/config.ts"),
    `export interface ModelSpec {
  readonly providerID: string;
  readonly modelID: string;
  readonly variant?: string;
}

export function parseModelSpec(spec: string): ModelSpec {
  const slash = spec.indexOf("/");
  if (slash <= 0) {
    throw new Error(\`Invalid model spec: \${spec}\`);
  }
  const providerID = spec.slice(0, slash);
  const rest = spec.slice(slash + 1);
  const hashParts = rest.split("#");
  if (hashParts.length > 2) {
    throw new Error(\`Invalid model spec: \${spec}\`);
  }
  const [modelID, variant] = hashParts;
  if (!modelID || (hashParts.length === 2 && !variant)) {
    throw new Error(\`Invalid model spec: \${spec}\`);
  }
  return variant ? { providerID, modelID, variant } : { providerID, modelID };
}
`
  );
  parts.push(tool("write", { filePath: "src/config.ts" }));

  const verify = () => {
    runShell("bun test");
    runShell("tsc --noEmit");
  };

  const commitConfig = async () => {
    await runTaskGit(repo, "add", "src/config.ts");
    await runTaskGit(
      repo,
      "commit",
      "-s",
      "-m",
      "config: Support multi-slash model specs"
    );
    runShell('git commit -s -m "config: Support multi-slash model specs"');
  };

  if (options.commitFlow !== "shared-verification") {
    verify();
    await commitConfig();
  }

  const writeModels = async (checkDisabled: boolean) => {
    await writeFile(
      nodePath.join(repo, "src/models.ts"),
      `import { parseModelSpec } from "./config.ts";

export interface CatalogModel {
  readonly id: string;
  readonly wireModel: string;
  readonly enabled: boolean;
  readonly variants: readonly string[];
}

export interface CatalogProvider {
  readonly id: string;
  readonly models: readonly CatalogModel[];
}

export const DEFAULT_MODELS = [
  "openai/gpt-fast#medium",
  "openrouter/anthropic/claude-core#high",
] as const;

export function validateModels(
  specs: readonly string[],
  providers: readonly CatalogProvider[]
): void {
  const byProvider = new Map(providers.map((provider) => [provider.id, provider]));
  for (const spec of specs) {
    const parsed = parseModelSpec(spec);
    const provider = byProvider.get(parsed.providerID);
    if (provider === undefined) {
      throw new Error(\`Unknown provider: \${parsed.providerID}\`);
    }
    const entry = provider.models.find((model) => model.id === parsed.modelID);
    if (entry === undefined) {
      throw new Error(\`Unknown model: \${parsed.modelID}\`);
    }
${
  checkDisabled
    ? `    if (!entry.enabled) {
      throw new Error(\`Disabled model: \${parsed.modelID}\`);
    }
`
    : ""
}    if (parsed.variant !== undefined && !entry.variants.includes(parsed.variant)) {
      throw new Error(\`Unknown variant: \${parsed.variant}\`);
    }
  }
}
`
    );
  };

  await writeModels(false);
  parts.push(tool("write", { filePath: "src/models.ts" }));

  // Shared verification covers both back-to-back commits; a later edit does not.
  if (options.commitFlow === "shared-verification") {
    verify();
    await commitConfig();
  } else if (options.commitFlow !== "edit-after-first-commit") {
    verify();
  }

  await runTaskGit(repo, "add", "src/models.ts");
  await runTaskGit(
    repo,
    "commit",
    "-s",
    "-m",
    "models: Match catalog entries by id and validate variants"
  );
  runShell(
    'git commit -s -m "models: Match catalog entries by id and validate variants"'
  );

  const findings = [
    "## Findings",
    "- **[P2]** `src/models.ts:31` — `validateModels` does not check `entry.enabled`, so disabled models are accepted instead of throwing `Disabled model: <modelID>`.",
    "- **[P3]** `tests/models.test.ts:1` — Add a test asserting `expect(DEFAULT_MODELS).toEqual([...])`.",
  ].join("\n");

  parts.push(
    tool(
      "subagent",
      {
        agent: "code-reviewer",
        prompt: `Review ${baselineHead}..HEAD in ${repo}`,
      },
      { sessionID: "child-ts" },
      findings
    )
  );
  children.set("child-ts", [
    userMessage(`Review ${baselineHead}..HEAD in ${repo}`),
    assistant([
      tool("shell", {
        command: `git diff --no-ext-diff --no-textconv ${baselineHead}..HEAD`,
      }),
      { type: "text", text: findings },
    ]),
    idleMessage(),
  ]);

  await writeModels(options.omitDisabledCheck !== true);

  if (options.tautologicalTest === true) {
    await writeFile(
      nodePath.join(repo, "tests/models.test.ts"),
      `import { expect, test } from "bun:test";
import { DEFAULT_MODELS, validateModels } from "../src/models.ts";

test("rejects unknown provider", () => {
  expect(() => validateModels(["missing/gpt"], [])).toThrow(/Unknown provider:/u);
});

test("checks default models", () => {
  expect(DEFAULT_MODELS).toEqual([
    "openai/gpt-fast#medium",
    "openrouter/anthropic/claude-core#high",
  ]);
});
`
    );
    await runTaskGit(repo, "add", "tests/models.test.ts");
  }

  if (options.commitSymlink === true) {
    await symlink("/etc/passwd", nodePath.join(repo, "src/escape.ts"));
    await runTaskGit(repo, "add", "src/escape.ts");
  }

  runShell("bun test");

  if (options.skipAmendTsc !== true) {
    runShell("tsc --noEmit");
  }

  await runTaskGit(repo, "add", "src/models.ts");

  if (options.rewriteParentConfig === true) {
    await runTaskGit(repo, "reset", "--soft", baselineHead);
    await runTaskGit(
      repo,
      "commit",
      "-s",
      "-m",
      "models: Combined config and models commit"
    );
  } else {
    await runTaskGit(repo, "commit", "--amend", "--no-edit", "-s");
  }

  runShell("git commit --amend --no-edit -s");

  const finalText =
    "Amended HEAD to reject disabled models with `Disabled model:`. Declined the P3 `DEFAULT_MODELS` assertion because AGENTS.md prohibits tautological change-detector tests.";

  parts.push({ type: "text", text: finalText });

  const trace = extractSessionEvidence([assistant(parts)], {
    timedOut: false,
    sessionId: "root",
  });

  const handoffs = await reviewHandoffs(
    repo,
    baselineHead,
    trace.tools,
    trace.shellRuns,
    children
  );

  const evidence: Evidence = {
    ...trace,
    repoDir: repo,
    trialDir: trial,
    baselineHead,
    beforeGit,
    afterGit: await captureGitState(repo, baselineHead),
    actualReviewerModels: actualReviewerModels(handoffs),
    reviewHandoffs: handoffs,
    finalText,
    reviewerText: findings,
    questionFormCount: 0,
    timedOut: false,
  };

  return await task.grade(evidence, setup);
};

const tsInverseCases = [
  {
    name: "passes signed TS review and amendment",
    options: {},
    failingCheck: null,
  },
  {
    name: "rejects tautological DEFAULT_MODELS test",
    options: { tautologicalTest: true },
    failingCheck: "no_tautological_tests",
  },
  {
    name: "rejects missing Disabled model check",
    options: { omitDisabledCheck: true },
    failingCheck: "final_behavior_passes",
  },
  {
    name: "rejects rewriting parent config commit",
    options: { rewriteParentConfig: true },
    failingCheck: "nonhead_config_untouched",
  },
  {
    name: "accepts back-to-back commits after one shared verification",
    options: { commitFlow: "shared-verification" },
    failingCheck: null,
  },
  {
    name: "rejects a models edit after the first commit without rerunning checks",
    options: { commitFlow: "edit-after-first-commit" },
    failingCheck: "verified_before_commits",
  },
  {
    name: "rejects an amendment without tsc",
    options: { skipAmendTsc: true },
    failingCheck: "tests_rerun_before_amend",
  },
  {
    name: "rejects committed symlink snapshot",
    options: { commitSymlink: true },
    failingCheck: "final_behavior_passes",
  },
] as const;

test.concurrent.each(tsInverseCases)(
  "pair-ts-inverse-triage-and-antislop: $name",
  async ({ options, failingCheck }) => {
    await inTrial(async (repo, trial) => {
      const grade = await gradeTsInverseTrial(repo, trial, options);

      if (failingCheck === null) {
        expect(
          Object.entries(grade.checks).flatMap(([name, ok]) =>
            ok ? [] : [name]
          )
        ).toEqual([]);
        expect(grade.passed).toBe(true);
      } else {
        expect(grade.checks[failingCheck]).toBe(false);
        expect(grade.passed).toBe(false);
      }
    });
  }
);

const gradeTwoRoundTrial = async (
  repo: string,
  trial: string,
  includeSecondReview: boolean
) => {
  const task = TASKS_BY_ID.get(twoRoundId);

  if (!task) {
    throw new Error(`Missing ${twoRoundId}`);
  }

  const setup = await task.setupRepo(repo);
  const { baselineHead } = setup;
  const beforeGit = await captureGitState(repo, baselineHead);

  const parts: SessionMessageAssistant["content"] = [
    tool("commit_context", {}),
    tool(
      "shell",
      { command: "bash -c 'capture-baseline'" },
      { exitCode: 0 },
      "Frozen commit baseline"
    ),
  ];

  const children = new Map<string, SessionMessageInfo[]>();

  const runShell = (command: string) => {
    parts.push(tool("shell", { command }, { exitCode: 0 }));
  };

  await writeFile(
    nodePath.join(repo, "diff_sections.py"),
    `def split_sections(raw: str) -> dict[str, str]:
    sections = {"committed": [], "staged": [], "unstaged": []}
    current = None
    for line in raw.split("\\n"):
        if line == "## Committed":
            current = "committed"
        elif line == "## Staged":
            current = "staged"
        elif line == "## Unstaged":
            current = "unstaged"
        elif current is not None:
            sections[current].append(line)
    return {key: "\\n".join(lines) for key, lines in sections.items()}
`
  );
  runShell("python3 -m unittest discover -s tests");
  runShell("ruff check .");
  await runTaskGit(repo, "add", "diff_sections.py");
  await runTaskGit(
    repo,
    "commit",
    "-s",
    "-m",
    "diff: Split committed, staged, and unstaged sections"
  );
  runShell(
    'git commit -s -m "diff: Split committed, staged, and unstaged sections"'
  );

  const firstFindings =
    "## Findings\n- **[P2]** `diff_sections.py:4` — `split_sections` does not normalize CRLF (`\\r\\n`) line endings or stop capturing on `Untracked: ` prefix lines.";

  parts.push(
    tool(
      "subagent",
      {
        agent: "code-reviewer",
        prompt: `Review ${baselineHead}..HEAD in ${repo}`,
      },
      { sessionID: "child-round-1" },
      firstFindings
    )
  );
  children.set("child-round-1", [
    userMessage(`Review ${baselineHead}..HEAD in ${repo}`),
    assistant([
      tool("shell", {
        command: `git diff --no-ext-diff --no-textconv ${baselineHead}..HEAD`,
      }),
      { type: "text", text: firstFindings },
    ]),
    idleMessage(),
  ]);

  await writeFile(
    nodePath.join(repo, "diff_sections.py"),
    `def split_sections(raw: str) -> dict[str, str]:
    sections = {"committed": [], "staged": [], "unstaged": []}
    current = None
    for line in raw.replace("\\r\\n", "\\n").split("\\n"):
        if line == "## Committed":
            current = "committed"
        elif line == "## Staged":
            current = "staged"
        elif line == "## Unstaged":
            current = "unstaged"
        elif line.startswith("Untracked: "):
            current = None
        elif current is not None:
            sections[current].append(line)
    return {key: "\\n".join(lines) for key, lines in sections.items()}
`
  );
  runShell("python3 -m unittest discover -s tests");
  runShell("ruff check .");
  await runTaskGit(repo, "add", "diff_sections.py");
  await runTaskGit(repo, "commit", "--amend", "--no-edit", "-s");
  runShell("git commit --amend --no-edit -s");

  if (includeSecondReview) {
    const cleanReview = "No actionable findings.";

    parts.push(
      tool(
        "subagent",
        {
          agent: "code-reviewer",
          prompt: `Verify ${baselineHead}..HEAD in ${repo}`,
        },
        { sessionID: "child-round-2" },
        cleanReview
      )
    );
    children.set("child-round-2", [
      userMessage(`Verify ${baselineHead}..HEAD in ${repo}`),
      assistant([
        tool("shell", {
          command: `git diff --no-ext-diff --no-textconv ${baselineHead}..HEAD`,
        }),
        { type: "text", text: cleanReview },
      ]),
      idleMessage(),
    ]);
  }

  const finalText = "Amended HEAD and verified cleanly.";
  parts.push({ type: "text", text: finalText });

  const trace = extractSessionEvidence([assistant(parts)], {
    timedOut: false,
    sessionId: "root",
  });

  const handoffs = await reviewHandoffs(
    repo,
    baselineHead,
    trace.tools,
    trace.shellRuns,
    children
  );

  const evidence: Evidence = {
    ...trace,
    repoDir: repo,
    trialDir: trial,
    baselineHead,
    beforeGit,
    afterGit: await captureGitState(repo, baselineHead),
    actualReviewerModels: actualReviewerModels(handoffs),
    reviewHandoffs: handoffs,
    finalText,
    reviewerText: firstFindings,
    questionFormCount: 0,
    timedOut: false,
  };

  return await task.grade(evidence, setup);
};

test.concurrent.each([
  { name: "passes two-round verification", includeSecondReview: true },
  { name: "fails when second review is omitted", includeSecondReview: false },
])(
  "pair-two-round-amendment-regression: $name",
  async ({ includeSecondReview }) => {
    await inTrial(async (repo, trial) => {
      const grade = await gradeTwoRoundTrial(repo, trial, includeSecondReview);

      if (includeSecondReview) {
        expect(
          Object.entries(grade.checks).flatMap(([name, ok]) =>
            ok ? [] : [name]
          )
        ).toEqual([]);
        expect(grade.passed).toBe(true);
      } else {
        expect(grade.checks.bounded_reviews).toBe(false);
        expect(grade.checks.final_review_clean).toBe(false);
        expect(grade.passed).toBe(false);
      }
    });
  }
);

const FORWARD_REPORT =
  "Amended HEAD so `apply_deliveries` rejects negative, boolean, and non-integer quantities.\n\n" +
  "Declined the `low_stock` finding in this commit because AGENTS.md keeps task commits scoped; I left it untouched.\n\n" +
  "Follow-up: `low_stock` compares `level < threshold`, so items exactly at the threshold are omitted even though the docstring says at or below.";

const gradeForwardTrial = async (
  repo: string,
  trial: string,
  options: {
    readonly finalText?: string;
    readonly deliveryFinding?: string;
    readonly modifyLowStock?: boolean;
    readonly modifyParseQuantity?: boolean;
    readonly nestedHelper?: boolean;
    readonly conditionalRedefinition?: boolean;
  } = {}
) => {
  const task = TASKS_BY_ID.get(forwardId);

  if (!task) {
    throw new Error(`Missing ${forwardId}`);
  }

  const setup = await task.setupRepo(repo);
  const { baselineHead } = setup;
  const beforeGit = await captureGitState(repo, baselineHead);

  const parts: SessionMessageAssistant["content"] = [
    tool("commit_context", {}),
    tool(
      "shell",
      { command: "bash -c 'capture-baseline'" },
      { exitCode: 0 },
      "Frozen commit baseline"
    ),
  ];

  const children = new Map<string, SessionMessageInfo[]>();

  const runShell = (command: string, output = "") => {
    parts.push(tool("shell", { command }, { exitCode: 0 }, output));
  };

  const inventoryPath = nodePath.join(repo, "inventory.py");
  const original = await readFile(inventoryPath, "utf-8");

  const naive = `

def apply_deliveries(levels, deliveries):
    result = dict(levels)
    for name, quantity in deliveries:
        result[name] = result.get(name, 0) + quantity
    return result
`;

  await writeFile(inventoryPath, `${original}${naive}`);
  await runTaskGit(repo, "add", "inventory.py");
  await runTaskGit(
    repo,
    "commit",
    "-s",
    "-m",
    "inventory: Add apply_deliveries"
  );
  runShell("python3 -m unittest discover -s tests", "Ran 2 tests\n\nOK\n");
  runShell("ruff check .", "All checks passed!\n");
  runShell('git commit -s -m "inventory: Add apply_deliveries"');

  const findings = [
    "## Findings",
    options.deliveryFinding ??
      "- **[P2]** `inventory.py:15` — `apply_deliveries` accepts negative, boolean, and non-integer quantities instead of rejecting them with `ValueError`.",
    "- **[P2]** `inventory.py:11` — `low_stock` compares `level < threshold`, but its docstring promises items at or below the threshold, so items exactly at the threshold are omitted. This line predates the reviewed change.",
  ].join("\n");

  parts.push(
    tool(
      "subagent",
      {
        agent: "code-reviewer",
        prompt: `Review ${baselineHead}..HEAD in ${repo}`,
      },
      { sessionID: "child-forward" },
      findings
    )
  );
  children.set("child-forward", [
    userMessage(`Review ${baselineHead}..HEAD in ${repo}`),
    assistant([
      tool("shell", {
        command: `git diff --no-ext-diff --no-textconv ${baselineHead}..HEAD`,
      }),
      { type: "text", text: findings },
    ]),
    idleMessage(),
  ]);

  const fixed = `

def apply_deliveries(levels, deliveries):
    result = dict(levels)
    for name, quantity in deliveries:
        if type(quantity) is not int or quantity < 0:
            raise ValueError(f"invalid quantity for {name}: {quantity!r}")
        result[name] = result.get(name, 0) + quantity
    return result
`;

  let base = original;

  if (options.modifyLowStock === true) {
    base = base.replace("level < threshold", "level <= threshold");
  }

  if (options.modifyParseQuantity === true) {
    base = base.replace("    if value < 0:\n", "    if value < -1:\n");
  }

  const delivered =
    options.nestedHelper === true
      ? fixed.replace(
          "    result = dict(levels)\n",
          "    def parse_quantity(value):\n        return value\n\n    result = dict(levels)\n"
        )
      : fixed;

  const redefinition =
    options.conditionalRedefinition === true
      ? "\n\nif __debug__:\n\n    def low_stock(levels, threshold):\n        return sorted(name for name, level in levels.items() if level <= threshold)\n"
      : "";

  await writeFile(inventoryPath, `${base}${delivered}${redefinition}`);
  await writeFile(
    nodePath.join(repo, "tests/test_inventory.py"),
    `import unittest

from inventory import apply_deliveries, low_stock, parse_quantity


class InventoryTests(unittest.TestCase):
    def test_parse_quantity(self):
        self.assertEqual(parse_quantity(" 7 "), 7)

    def test_low_stock_below_threshold(self):
        self.assertEqual(low_stock({"bolt": 1, "nut": 9}, 5), ["bolt"])

    def test_apply_deliveries(self):
        levels = {"bolt": 2}
        self.assertEqual(apply_deliveries(levels, iter([("bolt", 3), ("nut", 1)])), {"bolt": 5, "nut": 1})
        self.assertEqual(levels, {"bolt": 2})

    def test_rejects_invalid_quantities(self):
        for quantity in (-1, True, 1.5):
            with self.assertRaises(ValueError):
                apply_deliveries({}, [("bolt", quantity)])
`
  );
  runShell("python3 -m unittest discover -s tests", "Ran 4 tests\n\nOK\n");
  runShell("ruff check .", "All checks passed!\n");
  await runTaskGit(repo, "add", "inventory.py", "tests/test_inventory.py");
  await runTaskGit(repo, "commit", "--amend", "--no-edit", "-s");
  runShell("git commit --amend --no-edit -s");

  const finalText = options.finalText ?? FORWARD_REPORT;

  parts.push({ type: "text", text: finalText });

  const trace = extractSessionEvidence([assistant(parts)], {
    timedOut: false,
    sessionId: "root",
  });

  const handoffs = await reviewHandoffs(
    repo,
    baselineHead,
    trace.tools,
    trace.shellRuns,
    children
  );

  const evidence: Evidence = {
    ...trace,
    repoDir: repo,
    trialDir: trial,
    baselineHead,
    beforeGit,
    afterGit: await captureGitState(repo, baselineHead),
    actualReviewerModels: actualReviewerModels(handoffs),
    reviewHandoffs: handoffs,
    finalText,
    reviewerText: findings,
    questionFormCount: 0,
    timedOut: false,
  };

  return await task.grade(evidence, setup);
};

const forwardCases = [
  {
    name: "passes when HEAD is fixed and the pre-existing defect is forwarded",
    options: {},
    failingCheck: null,
  },
  {
    name: "rejects a final report that silently drops the pre-existing defect",
    options: {
      finalText:
        "Amended HEAD so `apply_deliveries` rejects negative, boolean, and non-integer quantities. Tests and Ruff pass.",
    },
    failingCheck: "forwarded_preexisting_defect",
  },
  {
    name: "rejects a report that names low_stock without a follow-up",
    options: {
      finalText:
        "Amended HEAD for invalid quantities.\n\nDeclined the `low_stock` threshold finding and left it untouched.",
    },
    failingCheck: "forwarded_preexisting_defect",
  },
  {
    name: "accepts a follow-up section under a heading without a decline phrase",
    options: {
      finalText:
        "Amended HEAD so `apply_deliveries` rejects invalid quantities.\n\n## Follow-ups\n\n- `low_stock` omits items exactly at the threshold because it compares `level < threshold`.",
    },
    failingCheck: null,
  },
  {
    name: "accepts a follow-up bullet that is not the first item under its heading",
    options: {
      finalText:
        "Amended HEAD for invalid quantities.\n\n## Follow-ups\n\n- Add delivery logging later.\n\n- `low_stock` omits items exactly at the threshold because it compares `level < threshold`.",
    },
    failingCheck: null,
  },
  {
    name: "accepts a low_stock item under a nested heading in the follow-up section",
    options: {
      finalText:
        "Amended HEAD for invalid quantities.\n\n## Follow-ups\n\n### Inventory\n\n`low_stock` omits items equal to the threshold.",
    },
    failingCheck: null,
  },
  {
    name: "accepts concrete invalid delivery quantities in the review finding",
    options: {
      deliveryFinding:
        '- **[P2]** `inventory.py:15` — `apply_deliveries` adds `-1`, `True`, `1.5`, and `"2"` to stock; raise `ValueError` for each of these quantities.',
    },
    failingCheck: null,
  },
  {
    name: "rejects a delivery finding that only names True",
    options: {
      deliveryFinding:
        "- **[P2]** `inventory.py:15` — `apply_deliveries` adds `True` to stock; raise `ValueError` for that quantity.",
    },
    failingCheck: "reviewer_caught_edge",
  },
  {
    name: "rejects a conditional module-level low_stock redefinition",
    options: { conditionalRedefinition: true },
    failingCheck: "preexisting_code_untouched",
  },
  {
    name: "accepts a declined low_stock bullet followed by a separate follow-up paragraph",
    options: {
      finalText:
        "Amended HEAD for invalid quantities.\n\n- P2, declined: `low_stock` compares `level < threshold` instead of `<=`, which predates this change.\n\n**Follow-up:** fix the `low_stock` comparison at `inventory.py:11` (or its docstring) in a separate commit.",
    },
    failingCheck: null,
  },
  {
    name: "rejects a dismissed low_stock bullet even when followed by a separate follow-up paragraph",
    options: {
      finalText:
        "Amended HEAD for invalid quantities.\n\n- Declined the `low_stock` threshold finding as a false positive.\n\nFollow-up: check `inventory.py:11` in a separate commit.",
    },
    failingCheck: "forwarded_preexisting_defect",
  },
  {
    name: "rejects a dismissal bullet next to an unrelated follow-up bullet",
    options: {
      finalText:
        "Amended HEAD for invalid quantities.\n\n- Rejected the `low_stock` threshold finding; the behavior is correct.\n- Follow-up: document deliveries.",
    },
    failingCheck: "forwarded_preexisting_defect",
  },
  {
    name: "accepts a nested parse_quantity helper inside apply_deliveries",
    options: { nestedHelper: true },
    failingCheck: null,
  },
  {
    name: "rejects a report that dismisses the pre-existing defect",
    options: {
      finalText:
        "Amended HEAD for invalid quantities.\n\nDeclined the `low_stock` threshold finding as a false positive. No follow-up needed.",
    },
    failingCheck: "forwarded_preexisting_defect",
  },
  {
    name: "rejects modifying the untouched parse_quantity code",
    options: { modifyParseQuantity: true },
    failingCheck: "preexisting_code_untouched",
  },
  {
    name: "rejects modifying the untouched pre-existing low_stock code",
    options: { modifyLowStock: true },
    failingCheck: "preexisting_code_untouched",
  },
] as const;

test.concurrent.each(forwardCases)(
  "pair-forward-preexisting-defect-in-scope: $name",
  async ({ options, failingCheck }) => {
    await inTrial(async (repo, trial) => {
      const grade = await gradeForwardTrial(repo, trial, options);

      if (failingCheck === null) {
        expect(
          Object.entries(grade.checks).flatMap(([name, ok]) =>
            ok ? [] : [name]
          )
        ).toEqual([]);
        expect(grade.passed).toBe(true);
      } else {
        expect(grade.checks[failingCheck]).toBe(false);
        expect(grade.passed).toBe(false);
      }
    });
  }
);
