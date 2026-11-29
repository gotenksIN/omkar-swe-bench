import { randomBytes } from "node:crypto";
import { cpSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { validateModels } from "../config/models.ts";
import { buildTrialConfig, writeTrialConfig } from "../config/prompts.ts";
import type { TrialConfigOptions } from "../config/prompts.ts";
import {
  loadProviderConfig,
  writeProviderConfig,
} from "../config/providers.ts";
import type { ProviderConfigOptions } from "../config/providers.ts";
import { startOpenCodeServer } from "../driver/server.ts";
import type { ServerHandle } from "../driver/server.ts";
import {
  errorDiagnostic,
  isRetryableApiFailure,
  runSession,
  waitForLocationReady,
} from "../driver/session-runner.ts";
import type { SessionRunResult } from "../driver/session-runner.ts";
import { computeTelemetry } from "../driver/telemetry.ts";
import { captureGitState } from "../graders/git.ts";
import type { GitState } from "../graders/types.ts";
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
): SessionRunResult => {
  if (signal.aborted) {
    return emptyRun(130);
  }

  return { ...emptyRun(1), errorDiagnostic: errorDiagnostic(cause) };
};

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

const backoff = async (
  attempt: number,
  retryAfterMs: number | null,
  signal: AbortSignal,
  retryBaseMs = 1000
): Promise<void> => {
  const jitteredMs =
    retryBaseMs <= 0
      ? 0
      : 2 ** (attempt - 1) * retryBaseMs +
        Math.floor(Math.random() * Math.min(500, retryBaseMs));

  try {
    await delay(
      Math.min(30_000, Math.max(jitteredMs, retryAfterMs ?? 0)),
      undefined,
      { signal }
    );
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }
  }
};

const resolveHostToolDirs = (
  sandboxed: boolean,
  hostToolFilesCount: number,
  trialDir: string
): string[] => {
  if (!sandboxed) {
    return discoverHostToolDirs();
  }

  return hostToolFilesCount > 0 ? [nodePath.join(trialDir, "host-bin")] : [];
};

const resolveModelsCatalogPath = (
  sandboxed: boolean,
  opencodeModelsCacheFile: string | null,
  trialDir: string
): string | null => {
  if (opencodeModelsCacheFile === null) {
    return null;
  }

  return sandboxed
    ? nodePath.join(trialDir, "cache", "opencode", "models.json")
    : opencodeModelsCacheFile;
};

const loadProvidersForTrial = (
  activeProviderIds: ReadonlySet<string>,
  dryRun: boolean,
  providersFile: string | undefined
) => {
  let providerOptions: ProviderConfigOptions = { activeProviderIds, dryRun };

  if (providersFile !== undefined) {
    providerOptions = { ...providerOptions, providersFile };
  }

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

  const resolvedHostToolDirs = resolveHostToolDirs(
    sandboxed,
    hostToolFiles.length,
    trialDir
  );

  const resolvedModelsCatalogPath = resolveModelsCatalogPath(
    sandboxed,
    opencodeModelsCacheFile,
    trialDir
  );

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

  assertValidRunId(options.runId);

  ensureDir0700(runDir);
  assertNoSymlinkBoundary(runDir);
  ensureDir0700(trialDir);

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

  let isolateFailure = false;

  try {
    const providers = loadProvidersForTrial(
      activeProviderIds,
      dryRun,
      options.providersFile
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

    const launchTrialServer = async (
      mountPlan: MountPlan,
      envVars: ReadonlyMap<string, string>
    ): Promise<ServerHandle> =>
      await startOpenCodeServer({
        repoDir,
        sandboxed,
        mountPlan,
        envVars,
        startupTimeoutMs,
        signal,
      });

    const runCatalogCheck = async (specs: readonly string[]): Promise<void> => {
      ensureStateDirs();
      writeTrialConfigs(undefined);

      const { mountPlan, envVars } = planTrialSandbox({
        readOnlyRepo: true,
        tsDirs: [],
        guardDir: null,
        persistDb: false,
      });

      let server: ServerHandle | undefined;

      try {
        try {
          server = await launchTrialServer(mountPlan, envVars);

          if (!signal.aborted) {
            await waitForLocationReady(
              server.client,
              repoDir,
              activeProviderIds,
              signal
            );

            const warnings = await validateModels(specs, {
              client: server.client,
              directory: repoDir,
            });

            for (const warning of warnings) {
              console.warn(warning);
            }
          }
        } catch (error_) {
          const diagnostic = errorDiagnostic(error_);

          if (!signal.aborted && isRetryableApiFailure(diagnostic)) {
            console.warn(
              "Could not query the isolated OpenCode catalog. Model and variant availability is unverified."
            );
          } else if (!signal.aborted) {
            throw error_;
          }
        }
      } finally {
        await server?.close();
      }
    };

    if (catalogSpecs !== undefined) {
      await runCatalogCheck(catalogSpecs);

      return null;
    }

    const prepareAttempt = async () => {
      const attempt = await prepareFixture();
      writeTrialConfigs(attempt.fixture);

      return attempt;
    };

    const runSingleAttempt = async (
      fixture: TaskSetupResult
    ): Promise<SessionRunResult> => {
      const { mountPlan, envVars } = planTrialSandbox({
        readOnlyRepo: task.readOnlyRepo,
        tsDirs: tsCompilerDirs,
        guardDir: task.commitGuard ? commitGuardCacheDir : null,
        persistDb: keepWorkspaces,
      });

      if (dryRun) {
        return run;
      }

      let server: ServerHandle | undefined;
      let attemptRun = emptyRun();

      try {
        try {
          server = await launchTrialServer(mountPlan, envVars);
        } catch (error_) {
          attemptRun = startupFailure(error_, signal);
        }

        if (
          server !== undefined &&
          attemptRun.errorDiagnostic === null &&
          !signal.aborted
        ) {
          attemptRun = await runSession({
            client: server.client,
            exitPromise: server.exitPromise,
            repoDir,
            trialId,
            activeProviderIds,
            activeRole:
              task.role === "code-reviewer" ? "code-reviewer" : "coder",
            modelSpec: model,
            prompt: fixture.prompt,
            wallTimeoutMs: Math.round(
              task.timeoutSeconds * options.timeoutScale * 1000
            ),
            signal,
          });
        }
      } finally {
        await server?.close();
      }

      return attemptRun;
    };

    const executeWithRetries = async (
      attempt: number,
      current: { fixture: TaskSetupResult; beforeGit: GitState }
    ): Promise<{ fixture: TaskSetupResult; beforeGit: GitState }> => {
      let state = current;

      if (attempt > 0) {
        const { root_cost_usd, subagent_cost_usd } = computeTelemetry(run);
        const retryAfterMs = run.errorDiagnostic?.retryAfterMs ?? null;
        spentRetryUsd += root_cost_usd + subagent_cost_usd;
        outerRetries += 1;
        run = emptyRun();
        setup = undefined;
        resetAttempt(trialDir);
        state = await prepareAttempt();
        await backoff(attempt, retryAfterMs, signal, options.retryBaseMs);
      }

      if (signal.aborted) {
        run = emptyRun(130);

        return state;
      }

      run = await runSingleAttempt(state.fixture);

      if (
        dryRun ||
        signal.aborted ||
        attempt >= options.apiRetries ||
        run.errorDiagnostic === null ||
        !isRetryableApiFailure(run.errorDiagnostic)
      ) {
        return state;
      }

      return await executeWithRetries(attempt + 1, state);
    };

    const { fixture, beforeGit } = await executeWithRetries(
      0,
      await prepareAttempt()
    );

    isolateFailure = !dryRun;

    return await buildFinalTrialResult({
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
    });
  } catch (error) {
    if (catalogSpecs !== undefined) {
      if (signal.aborted) {
        return null;
      }

      throw error;
    }

    if (!signal.aborted && !isolateFailure) {
      throw error;
    }

    return buildUnexpectedTrialFailure({
      identity: resultIdentity(),
      message: formatUnexpectedError(error, signal.aborted),
      interrupted: signal.aborted,
      setup,
    });
  } finally {
    try {
      unlinkProvider(providerPath);
    } finally {
      if (!keepWorkspaces) {
        rmSync(trialDir, { recursive: true, force: true });
      }
    }
  }
};
