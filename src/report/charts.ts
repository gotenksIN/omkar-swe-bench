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

const formatCostAxis = (value: number): string => {
  if (value < 0.1) {
    return `$${value.toFixed(3)}`;
  }

  return `$${value < 1 ? value.toFixed(2) : value.toFixed(1)}`;
};

export const renderBenchmarkCharts = (
  summary: BenchmarkSummary
): readonly GeneratedChart[] => {
  const charts: GeneratedChart[] = [];

  const evaluatedCombined = summary.combinedCoderRows.filter(
    (row) => row.evaluatedTrials > 0
  );

  const evaluatedCoders = summary.coderRows.filter(
    (row) => row.evaluatedTrials > 0
  );

  const evaluatedReviewers = summary.reviewerRows.filter(
    (row) => row.evaluatedTrials > 0
  );

  if (evaluatedCombined.length > 0) {
    const costItems: ScatterItem[] = evaluatedCombined.map((row) => ({
      id: row.model,
      label: displayModelLabel(row.model),
      keyMetric: `${row.aci.toFixed(1)} · $${row.meanAttemptCostUsd.toFixed(3)}`,
      provider: row.provider,
      x: row.meanAttemptCostUsd,
      y: row.aci,
      tip: `${displayModelLabel(row.model)} | ACI ${row.aci.toFixed(1)} (Solo ${row.solo.quality.toFixed(1)}, Collab ${row.coderCollabQ === null ? "—" : row.coderCollabQ.toFixed(1)}) | Pass@1 ${row.resolvedCount}/${row.evaluatedTrials} (${(100 * row.passAt1).toFixed(1)}%) | Mean attempt $${row.meanAttemptCostUsd.toFixed(3)}/task | $/Resolved ${row.costPerResolvedUsd === null ? "—" : `$${row.costPerResolvedUsd.toFixed(3)}`} | PAR-1 ${row.par1WallS.toFixed(1)}s`,
    }));

    charts.push(
      buildParetoChart(
        {
          id: "coder-cost-pareto",
          filename: "coder-cost-pareto.svg",
          title: "Coder Autonomy vs. Cost Pareto Frontier",
          subtitle:
            "Task-proportional ACI vs. mean attempt inference cost per evaluated task (USD, log scale, excludes 429/5xx retries)",
          category: "coder",
        },
        {
          xLabel: "Mean Attempt Cost per Evaluated Task (USD, log scale)",
          yLabel: "Autonomous Coder Index (ACI, 0–100)",
          logX: true,
          formatX: formatCostAxis,
          items: costItems,
        }
      )
    );

    const speedItems: ScatterItem[] = evaluatedCombined.map((row) => ({
      id: row.model,
      label: displayModelLabel(row.model),
      keyMetric: `${row.aci.toFixed(1)} · ${row.par1WallS.toFixed(0)}s`,
      provider: row.provider,
      x: row.par1WallS,
      y: row.aci,
      tip: `${displayModelLabel(row.model)} | ACI ${row.aci.toFixed(1)} | PAR-1 ${row.par1WallS.toFixed(1)}s/task | Med wall ${row.medianWallS.toFixed(1)}s | Mean attempt $${row.meanAttemptCostUsd.toFixed(3)}/task`,
    }));

    charts.push(
      buildParetoChart(
        {
          id: "coder-speed-pareto",
          filename: "coder-speed-pareto.svg",
          title: "Coder Autonomy vs. PAR-1 Wall Time Pareto Frontier",
          subtitle:
            "Task-proportional ACI vs. PAR-1 timeout-penalized mean wall time per evaluated task (seconds)",
          category: "coder",
        },
        {
          xLabel: "PAR-1 Mean Wall Time per Task (seconds)",
          yLabel: "Autonomous Coder Index (ACI, 0–100)",
          logX: false,
          formatX: (value) => `${value.toFixed(0)}s`,
          items: speedItems,
        }
      )
    );
  } else if (evaluatedCoders.length > 0) {
    const costItems: ScatterItem[] = evaluatedCoders.map((row) => ({
      id: row.label,
      label: displayModelLabel(row.model),
      keyMetric: `${row.quality.toFixed(1)} · $${row.meanAttemptCostUsd.toFixed(3)}`,
      provider: row.provider,
      x: row.meanAttemptCostUsd,
      y: row.quality,
      tip: `${displayModelLabel(row.model)} | Solo Q ${row.quality.toFixed(1)} | Pass@1 ${row.resolvedCount}/${row.evaluatedTrials} (${(100 * row.passAt1).toFixed(1)}%) | Mean attempt $${row.meanAttemptCostUsd.toFixed(3)}/task | PAR-1 ${row.par1WallS.toFixed(1)}s`,
    }));

    charts.push(
      buildParetoChart(
        {
          id: "coder-cost-pareto",
          filename: "coder-cost-pareto.svg",
          title: "Standalone Coder Quality vs. Cost Pareto Frontier",
          subtitle:
            "Quality Score (Q) vs. mean attempt inference cost per evaluated task (USD, log scale)",
          category: "coder",
        },
        {
          xLabel: "Mean Attempt Cost per Evaluated Task (USD, log scale)",
          yLabel: "Quality Score (Q, 0–100)",
          logX: true,
          formatX: formatCostAxis,
          items: costItems,
        }
      )
    );
  }

  if (evaluatedReviewers.length > 0) {
    const calNote = `${evaluatedReviewers[0]?.evaluatedTrials ?? 0} tasks`;

    const reviewerCostItems: ScatterItem[] = evaluatedReviewers.map((row) => ({
      id: row.label,
      label: displayModelLabel(row.model),
      keyMetric: `${row.quality.toFixed(1)} · $${row.meanAttemptCostUsd.toFixed(3)}`,
      provider: row.provider,
      x: row.meanAttemptCostUsd,
      y: row.quality,
      tip: `${displayModelLabel(row.model)} | Reviewer Q ${row.quality.toFixed(1)} | Pass@1 ${row.resolvedCount}/${row.evaluatedTrials} | FP ${row.falsePositiveP0P2}, P3 ${row.nitpickP3} | Mean attempt $${row.meanAttemptCostUsd.toFixed(3)}/task | PAR-1 ${row.par1WallS.toFixed(1)}s`,
    }));

    charts.push(
      buildParetoChart(
        {
          id: "reviewer-cost-pareto",
          filename: "reviewer-cost-pareto.svg",
          title: "Code Reviewer Quality vs. Cost Pareto Frontier",
          subtitle: `Code Reviewer Quality Score (Q_rev, ${calNote}) vs. mean attempt inference cost per evaluated task (USD, log scale)`,
          category: "reviewer",
        },
        {
          xLabel: "Mean Attempt Cost per Evaluated Task (USD, log scale)",
          yLabel: "Code Reviewer Quality Score (Q_rev, 0–100)",
          logX: true,
          formatX: formatCostAxis,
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
        "Pair System Q, Pass@1, synergy delta, attempt cost, and PAR-1 wall time across every coder → reviewer pairing",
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
