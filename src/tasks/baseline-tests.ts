import { lstatSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import nodePath from "node:path";

import type { Evidence } from "../graders/types.ts";
import { withTempDir } from "../util/fs.ts";
import type { FixtureFiles } from "./base.ts";
import { writeFixtureFiles } from "./fixture-repo.ts";
import { runFixture } from "./probe.ts";

interface TestOutcomes {
  readonly seen: ReadonlySet<string>;
  readonly passed: ReadonlySet<string>;
}

const pythonTestLine =
  /^(?<id>\w+ \([\w.]+\))(?:\n[^\n]*?)? \.\.\. (?<status>[a-z]+)/gimu;

const junitTestCase =
  /<testcase name="(?<name>[^"]*)" classname="(?<suite>[^"]*)"[^>]*? file="(?<file>[^"]*)"[^>]*?(?<closed>\/)?>/gu;

// The sandbox stderr pipe cannot be reopened, so write JUnit to tmpfs first.
const bunJunitScript = `
const report = "/tmp/junit.xml";
const run = Bun.spawnSync(
  [process.execPath, "--no-env-file", "test", "--reporter=junit", \`--reporter-outfile=\${report}\`],
  { stdout: "ignore", stderr: "ignore" }
);
console.error(await Bun.file(report).text());
process.exit(run.exitCode ?? 1);
`;

// Collect test IDs from unittest -v output or a Bun JUnit report.
const runTestOutcomes = async (
  dir: string,
  language: "python" | "typescript"
): Promise<TestOutcomes | null> => {
  const result =
    language === "python"
      ? await runFixture(
          dir,
          "python3",
          ["-m", "unittest", "discover", "-s", "tests", "-v"],
          undefined,
          1_048_576
        )
      : await runFixture(
          dir,
          "bun",
          ["--no-env-file", "run", "-"],
          bunJunitScript,
          1_048_576
        );

  if (result === null) {
    return null;
  }

  const seen = new Set<string>();
  const passed = new Set<string>();

  if (language === "python") {
    for (const match of result.stderr.matchAll(pythonTestLine)) {
      const id = match.groups?.id ?? "";
      seen.add(id);

      if (match.groups?.status === "ok") {
        passed.add(id);
      }
    }
  } else {
    for (const match of result.stderr.matchAll(junitTestCase)) {
      const id = `${match.groups?.file}::${match.groups?.suite}::${match.groups?.name}`;
      seen.add(id);

      if (match.groups?.closed === "/") {
        passed.add(id);
      }
    }
  }

  return { seen, passed };
};

// Requires at least one added test that passes on the final code and fails
// on the seeded production files, so new tests exercise the requested change.
export const testsDetectBaseline = async (
  ev: Pick<Evidence, "repoDir" | "trialDir">,
  language: "python" | "typescript",
  fixture: FixtureFiles,
  productionPaths: readonly string[]
): Promise<boolean> =>
  await withTempDir(
    nodePath.join(ev.trialDir, ".baseline-tests-"),
    async (dir) => {
      try {
        const baselineDir = nodePath.join(dir, "baseline");
        const seededDir = nodePath.join(dir, "seeded");

        await cp(ev.repoDir, baselineDir, {
          recursive: true,
          filter: (source) =>
            nodePath.basename(source) !== ".git" &&
            !lstatSync(source).isSymbolicLink(),
        });

        await cp(baselineDir, seededDir, { recursive: true });
        await rm(nodePath.join(seededDir, "tests"), {
          recursive: true,
          force: true,
        });

        const seededTests = new Map<string, string | null>();

        for (const [path, content] of Object.entries(fixture)) {
          if (path.startsWith("tests/")) {
            seededTests.set(path, content);
          }
        }

        await Promise.all([
          writeFixtureFiles(
            baselineDir,
            productionPaths.map((path) => [path, fixture[path] ?? null])
          ),
          writeFixtureFiles(seededDir, seededTests),
        ]);

        const [final, baseline, seeded] = await Promise.all([
          runTestOutcomes(ev.repoDir, language),
          runTestOutcomes(baselineDir, language),
          runTestOutcomes(seededDir, language),
        ]);

        return (
          final !== null &&
          baseline !== null &&
          seeded !== null &&
          [...final.passed].some(
            (id) => !seeded.seen.has(id) && !baseline.passed.has(id)
          )
        );
      } catch {
        return false;
      }
    }
  );
