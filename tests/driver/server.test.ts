import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  buildTrialConfig,
  writeTrialConfig,
} from "../../src/config/prompts.ts";
import { writeProviderConfig } from "../../src/config/providers.ts";
import { startOpenCodeServer } from "../../src/driver/server.ts";
import { buildTrialEnv } from "../../src/sandbox/env.ts";
import { compileMountPlan } from "../../src/sandbox/mount-plan.ts";
import { probeSandbox } from "../../src/sandbox/process.ts";
import { discoverHostToolFiles } from "../../src/sandbox/tools.ts";
import { withTempDir } from "../helpers/fs.ts";

const sandbox = await probeSandbox();
const executable = Bun.which("opencode");

test.skipIf(!sandbox.available || executable === null).concurrent(
  "starts and closes real sandboxed OpenCode with Basic auth",
  async () => {
    await withTempDir("driver-server-", async (trialDir) => {
      const repoDir = path.join(trialDir, "repo");
      const hostToolFiles = discoverHostToolFiles();

      const resolvedHostToolDirs =
        hostToolFiles.length > 0 ? [path.join(trialDir, "host-bin")] : [];

      mkdirSync(repoDir);
      mkdirSync(path.join(trialDir, "home"));
      writeTrialConfig(trialDir, buildTrialConfig({ role: "coder" }).config);
      writeProviderConfig(trialDir, {
        filteredProviders: {},
        extraRoFiles: [],
        extraEnvNames: [],
      });

      const mountPlan = compileMountPlan({
        trialDir,
        repoDir,
        hostHome: homedir(),
        readOnlyRepo: false,
        commitGuardCacheDir: null,
        opencodeBinCacheDir: null,
        tsCompilerDirs: [],
        hostToolFiles,
        extraRoFiles: [],
      });

      const envVars = buildTrialEnv({
        trialDir,
        tsCompilerDirs: [],
        resolvedHostToolDirs,
        keepWorkspaces: false,
        extraEnvNames: [],
      });

      const server = await startOpenCodeServer({
        repoDir,
        mountPlan,
        envVars,
        sandboxed: true,
        startupTimeoutMs: 5000,
        signal: new AbortController().signal,
      });

      try {
        const info = await server.client.server.info();
        expect(info.version.length).toBeGreaterThan(0);
        const unauthorized = await fetch(`${server.baseUrl}/api/info`);
        expect(unauthorized.status).toBe(401);
        await unauthorized.body?.cancel();
        await Promise.all([server.close(), server.close()]);
        expect(await server.exitPromise).toBe(0);
        expect(() => process.kill(server.pid, 0)).toThrow();
      } finally {
        await server.close();
      }
    });
  },
  10_000
);

const expectServerRejects = async (
  work: Promise<Awaited<ReturnType<typeof startOpenCodeServer>>>,
  expectedMessage: string
): Promise<void> => {
  const [settled] = await Promise.allSettled([work]);

  expect(
    settled?.status === "rejected" && settled.reason instanceof Error
      ? settled.reason.message
      : ""
  ).toContain(expectedMessage);
};

const waitForChildExit = async (
  stat: ReturnType<typeof Bun.file>,
  attemptsRemaining: number
): Promise<void> => {
  if (!(await stat.exists())) {
    return;
  }

  const text = await stat.text().catch(() => "");

  if (text === "" || /\) Z /u.test(text)) {
    return;
  }

  if (attemptsRemaining <= 0) {
    throw new Error("Timed out waiting for detached child process group exit");
  }

  await Bun.sleep(5);
  await waitForChildExit(stat, attemptsRemaining - 1);
};

const withFakeServer = async (
  prefix: string,
  script: string,
  verify: (
    trialDir: string,
    start: (options?: {
      readonly extraEnv?: Readonly<Record<string, string>>;
      readonly startupTimeoutMs?: number;
      readonly shutdownGraceMs?: number;
    }) => ReturnType<typeof startOpenCodeServer>
  ) => Promise<void>
): Promise<void> => {
  await withTempDir(prefix, async (trialDir) => {
    writeFileSync(path.join(trialDir, "opencode"), `#!/bin/sh\n${script}\n`, {
      mode: 0o700,
    });

    await verify(trialDir, async (options = {}) => {
      const envVars = new Map([
        ["PATH", trialDir],
        ["OPENCODE_PASSWORD", "test-password"],
        ["HOME", trialDir],
        ...Object.entries(options.extraEnv ?? {}),
      ]);

      const startOptions = {
        repoDir: trialDir,
        sandboxed: false,
        mountPlan: null,
        envVars,
        startupTimeoutMs: options.startupTimeoutMs ?? 1000,
        signal: new AbortController().signal,
      };

      if (options.shutdownGraceMs === undefined) {
        return await startOpenCodeServer(startOptions);
      }

      return await startOpenCodeServer({
        ...startOptions,
        shutdownGraceMs: options.shutdownGraceMs,
      });
    });
  });
};

test.concurrent.each([
  [
    "malformed first line",
    "printf 'not-json\\n'; read -r line",
    "Invalid OpenCode startup URL",
  ],
  [
    "no startup line",
    "read -r line",
    "Timed out waiting for OpenCode server startup",
  ],
])("rejects %s and closes the child", async (_label, script, message) => {
  await withFakeServer(
    "driver-startup-",
    `printf '%s' "$$" > "$PID_FILE"\n${script}`,
    async (trialDir, start) => {
      const pidFile = path.join(trialDir, "pid");

      await expectServerRejects(
        start({ extraEnv: { PID_FILE: pidFile }, startupTimeoutMs: 50 }),
        message
      );
      const pid = Number(await Bun.file(pidFile).text());
      expect(pid).toBeGreaterThan(1);
      expect(() => process.kill(pid, 0)).toThrow();
    }
  );
});

test.concurrent("kills the detached process group when stdin closes but the server does not exit", async () => {
  await withFakeServer(
    "driver-group-",
    `(/bin/sleep 5; : > "$MARKER") &
printf '%s' "$!" > "$CHILD_FILE"
read -r line
wait`,
    async (trialDir, start) => {
      const marker = path.join(trialDir, "child-finished");
      const childFile = path.join(trialDir, "child");

      await expectServerRejects(
        start({
          extraEnv: { MARKER: marker, CHILD_FILE: childFile },
          startupTimeoutMs: 50,
          shutdownGraceMs: 30,
        }),
        "Timed out waiting for OpenCode server startup"
      );
      const childPid = Number(await Bun.file(childFile).text());
      expect(childPid).toBeGreaterThan(1);

      const stat = Bun.file(`/proc/${childPid}/stat`);
      await waitForChildExit(stat, 20);

      const childState = await stat.text().catch(() => "");
      expect(childState === "" || /\) Z /u.test(childState)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    }
  );
}, 10_000);

test.concurrent.each([
  [
    "deterministic launch stderr before exit",
    "driver-launch-",
    'printf "%s\\n" "bwrap: Can\'t bind mount /missing" >&2\nexit 1',
    "bwrap:",
  ],
  [
    "crash immediately after printing startup URL",
    "driver-url-crash-",
    "printf '{\"url\":\"http://127.0.0.1:1\"}\\n'\nprintf 'ConfigInvalid: broken config\\n' >&2\nexit 1",
    "ConfigInvalid",
  ],
])(
  "classifies %s as SandboxLaunchError",
  async (_label, prefix, script, expectedDiagnostic) => {
    await withFakeServer(prefix, script, async (_trialDir, start) => {
      const [settled] = await Promise.allSettled([start()]);

      expect(settled?.status).toBe("rejected");

      const error: unknown =
        settled?.status === "rejected" ? settled.reason : null;

      expect(error).toBeInstanceOf(Error);
      expect(error instanceof Error ? error.name : "").toBe(
        "SandboxLaunchError"
      );
      expect(error instanceof Error ? error.message : "").toContain(
        expectedDiagnostic
      );
    });
  }
);
