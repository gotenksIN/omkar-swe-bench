import { computeParetoFrontier, displayModelLabel } from "../scoring.ts";
import type { ModelRoleSummary } from "../scoring.ts";
import {
  escapeMarkup as esc,
  linearTicks,
  logTicks,
  providerLegend,
  providerVar,
  scatterModelLabel,
  separatePoints,
  svgHeader,
  svgLine,
  svgRect,
  svgText,
} from "./primitives.ts";
import type { ScatterItem, SeparatedPoint } from "./primitives.ts";

export interface ParetoChartOptions {
  readonly title: string;
  readonly subtitle: string;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly logX: boolean;
  readonly formatX: (value: number) => string;
  readonly items: readonly ScatterItem[];
}

interface Box {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

interface Segment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

interface DirectPointSpec {
  readonly x: number;
  readonly y: number;
  readonly origX: number;
  readonly origY: number;
  readonly radius: number;
  readonly clearanceRadius?: number;
  readonly label: string;
  readonly provider: string;
  readonly tip: string;
  readonly emphasized: boolean;
}

const boxesOverlap = (a: Box, b: Box, pad = 0): boolean =>
  a.x1 - pad < b.x2 &&
  a.x2 + pad > b.x1 &&
  a.y1 - pad < b.y2 &&
  a.y2 + pad > b.y1;

const boxHitsCircle = (
  box: Box,
  cx: number,
  cy: number,
  r: number
): boolean => {
  const nearestX = Math.max(box.x1, Math.min(cx, box.x2));
  const nearestY = Math.max(box.y1, Math.min(cy, box.y2));

  return Math.hypot(cx - nearestX, cy - nearestY) < r;
};

const boxHitsSegment = (box: Box, seg: Segment, pad = 2): boolean => {
  const minX = Math.min(seg.x1, seg.x2) - pad;
  const maxX = Math.max(seg.x1, seg.x2) + pad;
  const minY = Math.min(seg.y1, seg.y2) - pad;
  const maxY = Math.max(seg.y1, seg.y2) + pad;

  return box.x1 < maxX && box.x2 > minX && box.y1 < maxY && box.y2 > minY;
};

const computeParetoStepSegments = (
  frontier: readonly ScatterItem[],
  scaleX: (value: number) => number,
  scaleY: (value: number) => number
): readonly Segment[] => {
  if (frontier.length < 2) {
    return [];
  }

  const segments: Segment[] = [];

  for (let i = 1; i < frontier.length; i += 1) {
    const prev = frontier[i - 1];
    const curr = frontier[i];

    if (prev === undefined || curr === undefined) {
      continue;
    }

    const x1 = scaleX(prev.x);
    const y1 = scaleY(prev.y);
    const x2 = scaleX(curr.x);
    const y2 = scaleY(curr.y);

    segments.push({ x1, y1, x2, y2: y1 }, { x1: x2, y1, x2, y2 });
  }

  return segments;
};

const renderParetoStepPath = (segments: readonly Segment[]): string | null => {
  if (segments.length === 0) {
    return null;
  }

  const [first] = segments;

  if (first === undefined) {
    return null;
  }

  const pts = [
    `M ${first.x1.toFixed(1)} ${first.y1.toFixed(1)}`,
    ...segments.map((seg) => `L ${seg.x2.toFixed(1)} ${seg.y2.toFixed(1)}`),
  ];

  return `<path d="${pts.join(" ")}" fill="none" stroke="var(--c-frontier)" stroke-width="1.5" stroke-dasharray="5 4" opacity="0.65"/>`;
};

const createScatterFrame = () => {
  const width = 760;
  const plotH = 310;
  const left = 68;
  const right = width - 28;
  const top = 112;
  const bottom = top + plotH;

  return {
    width,
    plotH,
    left,
    right,
    top,
    bottom,
    height: bottom + 64,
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
      frame.bottom + 44,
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

interface LabelCandidate {
  readonly dx: number;
  readonly dy: number;
  readonly anchor: "start" | "end" | "middle";
  readonly leader: boolean;
}

interface PlacedLabel {
  readonly score: number;
  readonly tx: number;
  readonly ty: number;
  readonly anchor: "start" | "end" | "middle";
  readonly leader: boolean;
  readonly box: Box;
}

const buildLabelCandidates = (r: number): readonly LabelCandidate[] => [
  { dx: r + 8, dy: 4, anchor: "start", leader: false },
  { dx: -(r + 8), dy: 4, anchor: "end", leader: false },
  { dx: r + 6, dy: -(r + 6), anchor: "start", leader: false },
  { dx: -(r + 6), dy: -(r + 6), anchor: "end", leader: false },
  { dx: r + 6, dy: r + 13, anchor: "start", leader: false },
  { dx: -(r + 6), dy: r + 13, anchor: "end", leader: false },
  { dx: 0, dy: -(r + 9), anchor: "middle", leader: false },
  { dx: 0, dy: r + 16, anchor: "middle", leader: false },
  { dx: r + 24, dy: -(r + 18), anchor: "start", leader: true },
  { dx: r + 24, dy: r + 24, anchor: "start", leader: true },
  { dx: -(r + 24), dy: -(r + 18), anchor: "end", leader: true },
  { dx: -(r + 24), dy: r + 24, anchor: "end", leader: true },
  { dx: -(r + 28), dy: 4, anchor: "end", leader: true },
  { dx: r + 28, dy: 4, anchor: "start", leader: true },
  { dx: 0, dy: -(r + 24), anchor: "middle", leader: true },
  { dx: 0, dy: r + 30, anchor: "middle", leader: true },
];

const candidateBox = (
  pt: DirectPointSpec,
  cand: LabelCandidate,
  labelW: number,
  labelH: number
) => {
  const tx = pt.x + cand.dx;
  const ty = pt.y + cand.dy;
  let x1 = tx - labelW / 2;

  if (cand.anchor === "start") {
    x1 = tx - 2;
  } else if (cand.anchor === "end") {
    x1 = tx - labelW + 2;
  }

  return {
    tx,
    ty,
    box: {
      x1,
      y1: ty - 11.5,
      x2: x1 + labelW,
      y2: ty - 11.5 + labelH,
    },
  };
};

const scoreLabelBox = (
  box: Box,
  cIdx: number,
  pt: DirectPointSpec,
  points: readonly DirectPointSpec[],
  bounds: Box,
  placedBoxes: readonly Box[],
  avoidSegments: readonly Segment[]
): number => {
  let score = cIdx * 18;

  if (
    box.x1 < bounds.x1 ||
    box.x2 > bounds.x2 ||
    box.y1 < bounds.y1 ||
    box.y2 > bounds.y2
  ) {
    score += 12_000;
  }

  for (const other of points) {
    const baseR =
      other === pt ? other.radius : (other.clearanceRadius ?? other.radius);

    if (boxHitsCircle(box, other.x, other.y, baseR + 4)) {
      score += 5000;
    }
  }

  for (const seg of avoidSegments) {
    if (boxHitsSegment(box, seg, 3)) {
      score += 2400;
    }
  }

  for (const existing of placedBoxes) {
    if (boxesOverlap(box, existing, 3)) {
      score += 3000;
    }
  }

  return score;
};

const pickBestLabelPlacement = (
  pt: DirectPointSpec,
  points: readonly DirectPointSpec[],
  bounds: Box,
  placedBoxes: readonly Box[],
  avoidSegments: readonly Segment[]
): PlacedLabel => {
  const labelW = pt.label.length * 6.3 + 8;
  const labelH = 15;
  const candidates = buildLabelCandidates(pt.radius);

  let best: PlacedLabel = {
    score: Number.POSITIVE_INFINITY,
    tx: pt.x + pt.radius + 8,
    ty: pt.y + 4,
    anchor: "start",
    leader: false,
    box: { x1: 0, y1: 0, x2: 0, y2: 0 },
  };

  for (const [cIdx, cand] of candidates.entries()) {
    const { tx, ty, box } = candidateBox(pt, cand, labelW, labelH);

    const score = scoreLabelBox(
      box,
      cIdx,
      pt,
      points,
      bounds,
      placedBoxes,
      avoidSegments
    );

    if (score < best.score) {
      best = {
        score,
        tx,
        ty,
        anchor: cand.anchor,
        leader: cand.leader,
        box,
      };
    }
  }

  return best;
};

const renderDirectLabeledPoints = (
  points: readonly DirectPointSpec[],
  bounds: Box,
  reservedBoxes: readonly Box[],
  avoidSegments: readonly Segment[] = []
): readonly string[] => {
  const placedBoxes: Box[] = [...reservedBoxes];
  const out: string[] = [];

  for (let i = points.length - 1; i >= 0; i -= 1) {
    const pt = points[i];

    if (pt === undefined) {
      continue;
    }

    const r = pt.radius;

    const best = pickBestLabelPlacement(
      pt,
      points,
      bounds,
      placedBoxes,
      avoidSegments
    );

    placedBoxes.push(best.box);

    const color = providerVar(pt.provider);

    const ring = pt.emphasized
      ? `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${(r + 3.5).toFixed(1)}" fill="none" stroke="var(--c-frontier)" stroke-width="1.35" stroke-dasharray="3 2" opacity="0.6"/>`
      : "";

    const leaderLine = best.leader
      ? svgLine(
          pt.x,
          pt.y,
          best.tx,
          best.ty - 3.5,
          'stroke="var(--c-axis)" stroke-width="1" opacity="0.75"'
        )
      : "";

    const origLine =
      Math.hypot(pt.x - pt.origX, pt.y - pt.origY) > 6
        ? `${svgLine(
            pt.origX,
            pt.origY,
            pt.x,
            pt.y,
            `stroke="${color}" stroke-width="1.2" opacity="0.6"`
          )}<circle cx="${pt.origX.toFixed(1)}" cy="${pt.origY.toFixed(1)}" r="2.2" fill="${color}"/>`
        : "";

    out.push(
      `${origLine}<g class="chart-point" data-tip="${esc(pt.tip)}">${leaderLine}${ring}<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${r.toFixed(1)}" fill="${color}" stroke="var(--c-card)" stroke-width="2"/>${svgText(
        best.tx,
        best.ty,
        pt.label,
        `text-anchor="${best.anchor}" fill="${pt.emphasized ? "var(--c-text)" : "var(--c-muted)"}" font-size="11.5" font-weight="${pt.emphasized ? 600 : 500}" paint-order="stroke" stroke="var(--c-card)" stroke-width="3.5" stroke-linejoin="round"`
      )}</g>`
    );
  }

  return out;
};

const LOG_X_FLOOR = 0.001;

export const renderParetoScatter = (options: ParetoChartOptions): string => {
  const frame = createScatterFrame();
  const { width, plotH, left, right, top, bottom, height, plotW } = frame;

  const xs = options.items.map((item) =>
    Math.max(item.x, options.logX ? LOG_X_FLOOR : 0)
  );

  const minXRaw = Math.min(...xs);
  const maxXRaw = Math.max(...xs);

  const minX = options.logX
    ? Math.max(LOG_X_FLOOR, minXRaw * 0.72)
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
  const stepSegments = computeParetoStepSegments(frontier, scaleX, scaleY);
  const stepPath = renderParetoStepPath(stepSegments);
  const frontierIds = new Set(frontier.map((item) => item.id));
  const dotR = 6;

  const placed: readonly SeparatedPoint[] = separatePoints(
    options.items.map((item) => ({
      x: scaleX(Math.max(item.x, options.logX ? LOG_X_FLOOR : 0)),
      y: scaleY(item.y),
    })),
    {
      x1: left + dotR + 8,
      y1: top + dotR + 8,
      x2: right - dotR - 8,
      y2: bottom - dotR - 8,
    },
    dotR * 2 + 5
  );

  const reserved: Box[] = [
    { x1: left + 6, y1: top + 4, x2: left + 275, y2: top + 24 },
  ];

  if (minY > 0) {
    reserved.push({
      x1: left + 6,
      y1: bottom - 22,
      x2: left + 160,
      y2: bottom - 4,
    });
  }

  const pointSpecs: DirectPointSpec[] = options.items.flatMap((item, idx) => {
    const pt = placed[idx];

    return pt === undefined
      ? []
      : [
          {
            x: pt.x,
            y: pt.y,
            origX: pt.origX,
            origY: pt.origY,
            radius: frontierIds.has(item.id) ? 6.5 : dotR,
            label: item.label,
            provider: item.provider,
            tip: item.tip,
            emphasized: frontierIds.has(item.id),
          },
        ];
  });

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
    ...renderDirectLabeledPoints(
      pointSpecs,
      { x1: left + 2, y1: top + 2, x2: right - 2, y2: bottom - 2 },
      reserved,
      stepSegments
    ),
    "</svg>",
  ];

  return parts.join("\n");
};

export const renderReviewerCalibration = (
  rows: readonly ModelRoleSummary[]
): string => {
  const frame = createScatterFrame();
  const { width, plotH, left, right, top, bottom, height, plotW } = frame;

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
    { x1: left + 16, y1: top + 30, x2: right - 16, y2: bottom - 16 },
    24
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
        `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${scaleR(row.medianWallS).toFixed(1)}" fill="${color}" fill-opacity="0.14" stroke="${color}" stroke-width="1.35" stroke-opacity="0.5"/>`
      );
    }
  }

  const pointSpecs: DirectPointSpec[] = rows.flatMap((row, idx) => {
    const pt = placed[idx];

    if (pt === undefined) {
      return [];
    }

    const recallPct = (row.defectRecall ?? 1) * 100;

    const precStr =
      row.findingPrecision === null
        ? "—"
        : `${(row.findingPrecision * 100).toFixed(1)}%`;

    return [
      {
        x: pt.x,
        y: pt.y,
        origX: pt.origX,
        origY: pt.origY,
        radius: 6,
        clearanceRadius: scaleR(row.medianWallS),
        label: scatterModelLabel(row.model),
        provider: row.provider,
        tip: `${displayModelLabel(row.model)} | Q ${row.quality.toFixed(1)} | Micro-Recall ${recallPct.toFixed(1)}% | Precision ${precStr} | FP ${row.falsePositiveP0P2}, P3 ${row.nitpickP3} | PAR-1 ${row.par1WallS.toFixed(1)}s | Mean attempt $${row.meanAttemptCostUsd.toFixed(3)}/task`,
        emphasized: row.weightedFalseAlarms <= 1.5 && recallPct >= 95,
      },
    ];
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
    ...renderDirectLabeledPoints(
      pointSpecs,
      { x1: left + 2, y1: top + 2, x2: right - 2, y2: bottom - 2 },
      [
        { x1: left + 6, y1: top + 4, x2: left + 130, y2: top + 24 },
        { x1: right - 190, y1: top + 4, x2: right - 4, y2: top + 24 },
        { x1: right - 155, y1: bottom - 24, x2: right - 4, y2: bottom - 4 },
      ]
    ),
    "</svg>",
  ].join("\n");
};
