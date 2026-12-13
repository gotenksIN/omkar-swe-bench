import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import nodePath from "node:path";

import type { ExperimentalGenerateTextInput } from "@opencode/client";

import { withIsolatedJudgeGenerator } from "../../src/driver/judge.ts";
import { SANDBOX_REPO_DIR } from "../../src/sandbox/mount-plan.ts";
import type { EnvSnapshot } from "../helpers/env.ts";
import { overrideEnv } from "../helpers/env.ts";
import {
  createTempDir,
  removeTempDir,
  writeRelativeFile,
} from "../helpers/fs.ts";

let fixtureDir = "";
let envSnapshot: EnvSnapshot | null = null;

beforeEach(() => {
  fixtureDir = createTempDir("judge-models-");
  const modelsPath = writeRelativeFile(fixtureDir, "models.json", "{}");
  envSnapshot = overrideEnv({ OPENCODE_MODELS_PATH: modelsPath });
});

afterEach(() => {
  envSnapshot?.restore();
  envSnapshot = null;
  removeTempDir(fixtureDir);
});

test("withIsolatedJudgeGenerator isolates workspace, reuses one server, and cleans credentials on teardown", async () => {
  const calls: ExperimentalGenerateTextInput[] = [];
  let startCount = 0;
  let closeCount = 0;
  let observedJudgeDir = "";
  let observedProviderPath = "";
  let observedRepoReadOnly = false;
  let observedVirtualRepo = false;

  const result = await withIsolatedJudgeGenerator(
    {
      judgeModel: "google/gemini-4-neon#medium",
      providerConfig: {
        filteredProviders: { google: { options: { apiKey: "test-key" } } },
        extraRoFiles: [],
        extraEnvNames: [],
      },
      startServer: async (options) => {
        startCount += 1;
        observedJudgeDir = nodePath.dirname(options.repoDir);
        observedProviderPath = nodePath.join(
          observedJudgeDir,
          "config",
          "opencode",
          "opencode.jsonc"
        );

        expect(observedJudgeDir.startsWith("/tmp/opencode/judge-")).toBe(true);
        expect(options.repoDir).not.toBe(process.cwd());
        expect(options.envVars.get("XDG_CONFIG_HOME")).toBe(
          nodePath.join(observedJudgeDir, "config")
        );
        expect(existsSync(observedProviderPath)).toBe(true);
        expect(statSync(observedProviderPath).mode % 0o1000).toBe(0o600);
        expect(options.mountPlan).not.toBeNull();

        observedRepoReadOnly =
          options.mountPlan?.binds.some(
            (bind) => bind.target === options.repoDir && bind.readOnly
          ) ?? false;

        observedVirtualRepo =
          options.mountPlan?.binds.some(
            (bind) => bind.target === SANDBOX_REPO_DIR && bind.readOnly
          ) ?? false;

        return await Promise.resolve({
          client: {
            generate: {
              text: async (input) => {
                calls.push(input);

                return await Promise.resolve({
                  text: JSON.stringify({
                    winner: calls.length === 1 ? "first" : "second",
                  }),
                });
              },
            },
          },
          close: async () => {
            closeCount += 1;
            await Promise.resolve();
          },
        });
      },
    },
    async (generateText) => {
      const first = await generateText("prompt AB");
      const second = await generateText("prompt BA");

      return [first, second];
    }
  );

  expect(startCount).toBe(1);
  expect(closeCount).toBe(1);
  expect(observedRepoReadOnly).toBe(true);
  expect(observedVirtualRepo).toBe(true);
  expect(calls).toEqual([
    {
      prompt: "prompt AB",
      model: { providerID: "google", id: "gemini-4-neon", variant: "medium" },
    },
    {
      prompt: "prompt BA",
      model: { providerID: "google", id: "gemini-4-neon", variant: "medium" },
    },
  ]);
  expect(result).toEqual(['{"winner":"first"}', '{"winner":"second"}']);
  expect(existsSync(observedProviderPath)).toBe(false);
  expect(existsSync(observedJudgeDir)).toBe(false);
});

test("withIsolatedJudgeGenerator closes server and removes credentials when judging fails", async () => {
  let closeCount = 0;
  let observedProviderPath = "";
  let observedJudgeDir = "";
  let failureMessage = "";

  try {
    await withIsolatedJudgeGenerator(
      {
        judgeModel: "openai/gpt-6.3-astra",
        sandboxed: false,
        providerConfig: {
          filteredProviders: { openai: { options: { apiKey: "test-key" } } },
          extraRoFiles: [],
          extraEnvNames: [],
        },
        startServer: async (options) => {
          observedJudgeDir = nodePath.dirname(options.repoDir);
          observedProviderPath = nodePath.join(
            observedJudgeDir,
            "config",
            "opencode",
            "opencode.jsonc"
          );

          expect(existsSync(observedProviderPath)).toBe(true);

          return await Promise.resolve({
            client: {
              generate: {
                text: async () =>
                  await Promise.reject(new Error("provider failure")),
              },
            },
            close: async () => {
              closeCount += 1;
              await Promise.resolve();
            },
          });
        },
      },
      async (generateText) => await generateText("prompt")
    );
  } catch (error) {
    failureMessage = error instanceof Error ? error.message : String(error);
  }

  expect(failureMessage).toContain("provider failure");
  expect(closeCount).toBe(1);
  expect(existsSync(observedProviderPath)).toBe(false);
  expect(existsSync(observedJudgeDir)).toBe(false);
});
