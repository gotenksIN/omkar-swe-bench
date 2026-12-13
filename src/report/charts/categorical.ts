import { displayModelLabel } from "../scoring.ts";
import type { BenchmarkSummary, FailureTier } from "../scoring.ts";
import {
  escapeMarkup as esc,
  providerVar,
  renderLabIcon,
  renderTierLegend,
  scatterModelLabel,
  svgHeader,
  svgLine,
  svgRect,
  svgText,
  TIER_BY_KEY,
  TIER_LIST,
} from "./primitives.ts";

export const renderFailureTaxonomy = (summary: BenchmarkSummary): string => {
  const rows = [
    ...(summary.combinedCoderRows.length > 0
      ? summary.combinedCoderRows.map((row) => ({
          section: "Coders (Solo + Pair)",
          provider: row.provider,
          label: displayModelLabel(row.model),
          scoreLabel: `ACI ${row.aci.toFixed(1)}`,
          total: row.scheduledTrials,
          counts: row.tierCounts,
        }))
      : summary.coderRows.map((row) => ({
          section: "Standalone Coders",
          provider: row.provider,
          label: displayModelLabel(row.model),
          scoreLabel: `Q ${row.quality.toFixed(1)}`,
          total: row.scheduledTrials,
          counts: row.tierCounts,
        }))),
    ...summary.reviewerRows.map((row) => ({
      section: "Code Reviewers",
      provider: row.provider,
      label: displayModelLabel(row.model),
      scoreLabel: `Q ${row.quality.toFixed(1)}`,
      total: row.scheduledTrials,
      counts: row.tierCounts,
    })),
  ];

  const width = 760;
  const rowH = 36;
  const sectionGap = 30;
  const top = 114;

  const height =
    top +
    rows.length * rowH +
    new Set(rows.map((r) => r.section)).size * sectionGap +
    34;

  const barLeft = 242;
  const barRight = width - 98;
  const barW = barRight - barLeft;

  const parts: string[] = [
    svgHeader(
      width,
      height,
      "Low-Steering Babysitting & Failure Taxonomy",
      "Share of trials by outcome tier — clean passes vs. friction, nudges, broken deliverables, and timeouts"
    ),
    ...renderTierLegend(32, 79, 12, 12),
  ];

  let cursorY = top;
  let lastSection = "";

  for (const row of rows) {
    if (row.section !== lastSection) {
      if (lastSection !== "") {
        cursorY += 12;
      }

      parts.push(
        svgText(
          32,
          cursorY + 13,
          row.section.toUpperCase(),
          'fill="var(--c-muted)" font-size="11.5" font-weight="600" letter-spacing="0.06em"'
        )
      );
      cursorY += sectionGap;
      lastSection = row.section;
    }

    parts.push(
      renderLabIcon(row.provider, 32, cursorY + 7.5, 13),
      svgText(
        52,
        cursorY + 18,
        row.label,
        'fill="var(--c-text)" font-size="12.5"'
      )
    );

    let segX = barLeft;

    for (const tier of TIER_LIST) {
      const count = row.counts[tier.key];

      if (count === 0) {
        continue;
      }

      const segW = (count / Math.max(1, row.total)) * barW;
      const tip = `${row.label} | ${tier.label}: ${count}/${row.total} (${((100 * count) / row.total).toFixed(1)}%)`;

      parts.push(
        svgRect(
          segX,
          cursorY + 3,
          Math.max(1, segW - 1.5),
          21,
          `class="chart-point" data-tip="${esc(tip)}" rx="3.5" fill="${tier.fillVar}"`
        )
      );

      if (segW >= 24) {
        parts.push(
          svgText(
            segX + segW / 2,
            cursorY + 17,
            String(count),
            `text-anchor="middle" fill="${tier.inkVar}" font-size="11.5" font-weight="600"`,
            true
          )
        );
      }

      segX += segW;
    }

    parts.push(
      svgText(
        barRight + 10,
        cursorY + 18,
        row.scoreLabel,
        'fill="var(--c-muted)" font-size="12"',
        true
      )
    );
    cursorY += rowH;
  }

  parts.push("</svg>");

  return parts.join("\n");
};

const matrixAccentVar = (quality: number): string => {
  if (quality >= 98) {
    return "var(--m-top)";
  }

  if (quality >= 92) {
    return "var(--m-high)";
  }

  return quality >= 82 ? "var(--m-mid)" : "var(--m-low)";
};

export const renderPairSynergyMatrix = (summary: BenchmarkSummary): string => {
  const reviewers = summary.pairReviewers;

  const multiProfile =
    new Set(summary.pairMatrix.map((cell) => cell.agentProfile)).size > 1;

  const coderOrder = new Map(
    summary.pairCoders.map((coder, index) => [coder, index])
  );

  const rowKeyMap = new Map<
    string,
    { readonly coder: string; readonly agentProfile: string }
  >();

  for (const cell of summary.pairMatrix) {
    const key = `${cell.coderModel}\0${cell.agentProfile}`;

    if (!rowKeyMap.has(key)) {
      rowKeyMap.set(key, {
        coder: cell.coderModel,
        agentProfile: cell.agentProfile,
      });
    }
  }

  const coderRows = [...rowKeyMap.values()].toSorted(
    (left, right) =>
      (coderOrder.get(left.coder) ?? Number.MAX_SAFE_INTEGER) -
        (coderOrder.get(right.coder) ?? Number.MAX_SAFE_INTEGER) ||
      left.coder.localeCompare(right.coder) ||
      left.agentProfile.localeCompare(right.agentProfile)
  );

  const cellMap = new Map(
    summary.pairMatrix.map((cell) => [
      `${cell.coderModel}\0${cell.agentProfile}\0${cell.reviewerModel}`,
      cell,
    ])
  );

  const colStart = 230;
  const width = Math.max(760, colStart + 28 + reviewers.length * 250);
  const rowH = 64;

  const colW = Math.floor(
    (width - colStart - 28) / Math.max(1, reviewers.length)
  );

  const top = 116;
  const height = top + coderRows.length * rowH + 62;

  const parts: string[] = [
    svgHeader(
      width,
      height,
      "Phase 3 Coder × Reviewer Synergy Matrix",
      "Status dot = Pair Q tier · Pair System Q, Pass@1, synergy delta, mean attempt cost/task, and PAR-1 wall time per pairing"
    ),
    ...reviewers.map((reviewer, col) =>
      svgText(
        colStart + col * colW + colW / 2,
        98,
        `Reviewer: ${displayModelLabel(reviewer)}`,
        'text-anchor="middle" fill="var(--c-text)" font-size="12.5" font-weight="600"'
      )
    ),
  ];

  for (const [row, { coder, agentProfile }] of coderRows.entries()) {
    const y = top + row * rowH;

    const rowLabel = multiProfile
      ? `${displayModelLabel(coder)} [${agentProfile}]`
      : displayModelLabel(coder);

    parts.push(
      renderLabIcon(coder.split("/")[0] ?? "other", 32, y + 25, 13),
      svgText(
        52,
        y + 36,
        rowLabel,
        'fill="var(--c-text)" font-size="12.5" font-weight="500"'
      )
    );

    for (const [col, reviewer] of reviewers.entries()) {
      const cell = cellMap.get(`${coder}\0${agentProfile}\0${reviewer}`);
      const x = colStart + col * colW;

      const card = svgRect(
        x + 6,
        y + 6,
        colW - 12,
        rowH - 12,
        'rx="8" fill="var(--c-muted-bg)" stroke="var(--c-border)" stroke-width="1"'
      );

      if (cell === undefined) {
        parts.push(
          card,
          svgText(
            x + colW / 2,
            y + 36,
            "—",
            'text-anchor="middle" fill="var(--c-subtle)" font-size="12"',
            true
          )
        );
        continue;
      }

      const synergyStr =
        cell.synergyDelta === null
          ? ""
          : ` | Synergy ${cell.synergyDelta >= 0 ? "+" : ""}${(100 * cell.synergyDelta).toFixed(1)}pp`;

      const tip = `${displayModelLabel(coder)} → ${displayModelLabel(reviewer)} | Pair Q ${cell.pairSystemQ.toFixed(1)} | Pass@1 ${cell.resolvedCount}/${cell.evaluatedTrials}${synergyStr} | Mean attempt $${cell.meanAttemptCostUsd.toFixed(3)}/task | PAR-1 ${cell.par1WallS.toFixed(1)}s`;

      parts.push(
        `<g class="chart-point" data-tip="${esc(tip)}">`,
        card,
        `<circle cx="${x + 20}" cy="${y + 24}" r="4" fill="${matrixAccentVar(cell.pairSystemQ)}"/>`,
        svgText(
          x + colW / 2 + 6,
          y + 28,
          `Q ${cell.pairSystemQ.toFixed(1)} · ${cell.resolvedCount}/${cell.evaluatedTrials}`,
          'text-anchor="middle" fill="var(--c-text)" font-size="13" font-weight="600"',
          true
        ),
        svgText(
          x + colW / 2 + 6,
          y + 46,
          `$${cell.meanAttemptCostUsd.toFixed(3)}/t · PAR-1 ${cell.par1WallS.toFixed(0)}s`,
          'text-anchor="middle" fill="var(--c-muted)" font-size="11.5"',
          true
        ),
        "</g>"
      );
    }
  }

  const dividerY = top + coderRows.length * rowH + 10;
  const footerY = dividerY + 26;

  parts.push(
    svgLine(colStart + 6, dividerY, width - 34, dividerY),
    svgText(
      216,
      footerY,
      "Reviewer total",
      'text-anchor="end" fill="var(--c-muted)" font-size="12" font-weight="600"'
    ),
    ...reviewers.map((reviewer, col) => {
      const cells = summary.pairMatrix.filter(
        (cell) => cell.reviewerModel === reviewer
      );

      const passed = cells.reduce((sum, cell) => sum + cell.resolvedCount, 0);
      const total = cells.reduce((sum, cell) => sum + cell.evaluatedTrials, 0);
      const cost = cells.reduce((sum, cell) => sum + cell.totalCostUsd, 0);
      const wall = cells.reduce((sum, cell) => sum + cell.totalWallS, 0);

      return svgText(
        colStart + col * colW + colW / 2,
        footerY,
        `${passed}/${total} pass · $${cost.toFixed(2)} · ${Math.round(wall)}s`,
        'text-anchor="middle" fill="var(--c-text)" font-size="11.5" font-weight="600"',
        true
      );
    }),
    "</svg>"
  );

  return parts.join("\n");
};

export const renderTaskHeatmap = (summary: BenchmarkSummary): string => {
  const roleRows = {
    coder: summary.coderRows,
    "code-reviewer": summary.reviewerRows,
    pair: summary.pairRows,
  } as const;

  const panels = (
    [
      ["coder", "Phase 1 — Standalone Coder"],
      ["code-reviewer", "Phase 2 — Code Reviewer"],
      ["pair", "Phase 3 — Pair Collaboration"],
    ] as const
  ).flatMap(([role, title]) => {
    const cells = summary.taskCells.filter((cell) => cell.role === role);

    if (cells.length === 0) {
      return [];
    }

    const tasks = [...new Set(cells.map((cell) => cell.taskId))];
    const models = roleRows[role].map((row) => row.label);

    const lookup = new Map<
      string,
      {
        readonly tier: FailureTier;
        readonly wallS: number;
        readonly quality: number;
      }
    >(
      cells.map((cell) => [
        `${cell.taskId}\0${cell.modelLabel}`,
        { tier: cell.tier, wallS: cell.wallS, quality: cell.quality },
      ])
    );

    return [
      {
        heading:
          role === "pair"
            ? `${title} (${tasks.length} tasks × ${models.length} pairs)`
            : `${title} (${tasks.length} tasks)`,
        isPair: role === "pair",
        tasks,
        models,
        lookup,
      },
    ];
  });

  const width = 940;
  const labelW = 256;
  const rowH = 28;

  const totalH = panels.reduce(
    (sum, panel) =>
      sum + 36 + (panel.isPair ? 112 : 88) + panel.tasks.length * rowH + 22,
    114
  );

  const parts: string[] = [
    svgHeader(
      width,
      totalH,
      "Diagnostic Task × Model Outcome Heatmap",
      "Every trial colored by its 5-tier outcome taxonomy and annotated with wall time (seconds)"
    ),
    ...renderTierLegend(32, 79, 11, 11.5),
  ];

  let y = 116;

  for (const panel of panels) {
    const headerH = panel.isPair ? 112 : 88;
    parts.push(
      svgText(
        32,
        y + 15,
        panel.heading,
        'fill="var(--c-text)" font-size="13.5" font-weight="600"'
      )
    );
    y += 30;

    const colW = Math.min(
      76,
      Math.floor(
        (width - labelW - (panel.isPair ? 132 : 96)) /
          Math.max(1, panel.models.length)
      )
    );

    for (const [col, model] of panel.models.entries()) {
      const headerLabel = panel.isPair
        ? model
            .split(" -> ")
            .map((part) => scatterModelLabel(part.trim()))
            .join(" → ")
        : scatterModelLabel(model);

      const cx = labelW + col * colW + colW / 2;
      const labelY = y + headerH - 8;
      parts.push(
        svgText(
          cx,
          labelY,
          headerLabel,
          `text-anchor="start" fill="var(--c-muted)" font-size="10" transform="rotate(-40 ${cx.toFixed(1)} ${labelY})"`
        )
      );
    }

    y += headerH;

    for (const taskId of panel.tasks) {
      parts.push(
        svgText(
          labelW - 10,
          y + 17,
          taskId,
          'text-anchor="end" fill="var(--c-text)" font-size="10.5"',
          true
        )
      );

      for (const [col, model] of panel.models.entries()) {
        const outcome = panel.lookup.get(`${taskId}\0${model}`);
        const cx = labelW + col * colW;

        if (outcome === undefined) {
          parts.push(
            svgRect(
              cx + 1.5,
              y + 1.5,
              colW - 3,
              rowH - 3,
              'rx="4" fill="var(--c-muted-bg)" stroke="var(--c-border)" stroke-width="0.75"'
            )
          );
          continue;
        }

        const tierColors = TIER_BY_KEY[outcome.tier];
        const tip = `${taskId} | ${displayModelLabel(model)} | ${outcome.tier.replaceAll("_", " ")} | Q ${outcome.quality.toFixed(1)} | ${outcome.wallS.toFixed(1)}s`;

        parts.push(
          `<g class="chart-point" data-tip="${esc(tip)}">`,
          svgRect(
            cx + 1.5,
            y + 1.5,
            colW - 3,
            rowH - 3,
            `rx="4" fill="${tierColors.fillVar}"`
          ),
          ...(colW >= 34
            ? [
                svgText(
                  cx + colW / 2,
                  y + 16.5,
                  `${Math.round(outcome.wallS)}s`,
                  `text-anchor="middle" fill="${tierColors.inkVar}" font-size="9.5" font-weight="600"`,
                  true
                ),
              ]
            : []),
          "</g>"
        );
      }

      y += rowH;
    }

    y += 22;
  }

  parts.push("</svg>");

  return parts.join("\n");
};

export const renderOverheadAndDiff = (summary: BenchmarkSummary): string => {
  const sourceRows =
    summary.combinedCoderRows.length > 0
      ? summary.combinedCoderRows
      : summary.coderRows;

  const rows = sourceRows.map((row) => ({
    model: row.model,
    provider: row.provider,
    tokPerS: row.medianTotalTokPerS ?? 0,
    reasoningShare: row.medianReasoningShare,
    coldVisibleS: row.coldVisibleS,
    diffRatio: row.medianDiffRatio ?? 1,
  }));

  const width = 840;
  const rowH = 38;
  const top = 114;
  const height = top + rows.length * rowH + 58;
  const leftBarStart = 238;
  const leftBarW = 194;
  const rightBarStart = 602;
  const rightBarW = 144;
  const maxTok = Math.max(50, ...rows.map((row) => row.tokPerS * 1.15));
  const maxDiff = Math.max(1.5, ...rows.map((row) => row.diffRatio * 1.15));
  const refX = rightBarStart + (1 / maxDiff) * rightBarW;

  const parts: string[] = [
    svgHeader(
      width,
      height,
      "Inference Overhead & Diff Discipline (Coders)",
      "Left: Active throughput (tok/s, shaded reasoning share, cold TTFT) · Right: Resolved production-only diff LOC vs. task median"
    ),
    svgText(
      leftBarStart,
      96,
      "Throughput (tok/s) & Reasoning Share",
      'fill="var(--c-text)" font-size="12.5" font-weight="600"'
    ),
    svgText(
      rightBarStart,
      96,
      "Prod Diff LOC vs. Median",
      'fill="var(--c-text)" font-size="12.5" font-weight="600"'
    ),
    svgLine(
      refX,
      top - 6,
      refX,
      top + rows.length * rowH,
      'stroke="var(--c-axis)" stroke-width="1.2" stroke-dasharray="4 3"'
    ),
    svgText(
      refX,
      top + rows.length * rowH + 17,
      "1.0× median",
      'text-anchor="middle" fill="var(--c-muted)" font-size="11"',
      true
    ),
  ];

  for (const [i, row] of rows.entries()) {
    const y = top + i * rowH;
    const barW = (row.tokPerS / maxTok) * leftBarW;
    const reasonW = barW * Math.min(1, Math.max(0, row.reasoningShare));
    const displayName = displayModelLabel(row.model);

    const coldText =
      row.coldVisibleS === null ? "—" : `${row.coldVisibleS.toFixed(1)}s`;

    const leftTip = `${displayName} | ${Math.round(row.tokPerS)} total tok/s | Reasoning ${Math.round(row.reasoningShare * 100)}% | Cold TTFT ${coldText}`;
    const diffW = (row.diffRatio / maxDiff) * rightBarW;

    let diffColor = "var(--d-balanced)";
    let diffTag = "balanced";

    if (row.diffRatio < 0.8) {
      diffColor = "var(--d-compressed)";
      diffTag = "compact";
    } else if (row.diffRatio > 1.2) {
      diffColor = "var(--d-verbose)";
      diffTag = "verbose";
    }

    parts.push(
      renderLabIcon(row.provider, 32, y + 9, 13),
      svgText(52, y + 20, displayName),
      `<g class="chart-point" data-tip="${esc(leftTip)}">`,
      svgRect(
        leftBarStart,
        y + 5,
        Math.max(2, barW),
        21,
        `rx="4" fill="${providerVar(row.provider)}" fill-opacity="0.86"`
      ),
      svgRect(
        leftBarStart,
        y + 5,
        Math.max(0, reasonW),
        21,
        'rx="4" fill="var(--c-reason-overlay)"'
      ),
      "</g>",
      svgText(
        leftBarStart + barW + 8,
        y + 20,
        `${Math.round(row.tokPerS)} t/s · ${Math.round(row.reasoningShare * 100)}% R · ${coldText}`,
        'fill="var(--c-muted)" font-size="11"',
        true
      ),
      `<g class="chart-point" data-tip="${esc(`${displayName} | Median diff ${row.diffRatio.toFixed(2)}× task median (${diffTag})`)}">`,
      svgRect(
        rightBarStart,
        y + 5,
        Math.max(2, diffW),
        21,
        `rx="4" fill="${diffColor}"`
      ),
      "</g>",
      svgText(
        rightBarStart + diffW + 8,
        y + 20,
        `${row.diffRatio.toFixed(2)}× (${diffTag})`,
        'fill="var(--c-muted)" font-size="11"',
        true
      )
    );
  }

  parts.push(
    svgText(
      leftBarStart,
      height - 16,
      "Shaded left bar = reasoning share (R) · Right number = cold TTFT",
      'fill="var(--c-subtle)" font-size="11"'
    ),
    "</svg>"
  );

  return parts.join("\n");
};
