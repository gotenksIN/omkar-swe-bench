import { expect, test } from "bun:test";

import { renderBenchmarkCharts } from "../../src/report/charts.ts";
import { renderHtmlReport } from "../../src/report/html.ts";
import { renderDetailedReport } from "../../src/report/markdown.ts";
import { summarizeBenchmark } from "../../src/report/scoring.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { makeTrial } from "../helpers/trial.ts";

test("renders self-contained HTML dashboard and detailed LSAS Markdown report", () => {
  const trials: TrialResult[] = [
    makeTrial({
      model: "anthropic/claude-opus-5-5#medium",
      root_cost_usd: 0.2,
      total_cost_usd: 0.2,
    }),
    makeTrial({
      task_id: "pair-a",
      role: "pair",
      model: "anthropic/claude-opus-5-5#medium",
      reviewer_model: "openai/gpt-6.2-astra#medium",
      root_cost_usd: 0.3,
      total_cost_usd: 0.3,
    }),
    makeTrial({
      task_id: "rev-a",
      role: "code-reviewer",
      model: "openai/gpt-6.2-astra#medium",
      defect_recall: 1,
      root_cost_usd: 0.08,
      total_cost_usd: 0.08,
    }),
  ];

  const summary = summarizeBenchmark(trials);
  const charts = renderBenchmarkCharts(summary);
  const html = renderHtmlReport(summary, charts);
  const md = renderDetailedReport(trials, charts, "charts");

  expect(html.startsWith("<!doctype html>")).toBe(true);
  expect(html).toContain("Claude Opus 5.5 (medium)");
  expect(html).toContain("GPT-6.2 Astra (medium)");
  expect(html).toContain("100.0");
  expect(html).toContain("$0.58");
  expect(html).not.toContain("19 trials");
  expect(html).not.toContain("LSAS");
  expect(html).not.toContain("ZSDR");
  expect(html).not.toMatch(/\b(?:src|href)=["']https?:\/\//iu);

  expect(md).toContain("## Combined Autonomous Coder Index (Phases 1 + 3)");
  expect(md).toContain("Claude Opus 5.5 (medium)");
  expect(md).toContain("GPT-6.2 Astra (medium)");
  expect(md).not.toContain("LSAS");
  expect(md).not.toContain("ZSDR");
  expect(md).toMatch(/!\[[^\]]+\]\(charts\/coder-cost-pareto\.svg\)/u);
  expect(md).toMatch(/!\[[^\]]+\]\(charts\/pair-synergy-matrix\.svg\)/u);
  expect(md).toContain("report.html");
});
