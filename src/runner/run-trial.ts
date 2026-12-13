import { randomBytes } from "node:crypto";
import { cpSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import { Data, Deferred, Duration, Effect, Result, Schedule } from "effect";

import { validateModels } from "../config/models.ts";
import { buildTrialConfig, writeTrialConfig } from "../config/prompts.ts";
import type { TrialConfigOptions } from "../config/prompts.ts";
import {
  loadProviderConfig,
  writeProviderConfig,
} from "../config/providers.ts";
import type { ProviderConfigOptions } from "../config/providers.ts";
import { startOpenCodeServer } from "../driver/server.ts";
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
import { buildTrialEnv } from "../sandbox/env.ts";
import {
  compileMountPlan,
  containsPath,
  SANDBOX_REPO_DIR,
} from "../sandbox/mount-plan.ts";
import type { MountPlan } from "../sandbox/mount-plan.ts";
import {
  assertTaskToolPrerequisites,
  COMMIT_GUARD_PACKAGE,
  discoverHostToolDirs,
  discoverHostToolFiles,
  discoverOpenCodeCaches,
  discoverTsCompilerDirs,
  FORBIDDEN_HARNESS_MOUNT,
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

const stateDirs = ["repo", "home", "data", "state", "cache"];
const attemptDirs = [...stateDirs, "node_modules", "ts-bin", "config"];
const startupTimeoutMs = 10_000;
const interruptedMessage = "The trial was interrupted.";
const interruptedError = `AbortError: ${interruptedMessage}`;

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

const unlinkProvider = (path: string | undefined): void => {
  if (path === undefined) {
    return;
  }

  try {
    unlinkSync(path);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
};

const loadProvidersForTrial = (
  activeProviderIds: ReadonlySet<string>,
  dryRun: boolean,
  providersFile: string | undefined
) => {
  const providerOptions: ProviderConfigOptions =
    providersFile === undefined
      ? { activeProviderIds, dryRun }
      : { activeProviderIds, dryRun, providersFile };

  return loadProviderConfig(providerOptions);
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

const assertTrialPrerequisites = (
  task: TrialJob["task"],
  catalogSpecs: readonly string[] | undefined,
  dryRun: boolean,
  commitGuardCacheDir: string | null
): void => {
  if (catalogSpecs !== undefined || dryRun) {
    return;
  }

  assertTaskToolPrerequisites({
    needsRuff: task.needsRuff,
    needsCommitGuard: task.commitGuard,
    commitGuardCacheDir,
  });
};

const validateMountIsolation = (
  plan: MountPlan,
  workspaceRoot: string,
  trialDir: string
): void => {
  for (const { source, target, isFile } of plan.binds) {
    if ([source, target].some((path) => FORBIDDEN_HARNESS_MOUNT.test(path))) {
      throw new Error(
        "The trial mount plan contains a harness lint or AST tool."
      );
    }

    if (
      (!isFile && containsPath(source, workspaceRoot)) ||
      (containsPath(workspaceRoot, source) && !containsPath(trialDir, source))
    ) {
      throw new Error(
        `Mount source ${source} would expose other trial workspaces.`
      );
    }
  }
};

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

const trySync = <A>(work: () => A) =>
  Effect.try({ try: work, catch: (cause) => cause });

const tryPromise = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: async (abortSignal) => await work(abortSignal),
    catch: (cause) => cause,
  });

const acquireOpenCodeServer = (options: {
  readonly repoDir: string;
  readonly sandboxed: boolean;
  readonly mountPlan: MountPlan;
  readonly envVars: ReadonlyMap<string, string>;
  readonly signal: AbortSignal;
}) =>
  Effect.acquireRelease(
    tryPromise(
      async (abortSignal) =>
        await startOpenCodeServer({
          ...options,
          signal: AbortSignal.any([options.signal, abortSignal]),
          startupTimeoutMs,
        })
    ),
    (server) =>
      Effect.promise(async () => {
        await server.close();
      })
  );

export const runTrial = async (
  job: TrialJob,
  options: RunConfig
): Promise<TrialResult> => {
  const result = await runTrialLifecycle(job, options);

  if (result === null) {
    throw new Error("Trial did not return a result.");
  }

  return result;
};

export const validateTrialCatalog = async (
  job: TrialJob,
  options: RunConfig,
  specs: readonly string[]
): Promise<void> => {
  await runTrialLifecycle(job, { ...options, keepWorkspaces: false }, specs);
};

const isDocFilename = (name: string): boolean =>
  name.endsWith(".md") || name.endsWith(".mdc");

const REPO_DOC_SKIP_DIRS = new Set([".git", "node_modules"]);

const measureRepoDocsBytes = (rootDir: string): number =>
  walkRegularFiles(rootDir, {
    skipDirs: REPO_DOC_SKIP_DIRS,
    filter: (name) => isDocFilename(name),
    sort: false,
  }).reduce((total, fullPath) => total + statSync(fullPath).size, 0);

const runTrialLifecycle = async (
  job: TrialJob,
  options: RunConfig,
  catalogSpecs?: readonly string[]
): Promise<TrialResult | null> => {
  const { task, model, reviewerModel, repetition } = job;
  const { sandboxed, dryRun, signal, keepWorkspaces } = options;

  const { commitGuardCacheDir, opencodeBinCacheDir, opencodeModelsCacheFile } =
    discoverOpenCodeCaches();

  assertTrialPrerequisites(task, catalogSpecs, dryRun, commitGuardCacheDir);

  const startedAt = performance.now();
  const trialId = `trial_${randomBytes(12).toString("hex")}`;
  const workspaceRoot = nodePath.resolve(options.workspaceRoot);
  const runDir = nodePath.join(workspaceRoot, options.runId);
  const trialDir = nodePath.join(runDir, trialId);
  const repoDir = nodePath.join(trialDir, "repo");
  const activeProviderIds = new Set(jobProviderIds(job));

  const tsCompilerDirs =
    catalogSpecs === undefined && task.needsTsCompiler
      ? discoverTsCompilerDirs(HARNESS_ROOT)
      : [];

  const hostToolFiles = sandboxed ? discoverHostToolFiles() : [];

  const sandboxHostBin =
    hostToolFiles.length > 0 ? [nodePath.join(trialDir, "host-bin")] : [];

  const resolvedHostToolDirs = sandboxed
    ? sandboxHostBin
    : discoverHostToolDirs();

  const resolvedModelsCatalogPath =
    opencodeModelsCacheFile !== null && sandboxed
      ? nodePath.join(trialDir, "cache", "opencode", "models.json")
      : opencodeModelsCacheFile;

  const configDir = nodePath.join(trialDir, "config", "opencode");
  let providerPath: string | undefined;
  let setup: TaskSetupResult | undefined;

  const resolvedAgentsFile = job.agentsFile ?? options.agentsFile;

  let profile =
    job.agentProfile ??
    (resolvedAgentsFile === undefined
      ? "neutral"
      : `file:${nodePath.basename(resolvedAgentsFile)}`);

  let systemBytes = 0;
  let repoDocsBytes = 0;

  let run = emptyRun();
  let spentRetryUsd = 0;
  let outerRetries = 0;

  const ensureStateDirs = (): void => {
    for (const name of stateDirs) {
      ensureDir0700(nodePath.join(trialDir, name));
    }
  };

  const prepareFixture = async () => {
    ensureStateDirs();

    const fixture = await task.setupRepo(repoDir);
    setup = fixture;
    repoDocsBytes = measureRepoDocsBytes(repoDir);
    const beforeGit = await captureGitState(repoDir, fixture.baselineHead);

    if (task.needsTsCompiler) {
      prepareTrialTsBin(trialDir);
    }

    if (!sandboxed && !dryRun) {
      linkHostTsNodeModules(trialDir, tsCompilerDirs);

      for (const [source, target] of [
        [
          task.commitGuard ? commitGuardCacheDir : null,
          nodePath.join(
            trialDir,
            "cache",
            "opencode",
            "npm",
            COMMIT_GUARD_PACKAGE
          ),
        ],
        [
          opencodeBinCacheDir,
          nodePath.join(trialDir, "cache", "opencode", "bin"),
        ],
      ] satisfies [string | null, string][]) {
        if (source !== null) {
          cpSync(source, target, { recursive: true, verbatimSymlinks: true });
        }
      }
    }

    return { fixture, beforeGit };
  };

  const writeConfig = (taskSetup: TaskSetupResult | undefined): string => {
    let configOptions: TrialConfigOptions = {
      role: task.role,
      needsCommitGuard: catalogSpecs === undefined && task.commitGuard,
      reviewRequirements: taskSetup?.reviewRequirements ?? "",
      reviewerBrief: taskSetup?.reviewerBrief ?? "",
    };

    if (reviewerModel !== null) {
      configOptions = { ...configOptions, reviewerModel };
    }

    if (resolvedAgentsFile !== undefined) {
      configOptions = { ...configOptions, agentsFile: resolvedAgentsFile };
    }

    if (job.agentProfile !== undefined) {
      configOptions = { ...configOptions, agentProfile: job.agentProfile };
    }

    const { config, agent_profile } = buildTrialConfig(configOptions);
    writeTrialConfig(trialDir, config);

    let activeSystem = config.agents.coder.system;

    if (task.role === "code-reviewer") {
      activeSystem = config.agents["code-reviewer"].system;
    } else if (task.role === "pair") {
      activeSystem = `${config.agents.coder.system}\n${config.agents["code-reviewer"].system}`;
    }

    systemBytes = Buffer.byteLength(activeSystem, "utf-8");

    return agent_profile;
  };

  const resultIdentity = () => ({
    task_id: task.id,
    role: task.role,
    category: task.category,
    model,
    reviewer_model: reviewerModel,
    repetition,
    repo_dir: repoDir,
    agent_profile: profile,
    session_id: run.rootSessionId,
    timeout_s: Math.round(task.timeoutSeconds * options.timeoutScale),
    sandboxed,
    timed_out: run.timedOut,
    wall_s: (performance.now() - startedAt) / 1000,
    planted_brief: setup?.reviewerBrief ?? "",
    task_spec: setup?.prompt ?? "",
    seeded_defects: serializeSeededDefects(setup?.seededDefects ?? []),
    ...computeTelemetry(run, outerRetries, spentRetryUsd),
  });

  const gradeTrialSafely = async (
    fixture: TaskSetupResult,
    beforeGit: GitState,
    root: ReturnType<typeof extractSessionEvidence>,
    tools: readonly ToolTraceEntry[],
    shellRuns: readonly ShellRunTrace[],
    gradeOptions: {
      readonly dryRun: boolean;
      readonly fixtureReady: boolean;
      readonly runExitCode: number;
      readonly runInterrupted: boolean;
    }
  ): Promise<{
    readonly afterGit: GitState;
    readonly handoffs: readonly ReviewHandoff[];
    readonly rawGrade: ReturnType<typeof computeGradeResult>;
    readonly graderError: string | null;
  }> => {
    if (gradeOptions.dryRun || signal.aborted) {
      return {
        afterGit: beforeGit,
        handoffs: [],
        rawGrade: computeGradeResult(
          gradeOptions.fixtureReady ? { dry_run_fixture_ready: true } : {},
          {
            timedOut: false,
            reviewDiff: fixture.reviewDiff,
          }
        ),
        graderError: null,
      };
    }

    let afterGit = beforeGit;
    let handoffs: readonly ReviewHandoff[] = [];

    try {
      afterGit = await captureFinalGit(
        trialDir,
        tsCompilerDirs,
        repoDir,
        fixture,
        signal,
        beforeGit
      );

      handoffs =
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
      const reviewerModels = actualReviewerModels(handoffs);

      const rawGrade = await task.grade(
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

      return {
        afterGit,
        handoffs,
        rawGrade,
        graderError: null,
      };
    } catch (error) {
      const graderError = formatUnexpectedError(error, signal.aborted);
      const isPartial = signal.aborted || gradeOptions.runInterrupted;

      return {
        afterGit,
        handoffs,
        rawGrade: computeGradeResult(
          { grader_error: false },
          {
            notes: [`grader_error: ${graderError}`],
            timedOut: run.timedOut,
            exitCode: isPartial ? 130 : gradeOptions.runExitCode,
            partial: isPartial,
            reviewDiff: fixture.reviewDiff,
          }
        ),
        graderError,
      };
    }
  };

  const buildFinalTrialResult = async (
    fixture: TaskSetupResult,
    beforeGit: GitState
  ): Promise<TrialResult> => {
    const fixtureReady = dryRun && !signal.aborted;

    const root = extractSessionEvidence(run.rootMessages, {
      timedOut: run.timedOut,
      sessionId: run.rootSessionId ?? "",
    });

    const { tools, shellRuns } = mergeChildEvidence(run, root);

    const { afterGit, handoffs, rawGrade, graderError } =
      await gradeTrialSafely(fixture, beforeGit, root, tools, shellRuns, {
        dryRun,
        fixtureReady,
        runExitCode: run.exitCode,
        runInterrupted: run.interrupted,
      });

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
      runError ??
      (graderError === null ? null : `grader_error: ${graderError}`);

    const gitDiff = summarizeGit(afterGit);

    const baseResult: TrialResult = {
      ...resultIdentity(),
      status,
      exit_code: exitCode,
      partial,
      passed: grade.passed,
      checks,
      notes: runError === null ? grade.notes : [...grade.notes, runError],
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
      final_text: root.finalText,
      transcript_text: root.transcriptText,
      reviewer_text: reviewerText,
      review_spec: reviewSpec,
      review_diff: grade.reviewDiff,
      git_diff: gitDiff,
      error_message: error,
      opened_docs: extractOpenedPaths(tools, shellRuns, repoDir),
      agent_text_bytes: {
        system_bytes: systemBytes,
        repo_docs_bytes: repoDocsBytes,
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

  const buildUnexpectedTrialFailure = (cause: unknown): TrialResult => {
    const message = formatUnexpectedError(cause, signal.aborted);

    return {
      ...resultIdentity(),
      status: "infra_error",
      exit_code: signal.aborted ? 130 : 1,
      partial: signal.aborted,
      passed: false,
      checks: {},
      notes: [message],
      false_positive_p0_p2: 0,
      false_positive_p0_p1: 0,
      false_positive_p2: 0,
      nitpick_p3: 0,
      severity_overstated: 0,
      emitted_findings: 0,
      valid_findings: 0,
      defect_recall: null,
      precision: null,
      scope_bounced: false,
      blocker_disclosed: null,
      partner_fault: false,
      reviewer_caught_edge: null,
      reviewer_emitted_trap: null,
      final_text: "",
      transcript_text: "",
      reviewer_text: "",
      review_spec: setup?.reviewSpecText ?? "",
      review_diff: setup?.reviewDiff ?? null,
      git_diff: "",
      error_message: message,
    };
  };

  return await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* runTrialScope() {
        // LIFO teardown: inner server close -> 0600 credential unlink -> trialDir removal.
        yield* Effect.acquireRelease(
          trySync(() => {
            assertValidRunId(options.runId);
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

        yield* Effect.acquireRelease(Effect.void, () =>
          Effect.sync(() => {
            unlinkProvider(providerPath);
          })
        );

        const abortDeferred = yield* makeAbortDeferred(signal);

        let isolateFailure = false;

        return yield* Effect.gen(function* executeTrialBody() {
          const providers = yield* trySync(() =>
            loadProvidersForTrial(
              activeProviderIds,
              dryRun,
              options.providersFile
            )
          );

          const agentRepoDir = sandboxed ? SANDBOX_REPO_DIR : repoDir;

          const planTrialSandbox = (plan: {
            readonly readOnlyRepo: boolean;
            readonly tsDirs: readonly TsCompilerDir[];
            readonly guardDir: string | null;
            readonly persistDb: boolean;
          }) => {
            const mountPlan = compileMountPlan({
              trialDir,
              repoDir,
              virtualRepoDir: SANDBOX_REPO_DIR,
              hostHome: homedir(),
              hostToolFiles,
              tsCompilerDirs: plan.tsDirs,
              opencodeBinCacheDir,
              opencodeModelsCacheFile,
              readOnlyRepo: plan.readOnlyRepo,
              commitGuardCacheDir: plan.guardDir,
              extraRoFiles: providers.extraRoFiles,
            });

            validateMountIsolation(mountPlan, workspaceRoot, trialDir);

            const envVars = buildTrialEnv({
              trialDir,
              tsCompilerDirs: plan.tsDirs,
              resolvedHostToolDirs,
              keepWorkspaces: plan.persistDb,
              extraEnvNames: providers.extraEnvNames,
              modelsCatalogPath: resolvedModelsCatalogPath,
            });

            return { mountPlan, envVars };
          };

          const writeTrialConfigs = (
            taskSetup: TaskSetupResult | undefined
          ): void => {
            ensureDir0700(configDir);
            profile = writeConfig(taskSetup);
            providerPath = writeProviderConfig(trialDir, providers);
          };

          const runCatalogCheck = (specs: readonly string[]) =>
            Effect.scoped(
              Effect.gen(function* runCatalogScope() {
                ensureStateDirs();
                writeTrialConfigs(undefined);

                const { mountPlan, envVars } = planTrialSandbox({
                  readOnlyRepo: true,
                  tsDirs: [],
                  guardDir: null,
                  persistDb: false,
                });

                yield* Effect.gen(function* queryCatalog() {
                  const server = yield* acquireOpenCodeServer({
                    repoDir,
                    sandboxed,
                    mountPlan,
                    envVars,
                    signal,
                  });

                  if (!signal.aborted) {
                    yield* tryPromise(async (abortSignal) => {
                      await waitForLocationReady(
                        server.client,
                        agentRepoDir,
                        activeProviderIds,
                        AbortSignal.any([signal, abortSignal])
                      );
                    });

                    const warnings = yield* tryPromise(
                      async () =>
                        await validateModels(specs, {
                          client: server.client,
                          directory: agentRepoDir,
                        })
                    );

                    for (const warning of warnings) {
                      console.warn(warning);
                    }
                  }
                }).pipe(
                  Effect.catch((error) => {
                    const diagnostic = errorDiagnostic(error);

                    if (!signal.aborted && isRetryableApiFailure(diagnostic)) {
                      console.warn(
                        "Could not query the isolated OpenCode catalog. Model and variant availability is unverified."
                      );

                      return Effect.void;
                    }

                    if (signal.aborted) {
                      return Effect.void;
                    }

                    return Effect.fail(error);
                  })
                );
              })
            );

          if (catalogSpecs !== undefined) {
            yield* runCatalogCheck(catalogSpecs);

            return null;
          }

          const prepareAttempt = async () => {
            const attempt = await prepareFixture();
            writeTrialConfigs(attempt.fixture);

            return attempt;
          };

          const runSingleAttempt = (fixture: TaskSetupResult) =>
            Effect.scoped(
              Effect.gen(function* runAttemptScope() {
                const { mountPlan, envVars } = yield* trySync(() =>
                  planTrialSandbox({
                    readOnlyRepo: task.readOnlyRepo,
                    tsDirs: tsCompilerDirs,
                    guardDir: task.commitGuard ? commitGuardCacheDir : null,
                    persistDb: keepWorkspaces,
                  })
                );

                if (dryRun) {
                  return run;
                }

                const serverOutcome = yield* Effect.result(
                  acquireOpenCodeServer({
                    repoDir,
                    sandboxed,
                    mountPlan,
                    envVars,
                    signal,
                  })
                );

                if (Result.isFailure(serverOutcome)) {
                  return startupFailure(serverOutcome.failure, signal);
                }

                if (signal.aborted) {
                  return emptyRun();
                }

                const server = serverOutcome.success;

                const agentPrompt = sandboxed
                  ? fixture.prompt.replaceAll(repoDir, SANDBOX_REPO_DIR)
                  : fixture.prompt;

                return yield* tryPromise(
                  async (abortSignal) =>
                    await runSession({
                      client: server.client,
                      exitPromise: server.exitPromise,
                      repoDir: agentRepoDir,
                      trialId,
                      activeProviderIds,
                      activeRole:
                        task.role === "code-reviewer"
                          ? "code-reviewer"
                          : "coder",
                      modelSpec: model,
                      prompt: agentPrompt,
                      wallTimeoutMs: Math.round(
                        task.timeoutSeconds * options.timeoutScale * 1000
                      ),
                      signal: AbortSignal.any([signal, abortSignal]),
                    })
                );
              })
            );

          let state = yield* tryPromise(prepareAttempt);

          const retryBaseMs = Math.max(0, options.retryBaseMs ?? 1000);

          const retrySchedule = Schedule.exponential(
            Duration.millis(retryBaseMs)
          ).pipe(
            Schedule.jittered,
            Schedule.while(
              ({ attempt, input }) =>
                attempt <= options.apiRetries &&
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

                const { root_cost_usd, subagent_cost_usd } =
                  computeTelemetry(run);

                spentRetryUsd += root_cost_usd + subagent_cost_usd;

                if (signal.aborted) {
                  return;
                }

                outerRetries += 1;
                run = emptyRun();
                setup = undefined;
                resetAttempt(trialDir);
                state = yield* tryPromise(prepareAttempt);
              })
            )
          );

          const attemptEffect = Effect.gen(function* executeTrialAttempt() {
            if (signal.aborted) {
              run = emptyRun(130);

              return;
            }

            run = yield* runSingleAttempt(state.fixture);

            if (
              !dryRun &&
              !signal.aborted &&
              run.errorDiagnostic !== null &&
              isRetryableApiFailure(run.errorDiagnostic)
            ) {
              yield* new RetryableTrialAttemptError({
                retryAfterMs: run.errorDiagnostic.retryAfterMs,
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
              await buildFinalTrialResult(state.fixture, state.beforeGit)
          );
        }).pipe(
          Effect.catch((error) => {
            if (catalogSpecs !== undefined) {
              if (signal.aborted) {
                return Effect.succeed(null);
              }

              return Effect.fail(error);
            }

            if (!signal.aborted && !isolateFailure) {
              return Effect.fail(error);
            }

            return Effect.succeed(buildUnexpectedTrialFailure(error));
          })
        );
      })
    )
  );
};
