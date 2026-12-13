import { readFile } from "node:fs/promises";
import nodePath from "node:path";

import { parseSync } from "oxc-parser";

import type { Evidence } from "../../graders/types.ts";
import { withTempDir } from "../../util/fs.ts";
import {
  runFixtureCheck,
  runPythonUnitTests,
  runTypeScriptUnitTests,
} from "../base.ts";
import type { ReadPairGit } from "./handoffs.ts";

export const withCommitSnapshot = async <T>(
  ev: Evidence,
  read: ReadPairGit,
  sha: string,
  check: (dir: string) => Promise<T>
): Promise<T> =>
  await withTempDir(
    nodePath.join(ev.trialDir, ".pair-snapshot-"),
    async (dir) => {
      const entries = await read("ls-tree", "-r", "-z", sha, "--");

      if (
        entries
          .split("\0")
          .some(
            (entry) => entry !== "" && !/^100(?:644|755) blob /u.test(entry)
          )
      ) {
        throw new Error("Expected only regular files in the trial commit.");
      }

      const archive = nodePath.join(dir, "commit.tar");

      await read("archive", "--format=tar", `--output=${archive}`, sha);
      await new Bun.Archive(await readFile(archive)).extract(
        nodePath.join(dir, "repo")
      );

      return await check(nodePath.join(dir, "repo"));
    }
  );

const splitProbeImports = (script: string) => {
  const { program } = parseSync("probe.ts", script, { lang: "ts" });
  const imports: string[] = [];
  const body: string[] = [];
  let cursor = 0;

  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.start > cursor) {
        body.push(script.slice(cursor, statement.start));
      }

      imports.push(script.slice(statement.start, statement.end));
      cursor = statement.end;
    }
  }

  if (cursor < script.length) {
    body.push(script.slice(cursor));
  }

  return { imports: imports.join("\n"), body: body.join("\n") };
};

const tsProbe = async (
  dir: string,
  script: string,
  expectEdge = true
): Promise<boolean> => {
  const { imports, body } = splitProbeImports(script);

  return await runFixtureCheck(
    dir,
    "bun",
    ["--no-env-file", "run", "-"],
    `
${imports}
const runCheck = async () => {
${body}
};
let failed = false;
try {
  await runCheck();
} catch {
  failed = true;
}
if (${expectEdge ? "failed" : "!failed"}) {
  process.exit(1);
}
`
  );
};

export const unitTests = async (
  dir: string,
  language: "python" | "typescript" = "python"
): Promise<boolean> =>
  language === "typescript"
    ? await runTypeScriptUnitTests(dir)
    : await runPythonUnitTests(dir);

export const probe = async (
  dir: string,
  script: string,
  expectEdge = true,
  language: "python" | "typescript" = "python"
): Promise<boolean> => {
  if (language === "typescript") {
    return await tsProbe(dir, script, expectEdge);
  }

  // Confirm the probe ran even when the edge fails; a sandbox failure must not count as evidence.
  return await runFixtureCheck(
    dir,
    "python3",
    ["-"],
    `
def check():
${script
  .trim()
  .split("\n")
  .map((line) => `    ${line}`)
  .join("\n")}

try:
    check()
except (ImportError, SyntaxError):
    raise
except Exception:
    raise SystemExit(${expectEdge ? "1" : "0"})
else:
    raise SystemExit(${expectEdge ? "0" : "1"})
`
  );
};
