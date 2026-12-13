import { computeParetoFrontier, displayModelLabel } from "../scoring.ts";
import type { ModelRoleSummary } from "../scoring.ts";
import {
  escapeMarkup as esc,
  FONT_MONO,
  FONT_SANS,
  linearTicks,
  logTicks,
  providerLegend,
  providerVar,
  rankedKeyHeight,
  renderNumberedBadge,
  renderRankedKey,
  separatePoints,
  svgHeader,
} from "./primitives.ts";
import type { RankedKeyEntry, ScatterItem } from "./primitives.ts";

export interface ParetoChartOptions {
  readonly title: string;
  readonly subtitle: string;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly logX: boolean;
  readonly formatX: (value: number) => string;
  readonly items: readonly ScatterItem[];
}

const renderParetoStepPath = (
  frontier: readonly ScatterItem[],
  scaleX: (value: number) => number,
  scaleY: (value: number) => number
): string | null => {
  if (frontier.length < 2) {
    return null;
  }

  const pathPts: string[] = [];

  for (let i = 0; i < frontier.length; i += 1) {
    const point = frontier[i];

    if (point === undefined) {
      continue;
    }

    const px = scaleX(point.x);
    const py = scaleY(point.y);

    if (i === 0) {
      pathPts.push(`M ${px.toFixed(1)} ${py.toFixed(1)}`);
    } else {
      const prev = frontier[i - 1];

      if (prev !== undefined) {
        pathPts.push(`L ${px.toFixed(1)} ${scaleY(prev.y).toFixed(1)}`);
      }

      pathPts.push(`L ${px.toFixed(1)} ${py.toFixed(1)}`);
    }
  }

  return `<path d="${pathPts.join(" ")}" fill="none" stroke="var(--c-frontier)" stroke-width="1.5" stroke-dasharray="5 4" opacity="0.65"/>`;
};

interface ScatterFrame {
  readonly width: number;
  readonly plotH: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly keyTop: number;
  readonly height: number;
  readonly plotW: number;
}

const createScatterFrame = (itemCount: number): ScatterFrame => {
  const width = 760;
  const plotH = 290;
  const left = 68;
  const right = width - 28;
  const top = 114;
  const bottom = top + plotH;
  const keyTop = bottom + 56;

  return {
    width,
    plotH,
    left,
    right,
    top,
    bottom,
    keyTop,
    height: keyTop + rankedKeyHeight(itemCount),
    plotW: right - left,
  };
};

const renderHorizontalTick = (
  frame: ScatterFrame,
  py: number,
  label: string
): readonly [string, string] => [
  `<line x1="${frame.left}" y1="${py.toFixed(1)}" x2="${frame.right}" y2="${py.toFixed(1)}" stroke="var(--c-grid)" stroke-width="1"/>`,
  `<text x="${frame.left - 10}" y="${(py + 4).toFixed(1)}" text-anchor="end" fill="var(--c-muted)" font-family="${FONT_MONO}" font-size="12">${label}</text>`,
];

const renderVerticalTick = (
  frame: ScatterFrame,
  px: number,
  label: string
): readonly [string, string] => [
  `<line x1="${px.toFixed(1)}" y1="${frame.top}" x2="${px.toFixed(1)}" y2="${frame.bottom}" stroke="var(--c-grid)" stroke-width="1"/>`,
  `<text x="${px.toFixed(1)}" y="${frame.bottom + 21}" text-anchor="middle" fill="var(--c-muted)" font-family="${FONT_MONO}" font-size="12">${label}</text>`,
];

const renderScatterAxes = (
  frame: ScatterFrame,
  xLabel: string,
  yLabel: string
): readonly string[] => [
  `<line x1="${frame.left}" y1="${frame.top}" x2="${frame.left}" y2="${frame.bottom}" stroke="var(--c-axis)" stroke-width="1"/>`,
  `<line x1="${frame.left}" y1="${frame.bottom}" x2="${frame.right}" y2="${frame.bottom}" stroke="var(--c-axis)" stroke-width="1"/>`,
  `<text x="${(frame.left + frame.right) / 2}" y="${frame.bottom + 42}" text-anchor="middle" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="12.5">${esc(xLabel)}</text>`,
  `<text x="20" y="${(frame.top + frame.bottom) / 2}" text-anchor="middle" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="12.5" transform="rotate(-90 20 ${(frame.top + frame.bottom) / 2})">${esc(yLabel)}</text>`,
];

export const renderParetoScatter = (options: ParetoChartOptions): string => {
  const frame = createScatterFrame(options.items.length);

  const { width, plotH, left, right, top, bottom, keyTop, height, plotW } =
    frame;

  const xs = options.items.map((item) =>
    Math.max(item.x, options.logX ? 0.05 : 0)
  );

  const ys = options.items.map((item) => item.y);
  const minXRaw = Math.min(...xs);
  const maxXRaw = Math.max(...xs);

  const minX = options.logX
    ? Math.max(0.05, minXRaw * 0.72)
    : Math.max(0, minXRaw * 0.85);

  const maxX = options.logX
    ? maxXRaw * 1.35
    : Math.max(minX + 1, maxXRaw * 1.12);

  const minYRaw = Math.min(...ys);
  const minY = Math.max(0, Math.floor((minYRaw - 4) / 5) * 5);
  const maxY = 102.5;

  const scaleX = (value: number): number => {
    const clamped = Math.max(minX, Math.min(maxX, value));

    if (options.logX) {
      return (
        left +
        ((Math.log10(clamped) - Math.log10(minX)) /
          Math.max(1e-6, Math.log10(maxX) - Math.log10(minX))) *
          plotW
      );
    }

    return left + ((clamped - minX) / Math.max(1e-6, maxX - minX)) * plotW;
  };

  const scaleY = (value: number): number =>
    bottom - ((value - minY) / Math.max(1e-6, maxY - minY)) * plotH;

  const parts: string[] = [
    svgHeader(width, height, options.title, options.subtitle),
  ];

  // Dedicated provider + frontier legend row above the plot area.
  const providers = [
    ...new Set(options.items.map((item) => item.provider)),
  ].toSorted();

  parts.push(
    providerLegend(providers, left + 4, 92),
    `<line x1="${(right - 120).toFixed(1)}" y1="88" x2="${(right - 94).toFixed(1)}" y2="88" stroke="var(--c-frontier)" stroke-width="1.6" stroke-dasharray="5 3" opacity="0.75"/>`,
    `<text x="${(right - 88).toFixed(1)}" y="92" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="12">Pareto frontier</text>`
  );

  // Horizontal gridlines and Y ticks.
  for (const yTick of linearTicks(minY, 100, 6)) {
    parts.push(...renderHorizontalTick(frame, scaleY(yTick), yTick.toFixed(0)));
  }

  // Vertical gridlines and X ticks.
  const xTicks = options.logX
    ? logTicks(minX, maxX)
    : linearTicks(minX, maxX, 6);

  for (const xTick of xTicks) {
    const px = scaleX(xTick);

    if (px < left - 2 || px > right + 2) {
      continue;
    }

    parts.push(...renderVerticalTick(frame, px, esc(options.formatX(xTick))));
  }

  // Axes and directional hints.
  parts.push(...renderScatterAxes(frame, options.xLabel, options.yLabel));

  if (minY > 0) {
    parts.push(
      `<text x="${left + 10}" y="${bottom - 10}" fill="var(--c-subtle)" font-family="${FONT_SANS}" font-size="11">Y-axis starts at ${minY} (zoomed)</text>`
    );
  }

  parts.push(
    `<g stroke="var(--c-text)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><line x1="${left + 19}" y1="${top + 17}" x2="${left + 11}" y2="${top + 9}"/><polyline points="${left + 11},${top + 15} ${left + 11},${top + 9} ${left + 17},${top + 9}"/></g>`,
    `<text x="${left + 25}" y="${top + 18}" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="12" font-weight="600">Better (Higher autonomy, lower ${options.logX ? "cost" : "wall time"})</text>`
  );

  // Pareto frontier step-line.
  const frontier = computeParetoFrontier(options.items);
  const stepPath = renderParetoStepPath(frontier, scaleX, scaleY);

  if (stepPath !== null) {
    parts.push(stepPath);
  }

  const frontierIds = new Set(frontier.map((item) => item.id));
  const badgeR = 10.5;

  const rawPoints = options.items.map((item) => ({
    x: scaleX(Math.max(item.x, options.logX ? 0.05 : 0)),
    y: scaleY(item.y),
  }));

  const placed = separatePoints(
    rawPoints,
    {
      x1: left + badgeR + 4,
      y1: top + badgeR + 4,
      x2: right - badgeR - 4,
      y2: bottom - badgeR - 4,
    },
    badgeR * 2 + 3
  );

  // Subtle tick if a badge was nudged away from its exact coordinate.
  for (let i = 0; i < options.items.length; i += 1) {
    const item = options.items[i];
    const pt = placed[i];

    if (item === undefined || pt === undefined) {
      continue;
    }

    if (Math.hypot(pt.x - pt.origX, pt.y - pt.origY) > 6) {
      parts.push(
        `<line x1="${pt.origX.toFixed(1)}" y1="${pt.origY.toFixed(1)}" x2="${pt.x.toFixed(1)}" y2="${pt.y.toFixed(1)}" stroke="${providerVar(item.provider)}" stroke-width="1.2" stroke-opacity="0.65"/>`,
        `<circle cx="${pt.origX.toFixed(1)}" cy="${pt.origY.toFixed(1)}" r="2.2" fill="${providerVar(item.provider)}"/>`
      );
    }
  }

  // Numbered badges (drawn in reverse rank order so #1 always sits cleanly on top).
  for (let i = options.items.length - 1; i >= 0; i -= 1) {
    const item = options.items[i];
    const pt = placed[i];

    if (item === undefined || pt === undefined) {
      continue;
    }

    const isFrontier = frontierIds.has(item.id);
    parts.push(
      `<g class="chart-point" data-tip="${esc(item.tip)}">${renderNumberedBadge(pt.x, pt.y, i + 1, item.provider, badgeR, isFrontier)}</g>`
    );
  }

  // 2-column ranked key below the X-axis.
  const keyEntries: RankedKeyEntry[] = options.items.map((item, idx) => ({
    rank: idx + 1,
    provider: item.provider,
    label: item.label,
    metric: item.keyMetric,
    emphasized: frontierIds.has(item.id),
  }));

  parts.push(renderRankedKey(keyEntries, 32, keyTop, width - 64), "</svg>");

  return parts.join("\n");
};

export const renderReviewerCalibration = (
  rows: readonly ModelRoleSummary[]
): string => {
  const frame = createScatterFrame(rows.length);

  const { width, plotH, left, right, top, bottom, keyTop, height, plotW } =
    frame;

  const maxAlarms = Math.max(
    4,
    ...rows.map((row) => row.weightedFalseAlarms + 1)
  );

  const minRecall = Math.max(
    0,
    Math.floor(
      (Math.min(...rows.map((row) => (row.defectRecall ?? 1) * 100)) - 10) / 10
    ) * 10
  );

  const maxWall = Math.max(10, ...rows.map((row) => row.medianWallS));

  // Right = 0 false alarms (higher restraint) with breathing room past 0; Left = more false alarms.
  const minAlarms = -0.45;
  const alarmSpan = maxAlarms - minAlarms;

  const scaleX = (alarms: number): number =>
    left + ((maxAlarms - alarms) / alarmSpan) * plotW;

  const scaleY = (recallPct: number): number =>
    bottom - ((recallPct - minRecall) / Math.max(10, 112 - minRecall)) * plotH;

  const scaleR = (wallS: number): number =>
    11 + Math.sqrt(wallS / maxWall) * 11;

  const subtitle =
    "Seeded defect recall vs. false-alarm restraint (2× P0–P2 + 1× P3) · bubble size = median wall time";

  const parts: string[] = [
    svgHeader(width, height, "Code Reviewer Calibration Quadrant", subtitle),
  ];

  const providers = [...new Set(rows.map((row) => row.provider))].toSorted();
  parts.push(providerLegend(providers, left + 4, 92));

  // Top-right target quadrant highlight.
  const qx = scaleX(1.5);
  const qy = scaleY(95);
  parts.push(
    `<rect x="${qx.toFixed(1)}" y="${top}" width="${(right - qx).toFixed(1)}" height="${(qy - top).toFixed(1)}" fill="var(--c-quadrant)"/>`,
    `<line x1="${qx.toFixed(1)}" y1="${top}" x2="${qx.toFixed(1)}" y2="${bottom}" stroke="var(--c-axis)" stroke-width="1" stroke-dasharray="4 4"/>`,
    `<line x1="${left}" y1="${qy.toFixed(1)}" x2="${right}" y2="${qy.toFixed(1)}" stroke="var(--c-axis)" stroke-width="1" stroke-dasharray="4 4"/>`,
    `<text x="${(right - 22).toFixed(1)}" y="${(top + 18).toFixed(1)}" text-anchor="end" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="11.5" font-weight="600">High Recall + High Restraint</text>`,
    `<g stroke="var(--c-text)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"><line x1="${(right - 17).toFixed(1)}" y1="${(top + 17).toFixed(1)}" x2="${(right - 10).toFixed(1)}" y2="${(top + 10).toFixed(1)}"/><polyline points="${(right - 15.5).toFixed(1)},${(top + 10).toFixed(1)} ${(right - 10).toFixed(1)},${(top + 10).toFixed(1)} ${(right - 10).toFixed(1)},${(top + 15.5).toFixed(1)}"/></g>`,
    `<text x="${(left + 10).toFixed(1)}" y="${(top + 18).toFixed(1)}" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="11.5">High Recall, Noisy</text>`,
    `<text x="${(right - 10).toFixed(1)}" y="${(bottom - 10).toFixed(1)}" text-anchor="end" fill="var(--c-subtle)" font-family="${FONT_SANS}" font-size="11.5">Clean, Under-Sensitive</text>`
  );

  for (const yTick of linearTicks(minRecall, 100, 5)) {
    parts.push(
      ...renderHorizontalTick(frame, scaleY(yTick), `${yTick.toFixed(0)}%`)
    );
  }

  for (let alarms = 0; alarms <= maxAlarms; alarms += 1) {
    parts.push(...renderVerticalTick(frame, scaleX(alarms), String(alarms)));
  }

  parts.push(
    ...renderScatterAxes(
      frame,
      "Weighted False Alarms (2× P0–P2 + 1× P3 — right is cleaner)",
      "Seeded Defect Recall (%)"
    )
  );

  const badgeR = 10;

  const rawPoints = rows.map((row) => ({
    x: scaleX(row.weightedFalseAlarms),
    y: scaleY((row.defectRecall ?? 1) * 100),
  }));

  const placed = separatePoints(
    rawPoints,
    {
      x1: left + 20,
      y1: top + 34,
      x2: right - 22,
      y2: bottom - 22,
    },
    26
  );

  // Layer 1: Translucent wall-time bubbles.
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const pt = placed[i];

    if (row === undefined || pt === undefined) {
      continue;
    }

    const r = scaleR(row.medianWallS);
    const color = providerVar(row.provider);
    parts.push(
      `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${r.toFixed(1)}" fill="${color}" fill-opacity="0.16" stroke="${color}" stroke-width="1.5" stroke-opacity="0.55"/>`
    );
  }

  // Layer 2: Numbered badges centered in each bubble.
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const pt = placed[i];

    if (row === undefined || pt === undefined) {
      continue;
    }

    const recallPct = (row.defectRecall ?? 1) * 100;

    const precStr =
      row.findingPrecision === null
        ? "—"
        : `${(row.findingPrecision * 100).toFixed(1)}%`;

    const displayName = displayModelLabel(row.model);
    const tip = `${displayName} | Q ${row.quality.toFixed(1)} | Micro-Recall ${recallPct.toFixed(1)}% | Precision ${precStr} | FP ${row.falsePositiveP0P2}, P3 ${row.nitpickP3} | PAR-1 ${row.par1WallS.toFixed(1)}s | Mean attempt $${row.meanAttemptCostUsd.toFixed(3)}/task`;

    parts.push(
      `<g class="chart-point" data-tip="${esc(tip)}">${renderNumberedBadge(pt.x, pt.y, i + 1, row.provider, badgeR, false)}</g>`
    );
  }

  // 2-column ranked key below the X-axis.
  const keyEntries: RankedKeyEntry[] = rows.map((row, idx) => {
    const recallPct = (row.defectRecall ?? 1) * 100;

    return {
      rank: idx + 1,
      provider: row.provider,
      label: displayModelLabel(row.model),
      metric: `${recallPct.toFixed(0)}% · ${row.medianWallS.toFixed(0)}s`,
      emphasized: row.weightedFalseAlarms <= 1.5 && recallPct >= 95,
    };
  });

  parts.push(renderRankedKey(keyEntries, 32, keyTop, width - 64), "</svg>");

  return parts.join("\n");
};
