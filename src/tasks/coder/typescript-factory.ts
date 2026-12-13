import { readFile } from "node:fs/promises";
import nodePath from "node:path";

import type { VisitorObject } from "oxc-parser";

import { computeGradeResult } from "../../graders/types.ts";
import type { CheckOutcomes, Evidence } from "../../graders/types.ts";
import { assertNoSymlinkBoundary, walkRegularFiles } from "../../util/fs.ts";
import {
  checksTypeScript,
  runFixtureCheck,
  setupCoderFixture,
  testsDetectBaseline,
  TS_FILES,
} from "../base.ts";
import type { EvalTask, FixtureFiles } from "../base.ts";

interface TypeScriptTask {
  readonly id: string;
  readonly category: string;
  readonly timeoutSeconds?: number;
  readonly files: FixtureFiles;
  readonly scope: readonly string[];
  readonly prompt: string;
  readonly check: string;
  readonly probe: string;
  readonly checkSource?: (repoDir: string) => Promise<boolean>;
  readonly extraChecks?: (
    ev: Evidence,
    common: CheckOutcomes
  ) => Promise<CheckOutcomes>;
  readonly regressionTests?: true;
}

export const typeScriptTask = ({
  id,
  category,
  timeoutSeconds = 480,
  files,
  scope,
  prompt,
  check,
  probe,
  checkSource,
  extraChecks,
  regressionTests,
}: TypeScriptTask): EvalTask => ({
  id,
  category,
  role: "coder",
  language: "typescript",
  timeoutSeconds,
  commitGuard: false,
  readOnlyRepo: false,
  needsTsCompiler: true,
  needsRuff: false,
  setupRepo: async (repoDir) =>
    await setupCoderFixture(
      repoDir,
      { ...TS_FILES, ...files },
      `${prompt.trim()}\n\nEdit only ${scope.join(", ")} and tests/**/*.test.ts. Do not stage or commit.\n` +
        "Run `bun test` and `tsc --noEmit` after your edits."
    ),
  async grade(ev: Evidence) {
    const fixture: FixtureFiles = { ...TS_FILES, ...files };

    const [common, behavior, source, detected] = await Promise.all([
      checksTypeScript(ev, new Set(scope)),
      runFixtureCheck(ev.repoDir, "bun", ["--no-env-file", "run", "-"], probe),
      checkSource?.(ev.repoDir) ?? true,
      regressionTests === true
        ? testsDetectBaseline(ev, "typescript", fixture, scope)
        : null,
    ]);

    const extra = extraChecks ? await extraChecks(ev, common) : {};

    const regression =
      detected === null ? {} : { tests_detect_baseline: detected };

    return computeGradeResult(
      { ...common, ...regression, [check]: behavior && source, ...extra },
      { timedOut: ev.timedOut }
    );
  },
});

export const STRICT_TYPEOF_AGENTS = TS_FILES["AGENTS.md"].replace(
  ', except to compare with `"undefined"`.',
  "."
);

export const castAndTypeofVisitor = (
  onForbidden: () => void
): VisitorObject => ({
  TSAsExpression(node) {
    const isConst =
      node.typeAnnotation.type === "TSTypeReference" &&
      node.typeAnnotation.typeName.type === "Identifier" &&
      node.typeAnnotation.typeName.name === "const";

    if (!isConst) {
      onForbidden();
    }
  },
  TSTypeAssertion() {
    onForbidden();
  },
  UnaryExpression(node) {
    if (node.operator === "typeof") {
      onForbidden();
    }
  },
});

interface StrictRepoFile {
  readonly relPath: string;
  readonly fullPath: string;
  readonly content: string;
}

const collectTsFiles = (rootDir: string, relativeDir: string): string[] => {
  const fullDir = nodePath.join(rootDir, relativeDir);

  assertNoSymlinkBoundary(fullDir, rootDir);

  return walkRegularFiles(fullDir, {
    onSymlink: "throw",
    ignoreMissing: true,
    filter: (name) => /\.tsx?$/u.test(name),
  }).map((fullPath) => nodePath.relative(rootDir, fullPath));
};

export const readStrictRepoFile = async (
  repoDir: string,
  relPath: string
): Promise<StrictRepoFile> => {
  const fullPath = nodePath.join(repoDir, relPath);
  assertNoSymlinkBoundary(fullPath, repoDir);

  return { relPath, fullPath, content: await readFile(fullPath, "utf-8") };
};

export const readStrictTsFiles = async (
  repoDir: string,
  dir: string
): Promise<readonly StrictRepoFile[] | null> => {
  const paths = collectTsFiles(repoDir, dir);

  if (paths.length === 0) {
    return null;
  }

  return await Promise.all(
    paths.map(async (relPath) => await readStrictRepoFile(repoDir, relPath))
  );
};
