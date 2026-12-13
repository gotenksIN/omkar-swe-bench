import { expect, test } from "bun:test";

import { renderBenchmarkCharts } from "../../src/report/charts.ts";
import { renderHtmlReport } from "../../src/report/html.ts";
import {
  renderDetailedReport,
  renderMarkdownReport,
} from "../../src/report/markdown.ts";
import { summarizeBenchmark } from "../../src/report/scoring.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { makeTrial } from "../helpers/trial.ts";

const makeChartTrial = (overrides: Partial<TrialResult> = {}): TrialResult => {
  const cost = overrides.total_cost_usd ?? 0.15;

  return makeTrial({
    task_id: "coder-a",
    model: "anthropic/claude-opus-5-5#medium",
    wall_s: 35,
    root_cost_usd: cost,
    total_cost_usd: cost,
    git_diff: "diff --git a/a.py b/a.py\n@@ -1 +1,3 @@\n+x = 1\n+y = 2\n",
    ...overrides,
  });
};

const multiPhaseTrials = (): TrialResult[] => [
  makeChartTrial({
    model: "anthropic/claude-opus-5-5#medium",
    total_cost_usd: 0.25,
    wall_s: 30,
  }),
  makeChartTrial({
    model: "deepseek/deepseek-flash#high",
    total_cost_usd: 0.03,
    wall_s: 55,
  }),
  makeChartTrial({
    task_id: "pair-a",
    role: "pair",
    model: "anthropic/claude-opus-5-5#medium",
    reviewer_model: "openai/gpt-6.2-astra#medium",
    total_cost_usd: 0.35,
    wall_s: 50,
  }),
  makeChartTrial({
    task_id: "pair-a",
    role: "pair",
    model: "deepseek/deepseek-flash#high",
    reviewer_model: "google/gemini-4-carbon#medium",
    total_cost_usd: 0.08,
    wall_s: 90,
  }),
  makeChartTrial({
    task_id: "rev-a",
    role: "code-reviewer",
    model: "openai/gpt-6.2-astra#medium",
    defect_recall: 1,
    total_cost_usd: 0.08,
    wall_s: 15,
  }),
  makeChartTrial({
    task_id: "rev-a",
    role: "code-reviewer",
    model: "google/gemini-4-carbon#medium",
    defect_recall: 1,
    total_cost_usd: 0.18,
    wall_s: 85,
    false_positive_p0_p2: 1,
    passed: false,
  }),
];

test("generates the full 8-chart SVG suite, self-contained HTML dashboard, and detailed Markdown report", () => {
  const trials = multiPhaseTrials();
  const summary = summarizeBenchmark(trials);
  const charts = renderBenchmarkCharts(summary);
  const ids = charts.map((chart) => chart.id);

  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.toSorted()).toEqual(
    [
      "coder-cost-pareto",
      "coder-speed-pareto",
      "reviewer-cost-pareto",
      "reviewer-calibration",
      "failure-taxonomy",
      "pair-synergy-matrix",
      "task-heatmap",
      "overhead-and-diff",
    ].toSorted()
  );

  for (const chart of charts) {
    expect(chart.svg.startsWith("<svg ")).toBe(true);
    expect(chart.svg.trimEnd().endsWith("</svg>")).toBe(true);
    expect(chart.svg).toContain("<title>");
    expect(chart.svg).toContain("data-tip=");
    expect(chart.svg).not.toContain("LSAS");
    expect(chart.svg).not.toContain("ZSDR");
  }

  const speedChart = charts.find((chart) => chart.id === "coder-speed-pareto");
  const costChart = charts.find((chart) => chart.id === "coder-cost-pareto");
  expect(speedChart?.svg).toContain("PAR-1 Mean Wall Time per Task");
  expect(costChart?.svg).toContain("Mean Attempt Cost per Evaluated Task");

  const html = renderHtmlReport(summary, charts);
  expect(html.startsWith("<!doctype html>")).toBe(true);
  expect(html).toContain("Claude Opus 5.5 (medium)");
  expect(html).toContain("GPT-6.2 Astra (medium)");
  expect(html).toContain("$0.97");
  expect(html).not.toContain("LSAS");
  expect(html).not.toContain("ZSDR");
  expect(html).not.toMatch(/\b(?:src|href)=["']https?:\/\//iu);

  const detailed = renderDetailedReport(trials, charts, "charts");
  expect(detailed).toContain(
    "## Combined Autonomous Coder Index (Phases 1 + 3)"
  );
  expect(detailed).toContain("Claude Opus 5.5 (medium)");
  expect(detailed).toContain("GPT-6.2 Astra (medium)");
  expect(detailed).not.toContain("LSAS");
  expect(detailed).not.toContain("ZSDR");
  expect(detailed).toMatch(/!\[[^\]]+\]\(charts\/coder-cost-pareto\.svg\)/u);
  expect(detailed).toMatch(/!\[[^\]]+\]\(charts\/pair-synergy-matrix\.svg\)/u);
  expect(detailed).toContain("report.html");
});

test("generates only role-relevant charts for single-phase coder runs", () => {
  const charts = renderBenchmarkCharts(
    summarizeBenchmark([makeChartTrial({ model: "openai/gpt-6.2-sol#medium" })])
  );

  const ids = charts.map((chart) => chart.id);

  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.toSorted()).toEqual(
    [
      "coder-cost-pareto",
      "failure-taxonomy",
      "task-heatmap",
      "overhead-and-diff",
    ].toSorted()
  );
});

test("renderMarkdownReport orders role sections, tie-breaks leaderboards, escapes cells, and notes infra errors", () => {
  const markdown = renderMarkdownReport([
    makeChartTrial({
      task_id: "first",
      role: "pair",
      model: "coder",
      reviewer_model: "reviewer",
    }),
    makeChartTrial({
      task_id: "second",
      role: "code-reviewer",
      model: "variable",
      agent_profile: "neutral",
      wall_s: 8,
    }),
    makeChartTrial({
      task_id: "third",
      role: "code-reviewer",
      model: "variable",
      agent_profile: "neutral",
      wall_s: 4,
      passed: false,
      checks: {
        caught_bug: false,
        precision_no_false_alarms: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
      },
      notes: ["Pipes | and\nlines"],
    }),
    makeChartTrial({
      task_id: "fourth",
      role: "code-reviewer",
      model: "quicker",
      agent_profile: "neutral",
      wall_s: 2,
      passed: false,
      checks: {
        caught_bug: false,
        precision_no_false_alarms: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
      },
    }),
    makeChartTrial({
      task_id: "fifth",
      role: "coder",
      model: "standalone",
      status: "infra_error",
      passed: false,
      checks: { grader_error: false },
      error_message: "grader_error: boom",
    }),
    makeChartTrial({
      task_id: "sixth",
      role: "code-reviewer",
      model: "variable",
      agent_profile: "file:alternate",
      passed: false,
      checks: {
        caught_bug: false,
        precision_no_false_alarms: true,
        bounce_correctness: true,
        read_only_clean_repo: true,
      },
    }),
  ]);

  expect(markdown.match(/^## .+$/gmu)).toEqual([
    "## code-reviewer leaderboard",
    "## coder leaderboard",
    "## pair leaderboard",
    "## Per-trial breakdown",
  ]);
  const variableIndex = markdown.indexOf("| variable | neutral");
  const quickerIndex = markdown.indexOf("| quicker | neutral");

  expect(variableIndex).toBeGreaterThan(-1);
  expect(quickerIndex).toBeGreaterThan(variableIndex);
  expect(markdown).toContain("| variable | file:alternate |");
  expect(markdown).toContain("| coder -> reviewer |");
  expect(markdown).toContain("Pipes \\| and lines");
  expect(markdown).toMatch(/infra_error|coverage/iu);
  expect(
    [
      ...markdown.matchAll(
        /^\| (?<rank>first|second|third|fourth|fifth|sixth) \|/gmu
      ),
    ].map((match) => match.groups?.rank)
  ).toEqual(["first", "second", "third", "fourth", "fifth", "sixth"]);
  expect(
    renderMarkdownReport([makeChartTrial({ role: "pair" })]).match(/^## .+$/gmu)
  ).toEqual(["## pair leaderboard", "## Per-trial breakdown"]);
});
