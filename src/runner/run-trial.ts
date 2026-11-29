import { randomBytes } from "node:crypto";
import { cpSync, readdirSync, rmSync, unlinkSync } from "node:fs";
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
import { buildTrialEnv } from "../sandbox/env.ts";
import { compileMountPlan, containsPath } from "../sandbox/mount-plan.ts";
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
import { assertNoSymlinkBoundary, ensureDir0700 } from "../util/fs.ts";
import {
  buildFinalTrialResult,
  buildTrialIdentity,
  buildUnexpectedTrialFailure,
  formatUnexpectedError,
} from "./trial-result.ts";
import { jobProviderIds } from "./types.ts";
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

  let profile =
    options.agentsFile === undefined
      ? "neutral"
      : `file:${nodePath.basename(options.agentsFile)}`;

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

    if (options.agentsFile !== undefined) {
      configOptions = { ...configOptions, agentsFile: options.agentsFile };
    }

    const { config, agent_profile } = buildTrialConfig(configOptions);
    writeTrialConfig(trialDir, config);

    return agent_profile;
  };

  const resultIdentity = () =>
    buildTrialIdentity({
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
    });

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

          const planTrialSandbox = (plan: {
            readonly readOnlyRepo: boolean;
            readonly tsDirs: readonly TsCompilerDir[];
            readonly guardDir: string | null;
            readonly persistDb: boolean;
          }) => {
            const mountPlan = compileMountPlan({
              trialDir,
              repoDir,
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
                        repoDir,
                        activeProviderIds,
                        signal
                      );
                    });

                    const warnings = yield* tryPromise(
                      async () =>
                        await validateModels(specs, {
                          client: server.client,
                          directory: repoDir,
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

                return yield* tryPromise(
                  async () =>
                    await runSession({
                      client: server.client,
                      exitPromise: server.exitPromise,
                      repoDir,
                      trialId,
                      activeProviderIds,
                      activeRole:
                        task.role === "code-reviewer"
                          ? "code-reviewer"
                          : "coder",
                      modelSpec: model,
                      prompt: fixture.prompt,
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
              await buildFinalTrialResult({
                task,
                fixture: state.fixture,
                beforeGit: state.beforeGit,
                run,
                dryRun,
                signal,
                trialDir,
                repoDir,
                tsCompilerDirs,
                reviewerModel,
                resultIdentity,
              })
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

            return Effect.succeed(
              buildUnexpectedTrialFailure({
                identity: resultIdentity(),
                message: formatUnexpectedError(error, signal.aborted),
                interrupted: signal.aborted,
                setup,
              })
            );
          })
        );
      })
    )
  );
};
