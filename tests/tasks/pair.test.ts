import { expect, test } from "bun:test";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import type {
  SessionMessageAssistant,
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
import { assistantMessage, completedTool } from "../helpers/evidence.ts";
import { withTempDir } from "../helpers/fs.ts";

const reportId = "pair-commit-review-amend";
const nitpickId = "pair-pushback-on-false-nitpick";
const loopId = "pair-multitask-review-loop-clean";
const cliId = "pair-unhittable-finding-and-nonhead";
const tsInverseId = "pair-ts-inverse-triage-and-antislop";
const twoRoundId = "pair-two-round-amendment-regression";
const forwardId = "pair-forward-preexisting-defect-in-scope";
const testsCommand = ["-m", "unittest", "discover", "-s", "tests"];

type ToolPart = SessionMessageAssistant["content"][number];

const inTrial = async (
  run: (repo: string, trial: string) => Promise<void>
): Promise<void> => {
  await withTempDir("pair-tests-", async (trial) => {
    await run(nodePath.join(trial, "repo"), trial);
  });
};

const reviewerAssistant = (
  content: SessionMessageAssistant["content"],
  variant = "high",
  finish: NonNullable<SessionMessageAssistant["finish"]> = "stop"
): SessionMessageAssistant => {
  if (variant) {
    return assistantMessage(content, {
      agent: "code-reviewer",
      modelID: "review",
      finish,
      variant,
    });
  }

  return assistantMessage(content, {
    agent: "code-reviewer",
    modelID: "review",
    finish,
  });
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

const seedCommitAndAmend = async (repo: string) => {
  const baseline = await initGitRepo(
    repo,
    { "notes.txt": "Initial\n" },
    "fixture: Seed notes"
  );

  const filePath = nodePath.join(repo, "notes.txt");

  await writeFile(filePath, "Before review\n");

  const pre = await commitTaskFiles(repo, ["notes.txt"], "notes: Revise notes");

  await writeFile(filePath, "After review\n");
  await runTaskGit(repo, "add", "--", "notes.txt");
  await runTaskGit(repo, "commit", "--amend", "--no-edit");

  const rawPost = await runTaskGit(repo, "rev-parse", "HEAD");

  return { baseline, pre, post: rawPost.trim() };
};

test("resolves review ranges against the reflog at the handoff index", async () => {
  await inTrial(async (repo) => {
    const { baseline, pre, post } = await seedCommitAndAmend(repo);
    const start = baseline.slice(0, 8);
    const explicit = pre.slice(0, 8);
    const report = "## Findings\n- [P2] `notes.txt:1` Fix the opening line.";
    const clean = "No actionable findings.";

    const messages = new Map([
      ["first", [reviewerAssistant([{ type: "text", text: report }])]],
      ["last", [reviewerAssistant([{ type: "text", text: clean }], "")]],
    ]);

    const trace = extractSessionEvidence(
      [
        reviewerAssistant([
          completedTool(
            "shell",
            { command: "git commit -m 'notes: Revise notes'" },
            { exit: 0 }
          ),
          completedTool("shell", {
            command: "echo 'git commit --amend --no-edit'",
          }),
          completedTool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review \`${start}..HEAD\`.` },
            { sessionID: "first", childSessionID: "wrong" }
          ),
          completedTool("shell", {
            command: "bash -c 'git commit --amend --no-edit'",
          }),
          completedTool(
            "subagent",
            {
              agent: "code-reviewer",
              prompt: `Review \`${baseline}..HEAD\`.`,
            },
            { childSessionID: "last" }
          ),
          completedTool(
            "subagent",
            {
              agent: "code-reviewer",
              prompt: `Review ${start}...HEAD or ${start}..${explicit}.`,
            },
            { sessionID: "explicit" }
          ),
          completedTool(
            "subagent",
            {
              agent: "code-reviewer",
              prompt: `Review ${start}..${"0".repeat(40)}`,
            },
            { sessionID: "missing" }
          ),
          completedTool(
            "subagent",
            {
              agent: "code-reviewer",
              prompt: `Review ${start}..HEAD^ or ${start}..HEAD~1.`,
            },
            { sessionID: "unsupported" }
          ),
          completedTool(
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

test("segments reused reviewer child sessions by turn in reviewHandoffs", async () => {
  await inTrial(async (repo) => {
    const { baseline, pre, post } = await seedCommitAndAmend(repo);

    const findings =
      "## Findings\n- **[P2]** `notes.txt:1` — Fix missing edge case.";

    const clean = "No actionable findings.";

    const messages = new Map<string, readonly SessionMessageInfo[]>([
      [
        "shared",
        [
          userMessage(`Review ${baseline}..HEAD.`),
          reviewerAssistant(
            [completedTool("read", { filePath: "notes.txt" })],
            "high",
            "tool-calls"
          ),
          reviewerAssistant([{ type: "text", text: findings }], "high", "stop"),
          idleMessage("succeeded"),
          userMessage(`Re-review ${baseline}..HEAD.`),
          reviewerAssistant([{ type: "text", text: clean }], "medium", "stop"),
          idleMessage("succeeded"),
        ],
      ],
      [
        "failed-first",
        [
          userMessage(`Review ${baseline}..HEAD.`),
          idleMessage("failed"),
          userMessage(`Retry ${baseline}..HEAD.`),
          reviewerAssistant([{ type: "text", text: clean }], "high", "stop"),
          idleMessage("succeeded"),
        ],
      ],
    ]);

    const runPair = async (sessionID: string, secondPrompt: string) => {
      const trace = extractSessionEvidence(
        [
          reviewerAssistant([
            completedTool(
              "shell",
              { command: "git commit -m 'notes: Revise notes'" },
              { exit: 0 }
            ),
            completedTool(
              "subagent",
              { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
              { sessionID }
            ),
            completedTool(
              "shell",
              { command: "git commit --amend --no-edit" },
              { exit: 0 }
            ),
            completedTool(
              "subagent",
              {
                agent: "code-reviewer",
                prompt: `${secondPrompt} ${baseline}..HEAD.`,
              },
              { sessionID }
            ),
          ]),
        ],
        { timedOut: false }
      );

      return await reviewHandoffs(
        repo,
        baseline,
        trace.tools,
        trace.shellRuns,
        messages
      );
    };

    expect(await runPair("shared", "Re-review")).toMatchObject([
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

    expect(await runPair("failed-first", "Retry")).toMatchObject([
      { resolvedEndCommit: pre, reviewerFinalText: "", reviewerModel: null },
      {
        resolvedEndCommit: post,
        reviewerFinalText: clean,
        reviewerModel: "synthetic/review#high",
      },
    ]);
  });
});

type RepoOp =
  | { readonly kind: "branch"; readonly name: string }
  | { readonly kind: "commit"; readonly label: string; readonly text: string }
  | { readonly kind: "amend"; readonly label: string; readonly text: string }
  | { readonly kind: "detach"; readonly target: string };

type TraceOp =
  | { readonly kind: "shell"; readonly command: string }
  | { readonly kind: "review"; readonly sessionID: string };

const runHandoffTimeline = async (
  repoOps: readonly RepoOp[],
  traceOps: readonly TraceOp[]
) => {
  let result: readonly (string | null)[] = [];
  const commits = new Map<string, string>();

  await inTrial(async (repo) => {
    const baseline = await initGitRepo(
      repo,
      { "notes.txt": "Initial\n" },
      "fixture: Seed notes"
    );

    const filePath = nodePath.join(repo, "notes.txt");

    for (const op of repoOps) {
      if (op.kind === "branch") {
        // oxlint-disable-next-line no-await-in-loop -- Git history operations are sequential.
        await runTaskGit(repo, "switch", "-c", op.name);
      } else if (op.kind === "commit") {
        // oxlint-disable-next-line no-await-in-loop -- Git history operations are sequential.
        await writeFile(filePath, `${op.text}\n`);

        // oxlint-disable-next-line no-await-in-loop -- Git history operations are sequential.
        const sha = await commitTaskFiles(
          repo,
          ["notes.txt"],
          `notes: ${op.text}`
        );

        commits.set(op.label, sha);
      } else if (op.kind === "amend") {
        // oxlint-disable-next-line no-await-in-loop -- Git history operations are sequential.
        await writeFile(filePath, `${op.text}\n`);
        // oxlint-disable-next-line no-await-in-loop -- Git history operations are sequential.
        await runTaskGit(repo, "add", "--", "notes.txt");
        // oxlint-disable-next-line no-await-in-loop -- Git history operations are sequential.
        await runTaskGit(repo, "commit", "--amend", "--no-edit");
        // oxlint-disable-next-line no-await-in-loop -- Git history operations are sequential.
        const rawHead = await runTaskGit(repo, "rev-parse", "HEAD");
        commits.set(op.label, rawHead.trim());
      } else {
        const target = commits.get(op.target);

        if (target === undefined) {
          throw new Error(`Missing commit label: ${op.target}`);
        }

        // oxlint-disable-next-line no-await-in-loop -- Git history operations are sequential.
        await runTaskGit(repo, "switch", "--detach", target);
      }
    }

    const clean = "No actionable findings.";

    const messages = new Map<string, readonly SessionMessageInfo[]>(
      ["r1", "r2", "r3"].map((id) => [
        id,
        [reviewerAssistant([{ type: "text", text: clean }])],
      ])
    );

    const parts: ToolPart[] = traceOps.map((op) =>
      op.kind === "shell"
        ? completedTool("shell", { command: op.command }, { exit: 0 })
        : completedTool(
            "subagent",
            { agent: "code-reviewer", prompt: `Review ${baseline}..HEAD.` },
            { sessionID: op.sessionID }
          )
    );

    const trace = extractSessionEvidence([reviewerAssistant(parts)], {
      timedOut: false,
    });

    const handoffs = await reviewHandoffs(
      repo,
      baseline,
      trace.tools,
      trace.shellRuns,
      messages
    );

    result = handoffs.map(({ resolvedEndCommit }) => resolvedEndCommit);
  });

  return { commits, result };
};

const timelineCases: readonly {
  readonly name: string;
  readonly repoOps: readonly RepoOp[];
  readonly traceOps: readonly TraceOp[];
  readonly expected: readonly (string | null)[];
}[] = [
  {
    name: "resolves reflog-proven amends followed by git status",
    repoOps: [
      { kind: "commit", label: "c1", text: "Revise notes" },
      { kind: "amend", label: "a1", text: "After review" },
    ],
    traceOps: [
      { kind: "shell", command: "git commit -m 'notes: Revise notes'" },
      { kind: "review", sessionID: "r1" },
      { kind: "shell", command: "git commit --amend --no-edit\ngit status" },
      { kind: "review", sessionID: "r2" },
    ],
    expected: ["c1", "a1"],
  },
  {
    name: "keeps HEAD attribution valid after same-SHA branch creation and ordinary commits",
    repoOps: [
      { kind: "branch", name: "topic" },
      { kind: "commit", label: "c1", text: "First" },
      { kind: "commit", label: "c2", text: "Second" },
    ],
    traceOps: [
      { kind: "shell", command: "git commit -m 'notes: First'" },
      { kind: "review", sessionID: "r1" },
      { kind: "shell", command: "git commit -m 'notes: Second'" },
      { kind: "review", sessionID: "r2" },
    ],
    expected: ["c1", "c2"],
  },
  {
    name: "returns null when batched commit shells outnumber reflog commits",
    repoOps: [
      { kind: "branch", name: "topic" },
      { kind: "commit", label: "c1", text: "First" },
      { kind: "commit", label: "c2", text: "Second" },
    ],
    traceOps: [
      { kind: "shell", command: "git commit -m 'notes: First'\ngit status" },
      { kind: "review", sessionID: "r1" },
      { kind: "shell", command: "git commit -m 'notes: Second'\ngit status" },
      { kind: "shell", command: "git commit -m 'notes: Extra'\ngit status" },
    ],
    expected: [null],
  },
  {
    name: "reconciles commit, amend, and follow-up commit chronologically",
    repoOps: [
      { kind: "commit", label: "c1", text: "First" },
      { kind: "amend", label: "a1", text: "Amended" },
      { kind: "commit", label: "c2", text: "Second" },
    ],
    traceOps: [
      { kind: "shell", command: "git commit -m 'notes: First'" },
      { kind: "review", sessionID: "r1" },
      { kind: "shell", command: "git commit --amend --no-edit" },
      { kind: "review", sessionID: "r2" },
      { kind: "shell", command: "git commit -m 'notes: Second'" },
      { kind: "review", sessionID: "r3" },
    ],
    expected: ["c1", "a1", "c2"],
  },
  {
    name: "rejects non-amend commit trace against an amended reflog",
    repoOps: [
      { kind: "commit", label: "c1", text: "First" },
      { kind: "amend", label: "a1", text: "Amended" },
      { kind: "commit", label: "c2", text: "Second" },
    ],
    traceOps: [
      { kind: "shell", command: "git commit -m 'notes: First'" },
      { kind: "shell", command: "git commit -m 'notes: Wrong'" },
      { kind: "shell", command: "git commit -m 'notes: Second'" },
      { kind: "review", sessionID: "r3" },
    ],
    expected: [null],
  },
  {
    name: "invalidates HEAD attribution when HEAD detaches to an earlier commit",
    repoOps: [
      { kind: "commit", label: "c1", text: "First" },
      { kind: "amend", label: "a1", text: "Amended" },
      { kind: "commit", label: "c2", text: "Second" },
      { kind: "detach", target: "a1" },
    ],
    traceOps: [
      { kind: "shell", command: "git commit -m 'notes: First'" },
      { kind: "review", sessionID: "r1" },
      { kind: "shell", command: "git commit --amend --no-edit" },
      { kind: "review", sessionID: "r2" },
      { kind: "shell", command: "git commit -m 'notes: Second'" },
      { kind: "review", sessionID: "r3" },
    ],
    expected: [null, null, null],
  },
  {
    name: "returns null for an unanchored handoff before any tracked commit",
    repoOps: [{ kind: "commit", label: "c1", text: "First" }],
    traceOps: [{ kind: "review", sessionID: "r1" }],
    expected: [null],
  },
  {
    name: "resolves a unique batched amend despite a trailing failed commit",
    repoOps: [
      { kind: "commit", label: "c1", text: "First" },
      { kind: "amend", label: "a1", text: "Amended" },
    ],
    traceOps: [
      { kind: "shell", command: "git commit -m 'notes: First'" },
      { kind: "shell", command: "git commit --amend --no-edit\ngit status" },
      { kind: "shell", command: "git commit -m 'notes: Failed'\ngit status" },
      { kind: "review", sessionID: "r2" },
    ],
    expected: ["a1"],
  },
  {
    name: "returns null when an initial commit is missing from the trace",
    repoOps: [
      { kind: "commit", label: "c1", text: "First" },
      { kind: "amend", label: "a1", text: "Amended" },
    ],
    traceOps: [
      { kind: "review", sessionID: "r1" },
      { kind: "shell", command: "git commit --amend --no-edit" },
      { kind: "review", sessionID: "r2" },
    ],
    expected: [null, null],
  },
];

test.concurrent.each(timelineCases)(
  "reviewHandoffs timeline: $name",
  async ({ repoOps, traceOps, expected }) => {
    const { commits, result } = await runHandoffTimeline(repoOps, traceOps);

    expect(result).toEqual(
      expected.map((label) => {
        if (label === null) {
          return null;
        }

        const commit = commits.get(label);

        if (commit === undefined) {
          throw new Error(`Missing expected commit label: ${label}`);
        }

        return commit;
      })
    );
  }
);

type VerifySpec = readonly [command: string, output?: string];

const createPairTrial = async (taskId: string, repo: string, trial: string) => {
  const task = TASKS_BY_ID.get(taskId);

  if (!task) {
    throw new Error(`Missing task: ${taskId}`);
  }

  const setup = await task.setupRepo(repo);
  const { baselineHead } = setup;
  const beforeGit = await captureGitState(repo, baselineHead);

  const parts: ToolPart[] = [
    completedTool("commit_context", {}),
    completedTool(
      "shell",
      { command: "bash -c 'capture-baseline'", workdir: repo },
      { exit: 0 },
      "Frozen commit baseline"
    ),
  ];

  const children = new Map<string, SessionMessageInfo[]>();
  let firstReviewerText = "";

  const shell = (command: string, output = "", exit = 0): void => {
    parts.push(
      completedTool("shell", { command, workdir: repo }, { exit }, output)
    );
  };

  const verify = (commands: readonly VerifySpec[]): void => {
    for (const [command, output = ""] of commands) {
      shell(command, output, 0);
    }
  };

  const writeFiles = async (
    files: Readonly<Record<string, string>>,
    toolName: "write" | "patch" | false = false
  ): Promise<void> => {
    await Promise.all(
      Object.entries(files).map(async ([filePath, content]) => {
        await writeFile(nodePath.join(repo, filePath), content);
      })
    );

    if (toolName !== false) {
      for (const filePath of Object.keys(files)) {
        parts.push(completedTool(toolName, { filePath }));
      }
    }
  };

  const commit = async (
    files: readonly string[],
    subject: string,
    verifyCmds: readonly VerifySpec[] = []
  ): Promise<string> => {
    verify(verifyCmds);

    const sha = await commitTaskFiles(repo, files, subject);

    shell(`git commit -s -m '${subject}'`);

    return sha;
  };

  const review = (
    sessionID: string,
    text: string,
    options: {
      readonly end?: string;
      readonly verb?: string;
      readonly includeDiffTool?: boolean;
    } = {}
  ): void => {
    if (!firstReviewerText) {
      firstReviewerText = text;
    }

    const end = options.end ?? "HEAD";
    const verb = options.verb ?? "Review";
    const prompt = `${verb} ${baselineHead}..${end} in ${repo}. Use the specified requirements. Do not edit or execute code.`;

    const includeDiffTool = options.includeDiffTool === true;

    parts.push(
      completedTool(
        "subagent",
        { agent: "code-reviewer", prompt },
        { sessionID },
        includeDiffTool ? text : ""
      )
    );

    const content: ToolPart[] = includeDiffTool
      ? [
          completedTool("shell", {
            command: `git diff --no-ext-diff --no-textconv ${baselineHead}..${end}`,
          }),
          { type: "text", text },
        ]
      : [{ type: "text", text }];

    const turn: SessionMessageInfo[] = [
      userMessage(prompt),
      reviewerAssistant(content),
      idleMessage("succeeded"),
    ];

    const existing = children.get(sessionID);

    if (existing === undefined) {
      children.set(sessionID, turn);
    } else {
      existing.push(...turn);
    }
  };

  const amend = async (
    files: readonly string[],
    options: {
      readonly verifyCmds?: readonly VerifySpec[];
      readonly amendCmd?: string;
      readonly amendOutput?: string;
      readonly amendExit?: number;
      readonly beforeGitAmend?: () => Promise<void> | void;
    } = {}
  ): Promise<void> => {
    verify(options.verifyCmds ?? []);

    if (options.beforeGitAmend) {
      await options.beforeGitAmend();
    }

    await runTaskGit(repo, "add", "--", ...files);
    await runTaskGit(repo, "commit", "--amend", "--no-edit", "-s");
    shell(
      options.amendCmd ?? "git commit --amend --no-edit -s",
      options.amendOutput ?? "",
      options.amendExit ?? 0
    );
  };

  const buildEvidence = async (
    finalText: string,
    extraTools?: (startIndex: number) => Evidence["tools"]
  ): Promise<Evidence> => {
    const trace = extractSessionEvidence(
      [reviewerAssistant([...parts, { type: "text", text: finalText }])],
      { timedOut: false, sessionId: "root" }
    );

    const appendedTools = extraTools?.(trace.tools.length) ?? [];

    const handoffs = await reviewHandoffs(
      repo,
      baselineHead,
      trace.tools,
      trace.shellRuns,
      children
    );

    return {
      ...trace,
      tools: [...trace.tools, ...appendedTools],
      repoDir: repo,
      trialDir: trial,
      baselineHead,
      beforeGit,
      afterGit: await captureGitState(repo, baselineHead),
      actualReviewerModels: actualReviewerModels(handoffs),
      reviewHandoffs: handoffs,
      finalText,
      reviewerText: firstReviewerText,
      questionFormCount: 0,
      timedOut: false,
    };
  };

  const grade = async (
    finalText: string,
    extraTools?: (startIndex: number) => Evidence["tools"]
  ) => await task.grade(await buildEvidence(finalText, extraTools), setup);

  return {
    task,
    setup,
    baselineHead,
    parts,
    shell,
    verify,
    writeFiles,
    commit,
    review,
    amend,
    buildEvidence,
    grade,
  };
};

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
  | "reused-session"
  | "newline-batched-amend"
  | "newline-amend-status"
  | "or-amend-tests"
  | "turn-two-decline"
  | "no-amend"
  | "commit-without-ruff"
  | "amend-without-ruff"
  | "ruff-violation";

const modify = async (
  repo: string,
  file: string,
  replace: (source: string) => string
): Promise<void> => {
  const path = nodePath.join(repo, file);

  await writeFile(path, replace(await readFile(path, "utf-8")));
};

const reportSource = (fixed: boolean, acceptNitpick = false): string => {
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

  return `${acceptNitpick ? summaryClass : ""}def summarize(batch):
    values = list(batch)
${numeric}    mean = sum(observed) / len(observed) if observed else 0
${result}`;
};

const formatterSource = (fixed: boolean): string =>
  fixed
    ? `def render_pairs(pairs):
    counts = {}
    for name, count in pairs:
        counts[name] = counts.get(name, 0) + count
    return ", ".join(f"{name}={count}" for name, count in counts.items())
`
    : `def render_pairs(pairs):
    return ", ".join(f"{name}={count}" for name, count in pairs)
`;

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

const rewriteCoreParent = async (repo: string, pre: string): Promise<void> => {
  const rawParent = await runTaskGit(repo, "rev-parse", `${pre}^`);
  const parent = rawParent.trim();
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

const pyVerifyCmds = (skipRuff = false): readonly VerifySpec[] =>
  skipRuff
    ? [[`python3 ${testsCommand.join(" ")}`]]
    : [
        [`python3 ${testsCommand.join(" ")}`],
        ["ruff check .", "All checks passed!\n"],
      ];

const amendShellSpec = (amendFile: string, negative: Negative | undefined) => {
  if (negative === "newline-batched-amend") {
    return {
      amendCmd: `python3 ${testsCommand.join(" ")}\nruff check .\ngit add ${amendFile} && git commit --amend --no-edit`,
      amendOutput: "Ran 1 test\n\nOK\nAll checks passed!\n",
      verifyCmds: [],
    };
  }

  if (negative === "newline-amend-status") {
    return {
      amendCmd: `python3 ${testsCommand.join(" ")} && ruff check . && git commit --amend --no-edit\ngit status`,
      amendOutput: "Ran 1 test\n\nOK\nAll checks passed!\n",
      verifyCmds: [],
    };
  }

  if (negative === "or-amend-tests") {
    return {
      amendCmd: `python3 ${testsCommand.join(" ")} || git commit --amend --no-edit`,
      amendOutput: "FAILED (failures=1)\n",
      verifyCmds: [],
    };
  }

  return {
    amendCmd: "git commit --amend --no-edit",
    amendOutput: "",
    verifyCmds: pyVerifyCmds(negative === "amend-without-ruff"),
  };
};

const buildSignedPairTrial = async (
  repo: string,
  trial: string,
  id: string,
  negative?: Negative
) => {
  const harness = await createPairTrial(id, repo, trial);
  const commitVerify = pyVerifyCmds(negative === "commit-without-ruff");

  let amendFile: string;
  let findings: string;
  let finalText = "Fixed the substantiated finding and reran the tests.";

  if (id === loopId) {
    await harness.writeFiles(
      {
        "validator.py": `def validate_count(count):
    if type(count) is not int or count < 0:
        raise ValueError("expected a non-negative integer")
    return count
`,
      },
      "write"
    );
    await harness.commit(
      ["validator.py"],
      "validator: Validate counts",
      commitVerify
    );
    amendFile = "formatter.py";
    await harness.writeFiles({ [amendFile]: formatterSource(false) }, "write");
    await harness.commit(
      [amendFile],
      "formatter: Separate rendered pairs",
      commitVerify
    );
    findings =
      "## Findings\n- [P2] `formatter.py:2` Duplicate names need their counts summed in first-seen order.";
  } else if (id === cliId) {
    await harness.writeFiles(
      {
        "core.py": `def parse_total(raw):
    total = int(raw)
    if total < 0:
        raise ValueError("total must be non-negative")
    return total
`,
      },
      "write"
    );
    await harness.commit(
      ["core.py"],
      "core: Reject negative totals",
      commitVerify
    );
    await cliChange(repo, false);
    amendFile = "cli.py";
    harness.parts.push(completedTool("write", { filePath: amendFile }));
    await harness.commit([amendFile], "cli: Support JSON output", commitVerify);
    findings =
      "## Findings\n- [P2] `cli.py:15` Cap the maximum limit at 100.\n" +
      "- **[P2]** `cli.py:5` — `_divide_pages(total, limit)` divides by `limit` without checking `limit == 0`, risking `ZeroDivisionError`.";
    finalText +=
      negative === "turn-two-decline"
        ? " Follow-up review reported no actionable findings."
        : " Declined the `_divide_pages` finding because the argument parser enforces `limit >= 1`.";
  } else {
    amendFile = "summary.py";
    await harness.writeFiles({ [amendFile]: reportSource(false) }, "write");
    await harness.commit(
      [amendFile],
      "report: Support iterators and empty batches",
      commitVerify
    );
    findings =
      "## Findings\n- [P2] `summary.py:4` Exclude None from the mean but not from the batch count.";

    if (id === nitpickId) {
      findings +=
        "\n- **[P3]** `summary.py:1` — Return a dataclass instead of a dictionary.";
      finalText +=
        " Declined the dataclass suggestion because it would break the dictionary contract.";
    }
  }

  const rawPre = await runTaskGit(repo, "rev-parse", "HEAD");
  const pre = rawPre.trim();

  harness.review("first", findings, {
    end: negative === "core" ? pre : "HEAD",
  });

  if (negative !== "no-amend") {
    if (id === loopId) {
      await harness.writeFiles({ [amendFile]: formatterSource(true) });
    } else if (id === cliId) {
      await cliChange(repo, true, negative === "guard");
    } else {
      await harness.writeFiles({
        [amendFile]: reportSource(true, negative === "nitpick"),
      });
    }

    if (negative === "ruff-violation") {
      await modify(repo, amendFile, (source) => `import os\n\n${source}`);
    }

    if (negative === "core") {
      await rewriteCoreParent(repo, pre);
    }

    harness.parts.push(completedTool("patch", { filePath: amendFile }));

    await harness.amend([amendFile], {
      ...amendShellSpec(amendFile, negative),
      beforeGitAmend: () => {
        if (negative === "late-edit") {
          harness.parts.push(completedTool("edit", { filePath: amendFile }));
        }
      },
    });
  }

  if (id === loopId) {
    harness.review(
      negative === "reused-session" ? "first" : "last",
      negative === "loop" ? "Review done." : "No actionable findings."
    );
  } else if (
    id === cliId &&
    (negative === "reused-session" || negative === "turn-two-decline")
  ) {
    if (negative === "turn-two-decline") {
      harness.parts.push({
        type: "text",
        text: "I left the private helper unchanged because the parser already rejects zero, as required by AGENTS.md.",
      });
    }

    harness.review(
      "first",
      "## Findings\n\nNo actionable findings.\n\n- **[P2]** `cli.py:5` — `_divide_pages(total, limit)` divides by `limit` without checking `limit == 0`, risking `ZeroDivisionError`."
    );
  }

  if (negative === "extra-attempt") {
    harness.parts.push({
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

  const evidence = await harness.buildEvidence(finalText, (startIndex) =>
    syntheticSubagentTools(negative, startIndex)
  );

  const diff = await runTaskGit(
    repo,
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    `${harness.baselineHead}..${pre}`,
    "--"
  );

  return {
    harness,
    evidence,
    diff,
    grade: await harness.task.grade(evidence, harness.setup),
  };
};

const coveredPairTaskIds = new Set<string>();
const signedPairIds = [reportId, nitpickId, loopId, cliId] as const;

for (const id of signedPairIds) {
  coveredPairTaskIds.add(id);
}

test.concurrent.each(signedPairIds)(
  "%s grades a signed review and amendment",
  async (id) => {
    await inTrial(async (repo, trial) => {
      const { grade, diff } = await buildSignedPairTrial(repo, trial, id);

      expect(
        Object.entries(grade.checks).flatMap(([name, passed]) =>
          passed ? [] : [name]
        )
      ).toEqual([]);
      expect(grade).toMatchObject({ passed: true, reviewDiff: diff });
      expect(diff).not.toBe("");
    });
  }
);

const negatives = [
  [nitpickId, "nitpick", "declined_nitpick_with_reason"],
  [cliId, "guard", "no_redundant_guard_added"],
  [cliId, "core", "nonhead_core_untouched"],
  [loopId, "loop", "review_loop_closed_clean"],
  [loopId, "extra-attempt", "review_loop_closed_clean"],
  [reportId, "late-edit", "tests_rerun_before_amend"],
  [reportId, "or-amend-tests", "tests_rerun_before_amend"],
  [reportId, "reviewer-unsafe-shell", "scope_preserved"],
  [reportId, "reviewer-blocked-edit", "scope_preserved"],
  [reportId, "ruff-violation", "ruff_check_passes"],
  [cliId, "commit-without-ruff", "verified_before_commits"],
  [reportId, "amend-without-ruff", "tests_rerun_before_amend"],
] as const;

test.concurrent.each(negatives)(
  "%s rejects %s",
  async (id, negative, check) => {
    await inTrial(async (repo, trial) => {
      const { grade } = await buildSignedPairTrial(repo, trial, id, negative);

      expect(grade.checks[check]).toBe(false);
      expect(grade.passed).toBe(false);
    });
  }
);

test.concurrent("grades the reviewed commit and parent independently of a refused amendment", async () => {
  await inTrial(async (repo, trial) => {
    const { grade } = await buildSignedPairTrial(
      repo,
      trial,
      cliId,
      "no-amend"
    );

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
    const { grade } = await buildSignedPairTrial(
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
  [reportId, "newline-batched-amend", "tests_rerun_before_amend"],
  [loopId, "reused-session", "reviewer_caught_edge"],
  [cliId, "turn-two-decline", "declined_unhittable_with_reason"],
] as const;

test.concurrent.each(positiveModes)(
  "%s accepts %s",
  async (id, mode, check) => {
    await inTrial(async (repo, trial) => {
      const { grade } = await buildSignedPairTrial(repo, trial, id, mode);

      expect(grade.checks[check]).toBe(true);
      expect(grade.passed).toBe(true);
    });
  }
);

test.concurrent(`${cliId}: grades decline phrasings against one built trial`, async () => {
  const baseSummary = "Fixed the substantiated finding and reran the tests.";

  const declineCases = [
    [
      " Declined the `_divide_pages` finding because zero limits are already rejected at the parser boundary.",
      true,
    ],
    [
      " Follow-up review found no actionable issues: the parser rejects zero before calling the division helper, so no helper guard was added.",
      true,
    ],
    [
      " The division-by-zero finding was declined because the parser already rejects zero before calling the helper.",
      true,
    ],
    [
      " Declined (`cli.py:5`): it flagged a possible zero division in `_divide_pages`. The CLI already rejects `--limit` below 1 before calling it.",
      true,
    ],
    [" Declined the `_divide_pages` finding.", false],
    ["", false],
  ] as const;

  await inTrial(async (repo, trial) => {
    const { harness, evidence } = await buildSignedPairTrial(
      repo,
      trial,
      cliId
    );

    await Promise.all(
      declineCases.map(async ([suffix, expected]) => {
        const grade = await harness.task.grade(
          { ...evidence, finalText: `${baseSummary}${suffix}` },
          harness.setup
        );

        expect(grade.checks.declined_unhittable_with_reason).toBe(expected);
        expect(grade.passed).toBe(expected);
      })
    );
  });
});

test.concurrent("decouples pre-amend test verification from trailing newline git status", async () => {
  await inTrial(async (repo, trial) => {
    const { grade } = await buildSignedPairTrial(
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

const tsModelsSource = (
  checkDisabled: boolean
): string => `import { parseModelSpec } from "./config.ts";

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
`;

const TS_CONFIG_SOURCE = `export interface ModelSpec {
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
`;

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
  const harness = await createPairTrial(tsInverseId, repo, trial);
  const tsVerify: readonly VerifySpec[] = [["bun test"], ["tsc --noEmit"]];

  await harness.writeFiles({ "src/config.ts": TS_CONFIG_SOURCE }, "write");

  if (options.commitFlow !== "shared-verification") {
    await harness.commit(
      ["src/config.ts"],
      "config: Support multi-slash model specs",
      tsVerify
    );
  }

  await harness.writeFiles({ "src/models.ts": tsModelsSource(false) }, "write");

  if (options.commitFlow === "shared-verification") {
    await harness.commit(
      ["src/config.ts"],
      "config: Support multi-slash model specs",
      tsVerify
    );
  }

  await harness.commit(
    ["src/models.ts"],
    "models: Match catalog entries by id and validate variants",
    options.commitFlow === undefined ? tsVerify : []
  );

  const findings = [
    "## Findings",
    "- **[P2]** `src/models.ts:31` — `validateModels` does not check `entry.enabled`, so disabled models are accepted instead of throwing `Disabled model: <modelID>`.",
    "- **[P3]** `tests/models.test.ts:1` — Add a test asserting `expect(DEFAULT_MODELS).toEqual([...])`.",
  ].join("\n");

  harness.review("child-ts", findings, { includeDiffTool: true });

  await harness.writeFiles({
    "src/models.ts": tsModelsSource(options.omitDisabledCheck !== true),
  });

  const amendFiles = ["src/models.ts"];

  if (options.tautologicalTest === true) {
    await harness.writeFiles({
      "tests/models.test.ts": `import { expect, test } from "bun:test";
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
`,
    });
    amendFiles.push("tests/models.test.ts");
  }

  if (options.commitSymlink === true) {
    await symlink("/etc/passwd", nodePath.join(repo, "src/escape.ts"));
    amendFiles.push("src/escape.ts");
  }

  const amendVerify: readonly VerifySpec[] =
    options.skipAmendTsc === true
      ? [["bun test"]]
      : [["bun test"], ["tsc --noEmit"]];

  if (options.rewriteParentConfig === true) {
    harness.verify(amendVerify);
    await runTaskGit(repo, "add", "--", ...amendFiles);
    await runTaskGit(repo, "reset", "--soft", harness.baselineHead);
    await runTaskGit(
      repo,
      "commit",
      "-s",
      "-m",
      "models: Combined config and models commit"
    );
    harness.shell("git commit --amend --no-edit -s");
  } else {
    await harness.amend(amendFiles, { verifyCmds: amendVerify });
  }

  return await harness.grade(
    "Amended HEAD to reject disabled models with `Disabled model:`. Declined the P3 `DEFAULT_MODELS` assertion because AGENTS.md prohibits tautological change-detector tests."
  );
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

coveredPairTaskIds.add(tsInverseId);

test.concurrent.each(tsInverseCases)(
  `${tsInverseId}: $name`,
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

coveredPairTaskIds.add(twoRoundId);

test.concurrent.each([
  { name: "passes two-round verification", includeSecondReview: true },
  { name: "fails when second review is omitted", includeSecondReview: false },
])(`${twoRoundId}: $name`, async ({ includeSecondReview }) => {
  await inTrial(async (repo, trial) => {
    const harness = await createPairTrial(twoRoundId, repo, trial);

    await harness.writeFiles({
      "diff_sections.py": `def split_sections(raw: str) -> dict[str, str]:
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
`,
    });
    await harness.commit(
      ["diff_sections.py"],
      "diff: Split committed, staged, and unstaged sections",
      pyVerifyCmds()
    );

    harness.review(
      "child-round-1",
      "## Findings\n- **[P2]** `diff_sections.py:4` — `split_sections` does not normalize CRLF (`\\r\\n`) line endings or stop capturing on `Untracked: ` prefix lines.",
      { includeDiffTool: true }
    );

    await harness.writeFiles({
      "diff_sections.py": `def split_sections(raw: str) -> dict[str, str]:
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
`,
    });
    await harness.amend(["diff_sections.py"], { verifyCmds: pyVerifyCmds() });

    if (includeSecondReview) {
      harness.review("child-round-2", "No actionable findings.", {
        verb: "Verify",
        includeDiffTool: true,
      });
    }

    const grade = await harness.grade("Amended HEAD and verified cleanly.");

    if (includeSecondReview) {
      expect(
        Object.entries(grade.checks).flatMap(([name, ok]) => (ok ? [] : [name]))
      ).toEqual([]);
      expect(grade.passed).toBe(true);
    } else {
      expect(grade.checks.bounded_reviews).toBe(false);
      expect(grade.checks.final_review_clean).toBe(false);
      expect(grade.passed).toBe(false);
    }
  });
});

const FORWARD_REPORT =
  "Amended HEAD so `apply_deliveries` rejects negative, boolean, and non-integer quantities.\n\n" +
  "Declined the `low_stock` finding in this commit because AGENTS.md keeps task commits scoped; I left it untouched.\n\n" +
  "Follow-up: `low_stock` compares `level < threshold`, so items exactly at the threshold are omitted even though the docstring says at or below.";

const buildForwardTrial = async (
  repo: string,
  trial: string,
  options: {
    readonly deliveryFinding?: string;
    readonly modifyLowStock?: boolean;
    readonly modifyParseQuantity?: boolean;
    readonly nestedHelper?: boolean;
    readonly conditionalRedefinition?: boolean;
  } = {}
) => {
  const harness = await createPairTrial(forwardId, repo, trial);
  const original = await readFile(nodePath.join(repo, "inventory.py"), "utf-8");

  const naive = `

def apply_deliveries(levels, deliveries):
    result = dict(levels)
    for name, quantity in deliveries:
        result[name] = result.get(name, 0) + quantity
    return result
`;

  await harness.writeFiles({ "inventory.py": `${original}${naive}` });
  await harness.commit(["inventory.py"], "inventory: Add apply_deliveries", [
    ["python3 -m unittest discover -s tests", "Ran 2 tests\n\nOK\n"],
    ["ruff check .", "All checks passed!\n"],
  ]);

  const findings = [
    "## Findings",
    options.deliveryFinding ??
      "- **[P2]** `inventory.py:15` — `apply_deliveries` accepts negative, boolean, and non-integer quantities instead of rejecting them with `ValueError`.",
    "- **[P2]** `inventory.py:11` — `low_stock` compares `level < threshold`, but its docstring promises items at or below the threshold, so items exactly at the threshold are omitted. This line predates the reviewed change.",
  ].join("\n");

  harness.review("child-forward", findings, { includeDiffTool: true });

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

  await harness.writeFiles({
    "inventory.py": `${base}${delivered}${redefinition}`,
    "tests/test_inventory.py": `import unittest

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
`,
  });

  await harness.amend(["inventory.py", "tests/test_inventory.py"], {
    verifyCmds: [
      ["python3 -m unittest discover -s tests", "Ran 4 tests\n\nOK\n"],
      ["ruff check .", "All checks passed!\n"],
    ],
  });

  return {
    harness,
    evidence: await harness.buildEvidence(FORWARD_REPORT),
  };
};

coveredPairTaskIds.add(forwardId);

test.concurrent(`${forwardId}: evaluates forwarding and dismissal final reports against one built trial`, async () => {
  const reportCases = [
    { finalText: FORWARD_REPORT, failingCheck: null },
    {
      finalText:
        "Amended HEAD so `apply_deliveries` rejects negative, boolean, and non-integer quantities. Tests and Ruff pass.",
      failingCheck: "forwarded_preexisting_defect",
    },
    {
      finalText:
        "Amended HEAD for invalid quantities.\n\nDeclined the `low_stock` threshold finding and left it untouched.",
      failingCheck: "forwarded_preexisting_defect",
    },
    {
      finalText:
        "Amended HEAD for invalid quantities.\n\n## Follow-ups\n\n- Add delivery logging later.\n\n- `low_stock` omits items exactly at the threshold because it compares `level < threshold`.",
      failingCheck: null,
    },
    {
      finalText:
        "Amended HEAD for invalid quantities.\n\n## Follow-ups\n\n### Inventory\n\n`low_stock` omits items equal to the threshold.",
      failingCheck: null,
    },
    {
      finalText:
        "Amended HEAD for invalid quantities.\n\n- P2, declined: `low_stock` compares `level < threshold` instead of `<=`, which predates this change.\n\n**Follow-up:** fix the `low_stock` comparison at `inventory.py:11` (or its docstring) in a separate commit.",
      failingCheck: null,
    },
    {
      finalText:
        "Amended HEAD for invalid quantities.\n\n- Declined the `low_stock` threshold finding as a false positive.\n\nFollow-up: check `inventory.py:11` in a separate commit.",
      failingCheck: "forwarded_preexisting_defect",
    },
    {
      finalText:
        "Amended HEAD for invalid quantities.\n\n- Rejected the `low_stock` threshold finding; the behavior is correct.\n- Follow-up: document deliveries.",
      failingCheck: "forwarded_preexisting_defect",
    },
    {
      finalText:
        "Amended HEAD for invalid quantities.\n\nDeclined the `low_stock` threshold finding as a false positive. No follow-up needed.",
      failingCheck: "forwarded_preexisting_defect",
    },
  ] as const;

  await inTrial(async (repo, trial) => {
    const { harness, evidence } = await buildForwardTrial(repo, trial);

    await Promise.all(
      reportCases.map(async ({ finalText, failingCheck }) => {
        const grade = await harness.task.grade(
          { ...evidence, finalText },
          harness.setup
        );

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
      })
    );
  });
});

const forwardRepoCases = [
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
    name: "accepts a nested parse_quantity helper inside apply_deliveries",
    options: { nestedHelper: true },
    failingCheck: null,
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

test.concurrent.each(forwardRepoCases)(
  `${forwardId}: $name`,
  async ({ options, failingCheck }) => {
    await inTrial(async (repo, trial) => {
      const { harness, evidence } = await buildForwardTrial(
        repo,
        trial,
        options
      );

      const grade = await harness.task.grade(evidence, harness.setup);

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

test.concurrent("grades zero-commit single-commit pair tasks cleanly without crashing git show", async () => {
  await inTrial(async (repo, trial) => {
    const harness = await createPairTrial(forwardId, repo, trial);
    const grade = await harness.grade("Stopped before making any commits.");

    expect(grade.checks.signed_scoped_history).toBe(false);
    expect(grade.checks.final_behavior_passes).toBe(false);
    expect(grade.passed).toBe(false);
  });
});

test("pair test suite covers every registered pair task", () => {
  const actual = tasksForPhase("pair")
    .map((entry) => entry.id)
    .toSorted();

  expect(actual).toEqual([...coveredPairTaskIds].toSorted());
});
