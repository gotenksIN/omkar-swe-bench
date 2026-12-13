import { computeParetoFrontier, displayModelLabel } from "../scoring.ts";
import type { ModelRoleSummary } from "../scoring.ts";
import {
  escapeMarkup as esc,
  linearTicks,
  logTicks,
  providerLegend,
  providerVar,
  rankedKeyHeight,
  renderNumberedBadge,
  renderRankedKey,
  separatePoints,
  svgHeader,
  svgLine,
  svgRect,
  svgText,
} from "./primitives.ts";
import type {
  RankedKeyEntry,
  ScatterItem,
  SeparatedPoint,
} from "./primitives.ts";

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

  const pts = frontier.flatMap((point, i) => {
    const px = scaleX(point.x).toFixed(1);
    const py = scaleY(point.y).toFixed(1);
    const prev = frontier[i - 1];

    return prev === undefined
      ? [`M ${px} ${py}`]
      : [`L ${px} ${scaleY(prev.y).toFixed(1)}`, `L ${px} ${py}`];
  });

  return `<path d="${pts.join(" ")}" fill="none" stroke="var(--c-frontier)" stroke-width="1.5" stroke-dasharray="5 4" opacity="0.65"/>`;
};

const createScatterFrame = (itemCount: number) => {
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

type ScatterFrame = ReturnType<typeof createScatterFrame>;

const renderHorizontalTick = (
  frame: ScatterFrame,
  py: number,
  label: string
) => [
  svgLine(
    frame.left,
    py,
    frame.right,
    py,
    'stroke="var(--c-grid)" stroke-width="1"'
  ),
  svgText(
    frame.left - 10,
    py + 4,
    label,
    'text-anchor="end" fill="var(--c-muted)" font-size="12"',
    true
  ),
];

const renderVerticalTick = (frame: ScatterFrame, px: number, label: string) => [
  svgLine(
    px,
    frame.top,
    px,
    frame.bottom,
    'stroke="var(--c-grid)" stroke-width="1"'
  ),
  svgText(
    px,
    frame.bottom + 21,
    label,
    'text-anchor="middle" fill="var(--c-muted)" font-size="12"',
    true
  ),
];

const renderScatterAxes = (
  frame: ScatterFrame,
  xLabel: string,
  yLabel: string
) => {
  const midY = (frame.top + frame.bottom) / 2;

  return [
    svgLine(
      frame.left,
      frame.top,
      frame.left,
      frame.bottom,
      'stroke="var(--c-axis)" stroke-width="1"'
    ),
    svgLine(
      frame.left,
      frame.bottom,
      frame.right,
      frame.bottom,
      'stroke="var(--c-axis)" stroke-width="1"'
    ),
    svgText(
      (frame.left + frame.right) / 2,
      frame.bottom + 42,
      xLabel,
      'text-anchor="middle" fill="var(--c-muted)" font-size="12.5"'
    ),
    svgText(
      20,
      midY,
      yLabel,
      `text-anchor="middle" fill="var(--c-muted)" font-size="12.5" transform="rotate(-90 20 ${midY})"`
    ),
  ];
};

const renderReverseRankedBadges = <T extends { readonly provider: string }>(
  items: readonly T[],
  placed: readonly SeparatedPoint[],
  badgeR: number,
  tipOf: (item: T) => string,
  isFrontierOf?: (item: T) => boolean
): readonly string[] => {
  const out: string[] = [];

  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    const pt = placed[i];

    if (item !== undefined && pt !== undefined) {
      out.push(
        `<g class="chart-point" data-tip="${esc(tipOf(item))}">${renderNumberedBadge(pt.x, pt.y, i + 1, item.provider, badgeR, isFrontierOf?.(item) ?? false)}</g>`
      );
    }
  }

  return out;
};

export const renderParetoScatter = (options: ParetoChartOptions): string => {
  const frame = createScatterFrame(options.items.length);

  const { width, plotH, left, right, top, bottom, keyTop, height, plotW } =
    frame;

  const xs = options.items.map((item) =>
    Math.max(item.x, options.logX ? 0.05 : 0)
  );

  const minXRaw = Math.min(...xs);
  const maxXRaw = Math.max(...xs);

  const minX = options.logX
    ? Math.max(0.05, minXRaw * 0.72)
    : Math.max(0, minXRaw * 0.85);

  const maxX = options.logX
    ? maxXRaw * 1.35
    : Math.max(minX + 1, maxXRaw * 1.12);

  const minY = Math.max(
    0,
    Math.floor((Math.min(...options.items.map((item) => item.y)) - 4) / 5) * 5
  );

  const maxY = 102.5;

  const scaleX = (value: number): number => {
    const clamped = Math.max(minX, Math.min(maxX, value));

    return options.logX
      ? left +
          ((Math.log10(clamped) - Math.log10(minX)) /
            Math.max(1e-6, Math.log10(maxX) - Math.log10(minX))) *
            plotW
      : left + ((clamped - minX) / Math.max(1e-6, maxX - minX)) * plotW;
  };

  const scaleY = (value: number): number =>
    bottom - ((value - minY) / Math.max(1e-6, maxY - minY)) * plotH;

  const providers = [
    ...new Set(options.items.map((item) => item.provider)),
  ].toSorted();

  const xTicks = options.logX
    ? logTicks(minX, maxX)
    : linearTicks(minX, maxX, 6);

  const frontier = computeParetoFrontier(options.items);
  const stepPath = renderParetoStepPath(frontier, scaleX, scaleY);
  const frontierIds = new Set(frontier.map((item) => item.id));
  const badgeR = 10.5;

  const placed = separatePoints(
    options.items.map((item) => ({
      x: scaleX(Math.max(item.x, options.logX ? 0.05 : 0)),
      y: scaleY(item.y),
    })),
    {
      x1: left + badgeR + 4,
      y1: top + badgeR + 4,
      x2: right - badgeR - 4,
      y2: bottom - badgeR - 4,
    },
    badgeR * 2 + 3
  );

  const parts: string[] = [
    svgHeader(width, height, options.title, options.subtitle),
    providerLegend(providers, left + 4, 92),
    svgLine(
      right - 120,
      88,
      right - 94,
      88,
      'stroke="var(--c-frontier)" stroke-width="1.6" stroke-dasharray="5 3" opacity="0.75"'
    ),
    svgText(
      right - 88,
      92,
      "Pareto frontier",
      'fill="var(--c-muted)" font-size="12"'
    ),
    ...linearTicks(minY, 100, 6).flatMap((yTick) =>
      renderHorizontalTick(frame, scaleY(yTick), yTick.toFixed(0))
    ),
    ...xTicks.flatMap((xTick) => {
      const px = scaleX(xTick);

      return px >= left - 2 && px <= right + 2
        ? renderVerticalTick(frame, px, options.formatX(xTick))
        : [];
    }),
    ...renderScatterAxes(frame, options.xLabel, options.yLabel),
    ...(minY > 0
      ? [
          svgText(
            left + 10,
            bottom - 10,
            `Y-axis starts at ${minY} (zoomed)`,
            'fill="var(--c-subtle)" font-size="11"'
          ),
        ]
      : []),
    `<g stroke="var(--c-text)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><line x1="${left + 19}" y1="${top + 17}" x2="${left + 11}" y2="${top + 9}"/><polyline points="${left + 11},${top + 15} ${left + 11},${top + 9} ${left + 17},${top + 9}"/></g>`,
    svgText(
      left + 25,
      top + 18,
      `Better (Higher autonomy, lower ${options.logX ? "cost" : "wall time"})`,
      'fill="var(--c-text)" font-size="12" font-weight="600"'
    ),
    ...(stepPath === null ? [] : [stepPath]),
  ];

  for (const [i, item] of options.items.entries()) {
    const pt = placed[i];

    if (pt !== undefined && Math.hypot(pt.x - pt.origX, pt.y - pt.origY) > 6) {
      parts.push(
        svgLine(
          pt.origX,
          pt.origY,
          pt.x,
          pt.y,
          `stroke="${providerVar(item.provider)}" stroke-width="1.2" opacity="0.65"`
        ),
        `<circle cx="${pt.origX.toFixed(1)}" cy="${pt.origY.toFixed(1)}" r="2.2" fill="${providerVar(item.provider)}"/>`
      );
    }
  }

  const keyEntries: RankedKeyEntry[] = options.items.map((item, idx) => ({
    rank: idx + 1,
    provider: item.provider,
    label: item.label,
    metric: item.keyMetric,
    emphasized: frontierIds.has(item.id),
  }));

  parts.push(
    ...renderReverseRankedBadges(
      options.items,
      placed,
      badgeR,
      (item) => item.tip,
      (item) => frontierIds.has(item.id)
    ),
    renderRankedKey(keyEntries, 32, keyTop, width - 64),
    "</svg>"
  );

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

  const scaleX = (alarms: number): number =>
    left + ((maxAlarms - alarms) / (maxAlarms + 0.45)) * plotW;

  const scaleY = (recallPct: number): number =>
    bottom - ((recallPct - minRecall) / Math.max(10, 112 - minRecall)) * plotH;

  const scaleR = (wallS: number): number =>
    11 + Math.sqrt(wallS / maxWall) * 11;

  const providers = [...new Set(rows.map((row) => row.provider))].toSorted();
  const qx = scaleX(1.5);
  const qy = scaleY(95);

  const placed = separatePoints(
    rows.map((row) => ({
      x: scaleX(row.weightedFalseAlarms),
      y: scaleY((row.defectRecall ?? 1) * 100),
    })),
    { x1: left + 20, y1: top + 34, x2: right - 22, y2: bottom - 22 },
    26
  );

  const alarmTicks: string[] = [];

  for (let alarms = 0; alarms <= maxAlarms; alarms += 1) {
    alarmTicks.push(
      ...renderVerticalTick(frame, scaleX(alarms), String(alarms))
    );
  }

  const bubbles: string[] = [];

  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const pt = placed[i];

    if (row !== undefined && pt !== undefined) {
      const color = providerVar(row.provider);
      bubbles.push(
        `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${scaleR(row.medianWallS).toFixed(1)}" fill="${color}" fill-opacity="0.16" stroke="${color}" stroke-width="1.5" stroke-opacity="0.55"/>`
      );
    }
  }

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

  return [
    svgHeader(
      width,
      height,
      "Code Reviewer Calibration Quadrant",
      "Seeded defect recall vs. false-alarm restraint (2× P0–P2 + 1× P3) · bubble size = median wall time"
    ),
    providerLegend(providers, left + 4, 92),
    svgRect(qx, top, right - qx, qy - top, 'fill="var(--c-quadrant)"'),
    svgLine(
      qx,
      top,
      qx,
      bottom,
      'stroke="var(--c-axis)" stroke-width="1" stroke-dasharray="4 4"'
    ),
    svgLine(
      left,
      qy,
      right,
      qy,
      'stroke="var(--c-axis)" stroke-width="1" stroke-dasharray="4 4"'
    ),
    svgText(
      right - 22,
      top + 18,
      "High Recall + High Restraint",
      'text-anchor="end" fill="var(--c-text)" font-size="11.5" font-weight="600"'
    ),
    `<g stroke="var(--c-text)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"><line x1="${(right - 17).toFixed(1)}" y1="${(top + 17).toFixed(1)}" x2="${(right - 10).toFixed(1)}" y2="${(top + 10).toFixed(1)}"/><polyline points="${(right - 15.5).toFixed(1)},${(top + 10).toFixed(1)} ${(right - 10).toFixed(1)},${(top + 10).toFixed(1)} ${(right - 10).toFixed(1)},${(top + 15.5).toFixed(1)}"/></g>`,
    svgText(
      left + 10,
      top + 18,
      "High Recall, Noisy",
      'fill="var(--c-muted)" font-size="11.5"'
    ),
    svgText(
      right - 10,
      bottom - 10,
      "Clean, Under-Sensitive",
      'text-anchor="end" fill="var(--c-subtle)" font-size="11.5"'
    ),
    ...linearTicks(minRecall, 100, 5).flatMap((yTick) =>
      renderHorizontalTick(frame, scaleY(yTick), `${yTick.toFixed(0)}%`)
    ),
    ...alarmTicks,
    ...renderScatterAxes(
      frame,
      "Weighted False Alarms (2× P0–P2 + 1× P3 — right is cleaner)",
      "Seeded Defect Recall (%)"
    ),
    ...bubbles,
    ...renderReverseRankedBadges(rows, placed, 10, (row) => {
      const recallPct = (row.defectRecall ?? 1) * 100;

      const precStr =
        row.findingPrecision === null
          ? "—"
          : `${(row.findingPrecision * 100).toFixed(1)}%`;

      return `${displayModelLabel(row.model)} | Q ${row.quality.toFixed(1)} | Micro-Recall ${recallPct.toFixed(1)}% | Precision ${precStr} | FP ${row.falsePositiveP0P2}, P3 ${row.nitpickP3} | PAR-1 ${row.par1WallS.toFixed(1)}s | Mean attempt $${row.meanAttemptCostUsd.toFixed(3)}/task`;
    }),
    renderRankedKey(keyEntries, 32, keyTop, width - 64),
    "</svg>",
  ].join("\n");
};
