import { realpathSync, statSync } from "node:fs";
import nodePath from "node:path";

import { compileSystemMounts } from "../sandbox/mount-plan.ts";
import {
  discoverTsCompilerDirs,
  resolveSandboxTool,
  runHostRuffCheck,
} from "../sandbox/tools.ts";
import { assertNoSymlinkBoundary } from "../util/fs.ts";

const harnessRoot = nodePath.resolve(import.meta.dir, "../..");

const PROBE_LIMITS = {
  timeout: 15_000,
  killSignal: "SIGKILL",
} as const;

const offlineBwrapPrefix = (): readonly string[] => {
  const { bwrapArgs } = compileSystemMounts();

  return [
    "bwrap",
    ...bwrapArgs,
    "--unshare-net",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/home",
  ];
};

export const runFixture = async (
  repoDir: string,
  tool: "bun" | "python3",
  args: readonly string[],
  input?: string,
  stderrLimit = 4096
): Promise<{ exit: number; stderr: string } | null> => {
  try {
    assertNoSymlinkBoundary(repoDir);

    const executable = resolveSandboxTool(tool);

    if (executable === null) {
      return null;
    }

    const target = `/tools/${tool}`;

    // Mount only trial files and the selected tool. The PID namespace contains descendants on timeout.
    const child = Bun.spawn(
      [
        ...offlineBwrapPrefix(),
        "--ro-bind",
        nodePath.resolve(repoDir),
        "/repo",
        "--ro-bind",
        realpathSync(executable),
        target,
        "--chdir",
        "/repo",
        "--",
        target,
        ...args,
      ],
      {
        env: {
          PATH: "/tools:/usr/bin:/bin",
          HOME: "/home",
          TMPDIR: "/tmp",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
        },
        stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
        stdout: "ignore",
        stderr: "pipe",
        ...PROBE_LIMITS,
      }
    );

    const decoder = new TextDecoder();
    let stderr = "";

    for await (const chunk of child.stderr) {
      stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(
        -stderrLimit
      );
    }

    return { exit: await child.exited, stderr: stderr + decoder.decode() };
  } catch {
    return null;
  }
};

export const runFixtureCheck = async (
  repoDir: string,
  tool: "bun" | "python3",
  args: readonly string[],
  input?: string
): Promise<boolean> => {
  const result = await runFixture(repoDir, tool, args, input);

  return result?.exit === 0;
};

export const runFixtureRuff = async (repoDir: string): Promise<boolean> => {
  try {
    const result = await runHostRuffCheck(repoDir);

    return result.exitCode === 0;
  } catch {
    return false;
  }
};

export const runFixtureTsc = async (repoDir: string): Promise<boolean> => {
  try {
    assertNoSymlinkBoundary(repoDir);

    const compilerDirs = discoverTsCompilerDirs(harnessRoot);
    const nativeSubpath = `@typescript/typescript-${process.platform}-${process.arch}/lib/tsc`;

    const hostTsc = nodePath.join(harnessRoot, "node_modules", nativeSubpath);

    if (statSync(hostTsc, { throwIfNoEntry: false })?.isFile() !== true) {
      return false;
    }

    const mountArgs: string[] = [];

    for (const { sourceDir, packageSubpath } of compilerDirs) {
      mountArgs.push(
        "--ro-bind",
        sourceDir,
        `/trial/node_modules/${packageSubpath}`
      );
    }

    const compiler = Bun.spawn(
      [
        ...offlineBwrapPrefix(),
        "--tmpfs",
        "/trial",
        "--dir",
        "/trial/node_modules",
        ...mountArgs,
        "--ro-bind",
        nodePath.resolve(repoDir),
        "/trial/repo",
        "--remount-ro",
        "/trial",
        "--chdir",
        "/trial/repo",
        "--",
        `/trial/node_modules/${nativeSubpath}`,
        "--noEmit",
        "-p",
        "tsconfig.json",
      ],
      {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: "/home",
          TMPDIR: "/tmp",
        },
        stdout: "ignore",
        stderr: "ignore",
        ...PROBE_LIMITS,
      }
    );

    return (await compiler.exited) === 0;
  } catch {
    return false;
  }
};
