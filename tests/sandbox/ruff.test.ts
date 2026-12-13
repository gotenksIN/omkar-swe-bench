import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { buildTrialEnv, toBwrapEnvArgs } from "../../src/sandbox/env.ts";
import { compileMountPlan } from "../../src/sandbox/mount-plan.ts";
import { probeSandbox } from "../../src/sandbox/process.ts";
import {
  discoverHostToolFiles,
  requireGlobalRuff,
  runHostRuffCheck,
} from "../../src/sandbox/tools.ts";
import { overrideEnv } from "../helpers/env.ts";
import { runBwrap } from "../helpers/sandbox.ts";

const sandbox = await probeSandbox();
const hasRuff = Bun.which("ruff") !== null;
let workspace = "";

beforeAll(() => {
  mkdirSync("/tmp/opencode", { recursive: true });
  workspace = mkdtempSync("/tmp/opencode/bench-ruff-");
});

afterAll(() => {
  if (workspace) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test.skipIf(!hasRuff)(
  "grades Python files on the host with the global ruff binary without writing a cache",
  async () => {
    const repoDir = path.join(workspace, "host-check");

    mkdirSync(repoDir, { recursive: true });
    writeFileSync(path.join(repoDir, "example.py"), "import os\n");

    const dirty = await runHostRuffCheck(repoDir);

    expect(dirty.exitCode).toBe(1);
    expect(dirty.output).toContain("F401");
    expect(existsSync(path.join(repoDir, ".ruff_cache"))).toBe(false);

    writeFileSync(path.join(repoDir, "example.py"), "print(1)\n");
    const clean = await runHostRuffCheck(repoDir);
    expect(clean.exitCode).toBe(0);
  }
);

test("fails fast with install instructions when ruff is absent from PATH", () => {
  const pathSnapshot = overrideEnv({ PATH: workspace });

  try {
    expect(() => requireGlobalRuff()).toThrow(/Install ruff globally/u);
  } finally {
    pathSnapshot.restore();
  }
});

test.skipIf(!sandbox.available || !hasRuff)(
  "runs global ruff read-only across four concurrent sandboxes",
  async () => {
    const hostToolFiles = discoverHostToolFiles();

    const trials = Array.from({ length: 4 }, (_, index) => {
      const trialDir = path.join(workspace, `worker-${index}`);
      const repoDir = path.join(trialDir, "repo");
      const config = path.join(trialDir, "config", "opencode");

      mkdirSync(repoDir, { recursive: true });
      mkdirSync(config, { recursive: true });
      mkdirSync(path.join(trialDir, "home"));
      writeFileSync(path.join(config, "opencode.json"), "{}");
      writeFileSync(path.join(config, "opencode.jsonc"), "{}");
      writeFileSync(path.join(repoDir, "example.py"), "print(1)\n");

      const plan = compileMountPlan({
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

      const ruffTool = hostToolFiles.find(({ name }) => name === "ruff");
      expect(ruffTool).toBeDefined();

      if (ruffTool !== undefined) {
        expect(plan.binds).toContainEqual({
          source: ruffTool.sourcePath,
          target: path.join(trialDir, "host-bin", "ruff"),
          readOnly: true,
          isFile: true,
        });
      }

      const env = buildTrialEnv({
        trialDir,
        tsCompilerDirs: [],
        resolvedHostToolDirs:
          hostToolFiles.length > 0 ? [path.join(trialDir, "host-bin")] : [],
        keepWorkspaces: false,
        extraEnvNames: [],
      });

      return {
        trialDir,
        repoDir,
        args: [...plan.bwrapArgs, ...toBwrapEnvArgs(env)],
      };
    });

    const results = await Promise.all(
      trials.map(async ({ repoDir, args }) => {
        const { code, diagnostics } = await runBwrap(args, {
          chdir: repoDir,
          command: ["ruff", "check", "--no-cache", "."],
        });

        return { code, diagnostics };
      })
    );

    expect(results).toEqual(
      Array.from({ length: 4 }, () => ({ code: 0, diagnostics: "" }))
    );
  },
  30_000
);
