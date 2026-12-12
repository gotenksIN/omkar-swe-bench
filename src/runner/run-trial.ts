import { randomBytes } from "node:crypto";
import { cpSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import {
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  Result,
  Schedule,
} from "effect";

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
import { captureGitState } from "../graders/git.ts";
import {
  extractOpenedPaths,
  extractSessionEvidence,
} from "../graders/trace.ts";
import { computeGradeResult } from "../graders/types.ts";
import type { Evidence, GitState } from "../graders/types.ts";
import { buildTrialEnv } from "../sandbox/env.ts";
import {
  compileMountPlan,
  containsPath,
  SANDBOX_REPO_DIR,
} from "../sandbox/mount-plan.ts";
import type { MountPlan } from "../sandbox/mount-plan.ts";
import {
  COMMIT_GUARD_PACKAGE,
  discoverHostToolDirs,
  discoverHostToolFiles,
  discoverOpenCodeCaches,
  discoverTsCompilerDirs,
  FORBIDDEN_HARNESS_MOUNT,
  linkHostTsNodeModules,
  prepareTrialTsBin,
  requireGlobalRuff,
} from "../sandbox/tools.ts";
import type { TsCompilerDir } from "../sandbox/tools.ts";
import type { TaskSetupResult } from "../tasks/base.ts";
import {
  actualReviewerModels,
  reviewHandoffs,
} from "../tasks/pair/handoffs.ts";
import { assertNoSymlinkBoundary, ensureDir0700 } from "../util/fs.ts";
import { jobProviderIds, serializeSeededDefects } from "./types.ts";
import type { RunConfig, TrialJob, TrialResult } from "./types.ts";

class RetryableTrialAttemptError extends Data.TaggedError(
  "RetryableTrialAttemptError"
)<{
  readonly retryAfterMs: number | null;
}> {}

const stateDirs = ["repo", "home", "data", "state", "cache"];
const attemptDirs = [...stateDirs, "node_modules", "ts-bin", "config"];
const harnessRoot = nodePath.resolve(import.meta.dir, "../..");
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

const retryDelayMs = (
  attempt: number,
  retryAfterMs: number | null,
  retryBaseMs = 1000
): number => {
  const jitteredMs =
    retryBaseMs <= 0
      ? 0
      : 2 ** (attempt - 1) * retryBaseMs +
        Math.floor(Math.random() * Math.min(500, retryBaseMs));

  return Math.min(30_000, Math.max(jitteredMs, retryAfterMs ?? 0));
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

  if (task.needsRuff) {
    requireGlobalRuff();
  }

  if (task.commitGuard && commitGuardCacheDir === null) {
    throw new Error(
      `Cache ${COMMIT_GUARD_PACKAGE} in OpenCode before running commit-guard tasks.`
    );
  }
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

const tryPromise = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({
    try: async () => await work(),
    catch: (cause) => cause,
  });

const registerAbortDeferred = (
  signal: AbortSignal,
  abortDeferred: Deferred.Deferred<boolean>
) => {
  const onAbort = (): void => {
    Deferred.doneUnsafe(abortDeferred, Exit.succeed(true));
  };

  return Effect.acquireRelease(
    Effect.sync(() => {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }),
    () =>
      Effect.sync(() => {
        signal.removeEventListener("abort", onAbort);
      })
  );
};

const acquireOpenCodeServer = (options: {
  readonly repoDir: string;
  readonly sandboxed: boolean;
  readonly mountPlan: MountPlan;
  readonly envVars: ReadonlyMap<string, string>;
  readonly signal: AbortSignal;
}) =>
  Effect.acquireRelease(
    tryPromise(
      async () => await startOpenCodeServer({ ...options, startupTimeoutMs })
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

const measureRepoDocsBytes = (rootDir: string): number => {
  let total = 0;
  const stack = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop();

    if (dir === undefined) {
      continue;
    }

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }

      const fullPath = nodePath.join(dir, entry.name);

      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && isDocFilename(entry.name)) {
        total += statSync(fullPath).size;
      }
    }
  }

  return total;
};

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
      ? discoverTsCompilerDirs(harnessRoot)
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
    sandboxed,
    timed_out: run.timedOut,
    wall_s: (performance.now() - startedAt) / 1000,
    planted_brief: setup?.reviewerBrief ?? "",
    task_spec: setup?.prompt ?? "",
    seeded_defects: serializeSeededDefects(setup?.seededDefects ?? []),
    ...computeTelemetry(run, outerRetries, spentRetryUsd),
  });

  const gradeTrialSafely = async (
    evidence: Evidence,
    fixture: TaskSetupResult,
    gradeOptions: {
      readonly dryRun: boolean;
      readonly fixtureReady: boolean;
      readonly runExitCode: number;
      readonly runInterrupted: boolean;
    }
  ): Promise<{
    readonly rawGrade: ReturnType<typeof computeGradeResult>;
    readonly graderError: string | null;
  }> => {
    if (gradeOptions.dryRun || signal.aborted) {
      return {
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

    try {
      return {
        rawGrade: await task.grade(evidence, fixture),
        graderError: null,
      };
    } catch (error) {
      const graderError = formatUnexpectedError(error, signal.aborted);
      const isPartial = signal.aborted || gradeOptions.runInterrupted;

      return {
        rawGrade: computeGradeResult(
          { grader_error: false },
          {
            notes: [`grader_error: ${graderError}`],
            timedOut: evidence.timedOut,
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

    const { rawGrade, graderError } = await gradeTrialSafely(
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
      fixture,
      {
        dryRun,
        fixtureReady,
        runExitCode: run.exitCode,
        runInterrupted: run.interrupted,
      }
    );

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

    const runError = formatRunError(partial, run.errorDiagnostic);

    const error =
      runError ??
      (graderError === null ? null : `grader_error: ${graderError}`);

    const openedDocs = extractOpenedPaths(tools, shellRuns, repoDir);

    const finalResult: TrialResult = {
      ...resultIdentity(),
      exit_code: exitCode,
      partial,
      passed: grade.passed,
      score: grade.score,
      checks,
      notes: runError === null ? grade.notes : [...grade.notes, runError],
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
      opened_docs: openedDocs,
      agent_text_bytes: {
        system_bytes: systemBytes,
        repo_docs_bytes: repoDocsBytes,
      },
    };

    if (fixture.repositoryContext !== undefined) {
      return {
        ...finalResult,
        repository_context: fixture.repositoryContext,
      };
    }

    return finalResult;
  };

  const buildUnexpectedTrialFailure = (cause: unknown): TrialResult => {
    const message = formatUnexpectedError(cause, signal.aborted);

    return {
      ...resultIdentity(),
      exit_code: signal.aborted ? 130 : 1,
      partial: signal.aborted,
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

        const abortDeferred = yield* Deferred.make<boolean>();
        yield* registerAbortDeferred(signal, abortDeferred);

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
                    yield* tryPromise(async () => {
                      await waitForLocationReady(
                        server.client,
                        agentRepoDir,
                        activeProviderIds,
                        signal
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
                  async () =>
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
                      signal,
                    })
                );
              })
            );

          let state = yield* tryPromise(prepareAttempt);

          const retrySchedule = Schedule.recurs(options.apiRetries).pipe(
            Schedule.while(
              ({ input }) =>
                !signal.aborted && input instanceof RetryableTrialAttemptError
            ),
            Schedule.tap(({ attempt, input }) =>
              Effect.gen(function* prepareRetryAttempt() {
                if (!(input instanceof RetryableTrialAttemptError)) {
                  return;
                }

                const { root_cost_usd, subagent_cost_usd } =
                  computeTelemetry(run);

                spentRetryUsd += root_cost_usd + subagent_cost_usd;
                outerRetries += 1;
                run = emptyRun();
                setup = undefined;
                resetAttempt(trialDir);
                state = yield* tryPromise(prepareAttempt);

                const delayMs = retryDelayMs(
                  attempt,
                  input.retryAfterMs,
                  options.retryBaseMs
                );

                if (delayMs > 0) {
                  yield* Effect.raceFirst(
                    Effect.sleep(Duration.millis(delayMs)),
                    Deferred.await(abortDeferred)
                  );
                }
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
