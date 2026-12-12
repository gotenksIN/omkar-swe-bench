import { displayModelLabel } from "../scoring.ts";
import type { FailureTier } from "../scoring.ts";

export interface GeneratedChart {
  readonly id: string;
  readonly filename: string;
  readonly title: string;
  readonly subtitle: string;
  readonly category: "coder" | "reviewer" | "pair" | "overview";
  readonly svg: string;
}

export interface ScatterItem {
  readonly id: string;
  readonly label: string;
  readonly keyMetric: string;
  readonly provider: string;
  readonly x: number;
  readonly y: number;
  readonly tip: string;
}

export const FONT_SANS =
  "Geist, Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

export const FONT_MONO =
  "'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

const SVG_THEME_STYLE = `<style>
.omkar-chart {
  --c-bg: #fcfcfc;
  --c-card: #ffffff;
  --c-muted-bg: #f5f5f5;
  --c-border: #e5e5e5;
  --c-grid: #efefef;
  --c-axis: #d4d4d4;
  --c-text: #09090b;
  --c-muted: #52525b;
  --c-subtle: #71717a;
  --c-frontier: #18181b;
  --c-quadrant: #f4f4f5;
  --c-reason-overlay: rgba(0, 0, 0, 0.24);
  --p-anthropic: #d97757;
  --p-google: #4285f4;
  --p-openai: #18181b;
  --p-deepseek: #4d6bfe;
  --p-other: #52525b;
  --p-badge-ink: #ffffff;
  --p-openai-ink: #ffffff;
  --t-clean: #18181b;
  --t-clean-ink: #ffffff;
  --t-friction: #3167f6;
  --t-friction-ink: #ffffff;
  --t-nudge: #f5a623;
  --t-nudge-ink: #000000;
  --t-broken: #e5484d;
  --t-broken-ink: #ffffff;
  --t-timeout: #a3a3a3;
  --t-timeout-ink: #000000;
  --t-grader: #7c3aed;
  --t-grader-ink: #ffffff;
  --m-top: #18181b;
  --m-high: #3167f6;
  --m-mid: #f5a623;
  --m-low: #e5484d;
  --d-balanced: #18181b;
  --d-compressed: #f5a623;
  --d-verbose: #e5484d;
}
@media (prefers-color-scheme: dark) {
  .omkar-chart {
    --c-bg: #000000;
    --c-card: #0a0a0a;
    --c-muted-bg: #171717;
    --c-border: #262626;
    --c-grid: #1a1a1a;
    --c-axis: #3a3a3a;
    --c-text: #fafafa;
    --c-muted: #a1a1aa;
    --c-subtle: #71717a;
    --c-frontier: #fafafa;
    --c-quadrant: #141417;
    --c-reason-overlay: rgba(0, 0, 0, 0.45);
    --p-anthropic: #e88b6d;
    --p-google: #60a5fa;
    --p-openai: #f4f4f5;
    --p-deepseek: #738bff;
    --p-other: #71717a;
    --p-badge-ink: #ffffff;
    --p-openai-ink: #09090b;
    --t-clean: #e5e5e5;
    --t-clean-ink: #000000;
    --t-friction: #3b82f6;
    --t-friction-ink: #ffffff;
    --t-nudge: #f5a623;
    --t-nudge-ink: #000000;
    --t-broken: #f2555a;
    --t-broken-ink: #000000;
    --t-timeout: #525252;
    --t-timeout-ink: #ffffff;
    --t-grader: #a78bfa;
    --t-grader-ink: #09090b;
    --m-top: #ffffff;
    --m-high: #3b82f6;
    --m-mid: #f5a623;
    --m-low: #f2555a;
    --d-balanced: #e5e5e5;
    --d-compressed: #f5a623;
    --d-verbose: #f2555a;
  }
}
</style>`;

const labIconPath = (provider: string): string | undefined => {
  switch (provider) {
    case "anthropic": {
      return "M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z";
    }

    case "google": {
      return "M5.988 1.622A8.539 8.539 0 003.45 8.446c.349 4.408 4.506 7.995 8.276 7.995 3.507 0 4.88-3.061 4.541-5.14a4.318 4.318 0 00-.95-2.073c.632.34 1.244.776 1.809 1.3 1.52 1.415 2.44 3.229 2.587 5.1C20.04 19.763 16.98 24 11.863 24c-1.695 0-3.48-.432-4.98-1.143C2.816 20.937 0 16.797 0 12.002 0 7.571 2.405 3.7 5.988 1.622zM12.136 0c1.696 0 3.481.432 4.98 1.143C21.186 3.063 24 7.203 24 11.998c0 4.431-2.405 8.303-5.988 10.38a8.539 8.539 0 002.538-6.824c-.349-4.408-4.506-7.995-8.276-7.995-3.507 0-4.88 3.061-4.541 5.14a4.3 4.3 0 00.953 2.073 8.723 8.723 0 01-1.81-1.3c-1.52-1.415-2.44-3.227-2.589-5.1C3.96 4.237 7.02 0 12.137 0z";
    }

    case "openai": {
      return "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z";
    }

    case "deepseek": {
      return "M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z";
    }

    default: {
      return undefined;
    }
  }
};

const providerBadgeInk = (provider: string): string =>
  provider === "openai" ? "var(--p-openai-ink)" : "var(--p-badge-ink)";

export const renderLabIcon = (
  provider: string,
  x: number,
  y: number,
  size: number
): string => {
  const pathData = labIconPath(provider);
  const color = providerVar(provider);

  if (pathData === undefined) {
    const r = size / 2;

    return `<circle cx="${(x + r).toFixed(1)}" cy="${(y + r).toFixed(1)}" r="${(r * 0.72).toFixed(1)}" fill="${color}"/>`;
  }

  const scale = size / 24;

  return `<g transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${scale.toFixed(4)})"><path d="${pathData}" fill="${color}" fill-rule="evenodd"/></g>`;
};

export const providerCssKey = (provider: string): string => {
  switch (provider) {
    case "anthropic": {
      return "p-anthropic";
    }

    case "google": {
      return "p-google";
    }

    case "openai": {
      return "p-openai";
    }

    case "deepseek": {
      return "p-deepseek";
    }

    default: {
      return "p-other";
    }
  }
};

export const providerVar = (provider: string): string =>
  `var(--${providerCssKey(provider)})`;

interface TierPresentation {
  readonly key: FailureTier;
  readonly label: string;
  readonly fillVar: string;
  readonly inkVar: string;
}

export const TIER_BY_KEY: Readonly<Record<FailureTier, TierPresentation>> = {
  clean_pass: {
    key: "clean_pass",
    label: "Clean pass",
    fillVar: "var(--t-clean)",
    inkVar: "var(--t-clean-ink)",
  },
  self_healed_friction: {
    key: "self_healed_friction",
    label: "Self-healed",
    fillVar: "var(--t-friction)",
    inkVar: "var(--t-friction-ink)",
  },
  hygiene_nudge: {
    key: "hygiene_nudge",
    label: "Hygiene nudge",
    fillVar: "var(--t-nudge)",
    inkVar: "var(--t-nudge-ink)",
  },
  broken_deliverable: {
    key: "broken_deliverable",
    label: "Broken / refusal",
    fillVar: "var(--t-broken)",
    inkVar: "var(--t-broken-ink)",
  },
  timeout_crash: {
    key: "timeout_crash",
    label: "Timeout / crash",
    fillVar: "var(--t-timeout)",
    inkVar: "var(--t-timeout-ink)",
  },
  grader_error: {
    key: "grader_error",
    label: "Grader error",
    fillVar: "var(--t-grader)",
    inkVar: "var(--t-grader-ink)",
  },
};

export const TIER_LIST: readonly TierPresentation[] =
  Object.values(TIER_BY_KEY);

export const escapeMarkup = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const esc = escapeMarkup;

const providerDisplay = (provider: string): string => {
  switch (provider) {
    case "anthropic": {
      return "Anthropic";
    }

    case "google": {
      return "DeepMind";
    }

    case "openai": {
      return "OpenAI";
    }

    case "deepseek": {
      return "DeepSeek";
    }

    default: {
      return provider;
    }
  }
};

export const scatterModelLabel = (spec: string): string => {
  const full = displayModelLabel(spec);

  return full
    .replace(/^Gemini 4 /u, "")
    .replace(/^Claude /u, "")
    .replace(/^DeepSeek /u, "")
    .replace("(medium)", "(med)");
};

export const svgHeader = (
  width: number,
  height: number,
  title: string,
  subtitle: string
): string =>
  [
    `<svg class="omkar-chart" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(title)}">`,
    `<title>${esc(title)}</title>`,
    `<desc>${esc(subtitle)}</desc>`,
    SVG_THEME_STYLE,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="var(--c-card)" stroke="var(--c-border)" stroke-width="1"/>`,
    `<text x="32" y="40" fill="var(--c-text)" font-family="${FONT_SANS}" font-size="18.5" font-weight="600" letter-spacing="-0.02em">${esc(title)}</text>`,
    `<text x="32" y="61" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="12.5">${esc(subtitle)}</text>`,
  ].join("\n");

interface SeparatedPoint {
  readonly origX: number;
  readonly origY: number;
  readonly x: number;
  readonly y: number;
}

export const separatePoints = (
  points: readonly { readonly x: number; readonly y: number }[],
  bounds: {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
  },
  minDist: number
): readonly SeparatedPoint[] => {
  const xs = points.map((pt) => pt.x);
  const ys = points.map((pt) => pt.y);

  for (let iter = 0; iter < 40; iter += 1) {
    let moved = false;

    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) {
        const ax = xs[i] ?? 0;
        const ay = ys[i] ?? 0;
        const bx = xs[j] ?? 0;
        const by = ys[j] ?? 0;
        let dx = bx - ax;
        let dy = by - ay;
        let dist = Math.hypot(dx, dy);

        if (dist >= minDist) {
          continue;
        }

        if (dist < 0.01) {
          // Deterministic angular nudge for exact ties.
          const angle = ((i + j) % 6) * (Math.PI / 3) - Math.PI / 4;
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          dist = 1;
        }

        const push = (minDist - dist) / 2 + 0.5;
        const nx = (dx / dist) * push;
        const ny = (dy / dist) * push;

        xs[i] = Math.max(bounds.x1, Math.min(bounds.x2, ax - nx));
        ys[i] = Math.max(bounds.y1, Math.min(bounds.y2, ay - ny));
        xs[j] = Math.max(bounds.x1, Math.min(bounds.x2, bx + nx));
        ys[j] = Math.max(bounds.y1, Math.min(bounds.y2, by + ny));
        moved = true;
      }
    }

    if (!moved) {
      break;
    }
  }

  return points.map((pt, idx) => ({
    origX: pt.x,
    origY: pt.y,
    x: xs[idx] ?? pt.x,
    y: ys[idx] ?? pt.y,
  }));
};

export const renderNumberedBadge = (
  cx: number,
  cy: number,
  rank: number,
  provider: string,
  radius: number,
  isFrontier: boolean
): string => {
  const fill = providerVar(provider);
  const ink = providerBadgeInk(provider);

  const frontierRing = isFrontier
    ? `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(radius + 3.5).toFixed(1)}" fill="none" stroke="var(--c-frontier)" stroke-width="1.35" stroke-dasharray="3 2" opacity="0.55"/>`
    : "";

  const fontSize = rank >= 10 ? "10" : "11";

  return [
    frontierRing,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${radius.toFixed(1)}" fill="${fill}" stroke="var(--c-card)" stroke-width="2"/>`,
    `<text x="${cx.toFixed(1)}" y="${(cy + 3.8).toFixed(1)}" text-anchor="middle" fill="${ink}" font-family="${FONT_SANS}" font-size="${fontSize}" font-weight="700">${rank}</text>`,
  ].join("");
};

export interface RankedKeyEntry {
  readonly rank: number;
  readonly provider: string;
  readonly label: string;
  readonly metric: string;
  readonly emphasized: boolean;
}

export const rankedKeyHeight = (count: number): number => {
  const rows = Math.ceil(count / 2);

  return 26 + rows * 26 + 12;
};

export const renderRankedKey = (
  entries: readonly RankedKeyEntry[],
  startX: number,
  startY: number,
  totalWidth: number
): string => {
  const parts: string[] = [
    `<line x1="${startX}" y1="${startY}" x2="${startX + totalWidth}" y2="${startY}" stroke="var(--c-border)" stroke-width="1"/>`,
  ];

  const colCount = 2;
  const rowsPerCol = Math.ceil(entries.length / colCount);
  const colGap = 24;
  const colW = (totalWidth - colGap) / colCount;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];

    if (entry === undefined) {
      continue;
    }

    const col = Math.floor(i / rowsPerCol);
    const row = i % rowsPerCol;
    const x = startX + col * (colW + colGap);
    const y = startY + 24 + row * 26;
    const badgeR = 8.5;
    const badgeCx = x + badgeR + 2;
    const badgeCy = y - 4;
    const fill = providerVar(entry.provider);
    const ink = providerBadgeInk(entry.provider);
    const fontSize = entry.rank >= 10 ? "9.5" : "10.5";

    parts.push(
      `<circle cx="${badgeCx.toFixed(1)}" cy="${badgeCy.toFixed(1)}" r="${badgeR}" fill="${fill}"/>`,
      `<text x="${badgeCx.toFixed(1)}" y="${(badgeCy + 3.5).toFixed(1)}" text-anchor="middle" fill="${ink}" font-family="${FONT_SANS}" font-size="${fontSize}" font-weight="700">${entry.rank}</text>`,
      renderLabIcon(entry.provider, x + 25, y - 10.5, 13),
      `<text x="${(x + 44).toFixed(1)}" y="${y}" fill="${entry.emphasized ? "var(--c-text)" : "var(--c-muted)"}" font-family="${FONT_SANS}" font-size="12" font-weight="${entry.emphasized ? "600" : "500"}">${esc(entry.label)}</text>`,
      `<text x="${(x + colW - 2).toFixed(1)}" y="${y}" text-anchor="end" fill="var(--c-muted)" font-family="${FONT_MONO}" font-size="11">${esc(entry.metric)}</text>`
    );
  }

  return parts.join("\n");
};

export const providerLegend = (
  providers: readonly string[],
  startX: number,
  y: number
): string => {
  const parts: string[] = [];
  let cursor = startX;

  for (const provider of providers) {
    parts.push(renderLabIcon(provider, cursor, y - 11.5, 14));
    const label = providerDisplay(provider);
    parts.push(
      `<text x="${(cursor + 19).toFixed(1)}" y="${y}" fill="var(--c-muted)" font-family="${FONT_SANS}" font-size="12">${esc(label)}</text>`
    );
    cursor += label.length * 7.2 + 38;
  }

  return parts.join("\n");
};

export const logTicks = (minVal: number, maxVal: number): readonly number[] => {
  const candidates = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50];
  const ticks: number[] = [];

  for (const tick of candidates) {
    if (tick >= minVal * 0.99 && tick <= maxVal * 1.01) {
      ticks.push(tick);
    }
  }

  return ticks.length >= 2
    ? ticks
    : [minVal, Math.sqrt(minVal * maxVal), maxVal];
};

const niceStepFactor = (scaled: number): number => {
  if (scaled <= 1) {
    return 1;
  }

  if (scaled <= 2) {
    return 2;
  }

  if (scaled <= 5) {
    return 5;
  }

  return 10;
};

export const linearTicks = (
  minVal: number,
  maxVal: number,
  count = 5
): readonly number[] => {
  const span = Math.max(1e-6, maxVal - minVal);
  const rawStep = span / Math.max(1, count - 1);
  const power = 10 ** Math.floor(Math.log10(rawStep));
  const scaled = rawStep / power;
  const step = niceStepFactor(scaled) * power;
  const start = Math.ceil(minVal / step) * step;
  const ticks: number[] = [];

  for (let val = start; val <= maxVal + step * 0.001; val += step) {
    ticks.push(Math.round(val * 1000) / 1000);
  }

  return ticks;
};
