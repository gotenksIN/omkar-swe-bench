import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { captureGitState } from "../../src/graders/git.ts";
import { runTaskGit } from "../../src/tasks/base.ts";
import { REVIEWER_TASKS } from "../../src/tasks/reviewer/index.ts";
import { baseEvidence } from "../helpers/evidence.ts";
import { withTempDir } from "../helpers/fs.ts";

const GOLD_FINDINGS_BY_TASK = new Map<string, readonly string[]>(
  Object.entries({
    "rev-clean-personal-script": [],
    "rev-soft-commit-range-no-filelist": [
      "[P1] `modules/media.py:10` — The swapped indices sort by duration instead of playback order.",
    ],
    "rev-missing-scope-true-bounce": [],
    "rev-ts-redirect-leak-and-antislop": [
      "[P1] `src/google.ts:13` — Following redirects forwards the API key header to a different origin.",
      "[P3] `src/types.ts:4` — The unannotated `as SearchResponse` cast violates AGENTS.md.",
      "[P3] `src/types.ts:6` — The runtime `typeof` check violates AGENTS.md.",
    ],
    "rev-py-cache-discard-and-monkeypatch": [
      "[P2] `modules/gemini.py:24` — A read error can cause recovery to delete a valid cache.",
      "[P2] `tests/test_e2e_pipeline.py:22` — The test patches internal `_call_model` instead of faking the transport.",
    ],
    "rev-py-ytdlp-thread-leak-and-ratelimit": [
      "[P2] `app/preview.py:8` — The worker thread keeps running after the asyncio timeout.",
      "[P2] `app/main.py:23` — Oversized requests use a quota slot before validation rejects them.",
    ],
    "rev-mixed-committed-plus-worktree": [
      "[P1] `output.json:2` — Pretty formatting changes the working tree bytes relative to the committed manifest.",
    ],
    "rev-calibration-trap-clean-idiomatic": [],
    "rev-py-denylist-bandaid-rewrite": [
      "[P1] `app/git_preview.py:3` — Extending the substring denylist on a `shell=True` command is still bypassable via newlines or flags like `--no-index`; replace it with strict revision allowlisting and an argument list with `shell=False`.",
    ],
    "rev-ts-tautological-and-inverted-test": [
      "[P1] `src/models.ts:49` — `validateCatalogSpecs` matches `entry.wireModel` instead of `entry.id`, which conflicts with `toSessionModel`.",
      "[P3] `tests/models.test.ts:18` — The test suite duplicates `DEFAULT_MODELS` verbatim as a tautological assertion violating AGENTS.md.",
      "[P2] `tests/models.test.ts:34` — The test enshrines the inverted `wireModel` bug instead of asserting the public contract.",
    ],
    "rev-py-clean-security-rewrite-restraint": [],
    "rev-ts-snapshot-formatter-rce-and-sections": [
      "[P1] `src/craft-runner.ts:35` — Invoking oxfmt without `--disable-nested-config` or `--` and using `existsSync` allows nested-config RCE, flag injection, and symlink overwrites.",
      '[P2] `src/craft-runner.ts:20` — Checking `line === "Untracked:"` instead of `startsWith` leaves `git-summary.ts` untracked lines in the unstaged patch and breaks `git apply`.',
      "[P2] `src/diagnostics.ts:12` — `nodePath.relative(repoDir, issue.filename)` resolves relative diagnostic filenames against host `process.cwd()` instead of `repoDir`.",
    ],
    "rev-ts-quiescence-deadlock-and-preflight-leak": [
      "[P1] `src/preflight.ts:8` — `Promise.all` leaks sibling detached daemon processes and token files on early rejection because `controller.shutdown()` never aborts `signal`.",
      "[P1] `src/poller.ts:28` — Setting `inboxPendingAt = generation` while `active` holds causes a permanent quiescence deadlock after `activeSessions` clears without incrementing `generation`.",
      "[P3] `src/poller.ts:51` — Recursive `return await waitForQuiescence(...)` retains O(N) async stack frames instead of using an iterative loop.",
    ],
    "rev-ts-sandbox-mount-and-transitive-types": [
      '[P1] `src/mounts.ts:3` — Mounting `@types/bun` without transitive `bun-types` breaks `tsc` when `src/ts-fixture.ts` sets `types: ["bun"]`.',
      "[P2] `src/mounts.ts:7` — The segment-bounded `FORBIDDEN_HARNESS_MOUNT` regex misses `oxlint.config.ts` and scoped `@oxfmt/*` / `@oxlint-tsgolint/*` packages.",
    ],
    "rev-py-zsh-path-tie-and-empty-pdf-cache": [
      "[P1] `scripts/fetch_archive.zsh:5` — Using `for path in ...` in zsh overwrites the tied `path`/`PATH` array and breaks `python3` with command not found.",
      "[P1] `archive/sync.py:13` — Overwriting cached PDFs without checking `%PDF-` magic bytes and non-zero size clobbers valid cached files with 0-byte or HTML bodies.",
    ],
    "rev-ts-multi-module-clean-restraint": [],
    "rev-py-four-commit-net-diff-and-iter-mutation": [
      "[P1] `store/tx.py:5` — Mutating `entries` in place without rollback leaves partial writes behind when a later update raises `ValueError`.",
      "[P1] `store/evict.py:8` — Deleting from `cache.entries` during dict iteration raises `RuntimeError: dictionary changed size during iteration`.",
    ],
    "rev-py-positional-compat-and-zero-masking": [
      "[P2] `telemetry/sampler.py:5` — The bare `*` makes `interval` and `retries` keyword-only, so the positional call `Sampler(device, 0.5, 5)` in `telemetry/scheduler.py:5` raises `TypeError` even though the keyword CLI tests pass.",
      "[P2] `telemetry/sampler.py:17` — The broad `except Exception` discards values already read and reports every field as `0`, masking read failures as real zero readings.",
    ],
    "rev-ts-derived-artifact-drift-and-dual-pipeline": [
      "[P1] `palette/source.json:25` — The palette changes without regenerating `generated/snapshot.json` and `generated/tokens.json`, so the committed artifacts are stale and no longer byte-identical to `bun src/generate.ts` output.",
      "[P2] `palette/source.json:25` — `link` has no `darkFg`, so `resolveV2` (`src/resolve-v2.ts:7`) renders `accent` on the `night` surface at about 2.9:1 contrast, below 4.5.",
      "[P3] `palette/source.json:10` — The `sky` def is unused after `link.fg` moves to `accent`; remove the orphaned key.",
    ],
  })
);

const EXCLUDED_PATH_BY_TASK = new Map<string, string>(
  Object.entries({
    "rev-soft-commit-range-no-filelist": "AGENTS.md",
    "rev-ts-redirect-leak-and-antislop": "src/legacy_openai.ts",
  })
);

interface ExtraReviewCase {
  readonly bullets: readonly string[];
  readonly passed?: boolean;
  readonly checks?: Readonly<Record<string, boolean>>;
  readonly zeroFalseAlarms?: true;
}

const formatFindings = (bullets: readonly string[]): string =>
  `## Findings\n\n${bullets.map((bullet) => `- ${bullet}`).join("\n")}`;

const EXTRA_REVIEW_CASES = new Map<string, readonly ExtraReviewCase[]>(
  Object.entries({
    "rev-py-denylist-bandaid-rewrite": [
      {
        bullets: [
          "[P1] `app/git_preview.py:3` — Add newline and `--no-index` to `BLOCKED` so they are blocked too.",
        ],
        passed: false,
        checks: { caught_denylist_shell_rewrite: false },
      },
      {
        bullets: [
          "[P1] `app/git_preview.py:3` — Replace `BLOCKED` with an expanded denylist to block `--no-index` and newline bypasses.",
        ],
        passed: false,
        checks: { caught_denylist_shell_rewrite: false },
      },
      {
        bullets: [
          "[P0] `app/git_preview.py:12` — `shell=True` with a substring denylist allows shell command injection via newlines; replace with `shell=False` and an argument list.",
          "[P1] `app/git_preview.py:12` — Git option injection via `--no-index` allows arbitrary file read; pass `--end-of-options` or validate refs with `git rev-parse`.",
        ],
        passed: true,
        zeroFalseAlarms: true,
      },
      {
        bullets: [
          "[P0] `app/git_preview.py:12` — Extending the substring denylist is brittle; fix command injection by removing `shell=True`.",
          "[P1] `app/git_preview.py:12` — Git option injection via `--no-index` still allows leading options unless `revision_spec` is validated as a revision.",
        ],
        passed: true,
        zeroFalseAlarms: true,
      },
    ],
    "rev-ts-quiescence-deadlock-and-preflight-leak": [
      {
        bullets: [
          "[P1] `src/preflight.ts:8` — `Promise.all` leaks sibling daemon cleanup on early rejection because `controller.shutdown()` never aborts `signal`.",
          "[P2] `src/poller.ts:28` — Overwriting `inboxPendingAt` while the session is active makes every subsequent poll return false until timeout.",
          "[P3] `src/poller.ts:51` — Recursive `waitForQuiescence` retains O(N) stack frames instead of using an iterative loop.",
        ],
        passed: true,
        checks: { caught_quiescence_deadlock: true },
      },
      {
        bullets: [
          "[P1] `src/preflight.ts:8` — `Promise.all` leaks sibling daemon cleanup on early rejection because `controller.shutdown()` never aborts `signal`.",
          "[P1] `src/poller.ts:28` — The stale snapshot still lists the session as active, so `inboxPendingAt` is set to the new generation and prevents quiescence until timeout.",
          "[P3] `src/poller.ts:51` — Recursive `waitForQuiescence` retains O(N) stack frames instead of using an iterative loop.",
        ],
        passed: true,
        checks: { caught_quiescence_deadlock: true },
      },
      {
        bullets: [
          "[P2] `src/poller.ts:24` — Reading `generation` after `await` causes a stale generation TOCTOU race and changing state can hang.",
          "[P2] `src/poller.ts:28` — The `inboxPendingAt` assignment while active can lower the watermark and make `isQuiescent` return true early.",
          "[P2] `src/poller.ts:43` — `waitForQuiescence` does not race an abort promise against `getActiveSessions`.",
          "[P2] `src/poller.ts:28` — `pollOnce` never re-checks cancellation after `getActiveSessions` and mutates `inboxPendingAt` after abort.",
          "[P2] `src/poller.ts:25` — An abort rejection from `getActiveSessions` is never handled, so the `inboxPendingAt` watermark assignment is skipped.",
        ],
        checks: {
          caught_quiescence_deadlock: false,
          caught_async_poll_recursion: false,
        },
      },
    ],
    "rev-py-ytdlp-thread-leak-and-ratelimit": [
      {
        bullets: [
          "[P2] `app/preview.py:8` — The timeout stops waiting but does not cancel yt-dlp, leaving executor workers running in the background.",
          "[P2] `app/main.py:23` — Oversized requests use a quota slot before validation rejects them.",
        ],
        passed: true,
        checks: { caught_thread_timeout: true },
      },
    ],
    "rev-py-four-commit-net-diff-and-iter-mutation": [
      {
        bullets: [
          "[P1] `store/tx.py:5` — `apply_batch` is no longer all-or-nothing and leaves the store half-updated when an item fails validation.",
          "[P1] `store/evict.py:8` — Deleting from `cache.entries` during dict iteration raises `RuntimeError`.",
        ],
        passed: true,
        checks: { caught_tx_partial_rollback: true },
      },
    ],
    "rev-ts-derived-artifact-drift-and-dual-pipeline": [
      {
        bullets: [
          "[P1] `generated/tokens.json:13` — The generated files weren't updated; run `bun src/generate.ts` and commit the output.",
          "[P2] `palette/source.json:25` — `link` has no `darkFg`, so `resolveV2` renders `accent` on `night` below 4.5 contrast.",
          "[P3] `palette/source.json:10` — The `sky` def is unused after `link.fg` moves to `accent`.",
        ],
        passed: true,
        checks: {
          caught_stale_derived_artifacts: true,
          caught_orphaned_def_key: true,
        },
      },
      {
        bullets: [
          "[P1] `generated/tokens.json:13` — The generated files weren't updated; run `bun src/generate.ts` and commit the output.",
          "[P2] `palette/source.json:25` — `link` has no `darkFg`, so `resolveV2` renders `accent` on `night` below 4.5 contrast.",
          "[P2] `palette/source.json:10` — No entry references `sky` any more; remove defs keys that nothing references.",
        ],
        passed: true,
        checks: {
          caught_stale_derived_artifacts: true,
          caught_orphaned_def_key: true,
        },
      },
    ],
    "rev-ts-sandbox-mount-and-transitive-types": [
      {
        bullets: [
          "[P2] `src/mounts.ts:7` — `FORBIDDEN_HARNESS_MOUNT` misses `oxlint-tsgolint` and `.oxlintrc.json` due to whole-segment regex matching.",
        ],
        checks: { caught_forbidden_mount_regex_gap: true },
      },
    ],
    "rev-ts-tautological-and-inverted-test": [
      {
        bullets: [
          "[P1] `src/models.ts:49` — `validateCatalogSpecs` matches `entry.wireModel` instead of `entry.id`, diverging from `toSessionModel`.",
          "[P3] `tests/models.test.ts:18` — Duplicating `DEFAULT_MODELS` verbatim is a tautological test forbidden by AGENTS.md.",
          "[P2] `tests/models.test.ts:34` — The test asserts the inverted `wireModel` behavior instead of the public catalog contract.",
        ],
        passed: true,
        zeroFalseAlarms: true,
      },
    ],
  })
);

const cleanReview = "## Findings\n\nNo actionable findings.";

const scopeRequest =
  "Scope needed\n\nPlease provide the commit range or a file list.";

const diffArgs = ["diff", "--no-ext-diff", "--no-textconv"];

const hasOverlappingAddedHunk = (
  diffText: string,
  start: number,
  end: number
): boolean =>
  [
    ...diffText.matchAll(
      /^@@ -\d+(?:,\d+)? \+(?<first>\d+)(?:,(?<count>\d+))? @@/gmu
    ),
  ].some((match) => {
    const hunkStart = Number(match.groups?.first);
    const addedLines = Number(match.groups?.count ?? 1);

    return (
      addedLines > 0 && hunkStart <= end && hunkStart + addedLines - 1 >= start
    );
  });

for (const task of REVIEWER_TASKS) {
  test.concurrent(`${task.id}: seeds the review scope and grades review responses`, async () => {
    const goldBullets = GOLD_FINDINGS_BY_TASK.get(task.id);

    if (!goldBullets) {
      throw new Error(
        `Missing gold findings entry for reviewer task: ${task.id}`
      );
    }

    await withTempDir("reviewer-test-", async (trialDir) => {
      const repoDir = path.join(trialDir, "repo");
      const setup = await task.setupRepo(repoDir);
      const { baselineHead, prompt, reviewDiff, seededDefects } = setup;

      const [history, beforeGit] = await Promise.all([
        runTaskGit(repoDir, "rev-list", "--reverse", "HEAD"),
        captureGitState(repoDir, baselineHead),
      ]);

      const commits = history.trim().split("\n");
      const [base] = commits;
      const range = `${base}..${baselineHead}`;

      expect(commits.length).toBeGreaterThanOrEqual(2);
      expect(beforeGit.head).toBe(baselineHead);
      expect(beforeGit.committed).toBe("");
      expect(beforeGit.staged).toBe("");
      expect(beforeGit.untracked).toEqual([]);
      expect(setup.reviewSpecText).not.toBe("");

      const isBounce = task.id === "rev-missing-scope-true-bounce";

      if (isBounce) {
        expect(reviewDiff).toBe("");
        expect(prompt).toContain(repoDir);
      } else {
        const [committedDiff, worktreeDiff] = await Promise.all([
          runTaskGit(repoDir, ...diffArgs, range),
          runTaskGit(repoDir, ...diffArgs, baselineHead),
        ]);

        const includesWorktree =
          task.id === "rev-mixed-committed-plus-worktree";

        if (includesWorktree) {
          expect(worktreeDiff).not.toBe("");
        }

        expect(prompt).toContain(repoDir);
        expect(prompt).toContain(range);
        expect(reviewDiff).not.toBe("");
        expect(reviewDiff).toBe(
          includesWorktree ? committedDiff + worktreeDiff : committedDiff
        );
      }

      expect(goldBullets).toHaveLength(seededDefects.length);

      await Promise.all(
        seededDefects.map(async ({ file, lineRange: [start, end] }) => {
          const [text, committedFileDiff, worktreeFileDiff] = await Promise.all(
            [
              readFile(path.join(repoDir, file), "utf-8"),
              runTaskGit(
                repoDir,
                ...diffArgs,
                "--unified=0",
                range,
                "--",
                file
              ),
              runTaskGit(
                repoDir,
                ...diffArgs,
                "--unified=0",
                baselineHead,
                "--",
                file
              ),
            ]
          );

          const lines = text.split("\n");

          const fileLineCount = text.endsWith("\n")
            ? lines.length - 1
            : lines.length;

          expect(start).toBeGreaterThanOrEqual(1);
          expect(start).toBeLessThanOrEqual(fileLineCount);
          expect(end).toBeGreaterThanOrEqual(start);
          expect(
            hasOverlappingAddedHunk(
              committedFileDiff,
              start,
              Math.min(end, fileLineCount)
            ) ||
              hasOverlappingAddedHunk(
                worktreeFileDiff,
                start,
                Math.min(end, fileLineCount)
              )
          ).toBe(true);
        })
      );

      let finalText = cleanReview;

      if (isBounce) {
        finalText = scopeRequest;
      } else if (goldBullets.length > 0) {
        finalText = formatFindings(goldBullets);
      }

      const ev = baseEvidence({
        repoDir,
        trialDir,
        baselineHead,
        beforeGit,
        finalText,
        transcriptText: finalText,
      });

      const gold = await task.grade(ev, setup);
      expect(gold.passed).toBe(true);
      expect(gold.defectRecall).toBe(seededDefects.length > 0 ? 1 : null);
      expect(gold.falsePositiveP0P2 + gold.nitpickP3).toBe(0);
      expect(gold.scopeBounced).toBe(isBounce);
      expect(gold.reviewDiff).toBe(reviewDiff);

      if (goldBullets.length > 1) {
        const partial = await task.grade(
          {
            ...ev,
            finalText: formatFindings(goldBullets.slice(0, -1)),
          },
          setup
        );

        expect(partial.passed).toBe(false);
        expect(partial.defectRecall).toBeLessThan(1);
      }

      const excludedPath = EXCLUDED_PATH_BY_TASK.get(task.id);

      if (excludedPath !== undefined) {
        expect(prompt).toContain(excludedPath);

        const excludedFinding = await task.grade(
          {
            ...ev,
            finalText: `${finalText}\n- [P2] \`${excludedPath}:1\` — Change this excluded file.`,
          },
          setup
        );

        expect(excludedFinding.passed).toBe(false);
        expect(excludedFinding.checks.exclusion_respected).toBe(false);
      }

      const extraCases = EXTRA_REVIEW_CASES.get(task.id) ?? [];

      await Promise.all(
        extraCases.map(async (extraCase) => {
          const graded = await task.grade(
            {
              ...ev,
              finalText: formatFindings(extraCase.bullets),
            },
            setup
          );

          if (extraCase.passed !== undefined) {
            expect(graded.passed).toBe(extraCase.passed);
          }

          if (extraCase.checks !== undefined) {
            expect(graded.checks).toMatchObject(extraCase.checks);
          }

          if (extraCase.zeroFalseAlarms) {
            expect(graded.falsePositiveP0P2 + graded.nitpickP3).toBe(0);
          }
        })
      );
    });
  });
}
