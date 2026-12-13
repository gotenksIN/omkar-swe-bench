import {
  renderFailureTaxonomy,
  renderOverheadAndDiff,
  renderPairSynergyMatrix,
  renderTaskHeatmap,
} from "./charts/categorical.ts";
import type { GeneratedChart, ScatterItem } from "./charts/primitives.ts";
import {
  renderParetoScatter,
  renderReviewerCalibration,
} from "./charts/scatter.ts";
import type { ParetoChartOptions } from "./charts/scatter.ts";
import { displayModelLabel } from "./scoring.ts";
import type { BenchmarkSummary } from "./scoring.ts";

export { escapeMarkup, providerCssKey } from "./charts/primitives.ts";

export type { GeneratedChart } from "./charts/primitives.ts";

const buildParetoChart = (
  meta: Omit<GeneratedChart, "svg">,
  options: Omit<ParetoChartOptions, "title" | "subtitle">
): GeneratedChart => ({
  ...meta,
  svg: renderParetoScatter({
    ...options,
    title: meta.title,
    subtitle: meta.subtitle,
  }),
});

export const renderBenchmarkCharts = (
  summary: BenchmarkSummary
): readonly GeneratedChart[] => {
  const charts: GeneratedChart[] = [];

  if (summary.combinedCoderRows.length > 0) {
    const trialCount = summary.combinedCoderRows[0]?.evaluatedTrials ?? 0;

    const costItems: ScatterItem[] = summary.combinedCoderRows.map((row) => ({
      id: row.model,
      label: displayModelLabel(row.model),
      keyMetric: `${row.aci.toFixed(1)} · $${row.totalCostUsd.toFixed(2)}`,
      provider: row.provider,
      x: row.totalCostUsd,
      y: row.aci,
      tip: `${displayModelLabel(row.model)} | ACI ${row.aci.toFixed(1)} (Solo ${row.solo.quality.toFixed(1)}, Collab ${row.coderCollabQ.toFixed(1)}) | Pass@1 ${row.resolvedCount}/${row.evaluatedTrials} (${(100 * row.passAt1).toFixed(1)}%) | Cost $${row.totalCostUsd.toFixed(2)} | Wall ${Math.round(row.totalWallS)}s`,
    }));

    charts.push(
      buildParetoChart(
        {
          id: "coder-cost-pareto",
          filename: "coder-cost-pareto.svg",
          title: "Coder Autonomy vs. Cost Pareto Frontier",
          subtitle: `ACI (0.6× Solo + 0.4× Pair LSAS, ${trialCount} trials) vs. total suite cost (USD, log scale)`,
          category: "coder",
        },
        {
          xLabel: `Total ${trialCount}-Trial API Cost (USD, log scale)`,
          yLabel: "Autonomous Coder Index (ACI, 0–100)",
          logX: true,
          formatX: (value) =>
            `$${value < 1 ? value.toFixed(2) : value.toFixed(value % 1 === 0 ? 0 : 1)}`,
          items: costItems,
        }
      )
    );

    const speedItems: ScatterItem[] = summary.combinedCoderRows.map((row) => ({
      id: row.model,
      label: displayModelLabel(row.model),
      keyMetric: `${row.aci.toFixed(1)} · ${(row.totalWallS / 60).toFixed(1)}m`,
      provider: row.provider,
      x: row.totalWallS / 60,
      y: row.aci,
      tip: `${displayModelLabel(row.model)} | ACI ${row.aci.toFixed(1)} | Total wall ${(row.totalWallS / 60).toFixed(1)} min (${Math.round(row.totalWallS)}s) | Med wall ${row.medianWallS.toFixed(1)}s | Cost $${row.totalCostUsd.toFixed(2)}`,
    }));

    charts.push(
      buildParetoChart(
        {
          id: "coder-speed-pareto",
          filename: "coder-speed-pareto.svg",
          title: "Coder Autonomy vs. Wall-Clock Time Pareto Frontier",
          subtitle: `ACI (${trialCount} trials) vs. total end-to-end wall-clock time (minutes)`,
          category: "coder",
        },
        {
          xLabel: `Total ${trialCount}-Trial Wall-Clock Time (minutes)`,
          yLabel: "Autonomous Coder Index (ACI, 0–100)",
          logX: false,
          formatX: (value) => `${value.toFixed(0)}m`,
          items: speedItems,
        }
      )
    );
  } else if (summary.coderRows.length > 0) {
    const costItems: ScatterItem[] = summary.coderRows.map((row) => ({
      id: row.label,
      label: displayModelLabel(row.model),
      keyMetric: `${row.quality.toFixed(1)} · $${row.totalCostUsd.toFixed(2)}`,
      provider: row.provider,
      x: row.totalCostUsd,
      y: row.quality,
      tip: `${displayModelLabel(row.model)} | Solo Q ${row.quality.toFixed(1)} | Pass@1 ${row.resolvedCount}/${row.evaluatedTrials} (${(100 * row.passAt1).toFixed(1)}%) | Cost $${row.totalCostUsd.toFixed(2)} | Med wall ${row.medianWallS.toFixed(1)}s`,
    }));

    charts.push(
      buildParetoChart(
        {
          id: "coder-cost-pareto",
          filename: "coder-cost-pareto.svg",
          title: "Standalone Coder Autonomy vs. Cost Pareto Frontier",
          subtitle:
            "Low-Steering Autonomy Score (LSAS) vs. total suite API cost (USD, log scale)",
          category: "coder",
        },
        {
          xLabel: "Total Suite API Cost (USD, log scale)",
          yLabel: "Low-Steering Autonomy Score (LSAS, 0–100)",
          logX: true,
          formatX: (value) =>
            `$${value < 1 ? value.toFixed(2) : value.toFixed(1)}`,
          items: costItems,
        }
      )
    );
  }

  if (summary.reviewerRows.length > 0) {
    const calNote = `${summary.reviewerRows[0]?.evaluatedTrials ?? 0} tasks`;

    const reviewerCostItems: ScatterItem[] = summary.reviewerRows.map(
      (row) => ({
        id: row.label,
        label: displayModelLabel(row.model),
        keyMetric: `${row.quality.toFixed(1)} · $${row.totalCostUsd.toFixed(2)}`,
        provider: row.provider,
        x: row.totalCostUsd,
        y: row.quality,
        tip: `${displayModelLabel(row.model)} | Reviewer Q ${row.quality.toFixed(1)} | Pass@1 ${row.resolvedCount}/${row.evaluatedTrials} | FP ${row.falsePositiveP0P2}, P3 ${row.nitpickP3} | Cost $${row.totalCostUsd.toFixed(2)} | Med wall ${row.medianWallS.toFixed(1)}s`,
      })
    );

    charts.push(
      buildParetoChart(
        {
          id: "reviewer-cost-pareto",
          filename: "reviewer-cost-pareto.svg",
          title: "Code Reviewer Autonomy vs. Cost Pareto Frontier",
          subtitle: `Code Reviewer LSAS (${calNote}) vs. suite API cost (USD, log scale)`,
          category: "reviewer",
        },
        {
          xLabel: "Suite API Cost (USD, log scale)",
          yLabel: "Code Reviewer LSAS (0–100)",
          logX: true,
          formatX: (value) =>
            `$${value < 1 ? value.toFixed(2) : value.toFixed(1)}`,
          items: reviewerCostItems,
        }
      ),
      {
        id: "reviewer-calibration",
        filename: "reviewer-calibration.svg",
        title: "Code Reviewer Calibration Quadrant",
        subtitle: `Defect recall vs. false-alarm restraint (${calNote}); bubble size = median wall time`,
        category: "reviewer",
        svg: renderReviewerCalibration(summary.reviewerRows),
      }
    );
  }

  if (summary.coderRows.length > 0 || summary.reviewerRows.length > 0) {
    charts.push({
      id: "failure-taxonomy",
      filename: "failure-taxonomy.svg",
      title: "Low-Steering Babysitting & Failure Taxonomy",
      subtitle:
        "Breakdown of every model's trials from clean first-shot passes to self-healed friction, hygiene nudges, broken deliverables, and timeouts",
      category: "overview",
      svg: renderFailureTaxonomy(summary),
    });
  }

  if (summary.pairMatrix.length > 0) {
    charts.push({
      id: "pair-synergy-matrix",
      filename: "pair-synergy-matrix.svg",
      title: "Phase 3 Coder × Reviewer Synergy Matrix",
      subtitle:
        "Pair LSAS, Pass@1, cost, and median wall time across every coder → reviewer pairing",
      category: "pair",
      svg: renderPairSynergyMatrix(summary),
    });
  }

  if (summary.taskCells.length > 0) {
    charts.push({
      id: "task-heatmap",
      filename: "task-heatmap.svg",
      title: "Diagnostic Task × Model Outcome Heatmap",
      subtitle:
        "All trials colored by 5-tier babysitting taxonomy and annotated with wall time",
      category: "overview",
      svg: renderTaskHeatmap(summary),
    });
  }

  if (summary.coderRows.length > 0) {
    charts.push({
      id: "overhead-and-diff",
      filename: "overhead-and-diff.svg",
      title: "Inference Overhead & Diff Discipline (Coders)",
      subtitle:
        "Active model throughput (total_model_tok_per_s), reasoning token share, and passing diff size relative to task median",
      category: "coder",
      svg: renderOverheadAndDiff(summary),
    });
  }

  return charts;
};
