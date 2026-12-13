import { mkdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import type { OpenCodeClient } from "@opencode/client";
import { Effect } from "effect";

import { parseModelRef, parseModelSpec } from "../config/models.ts";
import { buildTrialConfig, writeTrialConfig } from "../config/prompts.ts";
import {
  loadProviderConfig,
  writeProviderConfig,
} from "../config/providers.ts";
import { buildTrialEnv } from "../sandbox/env.ts";
import { compileMountPlan, SANDBOX_REPO_DIR } from "../sandbox/mount-plan.ts";
import {
  discoverHostToolFiles,
  discoverOpenCodeCaches,
  refreshOpenCodeModelsCache,
} from "../sandbox/tools.ts";
import { ensureDir0700, withTempDir } from "../util/fs.ts";
import { startOpenCodeServer } from "./server.ts";

interface JudgeServerHandle {
  readonly client: {
    readonly generate: {
      readonly text: OpenCodeClient["generate"]["text"];
    };
  };
  readonly close: () => Promise<void>;
}

export interface IsolatedJudgeServerOptions {
  readonly judgeModel: string;
  readonly providersFile?: string;
  readonly providerConfig?: ReturnType<typeof loadProviderConfig>;
  readonly sandboxed?: boolean;
  readonly refreshModelsCache?: boolean;
  readonly startupTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly startServer?: (
    options: Parameters<typeof startOpenCodeServer>[0]
  ) => Promise<JudgeServerHandle>;
}

const unlinkCredentialFile = (filePath: string | null): void => {
  if (filePath === null) {
    return;
  }

  try {
    unlinkSync(filePath);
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

export const withIsolatedJudgeGenerator = async <T>(
  options: IsolatedJudgeServerOptions,
  run: (generateText: (prompt: string) => Promise<string>) => Promise<T>
): Promise<T> => {
  const { providerID } = parseModelSpec(options.judgeModel);
  const modelRef = parseModelRef(options.judgeModel);
  const sandboxed = options.sandboxed ?? true;
  const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
  const signal = options.signal ?? new AbortController().signal;
  const startServer = options.startServer ?? startOpenCodeServer;

  const providers =
    options.providerConfig ??
    loadProviderConfig({
      activeProviderIds: [providerID],
      ...(options.providersFile === undefined
        ? null
        : { providersFile: options.providersFile }),
    });

  mkdirSync("/tmp/opencode", { recursive: true });

  return await withTempDir("/tmp/opencode/judge-", async (judgeDir) => {
    const repoDir = nodePath.join(judgeDir, "repo");
    const configDir = nodePath.join(judgeDir, "config");

    for (const dir of [
      repoDir,
      nodePath.join(judgeDir, "home"),
      configDir,
      nodePath.join(judgeDir, "data"),
      nodePath.join(judgeDir, "state"),
      nodePath.join(judgeDir, "cache"),
      nodePath.join(judgeDir, "cache", "opencode"),
    ]) {
      ensureDir0700(dir);
    }

    const { config } = buildTrialConfig({
      role: "code-reviewer",
      needsCommitGuard: false,
      reviewRequirements: "",
      reviewerBrief: "",
    });

    writeTrialConfig(judgeDir, config);

    const hostToolFiles = discoverHostToolFiles();

    const {
      opencodeBinCacheDir,
      opencodeModelsCacheFile: discoveredModelsCacheFile,
    } = discoverOpenCodeCaches();

    const shouldRefreshModelsCache =
      options.refreshModelsCache ?? options.startServer === undefined;

    const opencodeModelsCacheFile = shouldRefreshModelsCache
      ? await refreshOpenCodeModelsCache(signal)
      : discoveredModelsCacheFile;

    const resolvedHostToolDirs =
      hostToolFiles.length > 0 ? [nodePath.join(judgeDir, "host-bin")] : [];

    const modelsCatalogPath =
      opencodeModelsCacheFile === null
        ? null
        : nodePath.join(judgeDir, "cache", "opencode", "models.json");

    let providerPath: string | null = null;

    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* runIsolatedJudge() {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unlinkCredentialFile(providerPath);
            })
          );

          providerPath = writeProviderConfig(judgeDir, providers);

          const mountPlan = sandboxed
            ? compileMountPlan({
                trialDir: judgeDir,
                repoDir,
                virtualRepoDir: SANDBOX_REPO_DIR,
                hostHome: homedir(),
                readOnlyRepo: true,
                commitGuardCacheDir: null,
                opencodeBinCacheDir,
                opencodeModelsCacheFile,
                tsCompilerDirs: [],
                hostToolFiles,
                extraRoFiles: providers.extraRoFiles,
              })
            : null;

          const envVars = buildTrialEnv({
            trialDir: judgeDir,
            tsCompilerDirs: [],
            resolvedHostToolDirs,
            keepWorkspaces: false,
            extraEnvNames: providers.extraEnvNames,
            modelsCatalogPath,
          });

          const server = yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: async (_abortSignal) =>
                await startServer({
                  repoDir,
                  sandboxed,
                  mountPlan,
                  envVars,
                  startupTimeoutMs,
                  signal,
                }),
              catch: (cause) => cause,
            }),
            (handle) =>
              Effect.promise(async () => {
                await handle.close();
              })
          );

          const generateText = async (prompt: string): Promise<string> => {
            signal.throwIfAborted();

            const response = await server.client.generate.text(
              { prompt, model: modelRef },
              { signal }
            );

            return response.text;
          };

          return yield* Effect.tryPromise({
            try: async (_abortSignal) => await run(generateText),
            catch: (cause) => cause,
          });
        })
      )
    );
  });
};
