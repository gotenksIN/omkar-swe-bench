import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import { buildTrialEnv, toBwrapEnvArgs } from "../../src/sandbox/env.ts";
import { compileMountPlan } from "../../src/sandbox/mount-plan.ts";
import type { MountPlanInput } from "../../src/sandbox/mount-plan.ts";
import { probeSandbox } from "../../src/sandbox/process.ts";
import {
  COMMIT_GUARD_PACKAGE,
  discoverHostToolFiles,
  discoverTsCompilerDirs,
  linkHostTsNodeModules,
  prepareTrialTsBin,
  refreshOpenCodeModelsCache,
} from "../../src/sandbox/tools.ts";
import { snapshotEnv, withEnv } from "../helpers/env.ts";
import { runBwrap } from "../helpers/sandbox.ts";

const sandboxTsConfig = `${JSON.stringify(
  {
    compilerOptions: {
      target: "ES2024",
      module: "Preserve",
      moduleResolution: "bundler",
      allowImportingTsExtensions: true,
      types: ["bun-types"],
      strict: true,
      noEmit: true,
    },
    include: ["src/**/*.ts", "tests/**/*.ts"],
  },
  null,
  2
)}\n`;

const sandbox = await probeSandbox();
let workspace: string;
let input: MountPlanInput;

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true });
  workspace = mkdtempSync("/tmp/opencode/bench-mount-");
  const trialDir = nodePath.join(workspace, "trial");
  const repoDir = nodePath.join(trialDir, "repo");
  const hostHome = nodePath.join(workspace, "host-home");
  const config = nodePath.join(trialDir, "config", "opencode");

  mkdirSync(repoDir, { recursive: true });
  mkdirSync(hostHome);
  mkdirSync(config, { recursive: true });
  writeFileSync(nodePath.join(config, "opencode.json"), "{}");
  writeFileSync(nodePath.join(config, "opencode.jsonc"), "{}");
  input = {
    trialDir,
    repoDir,
    hostHome,
    readOnlyRepo: true,
    commitGuardCacheDir: null,
    opencodeBinCacheDir: null,
    tsCompilerDirs: [],
    hostToolFiles: [],
    extraRoFiles: [],
  };
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

const optionValues = (
  args: readonly string[],
  flag: string
): readonly string[] => {
  const values: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && index + 1 < args.length) {
      values.push(args[index + 1] ?? "");
    }
  }

  return values;
};

const bindTriples = (
  args: readonly string[],
  flag: "--bind" | "--ro-bind"
): readonly {
  readonly index: number;
  readonly source: string;
  readonly target: string;
}[] => {
  const results: {
    readonly index: number;
    readonly source: string;
    readonly target: string;
  }[] = [];

  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && index + 2 < args.length) {
      results.push({
        index,
        source: args[index + 1] ?? "",
        target: args[index + 2] ?? "",
      });
    }
  }

  return results;
};

const flagArgIndex = (
  args: readonly string[],
  flag: string,
  value: string
): number => {
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === flag && args[index + 1] === value) {
      return index;
    }
  }

  return -1;
};

test("orders system mounts, tmpfs masks, the workspace bind, and file-level config overlays", () => {
  const plan = compileMountPlan(input);

  for (const flag of [
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--new-session",
    "--die-with-parent",
  ]) {
    expect(plan.bwrapArgs).toContain(flag);
  }

  expect(plan.bwrapArgs).not.toContain("--unshare-net");

  expect(plan.binds).toContainEqual({
    source: "/usr",
    target: "/usr",
    readOnly: true,
    isFile: false,
  });

  const etcTargets = plan.binds.flatMap(({ target }) =>
    target.startsWith("/etc/") ? [target] : []
  );

  expect(etcTargets).not.toContain("/etc/opencode");

  for (const target of etcTargets) {
    expect(plan.binds.find((mount) => mount.target === target)).toMatchObject({
      source: realpathSync(target),
      readOnly: true,
    });
  }

  const config = nodePath.join(input.trialDir, "config", "opencode");

  expect(optionValues(plan.bwrapArgs, "--tmpfs")).toEqual([
    "/tmp",
    input.hostHome,
  ]);
  const usrIndex = flagArgIndex(plan.bwrapArgs, "--ro-bind", "/usr");
  const homeMaskIndex = flagArgIndex(plan.bwrapArgs, "--tmpfs", input.hostHome);
  const trialBindIndex = flagArgIndex(plan.bwrapArgs, "--bind", input.trialDir);

  const repoOverlayIndex = flagArgIndex(
    plan.bwrapArgs,
    "--ro-bind",
    input.repoDir
  );

  const configOverlayIndex = flagArgIndex(
    plan.bwrapArgs,
    "--ro-bind",
    nodePath.join(config, "opencode.json")
  );

  expect(usrIndex).toBeGreaterThanOrEqual(0);
  expect(usrIndex).toBeLessThan(homeMaskIndex);
  expect(homeMaskIndex).toBeLessThan(trialBindIndex);
  expect(trialBindIndex).toBeLessThan(repoOverlayIndex);
  expect(trialBindIndex).toBeLessThan(configOverlayIndex);

  for (const [target, isFile] of [
    [input.repoDir, false],
    [nodePath.join(config, "opencode.json"), true],
    [nodePath.join(config, "opencode.jsonc"), true],
  ] as const) {
    expect(plan.binds).toContainEqual({
      source: target,
      target,
      readOnly: true,
      isFile,
    });
  }

  expect(
    compileMountPlan({ ...input, readOnlyRepo: false }).binds.some(
      ({ target }) => target === input.repoDir
    )
  ).toBe(false);
});

test("rejects symlinks in trial and repository mount boundaries", () => {
  const alias = nodePath.join(workspace, "alias");
  const repoAlias = nodePath.join(input.trialDir, "repo-alias");

  symlinkSync(input.trialDir, alias);
  symlinkSync(input.repoDir, repoAlias);
  mkdirSync(nodePath.join(input.repoDir, "nested"));

  expect(() =>
    compileMountPlan({
      ...input,
      trialDir: alias,
      repoDir: nodePath.join(alias, "repo"),
    })
  ).toThrow("Unexpected symlink");
  expect(() =>
    compileMountPlan({ ...input, repoDir: nodePath.join(repoAlias, "nested") })
  ).toThrow("Unexpected symlink");
});

test("deduplicates resolved extraRoFiles and validates hostToolFiles executable names", () => {
  const credential = nodePath.join(
    input.hostHome,
    "credentials",
    "nested",
    "token"
  );

  const alias = nodePath.join(input.hostHome, "token-link");
  const tool = nodePath.join(input.hostHome, ".local", "bin", "bun");

  mkdirSync(nodePath.dirname(credential), { recursive: true });
  mkdirSync(nodePath.dirname(tool), { recursive: true });
  writeFileSync(credential, "token");
  symlinkSync(credential, alias);
  writeFileSync(tool, "", { mode: 0o755 });

  const plan = compileMountPlan({
    ...input,
    hostToolFiles: [
      { name: "bun", sourcePath: tool },
      { name: "bun", sourcePath: tool },
    ],
    extraRoFiles: [credential, alias],
  });

  const hostBin = nodePath.join(input.trialDir, "host-bin");
  const roBinds = bindTriples(plan.bwrapArgs, "--ro-bind");

  const credBinds = roBinds.filter(
    ({ source, target }) => source === credential && target === credential
  );

  const toolBinds = roBinds.filter(
    ({ source, target }) =>
      source === tool && target === nodePath.join(hostBin, "bun")
  );

  expect(credBinds).toHaveLength(1);
  expect(toolBinds).toHaveLength(1);

  const credDirIndex = flagArgIndex(
    plan.bwrapArgs,
    "--dir",
    nodePath.dirname(credential)
  );

  const hostBinTmpfsIndex = flagArgIndex(plan.bwrapArgs, "--tmpfs", hostBin);

  const hostBinRemountIndex = flagArgIndex(
    plan.bwrapArgs,
    "--remount-ro",
    hostBin
  );

  expect(credDirIndex).toBeGreaterThanOrEqual(0);
  expect(credDirIndex).toBeLessThan(credBinds[0]?.index ?? -1);
  expect(hostBinTmpfsIndex).toBeGreaterThanOrEqual(0);
  expect(hostBinTmpfsIndex).toBeLessThan(toolBinds[0]?.index ?? -1);
  expect(toolBinds[0]?.index ?? -1).toBeLessThan(hostBinRemountIndex);

  const expectInvalidHostTool = (invalid: string): void => {
    expect(() =>
      compileMountPlan({
        ...input,
        hostToolFiles: [{ name: invalid, sourcePath: tool }],
      })
    ).toThrow("Invalid host tool executable name");
  };

  for (const invalid of ["../bun", "a/b", "..", "."]) {
    expectInvalidHostTool(invalid);
  }
});

test("binds optional caches before the minimal compiler packages and links them for host grading", () => {
  const harness = nodePath.join(workspace, "harness");
  const modules = nodePath.join(harness, "node_modules");
  const pnpmTypescript = nodePath.join(harness, "store", "typescript");
  const commitGuard = nodePath.join(workspace, COMMIT_GUARD_PACKAGE);
  const binCache = nodePath.join(workspace, "opencode-bin");

  for (const path of [
    "@typescript",
    "@types",
    "bun-types",
    "undici-types",
    "oxlint",
    "@oxlint/plugins",
    "oxc-parser",
  ]) {
    mkdirSync(nodePath.join(modules, path), { recursive: true });
  }

  mkdirSync(pnpmTypescript, { recursive: true });
  symlinkSync(pnpmTypescript, nodePath.join(modules, "typescript"));
  mkdirSync(commitGuard);
  mkdirSync(binCache);
  prepareTrialTsBin(input.trialDir);

  const tsCompilerDirs = discoverTsCompilerDirs(harness);

  const plan = compileMountPlan({
    ...input,
    tsCompilerDirs,
    commitGuardCacheDir: commitGuard,
    opencodeBinCacheDir: binCache,
  });

  const cacheTargets = [
    nodePath.join(
      input.trialDir,
      "cache",
      "opencode",
      "npm",
      COMMIT_GUARD_PACKAGE
    ),
    nodePath.join(input.trialDir, "cache", "opencode", "bin"),
  ];

  const compilerTargets = [
    nodePath.join(input.trialDir, "node_modules", "typescript"),
    nodePath.join(input.trialDir, "node_modules", "@typescript"),
    nodePath.join(input.trialDir, "node_modules", "@types"),
    nodePath.join(input.trialDir, "node_modules", "bun-types"),
    nodePath.join(input.trialDir, "node_modules", "undici-types"),
    nodePath.join(input.trialDir, "ts-bin"),
  ];

  const bindIndexByTarget = new Map(
    plan.binds.map((bind, index) => [bind.target, { bind, index }])
  );

  for (const mountTarget of [...cacheTargets, ...compilerTargets]) {
    expect(bindIndexByTarget.get(mountTarget)?.bind.readOnly).toBe(true);
  }

  const lastCacheIndex = Math.max(
    ...cacheTargets.map((t) => bindIndexByTarget.get(t)?.index ?? -1)
  );

  const firstCompilerIndex = Math.min(
    ...compilerTargets.map((t) => bindIndexByTarget.get(t)?.index ?? -1)
  );

  expect(lastCacheIndex).toBeLessThan(firstCompilerIndex);
  expect(
    plan.binds.find(({ source }) => source === pnpmTypescript)?.target
  ).toBe(nodePath.join(input.trialDir, "node_modules", "typescript"));
  expect(readlinkSync(nodePath.join(input.trialDir, "ts-bin", "tsc"))).toBe(
    "../node_modules/typescript/bin/tsc"
  );

  const target = nodePath.join(input.trialDir, "node_modules", "typescript");

  mkdirSync(target, { recursive: true });
  linkHostTsNodeModules(input.trialDir, tsCompilerDirs);
  expect(realpathSync(target)).toBe(pnpmTypescript);
  expect(
    compileMountPlan({
      ...input,
      opencodeBinCacheDir: nodePath.join(workspace, "absent"),
    }).binds
  ).not.toContainEqual(
    expect.objectContaining({
      target: nodePath.join(input.trialDir, "cache", "opencode", "bin"),
    })
  );
  expect(() =>
    compileMountPlan({
      ...input,
      commitGuardCacheDir: nodePath.join(workspace, "absent"),
    })
  ).toThrow();
});

const expectInvalidTsMount = (
  sourceDir: string,
  packageSubpath: string
): void => {
  expect(() =>
    compileMountPlan({
      ...input,
      tsCompilerDirs: [{ sourceDir, packageSubpath }],
    })
  ).toThrow("Invalid TypeScript compiler mount");
};

test("rejects forbidden TypeScript destinations and aliases to forbidden sources", () => {
  const antiSlopTypes = nodePath.join(
    workspace,
    "tools",
    "oxlint",
    "anti-slop",
    "@types"
  );

  const unlistedPkg = nodePath.join(workspace, "vendor", "some-other-pkg");
  const alias = nodePath.join(workspace, "alias");

  mkdirSync(antiSlopTypes, { recursive: true });
  mkdirSync(unlistedPkg, { recursive: true });
  symlinkSync(antiSlopTypes, alias);

  for (const [sourceDir, packageSubpath] of [
    [unlistedPkg, "some-other-pkg"],
    [workspace, "oxlint"],
    [alias, "@types"],
    [workspace, "@types"],
  ] as const) {
    expectInvalidTsMount(sourceDir, packageSubpath);
  }
});

test.skipIf(!sandbox.available)(
  "bwrap masks host files and enforces read-only repo and config mounts",
  async () => {
    const secret = nodePath.join(input.hostHome, "secret");
    const sibling = nodePath.join(workspace, "sibling");
    const config = nodePath.join(input.trialDir, "config", "opencode");

    writeFileSync(secret, "secret");
    writeFileSync(sibling, "sibling");
    writeFileSync(nodePath.join(input.repoDir, "existing"), "kept");

    const plan = compileMountPlan(input);

    const result = await runBwrap(plan.bwrapArgs, {
      chdir: input.repoDir,
      command: [
        "/bin/sh",
        "-ec",
        `test ! -e "$1" && test ! -e "$2" &&
     test -f existing && ! touch added &&
     ! sh -c 'echo bad > "$1/opencode.json"' sh "$3" &&
     ! sh -c 'echo bad > "$1/opencode.jsonc"' sh "$3" &&
     ! mv "$3" "$3-renamed" && ! mv "\${3%/*}" "\${3%/*}-renamed" &&
     touch "$3/service.tmp"`,
        "sh",
        secret,
        sibling,
        config,
      ],
    });

    expect({
      code: result.code,
      stderr: result.code === 0 ? "" : result.stderr,
    }).toEqual({
      code: 0,
      stderr: "",
    });
    expect(existsSync(nodePath.join(config, "service.tmp"))).toBe(true);
    expect(existsSync(nodePath.join(input.repoDir, "added"))).toBe(false);
  }
);

test.skipIf(!sandbox.available)(
  "bwrap runs tsc --noEmit on a Bun fixture with isolated read-only host-bin",
  async () => {
    const harnessRoot = nodePath.resolve(import.meta.dir, "../..");
    const tsCompilerDirs = discoverTsCompilerDirs(harnessRoot);
    const controlledBinDir = nodePath.join(input.hostHome, ".local", "bin");
    const controlledRuff = nodePath.join(controlledBinDir, "ruff");
    const controlledPython = nodePath.join(controlledBinDir, "python3");
    const siblingSecret = nodePath.join(controlledBinDir, "private-script");

    mkdirSync(controlledBinDir, { recursive: true });
    writeFileSync(controlledRuff, "#!/bin/sh\necho fake-ruff\n", {
      mode: 0o755,
    });
    writeFileSync(controlledPython, "#!/bin/sh\necho fake-python\n", {
      mode: 0o755,
    });
    writeFileSync(siblingSecret, "#!/bin/sh\necho secret\n", { mode: 0o755 });
    mkdirSync(nodePath.join(input.trialDir, "home"), { recursive: true });

    const hostToolFiles = await withEnv(
      { PATH: `${controlledBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      () => discoverHostToolFiles()
    );

    expect(hostToolFiles.some(({ name }) => name === "ruff")).toBe(true);

    if (Bun.which("python3", { PATH: "/usr/bin:/bin" }) !== null) {
      expect(hostToolFiles.some(({ name }) => name === "python3")).toBe(false);
    }

    writeFileSync(
      nodePath.join(input.repoDir, "tsconfig.json"),
      sandboxTsConfig
    );

    mkdirSync(nodePath.join(input.repoDir, "src"), { recursive: true });
    mkdirSync(nodePath.join(input.repoDir, "tests"), { recursive: true });
    writeFileSync(
      nodePath.join(input.repoDir, "src", "server.ts"),
      'export function portOf(): number {\n  return typeof Bun.version === "undefined" ? 0 : 8080;\n}\n'
    );
    writeFileSync(
      nodePath.join(input.repoDir, "tests", "server.test.ts"),
      'import { expect, test } from "bun:test";\nimport { portOf } from "../src/server.ts";\ntest("port", () => { expect(portOf()).toBe(8080); });\n'
    );
    prepareTrialTsBin(input.trialDir);

    const plan = compileMountPlan({
      ...input,
      hostHome: homedir(),
      readOnlyRepo: false,
      tsCompilerDirs,
      hostToolFiles,
    });

    const env = buildTrialEnv({
      trialDir: input.trialDir,
      tsCompilerDirs,
      resolvedHostToolDirs:
        hostToolFiles.length > 0
          ? [nodePath.join(input.trialDir, "host-bin")]
          : [],
      keepWorkspaces: false,
      extraEnvNames: [],
    });

    const result = await runBwrap([...plan.bwrapArgs, ...toBwrapEnvArgs(env)], {
      chdir: input.repoDir,
      command: [
        "/bin/sh",
        "-ec",
        `tsc --noEmit -p tsconfig.json
     bun test
     test "$(ruff)" = "fake-ruff"
     test ! -e "$1"
     ! touch "$2/evil"`,
        "sh",
        siblingSecret,
        nodePath.join(input.trialDir, "host-bin"),
      ],
    });

    expect({ code: result.code, output: result.diagnostics }).toEqual({
      code: 0,
      output: "",
    });
  }
);

test("refreshOpenCodeModelsCache handles overrides, 404 fallback, non-200 preservation, abort, and read-only mount wiring", async () => {
  const envSnapshot = snapshotEnv([
    "OPENCODE_MODELS_PATH",
    "OPENCODE_MODELS_URL",
    "XDG_CACHE_HOME",
  ]);

  let mode: "fallback" | "error" | "non-object" = "fallback";
  const seenPaths: string[] = [];

  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seenPaths.push(url.pathname);

      if (mode === "fallback") {
        if (url.pathname.startsWith("/experimental/")) {
          return new Response("not found", { status: 404 });
        }

        if (url.pathname === "/api.json") {
          return Response.json({ openai: { id: "openai" } });
        }
      }

      if (mode === "error") {
        return new Response("upstream down", { status: 503 });
      }

      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  try {
    const { signal } = new AbortController();
    const cacheHome = nodePath.join(input.hostHome, "cache");
    const overrideFile = nodePath.join(input.hostHome, "custom-models.json");
    writeFileSync(overrideFile, '{"custom":true}\n');

    await withEnv({ OPENCODE_MODELS_PATH: overrideFile }, async () => {
      expect(await refreshOpenCodeModelsCache(signal)).toBe(
        realpathSync(overrideFile)
      );
    });

    await withEnv(
      { OPENCODE_MODELS_PATH: nodePath.join(input.hostHome, "missing.json") },
      async () => {
        let missingErr = "";

        try {
          await refreshOpenCodeModelsCache(signal);
        } catch (error) {
          missingErr = error instanceof Error ? error.message : "";
        }

        expect(missingErr).toMatch(/OPENCODE_MODELS_PATH/u);
      }
    );

    await withEnv(
      {
        OPENCODE_MODELS_PATH: undefined,
        XDG_CACHE_HOME: cacheHome,
        OPENCODE_MODELS_URL: server.url.toString(),
      },
      async () => {
        seenPaths.length = 0;
        const cachedPath = await refreshOpenCodeModelsCache(signal);

        expect(seenPaths).toEqual(["/experimental/v2.0/api.json", "/api.json"]);
        expect(cachedPath).toBe(
          realpathSync(nodePath.join(cacheHome, "opencode", "models.json"))
        );

        if (cachedPath === null) {
          throw new Error("Expected cachedPath");
        }

        expect(readFileSync(cachedPath, "utf-8")).toContain('"openai"');

        seenPaths.length = 0;
        mode = "error";
        expect(await refreshOpenCodeModelsCache(signal)).toBe(cachedPath);
        expect(seenPaths).toEqual(["/experimental/v2.0/api.json"]);
        expect(readFileSync(cachedPath, "utf-8")).toContain('"openai"');

        mode = "non-object";
        expect(await refreshOpenCodeModelsCache(signal)).toBe(cachedPath);
        expect(readFileSync(cachedPath, "utf-8")).toContain('"openai"');

        const controller = new AbortController();
        controller.abort(new Error("cancelled"));
        let aborted = false;

        try {
          await refreshOpenCodeModelsCache(controller.signal);
        } catch {
          aborted = true;
        }

        expect(aborted).toBe(true);

        const plan = compileMountPlan({
          ...input,
          opencodeModelsCacheFile: cachedPath,
        });

        const mountedModelsPath = nodePath.join(
          input.trialDir,
          "cache",
          "opencode",
          "models.json"
        );

        expect(plan.binds).toContainEqual({
          source: cachedPath,
          target: mountedModelsPath,
          readOnly: true,
          isFile: true,
        });

        const env = buildTrialEnv({
          trialDir: input.trialDir,
          tsCompilerDirs: [],
          resolvedHostToolDirs: [],
          keepWorkspaces: false,
          extraEnvNames: [],
          modelsCatalogPath: mountedModelsPath,
        });

        expect(env.get("OPENCODE_MODELS_PATH")).toBe(mountedModelsPath);
      }
    );
  } finally {
    await server.stop(true);
    envSnapshot.restore();
  }
});
