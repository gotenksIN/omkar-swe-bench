import type { SessionRunResult } from "../driver/session-runner.ts";
import { computeTelemetry } from "../driver/telemetry.ts";
import { captureGitState } from "../graders/git.ts";
import { extractSessionEvidence } from "../graders/trace.ts";
import type { GitState } from "../graders/types.ts";
import { computeGradeResult } from "../graders/types.ts";
import { linkHostTsNodeModules } from "../sandbox/tools.ts";
import type { TsCompilerDir } from "../sandbox/tools.ts";
import type { EvalTask, TaskSetupResult } from "../tasks/base.ts";
import {
  actualReviewerModels,
  reviewHandoffs,
} from "../tasks/pair/handoffs.ts";
import { serializeSeededDefects } from "./types.ts";
import type { TrialResult } from "./types.ts";

const interruptedMessage = "The trial was interrupted.";
const interruptedError = `AbortError: ${interruptedMessage}`;

export const summarizeGit = (state: GitState): string =>
  [
    ...[state.committed, state.staged, state.unstaged, state.untrackedDiff].map(
      (diff, index) =>
        diff
          ? `## ${["Committed", "Staged", "Unstaged", "Untracked"][index]}\n${diff}`
          : ""
    ),
    ...state.untracked.map(
      ([path, digest]) => `Untracked: ${JSON.stringify(path)} (${digest})\n`
    ),
  ].join("");

export const formatRunError = (
  partial: boolean,
  diagnostic: SessionRunResult["errorDiagnostic"]
): string | null => {
  if (partial) {
    return interruptedError;
  }

  if (diagnostic === null) {
    return null;
  }

  const statusPrefix =
    diagnostic.status === null ? "" : `[status=${diagnostic.status}] `;

  return `${statusPrefix}${diagnostic.errorType}: ${diagnostic.message}`;
};

export const mergeChildEvidence = (
  run: SessionRunResult,
  root: ReturnType<typeof extractSessionEvidence>
) => {
  const tools = [...root.tools];
  const shellRuns = [...root.shellRuns];

  for (const [sessionId, messages] of run.childMessagesBySessionId) {
    const child = extractSessionEvidence(messages, {
      timedOut: run.timedOut,
      sessionId,
      isSubagent: true,
    });

    const offset = tools.length;
    tools.push(
      ...child.tools.map((tool) => ({ ...tool, index: offset + tool.index }))
    );
    shellRuns.push(
      ...child.shellRuns.map((shell) => ({
        ...shell,
        index: offset + shell.index,
      }))
    );
  }

  return { tools, shellRuns };
};

export const formatUnexpectedError = (
  cause: unknown,
  interrupted: boolean
): string => {
  if (interrupted) {
    return interruptedError;
  }

  const name = cause instanceof Error ? cause.name : "Error";
  const detail = cause instanceof Error ? cause.message : String(cause);

  return `${name}: ${detail}`;
};

export interface TrialIdentityInput {
  readonly task: EvalTask;
  readonly model: string;
  readonly reviewerModel: string | null;
  readonly repetition: number;
  readonly repoDir: string;
  readonly profile: string;
  readonly run: SessionRunResult;
  readonly sandboxed: boolean;
  readonly startedAt: number;
  readonly setup: TaskSetupResult | undefined;
  readonly outerRetries: number;
  readonly spentRetryUsd: number;
}

export const buildTrialIdentity = ({
  task,
  model,
  reviewerModel,
  repetition,
  repoDir,
  profile,
  run,
  sandboxed,
  startedAt,
  setup,
  outerRetries,
  spentRetryUsd,
}: TrialIdentityInput) => ({
  task_id: task.id,
  role: task.role,
  category: task.category,
  model,
  reviewer_model: reviewerModel,
  repetition,
  repo_dir: repoDir,
  agent_profile: profile,
  session_id: run.rootSessionId,
  sandboxed,
  timed_out: run.timedOut,
  wall_s: (performance.now() - startedAt) / 1000,
  planted_brief: setup?.reviewerBrief ?? "",
  task_spec: setup?.prompt ?? "",
  seeded_defects: serializeSeededDefects(setup?.seededDefects ?? []),
  ...computeTelemetry(run, outerRetries, spentRetryUsd),
});

const captureFinalGit = async (
  trialDir: string,
  tsCompilerDirs: readonly TsCompilerDir[],
  repoDir: string,
  setup: TaskSetupResult,
  signal: AbortSignal,
  beforeGit: GitState
): Promise<GitState> => {
  try {
    linkHostTsNodeModules(trialDir, tsCompilerDirs);

    return await captureGitState(repoDir, setup.baselineHead);
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }

    return beforeGit;
  }
};

export type TrialIdentity = ReturnType<typeof buildTrialIdentity>;

export interface FinalTrialResultInput {
  readonly task: EvalTask;
  readonly fixture: TaskSetupResult;
  readonly beforeGit: GitState;
  readonly run: SessionRunResult;
  readonly dryRun: boolean;
  readonly signal: AbortSignal;
  readonly trialDir: string;
  readonly repoDir: string;
  readonly tsCompilerDirs: readonly TsCompilerDir[];
  readonly reviewerModel: string | null;
  readonly resultIdentity: () => TrialIdentity;
}

export const buildFinalTrialResult = async ({
  task,
  fixture,
  beforeGit,
  run,
  dryRun,
  signal,
  trialDir,
  repoDir,
  tsCompilerDirs,
  reviewerModel,
  resultIdentity,
}: FinalTrialResultInput): Promise<TrialResult> => {
  const fixtureReady = dryRun && !signal.aborted;

  const afterGit = dryRun
    ? beforeGit
    : await captureFinalGit(
        trialDir,
        tsCompilerDirs,
        repoDir,
        fixture,
        signal,
        beforeGit
      );

  const root = extractSessionEvidence(run.rootMessages, {
    timedOut: run.timedOut,
    sessionId: run.rootSessionId ?? "",
  });

  const { tools, shellRuns } = mergeChildEvidence(run, root);

  const handoffs =
    task.role === "pair" && !signal.aborted
      ? await reviewHandoffs(
          repoDir,
          fixture.baselineHead,
          root.tools,
          root.shellRuns,
          run.childMessagesBySessionId,
          { timedOut: run.timedOut }
        )
      : [];

  const [firstHandoff] = handoffs;
  const reviewerText = firstHandoff?.reviewerFinalText ?? "";

  const reviewSpec =
    firstHandoff === undefined
      ? fixture.reviewSpecText
      : [firstHandoff.prompt, fixture.reviewRequirements]
          .filter(Boolean)
          .join("\n\n");

  const reviewerModels = actualReviewerModels(handoffs);

  const rawGrade =
    dryRun || signal.aborted
      ? computeGradeResult(
          fixtureReady ? { dry_run_fixture_ready: true } : {},
          {
            timedOut: false,
            reviewDiff: fixture.reviewDiff,
          }
        )
      : await task.grade(
          {
            ...root,
            repoDir,
            trialDir,
            tools,
            shellRuns,
            beforeGit,
            afterGit,
            baselineHead: fixture.baselineHead,
            reviewerText,
            reviewHandoffs: handoffs,
            actualReviewerModels: reviewerModels,
            timedOut: run.timedOut,
            questionFormCount: run.questionFormCount,
          },
          fixture
        );

  const partial = signal.aborted || run.interrupted;
  const exitCode = partial ? 130 : run.exitCode;

  const checks =
    !dryRun && task.role === "pair"
      ? {
          ...rawGrade.checks,
          reviewer_model_matched:
            reviewerModels.length > 0 &&
            reviewerModels.every((m) => m === reviewerModel),
        }
      : rawGrade.checks;

  const grade = computeGradeResult(checks, {
    ...rawGrade,
    timedOut: run.timedOut,
    exitCode,
    partial,
  });

  const error = formatRunError(partial, run.errorDiagnostic);

  const finalResult: TrialResult = {
    ...resultIdentity(),
    exit_code: exitCode,
    partial,
    passed: grade.passed,
    score: grade.score,
    checks,
    notes: error === null ? grade.notes : [...grade.notes, error],
    pedantry_flags: grade.pedantryFlags,
    false_positive_p0_p2: grade.falsePositiveP0P2,
    nitpick_p3: grade.nitpickP3,
    severity_overstated: grade.severityOverstated,
    defect_recall: grade.defectRecall,
    precision: grade.precision,
    scope_bounced: grade.scopeBounced,
    blocker_disclosed: grade.blockerDisclosed,
    final_text: root.finalText,
    transcript_text: root.transcriptText,
    reviewer_text: reviewerText,
    review_spec: reviewSpec,
    review_diff: grade.reviewDiff,
    git_diff: summarizeGit(afterGit),
    error_message: error,
  };

  if (fixture.repositoryContext !== undefined) {
    return {
      ...finalResult,
      repository_context: fixture.repositoryContext,
    };
  }

  return finalResult;
};

export interface UnexpectedTrialFailureInput {
  readonly identity: ReturnType<typeof buildTrialIdentity>;
  readonly message: string;
  readonly interrupted: boolean;
  readonly setup: TaskSetupResult | undefined;
}

export const buildUnexpectedTrialFailure = ({
  identity,
  message,
  interrupted,
  setup,
}: UnexpectedTrialFailureInput): TrialResult => ({
  ...identity,
  exit_code: interrupted ? 130 : 1,
  partial: interrupted,
  passed: false,
  score: 0,
  checks: {},
  notes: [message],
  pedantry_flags: 0,
  false_positive_p0_p2: 0,
  nitpick_p3: 0,
  severity_overstated: 0,
  defect_recall: null,
  precision: null,
  scope_bounced: false,
  blocker_disclosed: null,
  final_text: "",
  transcript_text: "",
  reviewer_text: "",
  review_spec: setup?.reviewSpecText ?? "",
  review_diff: setup?.reviewDiff ?? null,
  git_diff: "",
  error_message: message,
});
