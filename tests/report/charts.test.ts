import { expect, test } from "bun:test";

import { renderBenchmarkCharts } from "../../src/report/charts.ts";
import { summarizeBenchmark } from "../../src/report/scoring.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { makeTrial } from "../helpers/trial.ts";

const makeChartTrial = (overrides: Partial<TrialResult> = {}): TrialResult =>
  makeTrial({
    task_id: "coder-a",
    model: "anthropic/claude-opus-5-5#medium",
    wall_s: 35,
    root_cost_usd: 0.15,
    total_cost_usd: 0.15,
    git_diff: "diff --git a/a.py b/a.py\n@@ -1 +1,3 @@\n+x = 1\n+y = 2\n",
    ...overrides,
  });

test("generates the full 8-chart SVG suite for multi-phase benchmark summaries", () => {
  const trials: TrialResult[] = [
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

  const charts = renderBenchmarkCharts(summarizeBenchmark(trials));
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
