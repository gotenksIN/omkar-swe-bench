import { collectBufferedProcess } from "../../src/util/process.ts";

export interface BwrapRunOptions {
  readonly chdir: string;
  readonly command: readonly string[];
}

export interface BwrapRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly diagnostics: string;
}

export const runBwrap = async (
  bwrapArgs: readonly string[],
  options: BwrapRunOptions
): Promise<BwrapRunResult> => {
  const child = Bun.spawn(
    ["bwrap", ...bwrapArgs, "--chdir", options.chdir, "--", ...options.command],
    { env: {}, stdout: "pipe", stderr: "pipe" }
  );

  const { exitCode, stdout, stderr } = await collectBufferedProcess(child);

  return {
    code: exitCode,
    stdout,
    stderr,
    diagnostics: exitCode === 0 ? "" : stdout + stderr,
  };
};
