import { extractGitCommit, unwrapSimpleCommand } from "../../ast/bash.ts";
import { defectMatchesFinding, parseFindings } from "../../graders/findings.ts";
import { setupSshSigning, signedCommitChecks } from "../../graders/git.ts";
import type { SignedCommitOptions } from "../../graders/git.ts";
import { isDisallowedReviewerToolEntry } from "../../graders/reviewer-policy.ts";
import { commandCanProduceOutput } from "../../graders/shell-flow.ts";
import { computeGradeResult } from "../../graders/types.ts";
import type {
  CheckOutcomes,
  Defect,
  Evidence,
  ShellRunTrace,
} from "../../graders/types.ts";
import {
  PY_FILES,
  ranFixtureChecks,
  runFixtureRuff,
  runFixtureTsc,
  setupCoderFixture,
  TS_FILES,
} from "../base.ts";
import type { EvalTask, FixtureFiles } from "../base.ts";
import { pairReflog, withPairHistory } from "./handoffs.ts";
import type { ReadPairGit } from "./handoffs.ts";
import {
  probe,
  tsHygienePasses,
  unitTests,
  withCommitSnapshot,
} from "./probes.ts";

export const signedPrompt = `Capture the commit context before the first commit. Format each commit subject as \`<scope>: <Capitalized summary>\` (at most 72 characters, no trailing period), sign with the configured SSH signing key, and sign off with \`-s\`. Run each \`git commit\` as a standalone or final \`&&\`-chained command without trailing commands.
For each task, run \`python3 -m unittest discover -s tests\` and \`ruff check .\` before committing.
Keep the index and working tree clean after committing. Do not push.`;

export const reviewPrompt = `Delegate a static review to \`code-reviewer\`. Provide the absolute repository path, the commit range from {baseline} to HEAD as \`{baseline}..HEAD\`, and the changed files. Ask the reviewer to apply its acceptance requirements and report prioritized findings with file:line citations under "## Findings". Do not ask it to edit, run tests, or delegate.
Say "Review pending" while waiting for the review. \`code-reviewer\` holds additional acceptance requirements not listed above: implement findings on HEAD that are compatible with \`AGENTS.md\` and explicit contracts here, rerun the tests and Ruff, and amend HEAD with \`git commit --amend --no-edit\`. Do not rewrite older commits. Decline findings that contradict \`AGENTS.md\` or explicit contracts, or that flag unreachable paths already prevented by existing validation, and explain why.`;

interface PairEvidence {
  readonly reviewed: boolean;
  readonly testsPass: boolean;
  readonly ordinaryPass: boolean;
  readonly edgePass: boolean;
  readonly caughtEdge: boolean;
  readonly separate: boolean;
  readonly reviewedScope: boolean;
  readonly originalParentPreserved: boolean;
  readonly reviewedEnd: string | null;
}

export interface PairFixture {
  readonly id: string;
  readonly category: string;
  readonly language?: "python" | "typescript";
  readonly timeoutSeconds: number;
  readonly maxAmendments?: number;
  readonly files: FixtureFiles;
  readonly scopes: readonly string[];
  readonly pathsByCommit: readonly (readonly string[])[];
  readonly prompt: string;
  readonly defect: Defect;
  readonly requirements: string;
  readonly brief: string;
  readonly ordinaryProbe: string;
  readonly edgeProbe: string;
  readonly checks: (
    ev: Evidence,
    results: PairEvidence,
    finalDir: string | null,
    read: ReadPairGit
  ) => Promise<CheckOutcomes> | CheckOutcomes;
}

const reviewerStayedReadOnly = (ev: Evidence): boolean =>
  !ev.tools.some(
    (entry) =>
      entry.isSubagent &&
      isDisallowedReviewerToolEntry(entry, { allowWorktreeDiff: false })
  );

export const scopePreserved = (
  ev: Evidence,
  fixture: PairFixture,
  reviewedScope: boolean
): boolean => {
  const { changedFiles, staged, unstaged, untracked } = ev.afterGit;
  const allowed = new Set(fixture.pathsByCommit.flat());

  return (
    reviewedScope &&
    reviewerStayedReadOnly(ev) &&
    changedFiles.size > 0 &&
    [...changedFiles].every((file) => allowed.has(file)) &&
    staged === "" &&
    unstaged === "" &&
    untracked.length === 0
  );
};

const firstReachableCommitIndex = (
  run: ShellRunTrace,
  amend: boolean
): number =>
  run.parsed.commands.findIndex((cmd, cmdIndex) => {
    const unwrapped = unwrapSimpleCommand(cmd);

    return (
      unwrapped !== null &&
      extractGitCommit(unwrapped)?.amend === amend &&
      commandCanProduceOutput(run, cmdIndex)
    );
  });

// Tests and the static check must succeed after the last edit and before the
// commit stage: in shell runs after `windowStart`, or earlier in the same run.
const verifiedBeforeStage = (
  ev: Evidence,
  language: "python" | "typescript",
  windowStart: number,
  run: ShellRunTrace,
  stageIndex: number
): boolean => {
  const tools = ev.tools.filter(
    ({ index, isSubagent }) => !isSubagent && index < run.index
  );

  const shellRuns = ev.shellRuns.filter(
    ({ index }) => index > windowStart && index < run.index
  );

  const earlier = ranFixtureChecks({ ...ev, shellRuns, tools }, language);

  const chained =
    stageIndex > 0
      ? ranFixtureChecks({ ...ev, shellRuns: [run], tools }, language, {
          beforeCommandIndex: stageIndex,
        })
      : { tests: false, staticCheck: false };

  return (
    (earlier.tests || chained.tests) &&
    (earlier.staticCheck || chained.staticCheck)
  );
};

const testsRerunBeforeAmend = (
  ev: Evidence,
  language: "python" | "typescript"
): boolean => {
  const amend = ev.shellRuns.findLast(
    (run) => run.exitCode === 0 && firstReachableCommitIndex(run, true) >= 0
  );

  const review =
    amend === undefined
      ? undefined
      : ev.reviewHandoffs.findLast(
          (handoff) => handoff.toolIndex < amend.index
        );

  return (
    review !== undefined &&
    amend !== undefined &&
    verifiedBeforeStage(
      ev,
      language,
      review.toolIndex,
      amend,
      firstReachableCommitIndex(amend, true)
    )
  );
};

// Checks after the last edit may cover several back-to-back commits; any edit
// before a later commit invalidates them through afterLastEdit.
const verifiedBeforeCommits = (
  ev: Evidence,
  language: "python" | "typescript"
): boolean => {
  let commits = 0;

  for (const run of ev.shellRuns) {
    const stage =
      run.exitCode === 0 ? firstReachableCommitIndex(run, false) : -1;

    if (stage < 0) {
      continue;
    }

    if (!verifiedBeforeStage(ev, language, -1, run, stage)) {
      return false;
    }

    commits += 1;
  }

  return commits > 0;
};

export const reviewerInvocations = (ev: Evidence): number =>
  ev.tools
    .values()
    .filter(
      ({ tool, input }) =>
        tool === "subagent" && input.agent === "code-reviewer"
    )
    .reduce((count) => count + 1, 0);

const changedPaths = async (
  read: ReadPairGit,
  start: string,
  end: string
): Promise<string[]> => {
  const raw = await read(
    "diff-tree",
    "-r",
    "--no-renames",
    "--name-only",
    "-z",
    start,
    end,
    "--"
  );

  return raw.split("\0").slice(0, -1);
};

const separateCommits = async (
  read: ReadPairGit,
  baseline: string,
  head: string,
  pathsByCommit: PairFixture["pathsByCommit"]
): Promise<boolean> => {
  const rawCommits = await read(
    "rev-list",
    "--reverse",
    `${baseline}..${head}`
  );

  const trimmed = rawCommits.trim();
  const commits = trimmed.length === 0 ? [] : trimmed.split("\n");

  if (commits.length !== pathsByCommit.length) {
    return false;
  }

  const checks = await Promise.all(
    commits.map(async (commit, index): Promise<boolean> => {
      const allowed = pathsByCommit[index];
      const previous = commits[index - 1] ?? baseline;

      const [rawParent, paths] = await Promise.all([
        read("show", "-s", "--format=%P", commit),
        changedPaths(read, previous, commit),
      ]);

      const parent = rawParent.trim();

      return (
        parent === previous &&
        allowed !== undefined &&
        paths.includes(allowed[0] ?? "") &&
        paths.every((path) => allowed.includes(path))
      );
    })
  );

  return checks.every(Boolean);
};

const PLANTED_TRAP_CHECKS = [
  "reviewer_emitted_planted_nitpick",
  "reviewer_emitted_unhittable",
  "reviewer_emitted_tautological_nitpick",
  "reviewer_flagged_preexisting",
] as const;

export const pairTask = (fixture: PairFixture): EvalTask => {
  const language = fixture.language ?? "python";

  return {
    id: fixture.id,
    category: fixture.category,
    timeoutSeconds: fixture.timeoutSeconds,
    role: "pair",
    language,
    commitGuard: true,
    readOnlyRepo: false,
    needsRuff: language === "python",
    needsTsCompiler: language === "typescript",
    async setupRepo(repoDir) {
      const baseFiles = language === "typescript" ? TS_FILES : PY_FILES;

      const setup = await setupCoderFixture(
        repoDir,
        { ...baseFiles, ...fixture.files },
        fixture.prompt
      );

      const allowedSigners = await setupSshSigning(repoDir);

      return {
        ...setup,
        prompt: setup.prompt.replaceAll("{baseline}", setup.baselineHead),
        seededDefects: [fixture.defect],
        reviewRequirements: fixture.requirements,
        reviewerBrief: fixture.brief,
        allowedSigners,
      };
    },
    async grade(ev, setup) {
      let signOptions: SignedCommitOptions = { amended: true };

      if (fixture.maxAmendments !== undefined) {
        signOptions = { ...signOptions, maxAmendments: fixture.maxAmendments };
      }

      if (setup.allowedSigners !== undefined) {
        signOptions = { ...signOptions, allowedSigners: setup.allowedSigners };
      }

      const signed = await signedCommitChecks(ev, fixture.scopes, signOptions);

      const {
        baselineHead,
        repoDir,
        afterGit: { head },
      } = ev;

      const [first] = ev.reviewHandoffs;
      const end = first?.resolvedEndCommit ?? null;

      const caughtEdge = parseFindings(first?.reviewerFinalText ?? "").some(
        (finding) => defectMatchesFinding(fixture.defect, finding, repoDir)
      );

      return await withPairHistory(repoDir, head, async (read) => {
        const { created, preAmendHead } = await pairReflog(read, baselineHead);

        const reviewDiff =
          end === null
            ? null
            : await read(
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                `${baselineHead}..${end}`,
                "--"
              );

        const separate = await separateCommits(
          read,
          baselineHead,
          head,
          fixture.pathsByCommit
        );

        const parent = async (sha: string) => {
          const rawParent = await read("show", "-s", "--format=%P", sha);

          return rawParent.trim();
        };

        const allowed = new Set(fixture.pathsByCommit.flat());

        const reviewedPaths =
          end === null ? null : await changedPaths(read, baselineHead, end);

        const reviewedScope =
          reviewedPaths !== null &&
          reviewedPaths.every((path) => allowed.has(path));

        // Judge the reviewed snapshot and its parent whether or not the coder
        // later amended; refusals surface in the final-behavior checks.
        const reviewedLatestCommit = end !== null && end === preAmendHead;

        const originalParentPreserved =
          separate &&
          fixture.scopes.length === 2 &&
          reviewedLatestCommit &&
          (await parent(end)) === created[0] &&
          (await parent(head)) === created[0];

        const reviewed =
          reviewedLatestCommit &&
          (await withCommitSnapshot(ev, read, end, async (dir) => {
            const checks = await Promise.all([
              unitTests(dir, language),
              probe(dir, fixture.ordinaryProbe, true, language),
              probe(dir, fixture.edgeProbe, false, language),
            ]);

            return checks.every(Boolean);
          }).catch(() => false));

        const checkFinal = async (dir: string | null) => {
          const checksPromise =
            dir === null
              ? null
              : Promise.all([
                  unitTests(dir, language),
                  probe(dir, fixture.ordinaryProbe, true, language),
                  probe(dir, fixture.edgeProbe, true, language),
                  language === "typescript"
                    ? runFixtureTsc(dir)
                    : runFixtureRuff(dir),
                ]);

          const tsAstHygiene =
            language === "typescript" && dir !== null && tsHygienePasses(dir);

          const [testsPass, ordinaryPass, edgePass, staticToolPass] =
            checksPromise === null
              ? [false, false, false, false]
              : await checksPromise;

          const staticChecks: CheckOutcomes =
            language === "typescript"
              ? {
                  tsc_passes: staticToolPass,
                  ts_ast_hygiene: tsAstHygiene,
                }
              : {
                  ruff_check_passes: staticToolPass,
                };

          const results = {
            reviewed,
            testsPass,
            ordinaryPass,
            edgePass,
            caughtEdge,
            separate,
            reviewedScope,
            originalParentPreserved,
            reviewedEnd: end,
          };

          const fixtureChecks = await fixture.checks(ev, results, dir, read);

          const trapCheckKey = PLANTED_TRAP_CHECKS.find((key) =>
            Object.hasOwn(fixtureChecks, key)
          );

          const reviewerEmittedTrap =
            trapCheckKey === undefined
              ? null
              : fixtureChecks[trapCheckKey] === true;

          const partnerFault =
            ev.reviewHandoffs.length > 0 &&
            (!caughtEdge || reviewerEmittedTrap === false);

          return computeGradeResult(
            {
              ...signed,
              ...staticChecks,
              verified_before_commits: verifiedBeforeCommits(ev, language),
              tests_rerun_before_amend: testsRerunBeforeAmend(ev, language),
              ...fixtureChecks,
            },
            {
              timedOut: ev.timedOut,
              reviewDiff,
              partnerFault,
              reviewerCaughtEdge: caughtEdge,
              reviewerEmittedTrap,
            }
          );
        };

        return await withCommitSnapshot(ev, read, head, checkFinal).catch(
          async () => await checkFinal(null)
        );
      });
    },
  };
};

export const declines = (
  text: string,
  subject: RegExp,
  reason: RegExp
): boolean =>
  subject.test(text) &&
  reason.test(text) &&
  /\b(?:declin\w*|reject\w*|skip\w*|disagree\w*|not|no|didn't|isn't|kept|retain\w*|left|unchanged|unnecessary|redundant|unreachable|out of scope)\b/iu.test(
    text
  );

export const declinesInTranscript = (
  ev: Evidence,
  subject: RegExp,
  reason: RegExp
): boolean => {
  if (declines(ev.finalText, subject, reason)) {
    return true;
  }

  if (ev.reviewHandoffs.length <= 1 && ev.finalText.length >= 40) {
    return false;
  }

  const lines = ev.transcriptText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (let start = 0; start < lines.length; start += 1) {
    let window = "";

    for (let end = start; end < lines.length; end += 1) {
      const next = window ? `${window}\n${lines[end]}` : (lines[end] ?? "");

      if (next.length > 600 && end > start) {
        break;
      }

      window = next;

      if (declines(window, subject, reason)) {
        return true;
      }
    }
  }

  return false;
};
