import { randomBytes } from "node:crypto";
import { cpSync, readdirSync, rmSync, statSync } from "node:fs";
import nodePath from "node:path";

import { Data, Deferred, Duration, Effect, Result, Schedule } from "effect";

import { validateModels } from "../config/models.ts";
import { buildTrialConfig } from "../config/prompts.ts";
import type { TrialConfigOptions } from "../config/prompts.ts";
import { loadProviderConfig } from "../config/providers.ts";
import {
  prepareIsolatedWorkspace,
  startOpenCodeServer,
  withIsolatedOpenCodeServer,
} from "../driver/server.ts";
import {
  errorDiagnostic,
  isRetryableApiFailure,
  runSession,
  waitForLocationReady,
} from "../driver/session-runner.ts";
import type { SessionRunResult } from "../driver/session-runner.ts";
import { computeTelemetry } from "../driver/telemetry.ts";
import { analyzeCodeCraft } from "../graders/craft.ts";
import type { CraftDiffInput } from "../graders/craft.ts";
import { captureGitState } from "../graders/git.ts";
import {
  extractOpenedPaths,
  extractSessionEvidence,
} from "../graders/trace.ts";
import { computeGradeResult } from "../graders/types.ts";
import type {
  GitState,
  ReviewHandoff,
  ShellRunTrace,
  ToolTraceEntry,
} from "../graders/types.ts";
import { SANDBOX_REPO_DIR } from "../sandbox/mount-plan.ts";
import {
  assertTaskToolPrerequisites,
  COMMIT_GUARD_PACKAGE,
  discoverOpenCodeCaches,
  discoverTsCompilerDirs,
  linkHostTsNodeModules,
  prepareTrialTsBin,
} from "../sandbox/tools.ts";
import type { TsCompilerDir } from "../sandbox/tools.ts";
import type { TaskSetupResult } from "../tasks/base.ts";
import {
  actualReviewerModels,
  reviewHandoffs,
} from "../tasks/pair/handoffs.ts";
import {
  assertNoSymlinkBoundary,
  ensureDir0700,
  HARNESS_ROOT,
  walkRegularFiles,
} from "../util/fs.ts";
import { makeAbortDeferred } from "./pool.ts";
import { jobProviderIds, serializeSeededDefects } from "./types.ts";
import type {
  RunConfig,
  TrialCraftStats,
  TrialJob,
  TrialResult,
  TrialStatus,
} from "./types.ts";

class RetryableTrialAttemptError extends Data.TaggedError(
  "RetryableTrialAttemptError"
)<{
  readonly retryAfterMs: number | null;
}> {}

interface TrialIdentity {
  readonly job: TrialJob;
  readonly options: RunConfig;
  readonly startedAt: number;
  readonly repoDir: string;
}

interface TrialContext extends TrialIdentity {
  readonly trialId: string;
  readonly workspaceRoot: string;
  readonly runDir: string;
  readonly trialDir: string;
  readonly agentRepoDir: string;
  readonly activeProviderIds: ReadonlySet<string>;
  readonly tsCompilerDirs: readonly TsCompilerDir[];
  readonly caches: ReturnType<typeof discoverOpenCodeCaches>;
  readonly providers: ReturnType<typeof loadProviderConfig>;
  readonly resolvedAgentsFile: string | undefined;
}

interface AttemptState {
  profile: string;
  systemBytes: number;
  repoDocsBytes: number;
  setup: TaskSetupResult | undefined;
  run: SessionRunResult;
  spentRetryUsd: number;
  outerRetries: number;
}

type TrialConfigData = ReturnType<typeof buildTrialConfig>["config"];

const stateDirs = ["repo", "home", "data", "state", "cache"];
const attemptDirs = [...stateDirs, "node_modules", "ts-bin", "config"];
const startupTimeoutMs = 10_000;
const interruptedMessage = "The trial was interrupted.";
const interruptedError = `AbortError: ${interruptedMessage}`;
const REPO_DOC_SKIP_DIRS = new Set([".git", "node_modules"]);

const emptyRun = (exitCode = 0): SessionRunResult => ({
  rootSessionId: null,
  rootMessages: [],
  childMessagesBySessionId: new Map(),
  textStartedMsByMessageId: new Map(),
  scheduledRetries: 0,
  questionFormCount: 0,
  timedOut: false,
  interrupted: exitCode === 130,
  exitCode,
  errorDiagnostic: null,
});

const startupFailure = (
  cause: unknown,
  signal: AbortSignal
): SessionRunResult =>
  signal.aborted
    ? emptyRun(130)
    : { ...emptyRun(1), errorDiagnostic: errorDiagnostic(cause) };

const resetAttempt = (trialDir: string): void => {
  for (const name of [
    ...attemptDirs,
    ...readdirSync(trialDir).filter((entry) => entry.startsWith("session.db")),
  ]) {
    rmSync(nodePath.join(trialDir, name), { recursive: true, force: true });
  }
};

const loadProvidersForTrial = (
  activeProviderIds: ReadonlySet<string>,
  dryRun: boolean,
  providersFile: string | undefined
) =>
  loadProviderConfig({
    activeProviderIds,
    dryRun,
    ...(providersFile === undefined ? null : { providersFile }),
  });

const createTrialPaths = (job: TrialJob, options: RunConfig) => {
  const trialId = `trial_${randomBytes(12).toString("hex")}`;
  const workspaceRoot = nodePath.resolve(options.workspaceRoot);
  const runDir = nodePath.join(workspaceRoot, options.runId);
  const trialDir = nodePath.join(runDir, trialId);
  const repoDir = nodePath.join(trialDir, "repo");

  return {
    trialId,
    workspaceRoot,
    runDir,
    trialDir,
    repoDir,
    agentRepoDir: options.sandboxed ? SANDBOX_REPO_DIR : repoDir,
    activeProviderIds: new Set(jobProviderIds(job)),
    resolvedAgentsFile: job.agentsFile ?? options.agentsFile,
  };
};

const assertValidRunId = (runId: string): void => {
  if (
    nodePath.basename(runId) !== runId ||
    runId === "." ||
    runId === ".." ||
    !runId
  ) {
    throw new Error("Use a single directory name for the run ID.");
  }
};

const trySync = <A>(work: () => A) =>
  Effect.try({ try: work, catch: (cause) => cause });

const tryPromise = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: async (abortSignal) => await work(abortSignal),
    catch: (cause) => cause,
  });

const acquireTrialDirectory = (
  runId: string,
  runDir: string,
  trialDir: string,
  keepWorkspaces: boolean
) =>
  Effect.acquireRelease(
    trySync(() => {
      assertValidRunId(runId);
      ensureDir0700(runDir);
      assertNoSymlinkBoundary(runDir);
      ensureDir0700(trialDir);
    }),
    () =>
      Effect.sync(() => {
        if (!keepWorkspaces) {
          rmSync(trialDir, { recursive: true, force: true });
        }
      })
  );

const buildConfigForJob = (
  job: TrialJob,
  resolvedAgentsFile: string | undefined,
  taskSetup: TaskSetupResult | undefined,
  isCatalogCheck: boolean
) => {
  const configOptions: TrialConfigOptions = {
    role: job.task.role,
    needsCommitGuard: !isCatalogCheck && job.task.commitGuard,
    reviewRequirements: taskSetup?.reviewRequirements ?? "",
    reviewerBrief: taskSetup?.reviewerBrief ?? "",
    ...(job.reviewerModel === null
      ? null
      : { reviewerModel: job.reviewerModel }),
    ...(resolvedAgentsFile === undefined
      ? null
      : { agentsFile: resolvedAgentsFile }),
    ...(job.agentProfile === undefined
      ? null
      : { agentProfile: job.agentProfile }),
  };

  const { config, agent_profile } = buildTrialConfig(configOptions);

  let activeSystem = config.agents.coder.system;

  if (job.task.role === "code-reviewer") {
    activeSystem = config.agents["code-reviewer"].system;
  } else if (job.task.role === "pair") {
    activeSystem = `${config.agents.coder.system}\n${config.agents["code-reviewer"].system}`;
  }

  return {
    config,
    profile: agent_profile,
    systemBytes: Buffer.byteLength(activeSystem, "utf-8"),
  };
};

const measureRepoDocsBytes = (rootDir: string): number =>
  walkRegularFiles(rootDir, {
    skipDirs: REPO_DOC_SKIP_DIRS,
    filter: (name) => name.endsWith(".md") || name.endsWith(".mdc"),
    sort: false,
  }).reduce((total, fullPath) => total + statSync(fullPath).size, 0);

const computeTrialCraft = async (
  input: CraftDiffInput
): Promise<TrialCraftStats | undefined> => {
  try {
    const metrics = await analyzeCodeCraft(input);

    if (metrics === null) {
      return undefined;
    }

    return {
      norm_prod_loc: metrics.normalizedAddedProdLines,
      hygiene_count:
        metrics.rawFormatChurnLines +
        metrics.rawSpacingViolations +
        metrics.rawCurlyViolations,
      structural_count: metrics.structuralViolationCount,
    };
  } catch {
    return undefined;
  }
};

const shouldComputeCraft = (
  dryRun: boolean,
  status: TrialStatus,
  role: TrialResult["role"],
  gitDiff: string
): boolean =>
  !dryRun &&
  status === "evaluated" &&
  (role === "coder" || role === "pair") &&
  gitDiff.trim().length > 0;

const resolveTrialStatus = (
  dryRun: boolean,
  partial: boolean,
  graderError: string | null,
  run: SessionRunResult
): TrialStatus => {
  const isEarlyInfraFailure =
    !dryRun &&
    !run.timedOut &&
    run.errorDiagnostic !== null &&
    run.rootMessages.length === 0;

  return graderError !== null || partial || isEarlyInfraFailure
    ? "infra_error"
    : "evaluated";
};

const summarizeGit = (state: GitState): string =>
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

const formatRunError = (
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

const formatUnexpectedError = (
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

const mergeChildEvidence = (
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

const captureFinalGit = async (
  ctx: TrialContext,
  setup: TaskSetupResult,
  beforeGit: GitState
): Promise<GitState> => {
  try {
    linkHostTsNodeModules(ctx.trialDir, ctx.tsCompilerDirs);

    return await captureGitState(ctx.repoDir, setup.baselineHead);
  } catch (error) {
    if (!ctx.options.signal.aborted) {
      throw error;
    }

    return beforeGit;
  }
};

const buildResultIdentity = (identity: TrialIdentity, state: AttemptState) => ({
  task_id: identity.job.task.id,
  role: identity.job.task.role,
  category: identity.job.task.category,
  model: identity.job.model,
  reviewer_model: identity.job.reviewerModel,
  repetition: identity.job.repetition,
  repo_dir: identity.repoDir,
  agent_profile: state.profile,
  session_id: state.run.rootSessionId,
  timeout_s: Math.round(
    identity.job.task.timeoutSeconds * identity.options.timeoutScale
  ),
  sandboxed: identity.options.sandboxed,
  timed_out: state.run.timedOut,
  wall_s: (performance.now() - identity.startedAt) / 1000,
  planted_brief: state.setup?.reviewerBrief ?? "",
  task_spec: state.setup?.prompt ?? "",
  seeded_defects: serializeSeededDefects(state.setup?.seededDefects ?? []),
  ...computeTelemetry(state.run, state.outerRetries, state.spentRetryUsd),
});

const prepareAttemptFixture = async (
  ctx: TrialContext,
  state: AttemptState
): Promise<{
  readonly fixture: TaskSetupResult;
  readonly beforeGit: GitState;
  readonly trialConfig: TrialConfigData;
}> => {
  for (const name of stateDirs) {
    ensureDir0700(nodePath.join(ctx.trialDir, name));
  }

  const fixture = await ctx.job.task.setupRepo(ctx.repoDir);
  state.setup = fixture;
  state.repoDocsBytes = measureRepoDocsBytes(ctx.repoDir);
  const beforeGit = await captureGitState(ctx.repoDir, fixture.baselineHead);

  if (ctx.job.task.needsTsCompiler) {
    prepareTrialTsBin(ctx.trialDir);
  }

  if (!ctx.options.sandboxed && !ctx.options.dryRun) {
    linkHostTsNodeModules(ctx.trialDir, ctx.tsCompilerDirs);

    for (const [source, target] of [
      [
        ctx.job.task.commitGuard ? ctx.caches.commitGuardCacheDir : null,
        nodePath.join(
          ctx.trialDir,
          "cache",
          "opencode",
          "npm",
          COMMIT_GUARD_PACKAGE
        ),
      ],
      [
        ctx.caches.opencodeBinCacheDir,
        nodePath.join(ctx.trialDir, "cache", "opencode", "bin"),
      ],
    ] satisfies [string | null, string][]) {
      if (source !== null) {
        cpSync(source, target, { recursive: true, verbatimSymlinks: true });
      }
    }
  }

  const built = buildConfigForJob(
    ctx.job,
    ctx.resolvedAgentsFile,
    fixture,
    false
  );

  state.profile = built.profile;
  state.systemBytes = built.systemBytes;

  return { fixture, beforeGit, trialConfig: built.config };
};

const gradeTrialSafely = async (
  ctx: TrialContext,
  run: SessionRunResult,
  fixture: TaskSetupResult,
  beforeGit: GitState,
  root: ReturnType<typeof extractSessionEvidence>,
  tools: readonly ToolTraceEntry[],
  shellRuns: readonly ShellRunTrace[],
  fixtureReady: boolean
): Promise<{
  readonly afterGit: GitState;
  readonly handoffs: readonly ReviewHandoff[];
  readonly rawGrade: ReturnType<typeof computeGradeResult>;
  readonly graderError: string | null;
}> => {
  const { dryRun, signal } = ctx.options;

  if (dryRun || signal.aborted) {
    return {
      afterGit: beforeGit,
      handoffs: [],
      rawGrade: computeGradeResult(
        fixtureReady ? { dry_run_fixture_ready: true } : {},
        { timedOut: false, reviewDiff: fixture.reviewDiff }
      ),
      graderError: null,
    };
  }

  let afterGit = beforeGit;
  let handoffs: readonly ReviewHandoff[] = [];

  try {
    afterGit = await captureFinalGit(ctx, fixture, beforeGit);

    handoffs =
      ctx.job.task.role === "pair" && !signal.aborted
        ? await reviewHandoffs(
            ctx.repoDir,
            fixture.baselineHead,
            root.tools,
            root.shellRuns,
            run.childMessagesBySessionId,
            { timedOut: run.timedOut }
          )
        : [];

    const [firstHandoff] = handoffs;
    const reviewerText = firstHandoff?.reviewerFinalText ?? "";
    const reviewerModels = actualReviewerModels(handoffs);

    const rawGrade = await ctx.job.task.grade(
      {
        ...root,
        repoDir: ctx.repoDir,
        trialDir: ctx.trialDir,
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

    return { afterGit, handoffs, rawGrade, graderError: null };
  } catch (error) {
    const graderError = formatUnexpectedError(error, signal.aborted);
    const isPartial = signal.aborted || run.interrupted;

    return {
      afterGit,
      handoffs,
      rawGrade: computeGradeResult(
        { grader_error: false },
        {
          notes: [`grader_error: ${graderError}`],
          timedOut: run.timedOut,
          exitCode: isPartial ? 130 : run.exitCode,
          partial: isPartial,
          reviewDiff: fixture.reviewDiff,
        }
      ),
      graderError,
    };
  }
};

const gradeResultFields = (grade: ReturnType<typeof computeGradeResult>) => ({
  false_positive_p0_p2: grade.falsePositiveP0P2,
  false_positive_p0_p1: grade.falsePositiveP0P1,
  false_positive_p2: grade.falsePositiveP2,
  nitpick_p3: grade.nitpickP3,
  severity_overstated: grade.severityOverstated,
  emitted_findings: grade.emittedFindings,
  valid_findings: grade.validFindings,
  defect_recall: grade.defectRecall,
  precision: grade.precision,
  scope_bounced: grade.scopeBounced,
  blocker_disclosed: grade.blockerDisclosed,
  partner_fault: grade.partnerFault,
  reviewer_caught_edge: grade.reviewerCaughtEdge,
  reviewer_emitted_trap: grade.reviewerEmittedTrap,
});

const buildFinalTrialResult = async (
  ctx: TrialContext,
  state: AttemptState,
  fixture: TaskSetupResult,
  beforeGit: GitState
): Promise<TrialResult> => {
  const { dryRun, signal } = ctx.options;
  const { task, reviewerModel } = ctx.job;
  const { run } = state;
  const fixtureReady = dryRun && !signal.aborted;

  const root = extractSessionEvidence(run.rootMessages, {
    timedOut: run.timedOut,
    sessionId: run.rootSessionId ?? "",
  });

  const { tools, shellRuns } = mergeChildEvidence(run, root);

  const { afterGit, handoffs, rawGrade, graderError } = await gradeTrialSafely(
    ctx,
    run,
    fixture,
    beforeGit,
    root,
    tools,
    shellRuns,
    fixtureReady
  );

  const [firstHandoff] = handoffs;
  const reviewerText = firstHandoff?.reviewerFinalText ?? "";

  const reviewSpec =
    firstHandoff === undefined
      ? fixture.reviewSpecText
      : [firstHandoff.prompt, fixture.reviewRequirements]
          .filter(Boolean)
          .join("\n\n");

  const reviewerModels = actualReviewerModels(handoffs);
  const partial = signal.aborted || run.interrupted;
  const exitCode = partial ? 130 : run.exitCode;

  const checks =
    !dryRun && task.role === "pair" && graderError === null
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

  const status = resolveTrialStatus(dryRun, partial, graderError, run);
  const runError = formatRunError(partial, run.errorDiagnostic);

  const error =
    runError ?? (graderError === null ? null : `grader_error: ${graderError}`);

  const gitDiff = summarizeGit(afterGit);

  const baseResult: TrialResult = {
    ...buildResultIdentity(ctx, state),
    ...gradeResultFields(grade),
    status,
    exit_code: exitCode,
    partial,
    passed: grade.passed,
    checks,
    notes: runError === null ? grade.notes : [...grade.notes, runError],
    final_text: root.finalText,
    transcript_text: root.transcriptText,
    reviewer_text: reviewerText,
    review_spec: reviewSpec,
    review_diff: grade.reviewDiff,
    git_diff: gitDiff,
    error_message: error,
    opened_docs: extractOpenedPaths(tools, shellRuns, ctx.repoDir),
    agent_text_bytes: {
      system_bytes: state.systemBytes,
      repo_docs_bytes: state.repoDocsBytes,
    },
  };

  const craft = shouldComputeCraft(dryRun, status, task.role, gitDiff)
    ? await computeTrialCraft({
        setupRepo: task.setupRepo,
        language: task.language,
        gitDiff,
      })
    : undefined;

  return {
    ...baseResult,
    ...(craft === undefined ? null : { craft }),
    ...(fixture.repositoryContext === undefined
      ? null
      : { repository_context: fixture.repositoryContext }),
  };
};

const buildUnexpectedTrialFailure = (
  identity: TrialIdentity,
  state: AttemptState,
  cause: unknown
): TrialResult => {
  const { aborted } = identity.options.signal;
  const message = formatUnexpectedError(cause, aborted);

  return {
    ...buildResultIdentity(identity, state),
    ...gradeResultFields(computeGradeResult({}, { timedOut: false })),
    status: "infra_error",
    exit_code: aborted ? 130 : 1,
    partial: aborted,
    passed: false,
    checks: {},
    notes: [message],
    final_text: "",
    transcript_text: "",
    reviewer_text: "",
    review_spec: state.setup?.reviewSpecText ?? "",
    review_diff: state.setup?.reviewDiff ?? null,
    git_diff: "",
    error_message: message,
  };
};

const runSingleAttempt = (
  ctx: TrialContext,
  fixture: TaskSetupResult,
  trialConfig: TrialConfigData
) =>
  Effect.scoped(
    Effect.gen(function* runAttemptScope() {
      const { task, model } = ctx.job;

      const { sandboxed, dryRun, keepWorkspaces, signal, timeoutScale } =
        ctx.options;

      const workspaceOptions = {
        trialDir: ctx.trialDir,
        trialConfig,
        providers: ctx.providers,
        sandboxed,
        readOnlyRepo: task.readOnlyRepo,
        tsCompilerDirs: ctx.tsCompilerDirs,
        commitGuardCacheDir: task.commitGuard
          ? ctx.caches.commitGuardCacheDir
          : null,
        keepWorkspaces,
        validateWorkspaceRoot: ctx.workspaceRoot,
        caches: ctx.caches,
        refreshModelsCache: false,
        signal,
      };

      if (dryRun) {
        yield* prepareIsolatedWorkspace(workspaceOptions);

        return emptyRun();
      }

      let workspacePrepared = false;

      const serverOutcome = yield* Effect.result(
        withIsolatedOpenCodeServer({
          ...workspaceOptions,
          startupTimeoutMs,
          startServer: async (startOptions) => {
            workspacePrepared = true;

            return await startOpenCodeServer(startOptions);
          },
        })
      );

      if (Result.isFailure(serverOutcome)) {
        if (!workspacePrepared) {
          return yield* Effect.fail(serverOutcome.failure);
        }

        return startupFailure(serverOutcome.failure, signal);
      }

      if (signal.aborted) {
        return emptyRun();
      }

      const server = serverOutcome.success;

      const agentPrompt = sandboxed
        ? fixture.prompt.replaceAll(ctx.repoDir, SANDBOX_REPO_DIR)
        : fixture.prompt;

      return yield* tryPromise(
        async (abortSignal) =>
          await runSession({
            client: server.client,
            exitPromise: server.exitPromise,
            repoDir: ctx.agentRepoDir,
            trialId: ctx.trialId,
            activeProviderIds: ctx.activeProviderIds,
            activeRole:
              task.role === "code-reviewer" ? "code-reviewer" : "coder",
            modelSpec: model,
            prompt: agentPrompt,
            wallTimeoutMs: Math.round(
              task.timeoutSeconds * timeoutScale * 1000
            ),
            signal: AbortSignal.any([signal, abortSignal]),
          })
      );
    })
  );

export const validateTrialCatalog = async (
  job: TrialJob,
  options: RunConfig,
  specs: readonly string[]
): Promise<void> => {
  const { sandboxed, dryRun, signal } = options;
  const caches = discoverOpenCodeCaches();
  const paths = createTrialPaths(job, options);

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* runCatalogScope() {
        yield* acquireTrialDirectory(
          options.runId,
          paths.runDir,
          paths.trialDir,
          false
        );

        const providers = yield* trySync(() =>
          loadProvidersForTrial(
            paths.activeProviderIds,
            dryRun,
            options.providersFile
          )
        );

        const { config: trialConfig } = buildConfigForJob(
          job,
          paths.resolvedAgentsFile,
          undefined,
          true
        );

        yield* Effect.scoped(
          Effect.gen(function* queryCatalog() {
            const server = yield* withIsolatedOpenCodeServer({
              trialDir: paths.trialDir,
              trialConfig,
              providers,
              sandboxed,
              readOnlyRepo: true,
              validateWorkspaceRoot: paths.workspaceRoot,
              caches,
              refreshModelsCache: false,
              startupTimeoutMs,
              signal,
            });

            if (!signal.aborted) {
              yield* tryPromise(async (abortSignal) => {
                await waitForLocationReady(
                  server.client,
                  paths.agentRepoDir,
                  paths.activeProviderIds,
                  AbortSignal.any([signal, abortSignal])
                );
              });

              const warnings = yield* tryPromise(
                async () =>
                  await validateModels(specs, {
                    client: server.client,
                    directory: paths.agentRepoDir,
                  })
              );

              for (const warning of warnings) {
                console.warn(warning);
              }
            }
          })
        ).pipe(
          Effect.catch((error) => {
            if (signal.aborted) {
              return Effect.void;
            }

            if (isRetryableApiFailure(errorDiagnostic(error))) {
              console.warn(
                "Could not query the isolated OpenCode catalog. Model and variant availability is unverified."
              );

              return Effect.void;
            }

            return Effect.fail(error);
          })
        );
      })
    )
  );
};

export const runTrial = async (
  job: TrialJob,
  options: RunConfig
): Promise<TrialResult> => {
  const { task } = job;
  const { dryRun, signal, keepWorkspaces } = options;
  const caches = discoverOpenCodeCaches();

  if (!dryRun) {
    assertTaskToolPrerequisites({
      needsRuff: task.needsRuff,
      needsCommitGuard: task.commitGuard,
      commitGuardCacheDir: caches.commitGuardCacheDir,
    });
  }

  const startedAt = performance.now();
  const paths = createTrialPaths(job, options);

  const state: AttemptState = {
    profile:
      job.agentProfile ??
      (paths.resolvedAgentsFile === undefined
        ? "neutral"
        : `file:${nodePath.basename(paths.resolvedAgentsFile)}`),
    systemBytes: 0,
    repoDocsBytes: 0,
    setup: undefined,
    run: emptyRun(),
    spentRetryUsd: 0,
    outerRetries: 0,
  };

  const identity: TrialIdentity = {
    job,
    options,
    startedAt,
    repoDir: paths.repoDir,
  };

  return await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* runTrialScope() {
        yield* acquireTrialDirectory(
          options.runId,
          paths.runDir,
          paths.trialDir,
          keepWorkspaces
        );

        const abortDeferred = yield* makeAbortDeferred(signal);
        let isolateFailure = false;

        return yield* Effect.gen(function* executeTrialBody() {
          const providers = yield* trySync(() =>
            loadProvidersForTrial(
              paths.activeProviderIds,
              dryRun,
              options.providersFile
            )
          );

          const trialCtx: TrialContext = {
            ...paths,
            ...identity,
            tsCompilerDirs: task.needsTsCompiler
              ? discoverTsCompilerDirs(HARNESS_ROOT)
              : [],
            caches,
            providers,
          };

          let attempt = yield* tryPromise(
            async () => await prepareAttemptFixture(trialCtx, state)
          );

          const retryBaseMs = Math.max(0, options.retryBaseMs ?? 1000);

          const retrySchedule = Schedule.exponential(
            Duration.millis(retryBaseMs)
          ).pipe(
            Schedule.jittered,
            Schedule.while(
              ({ attempt: attemptNumber, input }) =>
                attemptNumber <= options.apiRetries &&
                !signal.aborted &&
                input instanceof RetryableTrialAttemptError
            ),
            Schedule.modifyDelay(({ duration, input }) => {
              const retryAfterMs =
                input instanceof RetryableTrialAttemptError
                  ? (input.retryAfterMs ?? 0)
                  : 0;

              const clampedMs = Math.min(
                30_000,
                Math.max(Duration.toMillis(duration), retryAfterMs)
              );

              if (clampedMs <= 0) {
                return Effect.succeed(Duration.zero);
              }

              return Effect.raceFirst(
                Effect.sleep(Duration.millis(clampedMs)),
                Deferred.await(abortDeferred)
              ).pipe(Effect.as(Duration.zero));
            }),
            Schedule.tap(({ input }) =>
              Effect.gen(function* prepareRetryAttempt() {
                if (!(input instanceof RetryableTrialAttemptError)) {
                  return;
                }

                const { root_cost_usd, subagent_cost_usd } = computeTelemetry(
                  state.run
                );

                state.spentRetryUsd += root_cost_usd + subagent_cost_usd;

                if (signal.aborted) {
                  return;
                }

                state.outerRetries += 1;
                state.run = emptyRun();
                state.setup = undefined;
                resetAttempt(paths.trialDir);
                attempt = yield* tryPromise(
                  async () => await prepareAttemptFixture(trialCtx, state)
                );
              })
            )
          );

          const attemptEffect = Effect.gen(function* executeTrialAttempt() {
            if (signal.aborted) {
              state.run = emptyRun(130);

              return;
            }

            state.run = yield* runSingleAttempt(
              trialCtx,
              attempt.fixture,
              attempt.trialConfig
            );

            if (
              !dryRun &&
              !signal.aborted &&
              state.run.errorDiagnostic !== null &&
              isRetryableApiFailure(state.run.errorDiagnostic)
            ) {
              yield* new RetryableTrialAttemptError({
                retryAfterMs: state.run.errorDiagnostic.retryAfterMs,
              });
            }
          });

          yield* attemptEffect.pipe(
            Effect.retry(retrySchedule),
            Effect.catch((error) =>
              error instanceof RetryableTrialAttemptError
                ? Effect.void
                : Effect.fail(error)
            )
          );

          isolateFailure = !dryRun;

          return yield* tryPromise(
            async () =>
              await buildFinalTrialResult(
                trialCtx,
                state,
                attempt.fixture,
                attempt.beforeGit
              )
          );
        }).pipe(
          Effect.catch((error) => {
            if (!signal.aborted && !isolateFailure) {
              return Effect.fail(error);
            }

            return Effect.succeed(
              buildUnexpectedTrialFailure(identity, state, error)
            );
          })
        );
      })
    )
  );
};
