import { mkdirSync } from "node:fs";

import type { OpenCodeClient } from "@opencode/client";
import { Effect } from "effect";

import { parseModelRef, parseModelSpec } from "../config/models.ts";
import { buildTrialConfig } from "../config/prompts.ts";
import { loadProviderConfig } from "../config/providers.ts";
import { withTempDir } from "../util/fs.ts";
import { startOpenCodeServer, withIsolatedOpenCodeServer } from "./server.ts";
import type { StartServerOptions } from "./server.ts";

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
    options: StartServerOptions
  ) => Promise<JudgeServerHandle>;
}

export const withIsolatedJudgeGenerator = async <T>(
  options: IsolatedJudgeServerOptions,
  run: (generateText: (prompt: string) => Promise<string>) => Promise<T>
): Promise<T> => {
  const { providerID } = parseModelSpec(options.judgeModel);
  const modelRef = parseModelRef(options.judgeModel);
  const sandboxed = options.sandboxed ?? true;
  const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
  const signal = options.signal ?? new AbortController().signal;

  const providers =
    options.providerConfig ??
    loadProviderConfig({
      activeProviderIds: [providerID],
      ...(options.providersFile === undefined
        ? null
        : { providersFile: options.providersFile }),
    });

  const { config: trialConfig } = buildTrialConfig({
    role: "code-reviewer",
    needsCommitGuard: false,
    reviewRequirements: "",
    reviewerBrief: "",
  });

  mkdirSync("/tmp/opencode", { recursive: true });

  return await withTempDir("/tmp/opencode/judge-", async (judgeDir) => {
    const startServer = options.startServer ?? startOpenCodeServer;

    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* runIsolatedJudge() {
          const server = yield* withIsolatedOpenCodeServer({
            trialDir: judgeDir,
            trialConfig,
            providers,
            sandboxed,
            readOnlyRepo: true,
            refreshModelsCache:
              options.refreshModelsCache ?? options.startServer === undefined,
            startupTimeoutMs,
            signal,
            startServer,
          });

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
