import type { TrialResult } from "../runner/types.ts";
import type { GeneratedChart } from "./charts.ts";
import {
  computeParetoFrontier,
  displayModelLabel,
  formatNumber,
  formatPct,
  formatUsd,
  modelLabelForTrial,
  summarizeBenchmark,
  summarizeRoleGroups,
} from "./scoring.ts";
import type { BenchmarkSummary, ModelRoleSummary } from "./scoring.ts";

const roles = ["code-reviewer", "coder", "pair"] as const;

const tableRow = (cells: readonly string[]): string =>
  `| ${cells
    .map((cell) =>
      cell
        .replaceAll("\\", "\\\\")
        .replaceAll("|", "\\|")
        .replaceAll(/[\r\n]+/gu, " ")
    )
    .join(" | ")} |`;

type Alignment = "left" | "right" | "center";

const alignMarker = (align: Alignment): string => {
  if (align === "right") {
    return "---:";
  }

  if (align === "center") {
    return ":---:";
  }

  return ":---";
};

const tableHeader = (
  columns: readonly string[],
  alignments?: readonly Alignment[]
): string[] => [
  tableRow(columns),
  tableRow(
    columns.map((_, idx) =>
      alignments === undefined ? "---" : alignMarker(alignments[idx] ?? "left")
    )
  ),
];

const detailsBlock = (title: string, body: readonly string[]): string[] => [
  "<details>",
  `<summary>${title}</summary>`,
  "",
  ...body,
  "",
  "</details>",
  "",
];

const formatMinutes = (seconds: number): string =>
  seconds >= 120 ? `${(seconds / 60).toFixed(1)}m` : `${Math.round(seconds)}s`;

const leaderboardRow = (summary: ModelRoleSummary): string =>
  tableRow([
    summary.label,
    summary.agentProfile,
    summary.quality.toFixed(1),
    formatPct(summary.passAt1),
    formatNumber(summary.qualitySd, 1),
    formatNumber(summary.coldVisibleS, 2, "s"),
    formatNumber(summary.warmVisibleS, 2, "s"),
    formatNumber(summary.medianDecodeTokPerS, 0),
    formatNumber(summary.medianTotalTokPerS, 0),
    formatPct(summary.medianCacheHitRatio, 0),
    formatNumber(summary.medianWallS, 1, "s"),
    formatUsd(summary.meanAttemptCostUsd, 4),
  ]);

export const renderMarkdownReport = (
  results: readonly TrialResult[]
): string => {
  const lines = ["# OmkarSWE bench", ""];
  const summary = summarizeBenchmark(results);

  if (summary.infraErrorCount > 0) {
    lines.push(
      `> **Coverage notice:** Excluded **${summary.infraErrorCount}** \`infra_error\` trial(s) (**${summary.graderErrorCount}** \`grader_error\`) from capability means (${summary.evaluatedTrials}/${summary.scheduledTrials} evaluated).`,
      ""
    );
  }

  const summaryRowsByRole: Readonly<
    Record<(typeof roles)[number], readonly ModelRoleSummary[]>
  > = {
    "code-reviewer": summary.reviewerRows,
    coder: summary.coderRows,
    pair: summary.pairRows,
  };

  for (const role of roles) {
    const groups = summarizeRoleGroups(results, role);

    if (groups.length === 0) {
      continue;
    }

    lines.push(
      `## ${role} leaderboard`,
      "",
      ...tableHeader([
        "Model",
        "Profile",
        "Q",
        "Pass@1",
        "Q SD",
        "Cold visible",
        "Warm visible",
        "Decode tok/s",
        "Total tok/s",
        "Cache hit",
        "Wall",
        "Cost/task",
      ])
    );

    for (const row of groups) {
      lines.push(leaderboardRow(row));
    }

    lines.push(...replicateAndTieNotes(summaryRowsByRole[role]), "");
  }

  lines.push(
    "## Per-trial breakdown",
    "",
    ...tableHeader([
      "Task",
      "Model",
      "Profile",
      "Rep",
      "Resolved",
      "Q",
      "Wall",
      "Cold visible",
      "Notes",
    ])
  );

  for (const item of summary.scoredTrials) {
    const { trial } = item;

    lines.push(
      tableRow([
        trial.task_id,
        modelLabelForTrial(trial),
        trial.agent_profile,
        String(trial.repetition),
        item.resolved ? "Yes" : "No",
        item.quality.toFixed(1),
        formatNumber(trial.wall_s, 1, "s"),
        formatNumber(trial.first_ttfvt_s, 2, "s"),
        trial.notes.join("; "),
      ])
    );
  }

  return `${lines.join("\n")}\n`;
};

const replicateAndTieNotes = (rows: readonly ModelRoleSummary[]): string[] => {
  const notes: string[] = [];
  const hasReplicates = rows.some((row) => row.maxReplicates >= 2);

  if (hasReplicates) {
    const summary = rows
      .map(
        (row) =>
          `${displayModelLabel(row.label)}: cell-med ${row.meanOfCellMedians.toFixed(1)} (${row.meanOfCellMins.toFixed(1)}–${row.meanOfCellMaxes.toFixed(1)}), Pass@k ${formatPct(row.passAtK, 0)}, Pass^k ${row.passAllKCount}/${row.cellCount}`
      )
      .join("; ");

    notes.push("", `Replicate spread: ${summary}.`);
  }

  const spreadValues = rows.flatMap((row) =>
    row.medianCellSpread === null ? [] : [row.medianCellSpread]
  );

  const tieBand = Math.max(
    1,
    spreadValues.length === 0 ? 0 : Math.max(...spreadValues)
  );

  const ties: string[] = [];

  for (let i = 0; i + 1 < rows.length; i += 1) {
    const upper = rows[i];
    const lower = rows[i + 1];

    if (
      upper !== undefined &&
      lower !== undefined &&
      upper.quality - lower.quality <= tieBand
    ) {
      ties.push(
        `${displayModelLabel(upper.label)} vs ${displayModelLabel(lower.label)} (Δ ${(upper.quality - lower.quality).toFixed(1)})`
      );
    }
  }

  if (ties.length > 0) {
    notes.push(
      "",
      `Close-score ties (within ${tieBand.toFixed(1)} Q): ${ties.join("; ")}.`
    );
  }

  return notes;
};

const compactRoleTableLines = (
  rows: readonly ModelRoleSummary[],
  isReviewer: boolean
): string[] => {
  if (isReviewer) {
    const lines = [
      ...tableHeader(
        ["Rank", "Model", "Q_rev", "Micro-Recall", "Alarms", "Cost/task"],
        ["right", "left", "right", "right", "right", "right"]
      ),
    ];

    for (const [index, row] of rows.entries()) {
      const alarms =
        row.falsePositiveP0P2 === 0 && row.nitpickP3 === 0
          ? "0"
          : `${row.falsePositiveP0P2} FP · ${row.nitpickP3} P3`;

      lines.push(
        tableRow([
          String(index + 1),
          displayModelLabel(row.label),
          row.quality.toFixed(1),
          row.defectRecall === null ? "—" : formatPct(row.defectRecall, 0),
          alarms,
          formatUsd(row.meanAttemptCostUsd, 3),
        ])
      );
    }

    lines.push(...replicateAndTieNotes(rows));

    return lines;
  }

  const lines = [
    ...tableHeader(
      ["Rank", "Model", "Q", "Pass@1", "Cost/task · PAR-1"],
      ["right", "left", "right", "right", "right"]
    ),
  ];

  for (const [index, row] of rows.entries()) {
    lines.push(
      tableRow([
        String(index + 1),
        displayModelLabel(row.label),
        row.quality.toFixed(1),
        `${row.resolvedCount}/${row.evaluatedTrials} (${formatPct(row.passAt1, 0)})`,
        `${formatUsd(row.meanAttemptCostUsd, 3)} · ${formatNumber(row.par1WallS, 0, "s")}`,
      ])
    );
  }

  lines.push(...replicateAndTieNotes(rows));

  return lines;
};

const fullRoleTableLines = (
  rows: readonly ModelRoleSummary[],
  isReviewer: boolean
): string[] => {
  const header = isReviewer
    ? [
        "Rank",
        "Model",
        "Q_rev",
        "Pass@1",
        "Resolved",
        "Micro-recall",
        "Precision",
        "P0–P2 FPs",
        "P3 nits",
        "Cost/task",
        "PAR-1 wall",
        "Cold TTFT",
        "Active tok/s",
        "Reasoning %",
      ]
    : [
        "Rank",
        "Model",
        "Q",
        "Pass@1",
        "Resolved",
        "95% CI ±",
        "Prod diff ratio",
        "Cost/task",
        "PAR-1 wall",
        "Cold TTFT",
        "Active tok/s",
        "Reasoning %",
      ];

  const alignments: Alignment[] = header.map((_, idx) =>
    idx === 1 ? "left" : "right"
  );

  const lines = [...tableHeader(header, alignments)];

  for (const [index, row] of rows.entries()) {
    lines.push(
      tableRow(
        isReviewer
          ? [
              String(index + 1),
              `\`${row.label}\``,
              row.quality.toFixed(1),
              formatPct(row.passAt1),
              `${row.resolvedCount}/${row.evaluatedTrials}`,
              row.defectRecall === null ? "—" : formatPct(row.defectRecall),
              row.findingPrecision === null
                ? "—"
                : formatPct(row.findingPrecision),
              String(row.falsePositiveP0P2),
              String(row.nitpickP3),
              formatUsd(row.meanAttemptCostUsd, 3),
              formatNumber(row.par1WallS, 1, "s"),
              formatNumber(row.coldVisibleS, 2, "s"),
              formatNumber(row.medianTotalTokPerS, 0),
              formatPct(row.medianReasoningShare, 0),
            ]
          : [
              String(index + 1),
              `\`${row.label}\``,
              row.quality.toFixed(1),
              formatPct(row.passAt1),
              `${row.resolvedCount}/${row.evaluatedTrials}`,
              formatNumber(row.ci95HalfWidth, 1),
              formatNumber(row.medianDiffRatio, 2, "×"),
              formatUsd(row.meanAttemptCostUsd, 3),
              formatNumber(row.par1WallS, 1, "s"),
              formatNumber(row.coldVisibleS, 2, "s"),
              formatNumber(row.medianTotalTokPerS, 0),
              formatPct(row.medianReasoningShare, 0),
            ]
      )
    );
  }

  return lines;
};

const highlightRows = (summary: BenchmarkSummary): string[] => {
  const items: string[][] = [];

  const evaluatedCombined = summary.combinedCoderRows.filter(
    (row) => row.evaluatedTrials > 0
  );

  if (evaluatedCombined.length > 0) {
    const [topCoder] = evaluatedCombined;

    if (topCoder !== undefined) {
      items.push([
        "Best Overall Coder",
        displayModelLabel(topCoder.model),
        `ACI ${topCoder.aci.toFixed(1)}`,
        `$${topCoder.meanAttemptCostUsd.toFixed(3)}/task · PAR-1 ${formatMinutes(topCoder.par1WallS)}`,
      ]);
    }

    const costFrontier = computeParetoFrontier(
      evaluatedCombined.map((row) => ({
        id: row.model,
        row,
        x: row.meanAttemptCostUsd,
        y: row.aci,
      }))
    );

    const bestValue = costFrontier.find(
      (entry) => entry.row.model !== topCoder?.model
    );

    if (bestValue !== undefined) {
      items.push([
        "Best Value Coder",
        displayModelLabel(bestValue.row.model),
        `ACI ${bestValue.row.aci.toFixed(1)}`,
        `$${bestValue.row.meanAttemptCostUsd.toFixed(3)}/task · PAR-1 ${formatMinutes(bestValue.row.par1WallS)}`,
      ]);
    }

    const speedFrontier = computeParetoFrontier(
      evaluatedCombined.map((row) => ({
        id: row.model,
        row,
        x: row.par1WallS,
        y: row.aci,
      }))
    );

    const fastest = speedFrontier.find(
      (entry) =>
        entry.row.model !== topCoder?.model &&
        entry.row.model !== bestValue?.row.model
    );

    if (fastest !== undefined) {
      items.push([
        "Fastest Pareto Coder",
        displayModelLabel(fastest.row.model),
        `ACI ${fastest.row.aci.toFixed(1)}`,
        `PAR-1 ${formatMinutes(fastest.row.par1WallS)} · $${fastest.row.meanAttemptCostUsd.toFixed(3)}/task`,
      ]);
    }
  }

  const topReviewer = summary.reviewerRows.find(
    (row) => row.evaluatedTrials > 0
  );

  if (topReviewer !== undefined) {
    items.push([
      "Top Code Reviewer",
      displayModelLabel(topReviewer.model),
      `Q_rev ${topReviewer.quality.toFixed(1)}`,
      `$${topReviewer.meanAttemptCostUsd.toFixed(3)}/task · PAR-1 ${topReviewer.par1WallS.toFixed(0)}s`,
    ]);
  }

  if (items.length === 0) {
    return [];
  }

  return [
    "## Highlights",
    "",
    ...tableHeader(
      ["Category", "Model", "Score", "Cost · Speed"],
      ["left", "left", "right", "right"]
    ),
    ...items.map(tableRow),
    "",
  ];
};

export const renderDetailedReport = (
  input: BenchmarkSummary | readonly TrialResult[],
  charts: readonly GeneratedChart[] = [],
  chartPrefix = "charts"
): string => {
  const summary = "scoredTrials" in input ? input : summarizeBenchmark(input);
  const byId = new Map(charts.map((chart) => [chart.id, chart]));

  const embed = (id: string): string[] => {
    const chart = byId.get(id);

    return chart === undefined
      ? []
      : [`![${chart.title}](${chartPrefix}/${chart.filename})`, ""];
  };

  const passPct = formatPct(
    summary.evaluatedTrials === 0
      ? 0
      : summary.totalResolved / summary.evaluatedTrials
  );

  const coverageWarning =
    summary.infraErrorCount > 0
      ? [
          `> **Coverage notice:** Excluded **${summary.infraErrorCount}** \`infra_error\` trial(s) (**${summary.graderErrorCount}** \`grader_error\`) from capability means (${summary.evaluatedTrials}/${summary.scheduledTrials} evaluated).`,
          "",
        ]
      : [];

  const lines: string[] = [
    "# OmkarSWE bench — Evaluation Report",
    "",
    `**${summary.evaluatedTrials}/${summary.scheduledTrials} evaluated trials** · **${summary.totalResolved}/${summary.evaluatedTrials}** Pass@1 (${passPct}) · **$${summary.totalAttemptCostUsd.toFixed(2)}** attempt API cost`,
    "",
    ...coverageWarning,
    "Open [`report.html`](report.html) for interactive hover tooltips and phase tabs, or read [`craft.md`](craft.md) for host-side code craft metrics.",
    "",
    ...highlightRows(summary),
    ...detailsBlock("Scoring methodology (Resolved, Q, ACI, Q_rev)", [
      "- **Resolved (`Pass@1` / `Pass@k` / `Pass^k`):** Orthogonal binary deliverable gate requiring all Tier A outcome checks and Tier B hygiene/verification checks to pass. Self-healed Tier C in-session friction does not flip `resolved` to `false`.",
      "- **Banded Quality Score (`Q`, 0–100):** Timeouts/crashes score `0`; broken deliverables (Tier A fail) live in `[0, 15]`; human-nudge deliverables (Tier B fail) live in `[30, 60]`; resolved deliverables live in `[75, 100]` minus per-trial friction (`P_fric`, with 1 free exploratory root tool error) and production-LOC-normalized craft (`P_craft`).",
      "- **Task-Proportional ACI:** Equal weight per coder-evaluated task across Solo (`Q`) and Pair (`CoderCollabQ`, which excludes unstimulated `partner_fault` cells where the paired Reviewer missed `caughtEdge` or a planted trap).",
      "- **Code Reviewer `Q_rev`:** Empty/malformed and failed bounce/exclusion verdicts score `0`. Seeded tasks use severity-weighted rational precision-recall decay (`w_P0=4, w_P1=3, w_P2=2, w_P3=1`) with micro-recall and finding precision.",
      "- **Orthogonal Cost & PAR-1 Pareto Axes:** Cost plots mean attempt inference cost per evaluated task (excluding outer 429/5xx retries); speed plots PAR-1 timeout-penalized mean wall time per task.",
    ]),
  ];

  if (summary.combinedCoderRows.length > 0) {
    const compactCombined: string[] = [
      ...tableHeader(
        ["Rank", "Coder", "ACI", "Pass@1", "Cost/task · PAR-1"],
        ["right", "left", "right", "right", "right"]
      ),
    ];

    const fullCombined: string[] = [
      ...tableHeader(
        [
          "Rank",
          "Coder",
          "ACI",
          "Solo Q",
          "Collab Q",
          "Pass@1",
          "Cost/task",
          "$/resolved",
          "PAR-1 wall",
          "Active tok/s",
          "Prod diff ratio",
        ],
        [
          "right",
          "left",
          "right",
          "right",
          "right",
          "right",
          "right",
          "right",
          "right",
          "right",
          "right",
        ]
      ),
    ];

    for (const [index, row] of summary.combinedCoderRows.entries()) {
      compactCombined.push(
        tableRow([
          String(index + 1),
          displayModelLabel(row.model),
          row.aci.toFixed(1),
          `${row.resolvedCount}/${row.evaluatedTrials} (${formatPct(row.passAt1, 0)})`,
          `${formatUsd(row.meanAttemptCostUsd, 3)} · ${formatMinutes(row.par1WallS)}`,
        ])
      );

      fullCombined.push(
        tableRow([
          String(index + 1),
          `\`${row.model}\``,
          row.aci.toFixed(1),
          row.solo.quality.toFixed(1),
          formatNumber(row.coderCollabQ, 1),
          `${formatPct(row.passAt1)} (${row.resolvedCount}/${row.evaluatedTrials})`,
          formatUsd(row.meanAttemptCostUsd, 3),
          formatUsd(row.costPerResolvedUsd, 3),
          `${Math.round(row.par1WallS)}s`,
          formatNumber(row.medianTotalTokPerS, 0),
          formatNumber(row.medianDiffRatio, 2, "×"),
        ])
      );
    }

    lines.push(
      "## Combined Autonomous Coder Index (Phases 1 + 3)",
      "",
      ...compactCombined,
      "",
      ...embed("coder-cost-pareto"),
      ...embed("coder-speed-pareto"),
      ...embed("overhead-and-diff"),
      ...detailsBlock(
        "Full coder telemetry (11 metrics, Phases 1 + 3)",
        fullCombined
      )
    );
  }

  if (summary.coderRows.length > 0) {
    lines.push(
      "## Phase 1 — Standalone coder leaderboard",
      "",
      ...compactRoleTableLines(summary.coderRows, false),
      "",
      ...detailsBlock(
        "Full Phase 1 telemetry (13 metrics)",
        fullRoleTableLines(summary.coderRows, false)
      )
    );
  }

  if (summary.reviewerRows.length > 0) {
    lines.push(
      "## Phase 2 — Code reviewer leaderboard",
      "",
      ...compactRoleTableLines(summary.reviewerRows, true),
      "",
      ...embed("reviewer-cost-pareto"),
      ...embed("reviewer-calibration"),
      ...detailsBlock(
        "Full Phase 2 telemetry (13 metrics)",
        fullRoleTableLines(summary.reviewerRows, true)
      )
    );
  }

  if (summary.pairRows.length > 0) {
    lines.push(
      "## Phase 3 — Pair collaboration leaderboard",
      "",
      ...embed("pair-synergy-matrix"),
      ...compactRoleTableLines(summary.pairRows, false),
      "",
      ...detailsBlock(
        "Full Phase 3 telemetry (13 metrics)",
        fullRoleTableLines(summary.pairRows, false)
      )
    );
  }

  const trialRows: string[] = [
    ...tableHeader(
      [
        "Task",
        "Role",
        "Model",
        "Tier",
        "Q",
        "Resolved",
        "Wall",
        "Cost",
        "Notes",
      ],
      [
        "left",
        "left",
        "left",
        "left",
        "right",
        "center",
        "right",
        "right",
        "left",
      ]
    ),
  ];

  for (const item of summary.scoredTrials) {
    const { trial } = item;

    const failed = [
      ...item.failedTierA,
      ...item.failedTierB,
      ...item.failedTierC,
    ];

    const detail = [
      ...(failed.length > 0 ? [`failed: ${failed.join(", ")}`] : []),
      ...trial.notes,
    ].join("; ");

    trialRows.push(
      tableRow([
        trial.task_id,
        trial.role,
        modelLabelForTrial(trial),
        item.tier,
        item.quality.toFixed(1),
        item.resolved ? "Yes" : "No",
        formatNumber(trial.wall_s, 1, "s"),
        formatUsd(trial.total_cost_usd, 4),
        detail,
      ])
    );
  }

  lines.push(
    "## Diagnostics",
    "",
    ...embed("failure-taxonomy"),
    ...embed("task-heatmap"),
    ...detailsBlock(
      `Per-trial breakdown (${summary.scoredTrials.length} trials)`,
      trialRows
    )
  );

  return `${lines.join("\n")}\n`;
};
