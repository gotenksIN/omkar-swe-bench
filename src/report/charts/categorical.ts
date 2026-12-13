import { displayModelLabel } from "../scoring.ts";
import type { BenchmarkSummary, FailureTier } from "../scoring.ts";
import {
  escapeMarkup as esc,
  FONT_MONO,
  FONT_SANS,
  providerVar,
  renderLabIcon,
  scatterModelLabel,
  svgHeader,
  TIER_BY_KEY,
  TIER_LIST,
} from "./primitives.ts";

export const renderFailureTaxonomy = (summary: BenchmarkSummary): string => {
  interface TaxonomyRow {
    readonly section: string;
    readonly provider: string;
    readonly label: string;
    readonly scoreLabel: string;
    readonly total: number;
    readonly counts: Readonly<Record<FailureTier, number>>;
  }

  const rows: TaxonomyRow[] = [];

  if (summary.combinedCoderRows.length > 0) {
    for (const row of summary.combinedCoderRows) {
      rows.push({
        section: "Coders (Solo + Pair)",
        provider: row.provider,
        label: displayModelLabel(row.model),
        scoreLabel: `ACI ${row.aci.toFixed(1)}`,
        total: row.scheduledTrials,
        counts: row.tierCounts,
      });
    }
  } else {
    for (const row of summary.coderRows) {
      rows.push({
        section: "Standalone Coders",
        provider: row.provider,
        label: displayModelLabel(row.model),
        scoreLabel: `Q ${row.quality.toFixed(1)}`,
        total: row.scheduledTrials,
        counts: row.tierCounts,
      });
    }
  }

  for (const row of summary.reviewerRows) {
    rows.push({
      section: "Code Reviewers",
      provider: row.provider,
      label: displayModelLabel(row.model),
      scoreLabel: `Q ${row.quality.toFixed(1)}`,
      total: row.scheduledTrials,
      counts: row.tierCounts,
    });
  }

  const width = 760;
  const rowH = 36;
  const sectionGap = 30;
  const sections = new Set(rows.map((row) => row.section)).size;
  const top = 114;
  const height = top + rows.length * rowH + sections * sectionGap + 34;
  const labelLeft = 52;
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
  ];

  // Single-row compact legend.
  let legendX = 32;

  for (const tier of TIER_LIST) {
    parts.push(
      `<rect x="${legendX}" y="79" width="12" height="12" rx="3" fill="${tier.fillVar}"/>`,
      `<text x="${legendX + 17}" y="89.5" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="12">${esc(tier.label)}</text>`
    );
    legendX += tier.label.length * 6.8 + 34;
  }

  let cursorY = top;
  let lastSection = "";

  for (const row of rows) {
    if (row.section !== lastSection) {
      if (lastSection !== "") {
        cursorY += 12;
      }

      parts.push(
        `<text x="32" y="${cursorY + 13}" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="11.5" font-weight="600" letter-spacing="0.06em">${esc(row.section.toUpperCase())}</text>`
      );
      cursorY += sectionGap;
      lastSection = row.section;
    }

    parts.push(
      renderLabIcon(row.provider, 32, cursorY + 7.5, 13),
      `<text x="${labelLeft}" y="${cursorY + 18}" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="12.5">${esc(row.label)}</text>`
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
        `<rect class="chart-point" data-tip="${esc(tip)}" x="${segX.toFixed(1)}" y="${cursorY + 3}" width="${Math.max(1, segW - 1.5).toFixed(1)}" height="21" rx="3.5" fill="${tier.fillVar}"/>`
      );

      if (segW >= 24) {
        parts.push(
          `<text x="${(segX + segW / 2).toFixed(1)}" y="${cursorY + 17}" text-anchor="middle" fill="${tier.inkVar}" font-family="${FONT_MONO}" font-size="11.5" font-weight="600">${count}</text>`
        );
      }

      segX += segW;
    }

    parts.push(
      `<text x="${barRight + 10}" y="${cursorY + 18}" fill="var(--c-muted)" font-family="${FONT_MONO}" font-size="12">${esc(row.scoreLabel)}</text>`
    );
    cursorY += rowH;
  }

  parts.push("</svg>");

  return parts.join("\n");
};

const matrixAccentVar = (lsas: number): string => {
  if (lsas >= 98) {
    return "var(--m-top)";
  }

  if (lsas >= 92) {
    return "var(--m-high)";
  }

  if (lsas >= 82) {
    return "var(--m-mid)";
  }

  return "var(--m-low)";
};

export const renderPairSynergyMatrix = (summary: BenchmarkSummary): string => {
  const reviewers = summary.pairReviewers;
  const profiles = new Set(summary.pairMatrix.map((cell) => cell.agentProfile));
  const multiProfile = profiles.size > 1;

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

  const coderRows = [...rowKeyMap.values()].toSorted((left, right) => {
    const leftIdx = coderOrder.get(left.coder) ?? Number.MAX_SAFE_INTEGER;
    const rightIdx = coderOrder.get(right.coder) ?? Number.MAX_SAFE_INTEGER;

    return (
      leftIdx - rightIdx ||
      left.coder.localeCompare(right.coder) ||
      left.agentProfile.localeCompare(right.agentProfile)
    );
  });

  const cellMap = new Map(
    summary.pairMatrix.map((cell) => [
      `${cell.coderModel}\0${cell.agentProfile}\0${cell.reviewerModel}`,
      cell,
    ])
  );

  const labelRight = 216;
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
  ];

  // Column headers.
  for (let col = 0; col < reviewers.length; col += 1) {
    const reviewer = reviewers[col];

    if (reviewer === undefined) {
      continue;
    }

    const x = colStart + col * colW + colW / 2;
    parts.push(
      `<text x="${x.toFixed(1)}" y="98" text-anchor="middle" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="12.5" font-weight="600">Reviewer: ${esc(displayModelLabel(reviewer))}</text>`
    );
  }

  for (let row = 0; row < coderRows.length; row += 1) {
    const entry = coderRows[row];

    if (entry === undefined) {
      continue;
    }

    const { coder, agentProfile } = entry;
    const y = top + row * rowH;
    const coderProvider = coder.split("/")[0] ?? "other";

    const rowLabel = multiProfile
      ? `${displayModelLabel(coder)} [${agentProfile}]`
      : displayModelLabel(coder);

    parts.push(
      renderLabIcon(coderProvider, 32, y + 25, 13),
      `<text x="52" y="${y + 36}" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="12.5" font-weight="500">${esc(rowLabel)}</text>`
    );

    for (let col = 0; col < reviewers.length; col += 1) {
      const reviewer = reviewers[col];

      if (reviewer === undefined) {
        continue;
      }

      const cell = cellMap.get(`${coder}\0${agentProfile}\0${reviewer}`);
      const x = colStart + col * colW;

      if (cell === undefined) {
        parts.push(
          `<rect x="${x + 6}" y="${y + 6}" width="${colW - 12}" height="${rowH - 12}" rx="8" fill="var(--c-muted-bg)" stroke="var(--c-border)" stroke-width="1"/>`,
          `<text x="${(x + colW / 2).toFixed(1)}" y="${y + 36}" text-anchor="middle" fill="var(--c-subtle)" font-family="${FONT_MONO}" font-size="12">—</text>`
        );
        continue;
      }

      const accent = matrixAccentVar(cell.pairSystemQ);

      const synergyStr =
        cell.synergyDelta === null
          ? ""
          : ` | Synergy ${cell.synergyDelta >= 0 ? "+" : ""}${(100 * cell.synergyDelta).toFixed(1)}pp`;

      const tip = `${displayModelLabel(coder)} → ${displayModelLabel(reviewer)} | Pair Q ${cell.pairSystemQ.toFixed(1)} | Pass@1 ${cell.resolvedCount}/${cell.evaluatedTrials}${synergyStr} | Mean attempt $${cell.meanAttemptCostUsd.toFixed(3)}/task | PAR-1 ${cell.par1WallS.toFixed(1)}s`;
      parts.push(
        `<g class="chart-point" data-tip="${esc(tip)}">`,
        `<rect x="${x + 6}" y="${y + 6}" width="${colW - 12}" height="${rowH - 12}" rx="8" fill="var(--c-muted-bg)" stroke="var(--c-border)" stroke-width="1"/>`,
        `<circle cx="${x + 20}" cy="${y + 24}" r="4" fill="${accent}"/>`,
        `<text x="${(x + colW / 2 + 6).toFixed(1)}" y="${y + 28}" text-anchor="middle" fill="var(--c-text)" font-family="${FONT_MONO}" font-size="13" font-weight="600">Q ${cell.pairSystemQ.toFixed(1)} · ${cell.resolvedCount}/${cell.evaluatedTrials}</text>`,
        `<text x="${(x + colW / 2 + 6).toFixed(1)}" y="${y + 46}" text-anchor="middle" fill="var(--c-muted)" font-family="${FONT_MONO}" font-size="11.5">$${cell.meanAttemptCostUsd.toFixed(3)}/t · PAR-1 ${cell.par1WallS.toFixed(0)}s</text>`,
        "</g>"
      );
    }
  }

  // Footer totals per reviewer.
  const dividerY = top + coderRows.length * rowH + 10;
  const footerY = dividerY + 26;
  parts.push(
    `<line x1="${colStart + 6}" y1="${dividerY}" x2="${width - 34}" y2="${dividerY}" stroke="var(--c-border)" stroke-width="1"/>`,
    `<text x="${labelRight}" y="${footerY}" text-anchor="end" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="12" font-weight="600">Reviewer total</text>`
  );

  for (let col = 0; col < reviewers.length; col += 1) {
    const reviewer = reviewers[col];

    if (reviewer === undefined) {
      continue;
    }

    const cells = summary.pairMatrix.filter(
      (cell) => cell.reviewerModel === reviewer
    );

    const passed = cells.reduce((sum, cell) => sum + cell.resolvedCount, 0);
    const total = cells.reduce((sum, cell) => sum + cell.evaluatedTrials, 0);
    const cost = cells.reduce((sum, cell) => sum + cell.totalCostUsd, 0);
    const wall = cells.reduce((sum, cell) => sum + cell.totalWallS, 0);
    const x = colStart + col * colW + colW / 2;

    parts.push(
      `<text x="${x.toFixed(1)}" y="${footerY}" text-anchor="middle" fill="var(--c-text)" font-family="${FONT_MONO}" font-size="11.5" font-weight="600">${passed}/${total} pass · $${cost.toFixed(2)} · ${Math.round(wall)}s</text>`
    );
  }

  parts.push("</svg>");

  return parts.join("\n");
};

interface HeatmapPanel {
  readonly heading: string;
  readonly isPair: boolean;
  readonly tasks: readonly string[];
  readonly models: readonly string[];
  readonly lookup: ReadonlyMap<
    string,
    {
      readonly tier: FailureTier;
      readonly wallS: number;
      readonly quality: number;
      readonly passed: boolean;
    }
  >;
}

const buildHeatmapPanels = (
  summary: BenchmarkSummary
): readonly HeatmapPanel[] => {
  const panels: HeatmapPanel[] = [];

  for (const [role, title] of [
    ["coder", "Phase 1 — Standalone Coder"],
    ["code-reviewer", "Phase 2 — Code Reviewer"],
    ["pair", "Phase 3 — Pair Collaboration"],
  ] as const) {
    const cells = summary.taskCells.filter((cell) => cell.role === role);

    if (cells.length === 0) {
      continue;
    }

    const tasks = [...new Set(cells.map((cell) => cell.taskId))];

    let models: readonly string[];

    if (role === "coder") {
      models = summary.coderRows.map((row) => row.label);
    } else if (role === "code-reviewer") {
      models = summary.reviewerRows.map((row) => row.label);
    } else {
      models = summary.pairRows.map((row) => row.label);
    }

    const heading =
      role === "pair"
        ? `${title} (${tasks.length} tasks × ${models.length} pairs)`
        : `${title} (${tasks.length} tasks)`;

    const lookup = new Map<
      string,
      {
        readonly tier: FailureTier;
        readonly wallS: number;
        readonly quality: number;
        readonly passed: boolean;
      }
    >();

    for (const cell of cells) {
      lookup.set(`${cell.taskId}\0${cell.modelLabel}`, {
        tier: cell.tier,
        wallS: cell.wallS,
        quality: cell.quality,
        passed: cell.resolved,
      });
    }

    panels.push({ heading, isPair: role === "pair", tasks, models, lookup });
  }

  return panels;
};

export const renderTaskHeatmap = (summary: BenchmarkSummary): string => {
  const panels = buildHeatmapPanels(summary);

  const width = 940;
  const labelW = 256;
  const rowH = 28;
  let totalH = 114;

  for (const panel of panels) {
    const headerH = panel.isPair ? 112 : 88;
    totalH += 36 + headerH + panel.tasks.length * rowH + 22;
  }

  const parts: string[] = [
    svgHeader(
      width,
      totalH,
      "Diagnostic Task × Model Outcome Heatmap",
      "Every trial colored by its 5-tier outcome taxonomy and annotated with wall time (seconds)"
    ),
  ];

  // Compact legend.
  let legendX = 32;

  for (const tier of TIER_LIST) {
    parts.push(
      `<rect x="${legendX}" y="79" width="11" height="11" rx="2.5" fill="${tier.fillVar}"/>`,
      `<text x="${legendX + 16}" y="89" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="11.5">${esc(tier.label)}</text>`
    );
    legendX += tier.label.length * 6.8 + 32;
  }

  let y = 116;

  for (const panel of panels) {
    const headerH = panel.isPair ? 112 : 88;
    parts.push(
      `<text x="32" y="${y + 15}" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="13.5" font-weight="600">${esc(panel.heading)}</text>`
    );
    y += 30;

    const rightMargin = panel.isPair ? 132 : 96;

    const colW = Math.min(
      76,
      Math.floor(
        (width - labelW - rightMargin) / Math.max(1, panel.models.length)
      )
    );

    // Angled model column labels.
    for (let col = 0; col < panel.models.length; col += 1) {
      const model = panel.models[col];

      if (model === undefined) {
        continue;
      }

      const headerLabel = panel.isPair
        ? model
            .split(" -> ")
            .map((part) => scatterModelLabel(part.trim()))
            .join(" → ")
        : scatterModelLabel(model);

      const cx = labelW + col * colW + colW / 2;
      const labelY = y + headerH - 8;
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${labelY}" text-anchor="start" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="10" transform="rotate(-40 ${cx.toFixed(1)} ${labelY})">${esc(headerLabel)}</text>`
      );
    }

    y += headerH;

    for (const taskId of panel.tasks) {
      parts.push(
        `<text x="${labelW - 10}" y="${y + 17}" text-anchor="end" fill="var(--c-text)" font-family="${FONT_MONO}" font-size="10.5">${esc(taskId)}</text>`
      );

      for (let col = 0; col < panel.models.length; col += 1) {
        const model = panel.models[col];

        if (model === undefined) {
          continue;
        }

        const outcome = panel.lookup.get(`${taskId}\0${model}`);
        const cx = labelW + col * colW;

        if (outcome === undefined) {
          parts.push(
            `<rect x="${cx + 1.5}" y="${y + 1.5}" width="${colW - 3}" height="${rowH - 3}" rx="4" fill="var(--c-muted-bg)" stroke="var(--c-border)" stroke-width="0.75"/>`
          );
          continue;
        }

        const tierColors = TIER_BY_KEY[outcome.tier];
        const tip = `${taskId} | ${displayModelLabel(model)} | ${outcome.tier.replaceAll("_", " ")} | Q ${outcome.quality.toFixed(1)} | ${outcome.wallS.toFixed(1)}s`;
        parts.push(
          `<g class="chart-point" data-tip="${esc(tip)}">`,
          `<rect x="${cx + 1.5}" y="${y + 1.5}" width="${colW - 3}" height="${rowH - 3}" rx="4" fill="${tierColors.fillVar}"/>`
        );

        if (colW >= 34) {
          parts.push(
            `<text x="${(cx + colW / 2).toFixed(1)}" y="${y + 16.5}" text-anchor="middle" fill="${tierColors.inkVar}" font-family="${FONT_MONO}" font-size="9.5" font-weight="600">${Math.round(outcome.wallS)}s</text>`
          );
        }

        parts.push("</g>");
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

  const parts: string[] = [
    svgHeader(
      width,
      height,
      "Inference Overhead & Diff Discipline (Coders)",
      "Left: Active throughput (tok/s, shaded reasoning share, cold TTFT) · Right: Resolved production-only diff LOC vs. task median"
    ),
  ];

  parts.push(
    `<text x="${leftBarStart}" y="96" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="12.5" font-weight="600">Throughput (tok/s) &amp; Reasoning Share</text>`,
    `<text x="${rightBarStart}" y="96" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="12.5" font-weight="600">Prod Diff LOC vs. Median</text>`
  );

  // 1.0x reference line on right panel.
  const refX = rightBarStart + (1 / maxDiff) * rightBarW;
  parts.push(
    `<line x1="${refX.toFixed(1)}" y1="${top - 6}" x2="${refX.toFixed(1)}" y2="${top + rows.length * rowH}" stroke="var(--c-axis)" stroke-width="1.2" stroke-dasharray="4 3"/>`,
    `<text x="${refX.toFixed(1)}" y="${top + rows.length * rowH + 17}" text-anchor="middle" fill="var(--c-muted)" font-family="${FONT_MONO}" font-size="11">1.0× median</text>`
  );

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];

    if (row === undefined) {
      continue;
    }

    const y = top + i * rowH;
    const color = providerVar(row.provider);
    const barW = (row.tokPerS / maxTok) * leftBarW;
    const reasonW = barW * Math.min(1, Math.max(0, row.reasoningShare));
    const displayName = displayModelLabel(row.model);

    const coldText =
      row.coldVisibleS === null ? "—" : `${row.coldVisibleS.toFixed(1)}s`;

    const leftTip = `${displayName} | ${Math.round(row.tokPerS)} total tok/s | Reasoning ${Math.round(row.reasoningShare * 100)}% | Cold TTFT ${coldText}`;

    parts.push(
      renderLabIcon(row.provider, 32, y + 9, 13),
      `<text x="52" y="${y + 20}" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="12">${esc(displayName)}</text>`,
      `<g class="chart-point" data-tip="${esc(leftTip)}">`,
      `<rect x="${leftBarStart}" y="${y + 5}" width="${Math.max(2, barW).toFixed(1)}" height="21" rx="4" fill="${color}" fill-opacity="0.86"/>`,
      `<rect x="${leftBarStart}" y="${y + 5}" width="${Math.max(0, reasonW).toFixed(1)}" height="21" rx="4" fill="var(--c-reason-overlay)"/>`,
      `</g>`,
      `<text x="${(leftBarStart + barW + 8).toFixed(1)}" y="${y + 20}" fill="var(--c-muted)" font-family="${FONT_MONO}" font-size="11">${Math.round(row.tokPerS)} t/s · ${Math.round(row.reasoningShare * 100)}% R · ${coldText}</text>`
    );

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

    const rightTip = `${displayName} | Median diff ${row.diffRatio.toFixed(2)}× task median (${diffTag})`;

    parts.push(
      `<g class="chart-point" data-tip="${esc(rightTip)}">`,
      `<rect x="${rightBarStart}" y="${y + 5}" width="${Math.max(2, diffW).toFixed(1)}" height="21" rx="4" fill="${diffColor}"/>`,
      `</g>`,
      `<text x="${(rightBarStart + diffW + 8).toFixed(1)}" y="${y + 20}" fill="var(--c-muted)" font-family="${FONT_MONO}" font-size="11">${row.diffRatio.toFixed(2)}× (${diffTag})</text>`
    );
  }

  parts.push(
    `<text x="${leftBarStart}" y="${height - 16}" fill="var(--c-subtle)" font-family="${FONT_SANS}" font-size="11">Shaded left bar = reasoning share (R) · Right number = cold TTFT</text>`,
    "</svg>"
  );

  return parts.join("\n");
};
