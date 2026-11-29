import { mkdir, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { runBufferedProcess } from "../util/process.ts";
import type { FixtureFiles, TaskSetupResult } from "./base.ts";

const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
};

export interface WriteFixtureFileOptions {
  readonly initial?: boolean;
}

export const writeFixtureFiles = async (
  dir: string,
  entries: Iterable<readonly [string, string | null]>,
  options: WriteFixtureFileOptions = {}
): Promise<void> => {
  await Promise.all(
    [...entries].map(async ([path, content]) => {
      const target = nodePath.join(dir, path);

      if (content === null) {
        await rm(target, { force: true });

        return;
      }

      await mkdir(nodePath.dirname(target), { recursive: true });

      await (options.initial === true
        ? writeFile(target, content, {
            mode: path.endsWith(".sh") ? 0o755 : 0o644,
            flag: "wx",
          })
        : writeFile(target, content));
    })
  );
};

export const runTaskGit = async (
  repoDir: string,
  ...args: string[]
): Promise<string> => {
  const { exitCode, stdout, stderr } = await runBufferedProcess(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "--no-replace-objects",
      ...args,
    ],
    {
      cwd: repoDir,
      env: gitEnv,
    }
  );

  if (exitCode !== 0) {
    throw new Error(`git ${args[0]} failed (${exitCode}): ${stderr.trim()}`);
  }

  return stdout;
};

export const commitTaskFiles = async (
  repoDir: string,
  paths: readonly string[],
  message: string
): Promise<string> => {
  await runTaskGit(repoDir, "add", "--", ...paths);
  await runTaskGit(
    repoDir,
    "commit",
    "-s",
    "-m",
    message,
    "--only",
    "--",
    ...paths
  );

  const head = await runTaskGit(repoDir, "rev-parse", "HEAD");

  return head.trim();
};

export const initGitRepo = async (
  repoDir: string,
  files: FixtureFiles,
  commitMessage: string
): Promise<string> => {
  await mkdir(repoDir, { recursive: true });
  await runTaskGit(
    repoDir,
    "init",
    "--initial-branch=main",
    "--template=",
    "--object-format=sha1"
  );
  await runTaskGit(repoDir, "config", "--local", "user.name", "Eval Runner");
  await runTaskGit(
    repoDir,
    "config",
    "--local",
    "user.email",
    "eval@example.invalid"
  );
  await runTaskGit(repoDir, "config", "--local", "commit.gpgsign", "false");

  await writeFixtureFiles(repoDir, Object.entries(files), { initial: true });

  return await commitTaskFiles(repoDir, Object.keys(files), commitMessage);
};

export const setupCoderFixture = async (
  repoDir: string,
  files: FixtureFiles,
  prompt: string
): Promise<TaskSetupResult> => ({
  baselineHead: await initGitRepo(
    repoDir,
    files,
    "fixture: Seed trial repository"
  ),
  prompt,
  reviewSpecText: "",
  reviewDiff: null,
  seededDefects: [],
  reviewRequirements: "",
  reviewerBrief: "",
});
