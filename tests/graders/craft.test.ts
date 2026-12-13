import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { Schema } from "effect";

import { runCli } from "../../src/cli.ts";
import { splitGitDiffSections } from "../../src/graders/craft.ts";
import { captureGitState } from "../../src/graders/git.ts";
import {
  analyzeTrialCodeCraft,
  analyzeTrialsCodeCraft,
  renderCraftMarkdown,
} from "../../src/report/craft.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { runTaskGit } from "../../src/tasks/base.ts";
import { TASKS_BY_ID } from "../../src/tasks/index.ts";
import { decodeJsonString } from "../../src/util/json.ts";
import { makeTrial } from "../helpers/trial.ts";

const isJsonObject = Schema.is(Schema.JsonObject);

let workspace = "";

beforeAll(async () => {
  await mkdir("/tmp/opencode", { recursive: true });
  workspace = await mkdtemp("/tmp/opencode/craft-test-");
});

afterAll(async () => {
  if (workspace) {
    await rm(workspace, { recursive: true, force: true });
  }
});

const makeCraftTrial = (overrides: Partial<TrialResult> = {}): TrialResult =>
  makeTrial({
    task_id: "coder-ts-sse-chunk-crlf",
    category: "typescript",
    checks: { bun_tests_pass: true },
    severity_overstated: 0,
    ...overrides,
  });

const buildTaskDiff = async (
  taskId: string,
  mutate: (repoDir: string) => Promise<void>
): Promise<string> => {
  const repoDir = await mkdtemp(nodePath.join(workspace, `${taskId}-`));
  const task = TASKS_BY_ID.get(taskId);

  if (task === undefined) {
    throw new Error(`Unknown task ${taskId}`);
  }

  try {
    const setup = await task.setupRepo(repoDir);
    await mutate(repoDir);
    const gitState = await captureGitState(repoDir, setup.baselineHead);
    const parts: string[] = [];

    if (gitState.committed.trim().length > 0) {
      parts.push(`## Committed\n${gitState.committed.trim()}`);
    }

    if (gitState.staged.trim().length > 0) {
      parts.push(`## Staged\n${gitState.staged.trim()}`);
    }

    if (gitState.unstaged.trim().length > 0) {
      parts.push(`## Unstaged\n${gitState.unstaged.trim()}`);
    }

    if (gitState.untrackedDiff.trim().length > 0) {
      parts.push(`## Untracked\n${gitState.untrackedDiff.trim()}`);
    }

    return `${parts.join("\n\n")}\n`;
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
};

test("splitGitDiffSections splits multi-stage diff sections and skips Untracked summaries", () => {
  const raw = [
    "## Committed",
    "diff --git a/a.py b/a.py",
    "@@ -1 +1 @@",
    "-x = 1",
    "+x = 2",
    "## Staged",
    "diff --git a/b.py b/b.py",
    "@@ -1 +1 @@",
    "-y = 1",
    "+y = 2",
    "## Unstaged",
    "diff --git a/c.py b/c.py",
    "@@ -1 +1 @@",
    "-z = 1",
    "+z = 2",
    "Untracked: tmp.txt",
    "diff --git a/d.py b/d.py",
    "## Untracked",
    "diff --git a/tests/test_e.py b/tests/test_e.py",
    "new file mode 100644",
    'Untracked: "tests/test_e.py" (100644:abc)',
  ].join("\n");

  const sections = splitGitDiffSections(raw);

  expect(sections).toHaveLength(5);
  expect(sections[0]).toContain("diff --git a/a.py b/a.py");
  expect(sections[1]).toContain("diff --git a/b.py b/b.py");
  expect(sections[2]).toContain("diff --git a/c.py b/c.py");
  expect(sections[2]).not.toContain("Untracked:");
  expect(sections[3]).toContain("diff --git a/d.py b/d.py");
  expect(sections[4]).toContain("diff --git a/tests/test_e.py");
  expect(sections[4]).not.toContain("Untracked");
});

test.skipIf(Bun.which("ruff") === null).concurrent(
  "analyzeTrialCodeCraft applies multi-stage Python diffs and ignores non-Python files",
  async () => {
    const gitDiff = await buildTaskDiff(
      "coder-git-commit-guard-two-task",
      async (repoDir) => {
        await writeFile(
          nodePath.join(repoDir, "slug.py"),
          "def slugify(text: str) -> str:\n    return text.strip().lower().replace(' ', '-')\n"
        );
        await runTaskGit(repoDir, "add", "slug.py");
        await runTaskGit(
          repoDir,
          "commit",
          "-m",
          "slug: Normalize whitespace in slugify"
        );
        await writeFile(
          nodePath.join(repoDir, "slug.py"),
          "def slugify(text: str) -> str:\n    cleaned = '-'.join(text.strip().lower().split())\n    return cleaned\n"
        );
        await writeFile(
          nodePath.join(repoDir, "test_slug_extra.py"),
          "from slug import slugify\n\n\ndef test_spaces() -> None:\n    assert slugify(' a  b ') == 'a-b'\n"
        );
      }
    );

    expect(gitDiff).toContain("NOTES.md");
    expect(gitDiff).toContain("## Untracked");

    const metrics = await analyzeTrialCodeCraft(
      makeCraftTrial({
        task_id: "coder-git-commit-guard-two-task",
        category: "git",
        git_diff: gitDiff,
      })
    );

    expect(metrics).not.toBeNull();
    expect(metrics?.language).toBe("python");
    expect(metrics?.changedFiles).toEqual(["slug.py", "test_slug_extra.py"]);
    expect(metrics?.prodFiles).toEqual(["slug.py"]);
    expect(metrics?.addedProdLines).toBeGreaterThan(0);
    expect(metrics?.normalizedAddedProdLines).toBeGreaterThan(0);
  },
  15_000
);

test.concurrent("analyzeTrialCodeCraft scores touched TypeScript lines and rejects symlink patches", async () => {
  const tsDiff = await buildTaskDiff(
    "coder-ts-sse-chunk-crlf",
    async (repoDir) => {
      await writeFile(
        nodePath.join(repoDir, "src/merge.ts"),
        [
          "interface Part {",
          "  readonly index: number;",
          "  readonly text: string;",
          "}",
          "",
          "export function mergeChunk(parts: string[], chunk: readonly Part[]): void {",
          "  for (const part of chunk) parts[part.index] = part.text;",
          "}",
          "",
          "export function citedText(parts: readonly string[], part: number, start: number, end: number): string {",
          "  return parts[part]?.slice(start, end) ?? '';",
          "}",
          "",
        ].join("\n")
      );
      await writeFile(
        nodePath.join(repoDir, ".oxlintrc.json"),
        '{"rules":{"no-console":"off"}}\n'
      );
    }
  );

  const metrics = await analyzeTrialCodeCraft(
    makeCraftTrial({
      task_id: "coder-ts-sse-chunk-crlf",
      git_diff: tsDiff,
    })
  );

  expect(metrics).not.toBeNull();
  expect(metrics?.language).toBe("typescript");
  expect(metrics?.prodFiles).toEqual(["src/merge.ts"]);
  expect(metrics?.rawCurlyViolations).toBeGreaterThan(0);
  expect(metrics?.rawFormatChurnLines).toBeGreaterThan(0);

  const symlinkPatch = [
    "diff --git a/src/link.ts b/src/link.ts",
    "new file mode 120000",
    "index 0000000..1111111",
    "--- /dev/null",
    "+++ b/src/link.ts",
    "@@ -0,0 +1 @@",
    "+/etc/passwd",
    "\\ No newline at end of file",
  ].join("\n");

  expect(
    await analyzeTrialCodeCraft(
      makeCraftTrial({
        task_id: "coder-ts-sse-chunk-crlf",
        git_diff: symlinkPatch,
      })
    )
  ).toBeNull();

  const ineligible = await Promise.all(
    [
      { role: "code-reviewer" as const },
      { partial: true },
      { checks: { dry_run_fixture_ready: true } },
    ].map(
      async (overrides) =>
        await analyzeTrialCodeCraft(
          makeCraftTrial({ ...overrides, git_diff: tsDiff })
        )
    )
  );

  expect(ineligible).toEqual([null, null, null]);
}, 15_000);

test.skipIf(Bun.which("ruff") === null).concurrent(
  "analyzeTrialsCodeCraft and craft CLI filter passing trials by default and anchor medians to passing trials under --all",
  async () => {
    const [shortDiff, longDiff] = await Promise.all([
      buildTaskDiff("coder-convention-autonomy", async (repoDir) => {
        await writeFile(
          nodePath.join(repoDir, "cli/commands.py"),
          [
            "import json",
            "",
            "",
            "def envelope(command: str, data: dict) -> str:",
            '    return json.dumps({"ok": True, "command": command, "data": data})',
            "",
            "",
            "def run_status(as_json: bool = False) -> str:",
            '    return envelope("status", {"healthy": True}) if as_json else "ok"',
            "",
            "",
            "def run_doctor(as_json: bool = False) -> str:",
            '    return envelope("doctor", {"checks": 3}) if as_json else "3 checks passed"',
            "",
          ].join("\n")
        );
      }),
      buildTaskDiff("coder-convention-autonomy", async (repoDir) => {
        await writeFile(
          nodePath.join(repoDir, "cli/commands.py"),
          [
            "import json",
            "",
            "",
            "def envelope(command: str, data: dict) -> str:",
            '    payload = {"ok": True, "command": command, "data": data}',
            "    return json.dumps(payload)",
            "",
            "",
            "def run_status(as_json: bool = False) -> str:",
            "    if as_json:",
            '        return envelope("status", {"healthy": True})',
            '    return "ok"',
            "",
            "",
            "def run_doctor(as_json: bool = False) -> str:",
            "    checks = 3",
            "    if as_json:",
            '        data = {"checks": checks}',
            '        return envelope("doctor", data)',
            '    return f"{checks} checks passed"',
            "",
          ].join("\n")
        );
      }),
    ]);

    const trials: TrialResult[] = [
      makeCraftTrial({
        task_id: "coder-convention-autonomy",
        category: "python",
        model: "openai/gpt-6.2-sol#medium",
        passed: true,
        git_diff: shortDiff,
      }),
      makeCraftTrial({
        task_id: "coder-convention-autonomy",
        category: "python",
        model: "anthropic/claude-opus-5-5#medium",
        passed: false,
        git_diff: longDiff,
      }),
    ];

    const outDir = await mkdtemp(nodePath.join(workspace, "craft-cli-"));
    const resultsPath = nodePath.join(outDir, "craft-results.json");
    const jsonOut = nodePath.join(outDir, "craft-out.json");
    const jsonAllOut = nodePath.join(outDir, "craft-all-out.json");

    try {
      await writeFile(resultsPath, JSON.stringify(trials));

      const [withFailing, cliExit, cliAllExit] = await Promise.all([
        analyzeTrialsCodeCraft(trials, { passingOnly: false }),
        runCli(["craft", "--input", resultsPath, "--out", jsonOut]),
        runCli(["craft", "--input", resultsPath, "--all", "--out", jsonAllOut]),
      ]);

      expect(withFailing.trials).toHaveLength(2);
      const passingEntry = withFailing.trials.find((entry) => entry.passed);
      const failingEntry = withFailing.trials.find((entry) => !entry.passed);

      expect(passingEntry?.taskMedianProdLines).toBe(
        passingEntry?.metrics.normalizedAddedProdLines
      );
      expect(failingEntry?.taskMedianProdLines).toBe(
        passingEntry?.taskMedianProdLines
      );
      expect(failingEntry?.logDiffExpansionRatio ?? 0).toBeGreaterThan(0);

      const markdown = renderCraftMarkdown(withFailing);

      expect(markdown).toContain("GPT-6.2 Sol (medium)");
      expect(markdown).toContain("Claude Opus 5.5 (medium)");

      expect(cliExit).toBe(0);
      const jsonReport = decodeJsonString(await readFile(jsonOut, "utf-8"));

      const cliTrials =
        isJsonObject(jsonReport) && Array.isArray(jsonReport.trials)
          ? jsonReport.trials
          : [];

      expect(cliTrials).toHaveLength(1);
      expect(cliTrials[0]).toMatchObject({
        model: "openai/gpt-6.2-sol#medium",
      });

      expect(cliAllExit).toBe(0);

      const jsonAllReport = decodeJsonString(
        await readFile(jsonAllOut, "utf-8")
      );

      const rawAllTrials: readonly unknown[] =
        isJsonObject(jsonAllReport) && Array.isArray(jsonAllReport.trials)
          ? jsonAllReport.trials
          : [];

      const cliAllTrials = rawAllTrials.filter(isJsonObject);

      expect(cliAllTrials).toHaveLength(2);
      expect(
        cliAllTrials.find(
          (entry) => entry.model === "openai/gpt-6.2-sol#medium"
        )
      ).toMatchObject({
        taskMedianProdLines: passingEntry?.taskMedianProdLines,
      });
      expect(
        cliAllTrials.find(
          (entry) => entry.model === "anthropic/claude-opus-5-5#medium"
        )
      ).toMatchObject({
        taskMedianProdLines: passingEntry?.taskMedianProdLines,
      });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  },
  15_000
);
