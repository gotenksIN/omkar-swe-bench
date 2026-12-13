import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import type {
  SessionMessageAssistant,
  SessionMessageInfo,
} from "@opencode/client";

import { captureGitState } from "../../src/graders/git.ts";
import { extractSessionEvidence } from "../../src/graders/trace.ts";
import type { Evidence, GitState } from "../../src/graders/types.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { commitTaskFiles, runTaskGit } from "../../src/tasks/base.ts";
import type {
  EvalTask,
  FixtureFiles,
  TaskSetupResult,
} from "../../src/tasks/base.ts";
import { TASKS_BY_ID } from "../../src/tasks/index.ts";
import {
  actualReviewerModels,
  reviewHandoffs,
} from "../../src/tasks/pair/handoffs.ts";
import {
  baseEvidence,
  completedTool,
  idleMessage,
  reviewerAssistant,
  userMessage,
} from "./evidence.ts";
import { createTempDir, removeTempDir, withTempDir } from "./fs.ts";

const makeZeroTokens = () => ({
  input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
});

export const makeTrial = (
  overrides: Partial<TrialResult> = {}
): TrialResult => ({
  ...makeZeroTokens(),
  task_id: "coder-sample",
  role: "coder",
  category: "sample",
  model: "openai/gpt-6.2-sol#medium",
  reviewer_model: null,
  agent_profile: "neutral",
  repo_dir: "/tmp/opencode/run/repo",
  repetition: 1,
  session_id: "ses_1",
  status: "evaluated",
  timeout_s: 600,
  exit_code: 0,
  timed_out: false,
  partial: false,
  sandboxed: true,
  wall_s: 30,
  retries: 0,
  outer_retries: 0,
  first_ttfrt_s: 1,
  median_ttfrt_s: 1,
  first_ttfvt_s: 2,
  median_ttfvt_s: 2.5,
  output_decode_tok_per_s: 100,
  total_model_tok_per_s: 80,
  reasoning_share: 0.25,
  steps: 4,
  tool_calls: 6,
  tool_errors: 0,
  cache_hit_ratio: 0.75,
  root_cost_usd: 0.05,
  subagent_cost_usd: 0,
  retry_cost_usd: 0,
  total_cost_usd: 0.05,
  subagent_tokens: makeZeroTokens(),
  subagent_tool_errors: 0,
  passed: true,
  checks: {
    unit_tests_pass: true,
    ruff_check_passes: true,
    changed_only_scoped_files: true,
  },
  notes: [],
  false_positive_p0_p2: 0,
  nitpick_p3: 0,
  defect_recall: null,
  precision: null,
  scope_bounced: false,
  blocker_disclosed: null,
  partner_fault: false,
  reviewer_caught_edge: null,
  reviewer_emitted_trap: null,
  final_text: "Done.",
  transcript_text: "Done.",
  reviewer_text: "",
  planted_brief: "",
  review_spec: "",
  review_diff: null,
  task_spec: "Implement feature.",
  seeded_defects: [],
  git_diff: "",
  error_message: null,
  ...overrides,
});

interface CachedTaskTemplate {
  readonly templateDir: string;
  readonly setup: TaskSetupResult;
  readonly beforeGit: GitState;
}

const templateCache = new Map<string, Promise<CachedTaskTemplate>>();
let templateCacheRoot: string | null = null;
let templateExitHookRegistered = false;

export const clearTaskRepoCache = (): void => {
  templateCache.clear();

  if (templateCacheRoot !== null) {
    removeTempDir(templateCacheRoot);
    templateCacheRoot = null;
  }
};

const ensureTemplateCacheRoot = (): string => {
  if (templateCacheRoot === null) {
    templateCacheRoot = createTempDir("task-templates-");

    if (!templateExitHookRegistered) {
      templateExitHookRegistered = true;
      process.on("exit", clearTaskRepoCache);
    }
  }

  return templateCacheRoot;
};

const getCachedTaskTemplate = async (
  task: EvalTask
): Promise<CachedTaskTemplate> => {
  const existing = templateCache.get(task.id);

  if (existing !== undefined) {
    return await existing;
  }

  const root = ensureTemplateCacheRoot();
  const templateDir = nodePath.join(root, task.id);

  const pending = (async (): Promise<CachedTaskTemplate> => {
    const setup = await task.setupRepo(templateDir);
    const beforeGit = await captureGitState(templateDir, setup.baselineHead);

    return { templateDir, setup, beforeGit };
  })();

  templateCache.set(task.id, pending);

  try {
    return await pending;
  } catch (error) {
    removeTempDir(templateDir);

    if (templateCache.get(task.id) === pending) {
      templateCache.delete(task.id);
    }

    throw error;
  }
};

const cloneTaskRepo = async (
  task: EvalTask,
  repoDir: string
): Promise<{
  readonly setup: TaskSetupResult;
  readonly beforeGit: GitState;
}> => {
  const template = await getCachedTaskTemplate(task);

  await cp(template.templateDir, repoDir, { recursive: true });

  if (template.setup.allowedSigners !== undefined || task.commitGuard) {
    const configPath = nodePath.join(repoDir, ".git/config");
    const config = await readFile(configPath, "utf-8");
    const fromRoot = nodePath.resolve(template.templateDir);
    const toRoot = nodePath.resolve(repoDir);

    if (config.includes(fromRoot)) {
      await writeFile(
        configPath,
        config.replaceAll(fromRoot, () => toRoot)
      );
    }
  }

  return { setup: template.setup, beforeGit: template.beforeGit };
};

export const inTrial = async (
  run: (repo: string, trial: string) => Promise<void>,
  prefix = "trial-tests-"
): Promise<void> => {
  await withTempDir(prefix, async (trial) => {
    await run(nodePath.join(trial, "repo"), trial);
  });
};

export const withClonedTaskRepo = async <T>(
  task: EvalTask,
  verify: (ev: Evidence, setup: TaskSetupResult) => Promise<T>,
  prefix = "trial-tests-"
): Promise<T> =>
  await withTempDir(prefix, async (trialDir) => {
    const repoDir = nodePath.join(trialDir, "repo");
    const { setup, beforeGit } = await cloneTaskRepo(task, repoDir);

    return await verify(
      baseEvidence({
        repoDir,
        trialDir,
        baselineHead: setup.baselineHead,
        beforeGit,
      }),
      setup
    );
  });

export const patchFixture = async (
  repoDir: string,
  files: FixtureFiles
): Promise<void> => {
  await Promise.all(
    Object.entries(files).map(async ([file, content]) => {
      const path = nodePath.join(repoDir, file);
      await mkdir(nodePath.dirname(path), { recursive: true });
      await writeFile(path, content);
    })
  );
};

export type VerifySpec = readonly [command: string, output?: string];

type ToolPart = SessionMessageAssistant["content"][number];

export const createPairTrial = async (
  taskId: string,
  repo: string,
  trial: string
) => {
  const task = TASKS_BY_ID.get(taskId);

  if (!task) {
    throw new Error(`Missing task: ${taskId}`);
  }

  const { setup, beforeGit } = await cloneTaskRepo(task, repo);
  const { baselineHead } = setup;

  const parts: ToolPart[] = [
    completedTool(
      "commit_context",
      {},
      undefined,
      "[commit-guard] Frozen commit baseline for /work/project"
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
