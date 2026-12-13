import { expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { Predicate, Schema } from "effect";

import { runCli } from "../../src/cli.ts";
import {
  readResultsJson,
  writeResultsJson,
} from "../../src/report/results-io.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { tasksForPhase } from "../../src/tasks/index.ts";
import { decodeJsonString } from "../../src/util/json.ts";
import { withTempDir } from "../helpers/fs.ts";
import { makeTrial } from "../helpers/trial.ts";

const isJsonObject = Schema.is(Schema.JsonObject);
const isJsonArray = Schema.is(Schema.Array(Schema.Json));

const cliTrial = (overrides: Partial<TrialResult> = {}): TrialResult =>
  makeTrial({
    task_id: "test-review",
    role: "code-reviewer",
    category: "test",
    model: "private/root-model#variant",
    agent_profile: "file:private-agent.json",
    repo_dir: "/tmp/opencode/synthetic-run/trial_a1/repo",
    session_id: null,
    wall_s: 4,
    first_ttfrt_s: null,
    median_ttfrt_s: null,
    first_ttfvt_s: null,
    median_ttfvt_s: null,
    output_decode_tok_per_s: null,
    total_model_tok_per_s: null,
    reasoning_share: 0,
    steps: 0,
    tool_calls: 0,
    cache_hit_ratio: 0,
    root_cost_usd: 0,
    total_cost_usd: 0,
    checks: {},
    final_text: "No actionable findings.",
    transcript_text: "",
    review_diff: "",
    task_spec: "Review the patch.",
    ...overrides,
  });

test("lists TSV and JSON catalogs with repeatable last-flag-wins precedence and rejects invalid CLI flags", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});

  try {
    expect(await runCli(["list", "--json"])).toBe(0);
    const printed = decodeJsonString(String(log.mock.calls[0]?.[0]));
    expect(Array.isArray(printed) && printed.length).toBeGreaterThan(0);

    log.mockClear();
    expect(await runCli(["list", "--phase", "pair"])).toBe(0);

    const tsvLines = log.mock.calls
      .map(([line]) => String(line))
      .join("\n")
      .trim()
      .split("\n");

    expect(tsvLines[0]).toBe(
      "ID\tRole\tCategory\tLanguage\tTimeout (s)\tCommit guard"
    );
    expect(tsvLines.slice(1).map((row) => row.split("\t")[0])).toEqual(
      tasksForPhase("pair").map(({ id }) => id)
    );

    log.mockClear();
    expect(
      await runCli([
        "list",
        "--phase",
        "coder",
        "--phase",
        "reviewer",
        "--json",
        "--no-json",
      ])
    ).toBe(0);

    const repeatedTsvLines = log.mock.calls
      .map(([line]) => String(line))
      .join("\n")
      .trim()
      .split("\n");

    expect(repeatedTsvLines[0]).toBe(
      "ID\tRole\tCategory\tLanguage\tTimeout (s)\tCommit guard"
    );
    expect(repeatedTsvLines.slice(1).map((row) => row.split("\t")[0])).toEqual(
      tasksForPhase("reviewer").map(({ id }) => id)
    );

    log.mockClear();
    expect(
      await runCli(["list", "--phase", "pair", "--no-json", "--json"])
    ).toBe(0);
    const repeatedJson = decodeJsonString(String(log.mock.calls[0]?.[0]));

    expect(Array.isArray(repeatedJson) && repeatedJson.length).toBe(
      tasksForPhase("pair").length
    );

    const assertInvalidFlag = async (
      args: readonly string[],
      pattern: RegExp
    ): Promise<void> => {
      err.mockClear();
      expect(await runCli(args)).toBe(1);
      const messages = err.mock.calls.flat().map(String).join("\n");
      expect(messages).toMatch(pattern);
    };

    await assertInvalidFlag(
      ["run", "--workers", "0"],
      /workers|>= 1|greater than or equal to 1/iu
    );
    await assertInvalidFlag(
      ["run", "--timeout-scale", "-1"],
      /timeout-scale|greater than 0|positive/iu
    );
    await assertInvalidFlag(
      ["run", "--task", "does-not-exist"],
      /does-not-exist|unknown task/iu
    );
    await assertInvalidFlag(["list", "--phase", "invalid"], /invalid|phase/iu);
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
});

test("round-trips results JSON, exports and validates judge CLI packets, and renders report bundles", async () => {
  await withTempDir("bench-cli-", async (directory) => {
    const input = path.join(directory, "results.json");
    const packet = path.join(directory, "nested", "judge", "packet.json");
    const answers = path.join(directory, "answers.json");
    const judged = path.join(directory, "nested", "judged", "judgments.json");
    const baseline = cliTrial();

    writeResultsJson(input, [baseline]);
    expect(readResultsJson(input)).toEqual([baseline]);
    expect(await runCli(["judge", "--input", input, "--out", packet])).toBe(0);

    const exported = decodeJsonString(readFileSync(packet, "utf-8"));

    const firstCase =
      isJsonObject(exported) && isJsonArray(exported.cases)
        ? exported.cases[0]
        : undefined;

    const judgeCaseId =
      isJsonObject(firstCase) && Predicate.isString(firstCase.id)
        ? firstCase.id
        : "";

    expect(judgeCaseId).toMatch(/^[a-f0-9]{64}$/u);
    expect(exported).toHaveProperty(
      `answers.${judgeCaseId}.prose_concise_and_direct`,
      null
    );

    writeFileSync(
      answers,
      JSON.stringify({
        [judgeCaseId]: {
          invented_speculative_defect: false,
          demanded_unrequested_enterprise_bloat: false,
          prose_concise_and_direct: true,
        },
      })
    );
    expect(
      await runCli([
        "judge",
        "--input",
        input,
        "--answers",
        answers,
        "--out",
        judged,
      ])
    ).toBe(0);
    expect(decodeJsonString(readFileSync(judged, "utf-8"))).toHaveProperty(
      "judged_cases",
      1
    );

    const extraInput = path.join(directory, "results-pair.json");
    const bundleDir = path.join(directory, "bundle");
    writeResultsJson(extraInput, [
      cliTrial({
        task_id: "coder-1",
        role: "coder",
        model: "anthropic/claude-opus-5-5#medium",
      }),
      cliTrial({
        task_id: "pair-1",
        role: "pair",
        model: "anthropic/claude-opus-5-5#medium",
        reviewer_model: "openai/gpt-6.2-astra#medium",
      }),
    ]);

    const stderrSpy = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );

    try {
      expect(
        await runCli([
          "report",
          "--input",
          input,
          "--input",
          extraInput,
          "--out-dir",
          bundleDir,
        ])
      ).toBe(0);
    } finally {
      stderrSpy.mockRestore();
    }

    expect(readFileSync(path.join(bundleDir, "summary.md"), "utf-8")).toContain(
      "Combined Autonomous Coder Index"
    );
    const indexHtml = readFileSync(path.join(bundleDir, "index.html"), "utf-8");
    expect(indexHtml).toContain("<!doctype html>");
    expect(indexHtml).toContain('href="styles.css"');
    expect(
      readFileSync(path.join(bundleDir, "coders", "index.html"), "utf-8")
    ).toContain("<!doctype html>");
    expect(
      readFileSync(path.join(bundleDir, "styles.css"), "utf-8").trim().length
    ).toBeGreaterThan(0);
    expect(
      readFileSync(
        path.join(bundleDir, "charts", "coder-cost-pareto.svg"),
        "utf-8"
      )
    ).toContain("<svg ");

    const coderInput = path.join(directory, "coder-results.json");
    const coderOut = path.join(directory, "coder-packet.json");

    const rawDiff =
      "## Unstaged\ndiff --git a/cli/commands.py b/cli/commands.py\n--- a/cli/commands.py\n+++ b/cli/commands.py\n@@ -1 +1 @@\n+x=1+2\n";

    writeResultsJson(coderInput, [
      cliTrial({
        task_id: "coder-convention-autonomy",
        role: "coder",
        passed: true,
        git_diff: rawDiff,
      }),
    ]);

    expect(
      await runCli([
        "judge",
        "--target",
        "coder",
        "--no-normalize",
        "--input",
        coderInput,
        "--out",
        coderOut,
      ])
    ).toBe(0);
    const coderPacket = decodeJsonString(readFileSync(coderOut, "utf-8"));
    expect(coderPacket).toHaveProperty("cases.0.rubric");
    expect(JSON.stringify(coderPacket)).toContain("x=1+2");

    const errSpy = spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(
        await runCli(["judge", "--target", "bogus", "--input", coderInput])
      ).toBe(1);
    } finally {
      errSpy.mockRestore();
    }

    writeFileSync(
      input,
      JSON.stringify([
        cliTrial({ checks: {} }),
        { ...cliTrial(), subagent_tokens: [] },
      ])
    );
    expect(() => readResultsJson(input)).toThrow("array of trial results");
  });
}, 15_000);
