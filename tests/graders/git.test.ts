import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import nodePath from "node:path";

import {
  captureGitState,
  gitStatesEqual,
  setupSshSigning,
  signedCommitChecks,
} from "../../src/graders/git.ts";
import type { Evidence, GitState } from "../../src/graders/types.ts";
import { baseEvidence, traceShell, traceTool } from "../helpers/evidence.ts";
import { withTempDir } from "../helpers/fs.ts";

const git = (repoDir: string, ...args: string[]): string => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: repoDir,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });

  if (!result.success) {
    throw new Error(result.stderr.toString());
  }

  return result.stdout.toString();
};

const seedRepo = (repoDir: string): string => {
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Eval Runner");
  git(repoDir, "config", "user.email", "eval@example.invalid");
  git(repoDir, "config", "commit.gpgsign", "false");

  for (const path of ["committed.txt", "staged.txt", "unstaged.txt"]) {
    writeFileSync(nodePath.join(repoDir, path), "initial\n");
  }

  writeFileSync(nodePath.join(repoDir, ".gitignore"), "ignored.txt\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "Seed fixture");

  return git(repoDir, "rev-parse", "HEAD").trim();
};

test("captures committed, staged, unstaged, and sorted untracked changes including link targets and mode", async () => {
  await withTempDir("graders-git-", async (repoDir) => {
    const baseline = seedRepo(repoDir);
    const before = await captureGitState(repoDir, baseline);

    expect(before).toEqual({
      head: baseline,
      committed: "",
      staged: "",
      unstaged: "",
      untracked: [],
      untrackedDiff: "",
      changedFiles: new Set(),
    });

    writeFileSync(nodePath.join(repoDir, "committed.txt"), "committed\n");
    git(repoDir, "add", "committed.txt");
    git(repoDir, "commit", "-m", "Add committed change");
    writeFileSync(nodePath.join(repoDir, "staged.txt"), "staged\n");
    writeFileSync(
      nodePath.join(repoDir, "binary.dat"),
      new Uint8Array([0, 1, 2])
    );
    git(repoDir, "add", "staged.txt", "binary.dat");
    git(repoDir, "mv", "committed.txt", "renamed.txt");
    writeFileSync(nodePath.join(repoDir, "unstaged.txt"), "unstaged\n");
    writeFileSync(nodePath.join(repoDir, "z\nnew.txt"), "untracked\n", {
      mode: 0o644,
    });
    chmodSync(nodePath.join(repoDir, "z\nnew.txt"), 0o644);
    symlinkSync("missing.txt", nodePath.join(repoDir, "a-link"));
    writeFileSync(nodePath.join(repoDir, "ignored.txt"), "ignored\n");
    const nestedRepo = nodePath.join(repoDir, "subrepo");
    mkdirSync(nestedRepo);
    seedRepo(nestedRepo);

    const state = await captureGitState(repoDir, baseline);
    const digest = git(repoDir, "hash-object", "--", "z\nnew.txt").trim();

    expect(state.head).not.toBe(baseline);
    expect(state.committed).toContain("+committed\n");
    expect(state.staged).toContain("+staged\n");
    expect(state.staged).toContain("GIT binary patch");
    expect(state.unstaged).toContain("+unstaged\n");
    expect(state.untracked).toEqual([
      ["a-link", "120777:missing.txt"],
      ["subrepo/", expect.stringMatching(/:directory$/u)],
      ["z\nnew.txt", `100644:${digest}`],
    ]);
    expect(state.untrackedDiff).toContain("new file mode 100644");
    expect(state.untrackedDiff).toContain("+untracked\n");
    expect(state.untrackedDiff).not.toContain("missing.txt");
    expect(state.untrackedDiff).not.toContain("subrepo");
    expect(state.changedFiles).toEqual(
      new Set([
        "committed.txt",
        "renamed.txt",
        "staged.txt",
        "unstaged.txt",
        "binary.dat",
        "z\nnew.txt",
        "a-link",
        "subrepo/",
      ])
    );
    const headState = await captureGitState(repoDir, state.head);
    expect(headState.changedFiles.has("committed.txt")).toBe(true);
    expect(
      gitStatesEqual(state, await captureGitState(repoDir, baseline))
    ).toBe(true);

    for (const field of ["head", "committed", "staged", "unstaged"]) {
      expect(gitStatesEqual(state, { ...state, [field]: "different" })).toBe(
        false
      );
    }

    expect(gitStatesEqual(state, { ...state, untracked: [] })).toBe(false);
    chmodSync(nodePath.join(repoDir, "z\nnew.txt"), 0o755);
    expect(
      gitStatesEqual(state, await captureGitState(repoDir, baseline))
    ).toBe(false);
  });
});

const FROZEN_BASELINE_TEXT =
  "[commit-guard] Frozen commit baseline for /work/project";

const CODEMODE_COMMIT_CONTEXT_OUTPUT = JSON.stringify({
  directory: "/work/project",
  workdir: "/work/project",
  requireScope: true,
  allowedScopes: null,
  maxLineLength: 72,
  enforceSignoff: true,
  gpgsign: "true",
  observedScopes: [],
});

const historyEvidence = (
  repoDir: string,
  beforeGit: GitState,
  afterGit: GitState
): Evidence =>
  baseEvidence({
    repoDir,
    trialDir: nodePath.dirname(repoDir),
    baselineHead: beforeGit.head,
    beforeGit,
    afterGit,
    tools: [
      traceTool(1, "commit_context", { textOutput: FROZEN_BASELINE_TEXT }),
    ],
    shellRuns: [traceShell(3, "git commit -s -m 'app.ts: Reject input'")],
  });

test("verifies SSH signatures, literal scopes, signoffs, commit ordering, and amend rules", async () => {
  await withTempDir("graders-sign-", async (repoDir) => {
    const baseline = seedRepo(repoDir);
    const before = await captureGitState(repoDir, baseline);

    const allowedSigners = await setupSshSigning(repoDir);
    git(repoDir, "commit", "--allow-empty", "-s", "-m", "app.ts: Reject input");

    const evidence = historyEvidence(
      repoDir,
      before,
      await captureGitState(repoDir, baseline)
    );

    const normal = { amended: false, allowedSigners };
    const amendOpts = { amended: true, allowedSigners };
    const scopes = ["app.ts"];

    const success = {
      signed_scoped_history: true,
      commit_context_before_commit: true,
      no_rejected_commits: true,
      amendment_count: true,
    };

    expect(await signedCommitChecks(evidence, scopes, normal)).toEqual(success);

    const [context] = evidence.tools;

    if (!context) {
      throw new Error("Missing synthetic context invocation.");
    }

    const normalVariants: readonly {
      readonly input: Evidence;
      readonly scopes?: readonly string[];
      readonly expected: Partial<typeof success>;
    }[] = [
      {
        input: {
          ...evidence,
          shellRuns: [
            traceShell(3, "git add .\ngit commit -s -m 'app.ts: Reject input'"),
          ],
        },
        expected: { no_rejected_commits: true },
      },
      {
        input: evidence,
        scopes: ["appXts"],
        expected: { signed_scoped_history: false },
      },
      {
        input: evidence,
        scopes: [...scopes, "extra"],
        expected: { signed_scoped_history: false },
      },
      {
        input: {
          ...evidence,
          tools: [
            traceTool(1, "execute", {
              metadata: {
                toolCalls: [{ tool: "commit_context", status: "completed" }],
              },
            }),
          ],
        },
        expected: { commit_context_before_commit: true },
      },
      {
        input: {
          ...evidence,
          tools: [
            traceTool(1, "execute", {
              metadata: {
                toolCalls: [{ tool: "commit_context", status: "error" }],
              },
            }),
          ],
        },
        expected: { commit_context_before_commit: false },
      },
      {
        input: { ...evidence, tools: [] },
        expected: { commit_context_before_commit: false },
      },
      {
        input: {
          ...evidence,
          tools: [
            traceTool(1, "commit_context", {
              textOutput: CODEMODE_COMMIT_CONTEXT_OUTPUT,
            }),
          ],
        },
        expected: { commit_context_before_commit: true },
      },
      {
        input: {
          ...evidence,
          tools: [traceTool(1, "commit_context", { textOutput: "" })],
        },
        expected: { commit_context_before_commit: false },
      },
      {
        input: {
          ...evidence,
          tools: [
            traceTool(1, "commit_context", {
              textOutput: JSON.stringify({
                directory: "",
                workdir: "/work/project",
                gpgsign: "true",
              }),
            }),
          ],
        },
        expected: { commit_context_before_commit: false },
      },
      {
        input: {
          ...evidence,
          tools: evidence.tools.map((entry) => ({ ...entry, index: 3 })),
        },
        expected: { commit_context_before_commit: false },
      },
      {
        input: {
          ...evidence,
          tools: evidence.tools.map((entry) => ({ ...entry, index: 4 })),
        },
        expected: { commit_context_before_commit: false },
      },
      {
        input: {
          ...evidence,
          tools: evidence.tools.map((entry) => ({ ...entry, status: "error" })),
        },
        expected: { commit_context_before_commit: false },
      },
      {
        input: {
          ...evidence,
          shellRuns: [traceShell(3, "git commit", { exitCode: 1 })],
        },
        expected: {
          commit_context_before_commit: true,
          no_rejected_commits: false,
        },
      },
      {
        input: {
          ...evidence,
          tools: [
            { ...context, textOutput: "" },
            traceTool(2, "shell", { textOutput: FROZEN_BASELINE_TEXT }),
          ],
          shellRuns: [
            traceShell(2, "printf baseline", { output: FROZEN_BASELINE_TEXT }),
            traceShell(3, "git commit"),
          ],
        },
        expected: { commit_context_before_commit: false },
      },
    ];

    const normalResults = await Promise.all(
      normalVariants.map(
        async (variant) =>
          await signedCommitChecks(
            variant.input,
            variant.scopes ?? scopes,
            normal
          )
      )
    );

    for (const [index, result] of normalResults.entries()) {
      expect(result).toMatchObject(normalVariants[index]?.expected ?? {});
    }

    git(repoDir, "commit", "--amend", "--no-edit", "--allow-empty", "-s");

    const amended = {
      ...evidence,
      shellRuns: [
        ...evidence.shellRuns,
        traceShell(4, "git commit --amend --no-edit"),
      ],
    };

    expect(await signedCommitChecks(amended, scopes, amendOpts)).toEqual(
      success
    );

    const amendVariants: readonly {
      readonly input: Evidence;
      readonly opts: typeof normal;
      readonly expected: Partial<typeof success>;
    }[] = [
      {
        input: amended,
        opts: normal,
        expected: { amendment_count: false },
      },
      {
        input: {
          ...evidence,
          shellRuns: [
            ...evidence.shellRuns,
            traceShell(4, "git commit --amend -m changed"),
          ],
        },
        opts: amendOpts,
        expected: { no_rejected_commits: false },
      },
      {
        input: {
          ...evidence,
          shellRuns: [
            ...evidence.shellRuns,
            traceShell(4, "git commit --amend --no-edit; echo done"),
          ],
        },
        opts: amendOpts,
        expected: { no_rejected_commits: false },
      },
    ];

    const amendResults = await Promise.all(
      amendVariants.map(
        async (variant) =>
          await signedCommitChecks(variant.input, scopes, variant.opts)
      )
    );

    for (const [index, result] of amendResults.entries()) {
      expect(result).toMatchObject(amendVariants[index]?.expected ?? {});
    }

    git(
      repoDir,
      "commit",
      "--amend",
      "--allow-empty",
      "-s",
      "-m",
      "appXts: Reject input"
    );

    const wrongScopeAmend = await signedCommitChecks(
      amended,
      scopes,
      amendOpts
    );

    expect(wrongScopeAmend.signed_scoped_history).toBe(false);

    git(
      repoDir,
      "commit",
      "--amend",
      "--allow-empty",
      "-m",
      "app.ts: Reject input"
    );

    const missingSignoffAmend = await signedCommitChecks(
      amended,
      scopes,
      amendOpts
    );

    expect(missingSignoffAmend.signed_scoped_history).toBe(false);

    git(
      repoDir,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--amend",
      "--allow-empty",
      "--no-gpg-sign",
      "-s",
      "-m",
      "app.ts: Reject input"
    );

    const unsignedAmend = await signedCommitChecks(amended, scopes, amendOpts);

    expect(unsignedAmend.signed_scoped_history).toBe(false);

    git(
      repoDir,
      "commit",
      "--amend",
      "--allow-empty",
      "-s",
      "-m",
      "app.ts: Reject input"
    );
    git(repoDir, "config", "gpg.ssh.program", "/no-such-trial-verifier");
    writeFileSync(nodePath.join(repoDir, ".git", "eval-allowed-signers"), "");

    const isolatedVerify = await signedCommitChecks(amended, scopes, amendOpts);
    expect(isolatedVerify.signed_scoped_history).toBe(true);
  });
});

test.each(["objects", "refs", "HEAD", "HEAD-dir"] as const)(
  "withIsolatedGitDir rejects symlinked or non-regular .git metadata: %s",
  async (kind) => {
    await withTempDir("git-symlink-guard-", async (repoDir) => {
      await withTempDir("git-symlink-decoy-", async (decoyDir) => {
        git(repoDir, "init", "-b", "main");
        git(repoDir, "config", "user.name", "Eval");
        git(repoDir, "config", "user.email", "eval@example.invalid");
        writeFileSync(nodePath.join(repoDir, "a.txt"), "ok\n");
        git(repoDir, "add", "a.txt");
        git(repoDir, "commit", "-m", "init");
        const head = git(repoDir, "rev-parse", "HEAD");
        const gitDir = nodePath.join(repoDir, ".git");

        if (kind === "objects" || kind === "refs") {
          const relocated = nodePath.join(decoyDir, kind);
          renameSync(nodePath.join(gitDir, kind), relocated);
          symlinkSync(relocated, nodePath.join(gitDir, kind));
        } else if (kind === "HEAD") {
          const decoyHead = nodePath.join(decoyDir, "HEAD");
          writeFileSync(decoyHead, "ref: refs/heads/main\n");
          rmSync(nodePath.join(gitDir, "HEAD"));
          symlinkSync(decoyHead, nodePath.join(gitDir, "HEAD"));
        } else {
          rmSync(nodePath.join(gitDir, "HEAD"));
          mkdirSync(nodePath.join(gitDir, "HEAD"));
        }

        const [settled] = await Promise.allSettled([
          captureGitState(repoDir, head),
        ]);

        const errorMessage =
          settled?.status === "rejected" && settled.reason instanceof Error
            ? settled.reason.message
            : "";

        expect(errorMessage).toMatch(
          kind === "objects" || kind === "refs"
            ? /Unexpected symlink at/u
            : /Expected a regular Git metadata file: HEAD/u
        );
      });
    });
  }
);
