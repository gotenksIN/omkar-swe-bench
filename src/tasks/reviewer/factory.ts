import { reviewGrade } from "../../graders/findings.ts";
import type { ReviewSpec, TaskLanguage } from "../../graders/types.ts";
import {
  commitTaskFiles,
  initGitRepo,
  PY_FILES,
  runTaskGit,
  writeFixtureFiles,
} from "../base.ts";
import type { EvalTask, FixtureFiles } from "../base.ts";

export interface ReviewCommit {
  readonly message: string;
  readonly files: FixtureFiles;
}

export interface ReviewFixture {
  readonly id: string;
  readonly category: string;
  readonly language: TaskLanguage;
  readonly spec: ReviewSpec;
  readonly initial: FixtureFiles;
  readonly commits: readonly ReviewCommit[];
  readonly dirty?: FixtureFiles;
  readonly includeWorktree?: true;
  readonly request: string;
}

const applyCommitsSequentially = async (
  repoDir: string,
  commits: readonly ReviewCommit[],
  currentHead: string
): Promise<string> => {
  const [next, ...rest] = commits;

  if (next === undefined) {
    return currentHead;
  }

  await writeFixtureFiles(repoDir, Object.entries(next.files));

  const head = await commitTaskFiles(
    repoDir,
    Object.keys(next.files),
    next.message
  );

  return await applyCommitsSequentially(repoDir, rest, head);
};

export const reviewerTask = (fixture: ReviewFixture): EvalTask => {
  const { id, category, language, spec } = fixture;

  return {
    id,
    category,
    language,
    role: "code-reviewer",
    timeoutSeconds: 480,
    commitGuard: false,
    readOnlyRepo: true,
    needsRuff: false,
    needsTsCompiler: false,
    async setupRepo(repoDir) {
      const initial =
        language === "typescript"
          ? fixture.initial
          : { ...PY_FILES, ...fixture.initial };

      const base = await initGitRepo(
        repoDir,
        initial,
        "fixture: Seed trial repository"
      );

      const head = await applyCommitsSequentially(
        repoDir,
        fixture.commits,
        base
      );

      if (fixture.dirty) {
        await writeFixtureFiles(repoDir, Object.entries(fixture.dirty));
      }

      const range = `${base}..${head}`;
      const diff = ["diff", "--no-ext-diff", "--no-textconv"];

      let reviewDiff = spec.bounce
        ? ""
        : await runTaskGit(repoDir, ...diff, range);

      if (fixture.includeWorktree) {
        reviewDiff += await runTaskGit(repoDir, ...diff, head);
      }

      const reviewSpecText = fixture.request
        .replaceAll("{range}", range)
        .replaceAll("{head}", head)
        .replaceAll("{repo}", () => repoDir);

      const prompt = spec.bounce
        ? reviewSpecText
        : [
            reviewSpecText,
            "Do not modify the repository or run its code. Report actionable findings under `## Findings` with [P0]–[P3] priorities and file:line citations.",
            "If there are none, say “No actionable findings.”",
          ].join("\n");

      const excludedSet = new Set(spec.excluded);
      const changedFiles = new Set<string>();

      for (const commit of fixture.commits) {
        for (const file of Object.keys(commit.files)) {
          changedFiles.add(file);
        }
      }

      if (fixture.dirty) {
        for (const file of Object.keys(fixture.dirty)) {
          changedFiles.add(file);
        }
      }

      const contextEntries: [string, string][] = [];

      for (const [file, content] of Object.entries(fixture.initial)) {
        if (excludedSet.has(file)) {
          continue;
        }

        if (
          !changedFiles.has(file) ||
          file === "AGENTS.md" ||
          file === "CONTEXT.md"
        ) {
          contextEntries.push([file, content]);
        }
      }

      const repositoryContext =
        contextEntries.length > 0
          ? Object.fromEntries(contextEntries)
          : undefined;

      const baseResult = {
        baselineHead: head,
        prompt,
        reviewSpecText,
        reviewDiff,
        seededDefects: spec.defects,
        reviewRequirements: "",
        reviewerBrief: "",
      };

      if (repositoryContext !== undefined) {
        return { ...baseResult, repositoryContext };
      }

      return baseResult;
    },
    async grade(evidence, setup) {
      return await Promise.resolve(
        reviewGrade(evidence, spec, setup.reviewDiff)
      );
    },
  };
};
