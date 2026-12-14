import type { AblationScorecard } from "./ablation.ts";
import { escapeMarkup, providerCssKey } from "./charts.ts";
import type { GeneratedChart } from "./charts.ts";
import { REPORT_THEME_CSS_VARS, TIER_BY_KEY } from "./charts/primitives.ts";
import {
  computeParetoFrontier,
  displayModelLabel,
  formatNumber,
  formatPct,
  formatUsd,
  modelLabelForTrial,
} from "./scoring.ts";
import type {
  BenchmarkSummary,
  CombinedCoderSummary,
  FailureTier,
  ModelRoleSummary,
} from "./scoring.ts";

interface RenderReportPagesOptions {
  readonly ablation?: AblationScorecard | null;
}

type PageKey =
  | "overview"
  | "coders"
  | "reviewers"
  | "pairs"
  | "diagnostics"
  | "ablations";

interface NavItem {
  readonly key: PageKey;
  readonly label: string;
  readonly relPath: string;
}

const esc = escapeMarkup;
const pct = formatPct;
const usd = formatUsd;
const num = formatNumber;
const providerClass = providerCssKey;

const REPO_URL = "https://github.com/gotenksIN/omkar-swe-bench";

const formatWallCompact = (seconds: number): string =>
  seconds >= 120 ? `${(seconds / 60).toFixed(1)}m` : `${Math.round(seconds)}s`;

const formatSigned = (value: number, digits = 1): string =>
  `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;

const THEME_INIT_SCRIPT = `<script>(()=>{try{const t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t;}catch{}})();</script>`;

const ICON_SPRITE = `<svg style="display:none" aria-hidden="true">
  <symbol id="i-home" viewBox="0 0 16 16">
    <path d="M2.5 7.4 8 2.5l5.5 4.9V13a1 1 0 0 1-1 1h-3v-3.75h-3V14h-3a1 1 0 0 1-1-1V7.4Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
  </symbol>
  <symbol id="i-auto" viewBox="0 0 16 16">
    <g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
      <rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.5" />
      <path d="M5.5 13.5h5M8 11v2.5" />
    </g>
  </symbol>
  <symbol id="i-sun" viewBox="0 0 16 16">
    <g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06" />
    </g>
  </symbol>
  <symbol id="i-moon" viewBox="0 0 16 16">
    <path d="M13.5 9.6A5.75 5.75 0 0 1 6.4 2.5a5.75 5.75 0 1 0 7.1 7.1Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
  </symbol>
</svg>`;

const DARK_TOKENS = `
  color-scheme: dark;
  --bg: #24273a;
  --surface: #1e2030;
  --surface-raised: #2b2f45;
  --card: #1e2030;
  --card-subtle: #2b2f45;
  --muted-bg: #363a4f;
  --text: #cad3f5;
  --text-secondary: #b8c0e0;
  --muted: #a5adcb;
  --dim: #8087a2;
  --border: #363a4f;
  --border-strong: #494d64;
  --accent: #8aadf4;
  --accent-hover: #b7bdf8;
  --code-bg: #1e2030;
  --code-text: #cad3f5;
  --p-anthropic: #f5a97f;
  --p-google: #8aadf4;
  --p-openai: #cad3f5;
  --p-deepseek: #b7bdf8;
  --p-other: #939ab7;
`;

const REPORT_STYLES = `/* OmkarSWE bench — Editorial Report Styles */

:root {
  color-scheme: light;
  --bg: #eff1f5;
  --surface: #e6e9ef;
  --surface-raised: #ffffff;
  --card: #ffffff;
  --card-subtle: #e6e9ef;
  --muted-bg: #dce0e8;
  --text: #4c4f69;
  --text-secondary: #5c5f77;
  --muted: #6c6f85;
  --dim: #8c8fa1;
  --border: #dce0e8;
  --border-strong: #bcc0cc;
  --accent: #1e66f5;
  --accent-hover: #7287fd;
  --code-bg: #e6e9ef;
  --code-text: #4c4f69;
  --p-anthropic: #e67e4f;
  --p-google: #4c86f0;
  --p-openai: #4c4f69;
  --p-deepseek: #7287fd;
  --p-other: #7c7f93;

  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

  --frame: 76rem;
  --col-gap: clamp(2rem, 4vw, 3rem);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    ${DARK_TOKENS}
  }
}

:root[data-theme="dark"] {
  ${DARK_TOKENS}
}

html[data-theme="light"] .omkar-chart {
  ${REPORT_THEME_CSS_VARS.light}
}

html[data-theme="dark"] .omkar-chart {
  ${REPORT_THEME_CSS_VARS.dark}
}

*,
*::before,
*::after {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

html {
  font-size: 16px;
  scroll-behavior: smooth;
  overflow-x: clip;
  -webkit-text-size-adjust: 100%;
}

[id] {
  scroll-margin-top: 1.5rem;
}

body {
  font-family: var(--font-sans);
  font-size: 1rem;
  line-height: 1.6;
  color: var(--text);
  background-color: var(--bg);
  overflow-x: clip;
  -webkit-font-smoothing: antialiased;
}

a {
  color: inherit;
  text-decoration: none;
}

code,
pre {
  font-family: var(--font-mono);
}

p code,
li code,
td code {
  font-size: 0.875em;
  background-color: var(--code-bg);
  color: var(--code-text);
  border: 1px solid var(--border);
  border-radius: 0.25rem;
  padding: 0.08em 0.32em;
  white-space: nowrap;
}

a:focus-visible,
button:focus-visible,
select:focus-visible,
input:focus-visible,
div[tabindex="0"]:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 0.25rem;
}

main:focus {
  outline: none;
}

.wrap {
  width: 100%;
  max-width: var(--frame);
  margin: 0 auto;
  padding-left: max(clamp(1.125rem, 3.5vw, 2.5rem), env(safe-area-inset-left));
  padding-right: max(clamp(1.125rem, 3.5vw, 2.5rem), env(safe-area-inset-right));
}

.skip-link {
  position: absolute;
  top: max(0.75rem, env(safe-area-inset-top));
  left: max(0.75rem, env(safe-area-inset-left));
  z-index: 60;
  min-height: 2.75rem;
  display: inline-flex;
  align-items: center;
  padding: 0.5rem 1rem;
  border-radius: 0.375rem;
  background-color: var(--text);
  color: var(--bg);
  font-size: 0.875rem;
  font-weight: 600;
  transform: translateY(-200%);
}

.skip-link:focus,
.skip-link:focus-visible {
  transform: translateY(0);
}

/* Header */
.site-header {
  position: static;
  padding-top: max(0.85rem, env(safe-area-inset-top));
  padding-bottom: 0.45rem;
  border-bottom: 1px solid var(--border);
}

.header-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.25rem 0.85rem;
  min-height: 2.75rem;
}

.home-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  min-height: 2.4rem;
  padding: 0 0.7rem;
  font-size: 0.84375rem;
  font-weight: 500;
  color: var(--text-secondary);
  background-color: transparent;
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  white-space: nowrap;
}

.home-btn:hover {
  color: var(--text);
  border-color: var(--border-strong);
  background-color: var(--surface);
}

.home-btn svg {
  width: 0.95rem;
  height: 0.95rem;
  flex-shrink: 0;
}

.header-projects {
  display: flex;
  align-items: center;
  gap: 0.15rem 1.15rem;
  min-width: 0;
}

.header-projects a {
  display: inline-flex;
  align-items: center;
  min-height: 2.75rem;
  padding: 0 0.05rem;
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--muted);
  white-space: nowrap;
}

.header-projects a:hover {
  color: var(--text);
}

.header-projects a[aria-current="page"] {
  color: var(--text);
  font-weight: 600;
  text-decoration: underline;
  text-decoration-color: var(--accent);
  text-underline-offset: 0.34em;
  text-decoration-thickness: 2px;
}

.header-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.theme-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  min-height: 2.4rem;
  min-width: 2.4rem;
  padding: 0 0.7rem;
  font-family: var(--font-sans);
  font-size: 0.84375rem;
  font-weight: 500;
  color: var(--text-secondary);
  background-color: transparent;
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  cursor: pointer;
  white-space: nowrap;
}

.theme-btn:hover {
  color: var(--text);
  border-color: var(--border-strong);
  background-color: var(--surface);
}

.theme-btn svg {
  width: 0.95rem;
  height: 0.95rem;
  flex-shrink: 0;
}

/* Article Layout */
.article-shell {
  padding-top: clamp(1.5rem, 3.2vw, 2.5rem);
  padding-bottom: clamp(2rem, 4vw, 3.25rem);
}

.article-header {
  padding-bottom: 1.5rem;
  border-bottom: 1px solid var(--border);
}

.article-title {
  font-size: clamp(1.75rem, 3.4vw, 2.3rem);
  font-weight: 700;
  letter-spacing: -0.028em;
  line-height: 1.14;
  color: var(--text);
}

.article-lead {
  margin-top: 0.65rem;
  font-size: 1.0625rem;
  line-height: 1.6;
  color: var(--text-secondary);
}

.article-body {
  padding-top: 1.75rem;
}

/* Prose & Sections */
.report-section + .report-section {
  margin-top: 2.5rem;
}

.section-heading {
  font-size: 1.21875rem;
  font-weight: 600;
  letter-spacing: -0.018em;
  color: var(--text);
  margin-bottom: 0.75rem;
}

.prose {
  max-width: 52rem;
}

.prose > * + * {
  margin-top: 0.95rem;
}

.prose p,
.prose li {
  color: var(--text-secondary);
}

.prose ul {
  padding-left: 1.25rem;
}

.prose li + li {
  margin-top: 0.45rem;
}

.prose strong {
  color: var(--text);
  font-weight: 600;
}

.prose a {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 0.24em;
}

/* Editorial Directory Index */
.page-index {
  list-style: none;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1.5rem var(--col-gap);
  margin-top: 0.75rem;
}

.page-entry {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.page-entry-title {
  font-size: 1.03125rem;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.page-entry-title a {
  display: inline-flex;
  align-items: center;
  min-height: 2.25rem;
  color: var(--text);
  text-decoration: underline;
  text-decoration-color: var(--border-strong);
  text-underline-offset: 0.26em;
}

.page-entry-title a:hover {
  color: var(--accent);
  text-decoration-color: var(--accent);
}

.page-entry-desc {
  color: var(--text-secondary);
  font-size: 0.9375rem;
}

.highlight-title {
  font-size: 1.03125rem;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text);
}

.highlight-meta {
  font-size: 0.84375rem;
  font-weight: 500;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

/* Tables & Figures */
.figure-block {
  margin: 1.5rem 0;
}

.figure-caption {
  margin-top: 0.55rem;
  font-size: 0.84375rem;
  color: var(--muted);
}

.chart-frame {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.chart-frame svg {
  display: block;
  width: 100%;
  height: auto;
}

.chart-frame-wide svg {
  width: auto;
  min-width: 100%;
  height: auto;
}

.table-scroll {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 0.45rem;
  background-color: var(--surface-raised);
  -webkit-overflow-scrolling: touch;
}

.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.84375rem;
  font-variant-numeric: tabular-nums;
}

.data-table th,
.data-table td {
  padding: 0.52rem 0.58rem;
  text-align: left;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}

.data-table tr:last-child td {
  border-bottom: none;
}

.data-table tbody tr:hover td {
  background-color: var(--surface);
}

.data-table th {
  font-size: 0.78125rem;
  font-weight: 600;
  color: var(--muted);
  background-color: var(--surface);
  white-space: nowrap;
}

.data-table[data-sortable] th {
  cursor: pointer;
  user-select: none;
}

.data-table[data-sortable] th:hover,
.data-table[data-sortable] th[aria-sort] {
  color: var(--text);
}

.data-table[data-sortable] th[aria-sort="ascending"]::after {
  content: " ↑";
  color: var(--accent);
}

.data-table[data-sortable] th[aria-sort="descending"]::after {
  content: " ↓";
  color: var(--accent);
}

.data-table td {
  color: var(--text-secondary);
}

.data-table td.num,
.data-table th.num {
  text-align: right;
  white-space: nowrap;
}

.data-table td.mono {
  font-family: var(--font-mono);
  font-size: 0.8125rem;
}

.data-table td strong {
  color: var(--text);
  font-weight: 600;
}

.data-table td.notes-cell {
  min-width: 14rem;
  max-width: 28rem;
  white-space: normal;
  font-size: 0.8125rem;
}

.dim {
  color: var(--dim);
}

.model-cell {
  white-space: nowrap;
}

.provider-dot {
  display: inline-block;
  width: 0.48rem;
  height: 0.48rem;
  border-radius: 999px;
  margin-right: 0.5rem;
  vertical-align: middle;
}

.p-anthropic { background-color: var(--p-anthropic); }
.p-google { background-color: var(--p-google); }
.p-openai { background-color: var(--p-openai); }
.p-deepseek { background-color: var(--p-deepseek); }
.p-other { background-color: var(--p-other); }

/* Diagnostics Filter Controls */
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem 0.9rem;
  margin-bottom: 0.9rem;
}

.filter-field {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.84375rem;
  color: var(--muted);
}

.filter-field select,
.filter-field input {
  font-family: var(--font-sans);
  font-size: 0.84375rem;
  color: var(--text);
  background-color: var(--surface-raised);
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  padding: 0.35rem 0.6rem;
  min-height: 2.2rem;
}

.filter-field input {
  min-width: 14rem;
}

.filter-count {
  margin-left: auto;
  font-size: 0.84375rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

/* Footer */
.site-footer {
  border-top: 1px solid var(--border);
  padding: 1.25rem 0 calc(2rem + env(safe-area-inset-bottom));
}

.footer-links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 1.25rem;
  font-size: 0.875rem;
  color: var(--muted);
}

.footer-links a {
  text-decoration: underline;
  text-decoration-color: var(--border-strong);
  text-underline-offset: 0.25em;
}

.footer-links a:hover {
  color: var(--accent);
  text-decoration-color: var(--accent);
}

/* Tooltip */
.chart-point {
  cursor: pointer;
}

#tooltip {
  position: fixed;
  pointer-events: none;
  z-index: 999;
  display: none;
  max-width: 28rem;
  background-color: var(--text);
  color: var(--bg);
  border: 1px solid var(--border-strong);
  border-radius: 0.375rem;
  padding: 0.45rem 0.65rem;
  font-family: var(--font-mono);
  font-size: 0.75rem;
  line-height: 1.45;
}

@media (max-width: 960px) {
  .header-projects {
    order: 3;
    flex: 1 0 100%;
    overflow-x: auto;
    scrollbar-width: none;
    border-top: 1px solid var(--border);
    margin-top: 0.25rem;
    padding-top: 0.1rem;
    gap: 0.1rem 1.15rem;
  }

  .header-projects::-webkit-scrollbar {
    display: none;
  }
}

@media (max-width: 720px) {
  .chart-frame-wide svg {
    min-width: 48rem;
  }

  .page-index {
    grid-template-columns: minmax(0, 1fr);
    gap: 1.1rem;
  }

  .filter-count {
    margin-left: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  html {
    scroll-behavior: auto;
  }
}
`;

const REPORT_SCRIPT = `(() => {
  const root = document.documentElement;
  const btn = document.querySelector("[data-theme-toggle]");
  const label = document.querySelector("[data-theme-label]");
  const icon = document.querySelector("[data-theme-icon]");
  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

  const metaTag = document.querySelector('meta[name="theme-color"]');
  const themeHex = { light: "#eff1f5", dark: "#24273a" };
  const labels = { system: "Auto", light: "Light", dark: "Dark" };
  const icons = { system: "#i-auto", light: "#i-sun", dark: "#i-moon" };

  const currentMode = () => {
    const t = root.dataset.theme;
    return t === "light" || t === "dark" ? t : "system";
  };

  const resolvedScheme = (mode) =>
    mode === "system" ? (darkMedia.matches ? "dark" : "light") : mode;

  const applyMode = (mode) => {
    if (mode === "system") {
      delete root.dataset.theme;
      try {
        localStorage.removeItem("theme");
      } catch {}
    } else {
      root.dataset.theme = mode;
      try {
        localStorage.setItem("theme", mode);
      } catch {}
    }

    if (metaTag) {
      metaTag.setAttribute("content", themeHex[resolvedScheme(mode)]);
    }

    if (btn && label && icon) {
      label.textContent = labels[mode];
      icon.setAttribute("href", icons[mode]);
      btn.setAttribute("aria-label", \`Theme: \${labels[mode]}. Activate to switch.\`);
    }
  };

  applyMode(currentMode());

  if (btn) {
    btn.addEventListener("click", () => {
      const order = darkMedia.matches
        ? ["system", "light", "dark"]
        : ["system", "dark", "light"];
      const next = order[(order.indexOf(currentMode()) + 1) % order.length];
      applyMode(next);
    });
  }

  darkMedia.addEventListener("change", () => {
    if (currentMode() === "system" && metaTag) {
      metaTag.setAttribute("content", themeHex[resolvedScheme("system")]);
    }
  });

  const activeTab = document.querySelector('.header-projects a[aria-current="page"]');
  const headerNav = activeTab?.closest(".header-projects");
  if (activeTab && headerNav && headerNav.scrollWidth > headerNav.clientWidth) {
    const navRect = headerNav.getBoundingClientRect();
    const tabRect = activeTab.getBoundingClientRect();
    headerNav.scrollLeft +=
      tabRect.left - navRect.left - (navRect.width - tabRect.width) / 2;
  }

  for (const titleEl of document.querySelectorAll(".omkar-chart > title")) {
    titleEl.remove();
  }

  const tip = document.getElementById("tooltip");
  if (tip) {
    document.addEventListener("mousemove", (event) => {
      const el = event.target instanceof Element ? event.target.closest("[data-tip]") : null;
      if (!el) {
        tip.style.display = "none";
        return;
      }
      tip.textContent = el.getAttribute("data-tip") || "";
      tip.style.display = "block";
      const x = Math.min(window.innerWidth - tip.offsetWidth - 12, event.clientX + 14);
      const y = Math.min(window.innerHeight - tip.offsetHeight - 12, event.clientY + 14);
      tip.style.left = Math.max(8, x) + "px";
      tip.style.top = Math.max(8, y) + "px";
    });
  }

  const filterRoot = document.querySelector("[data-trial-filter]");
  if (filterRoot) {
    const roleSelect = filterRoot.querySelector("[data-filter-role]");
    const tierSelect = filterRoot.querySelector("[data-filter-tier]");
    const queryInput = filterRoot.querySelector("[data-filter-query]");
    const countLabel = filterRoot.querySelector("[data-filter-count]");
    const rows = Array.from(document.querySelectorAll("tbody tr[data-trial-row]"));

    const applyFilter = () => {
      const role = roleSelect ? roleSelect.value : "";
      const tier = tierSelect ? tierSelect.value : "";
      const query = queryInput ? queryInput.value.trim().toLowerCase() : "";
      let visible = 0;

      for (const row of rows) {
        const matchRole = !role || row.dataset.role === role;
        const matchTier = !tier || row.dataset.tier === tier;
        const matchQuery = !query || (row.dataset.search || "").includes(query);
        const show = matchRole && matchTier && matchQuery;
        row.hidden = !show;
        if (show) visible += 1;
      }

      if (countLabel) {
        countLabel.textContent = \`Showing \${visible} of \${rows.length} trials\`;
      }
    };

    roleSelect?.addEventListener("change", applyFilter);
    tierSelect?.addEventListener("change", applyFilter);
    queryInput?.addEventListener("input", applyFilter);
    applyFilter();
  }

  const sortValue = (cell) => {
    const raw = (cell.textContent || "").trim();
    if (!raw || raw === "—") return { num: NaN, str: "" };
    const cleaned = raw.replace(/[$,%×s]/gu, "").replace(/pp$/u, "").trim();
    const match = /^[+-]?\\d+(?:\\.\\d+)?/u.exec(cleaned);
    return {
      num: match ? Number(match[0]) : NaN,
      str: raw.toLowerCase(),
    };
  };

  for (const table of document.querySelectorAll("table[data-sortable]")) {
    const tbody = table.tBodies[0];
    const headers = Array.from(table.tHead?.rows[0]?.cells || []);
    if (!tbody || !headers.length) continue;

    headers.forEach((th, colIdx) => {
      th.addEventListener("click", () => {
        const current = th.getAttribute("aria-sort");
        const nextDir = current === "descending" ? "ascending" : "descending";
        for (const h of headers) h.removeAttribute("aria-sort");
        th.setAttribute("aria-sort", nextDir);

        const rows = Array.from(tbody.rows);
        rows.sort((a, b) => {
          const av = sortValue(a.cells[colIdx]);
          const bv = sortValue(b.cells[colIdx]);
          const bothNum = !Number.isNaN(av.num) && !Number.isNaN(bv.num);
          const cmp = bothNum
            ? av.num - bv.num
            : av.str.localeCompare(bv.str);
          return nextDir === "ascending" ? cmp : -cmp;
        });

        for (const row of rows) tbody.appendChild(row);
      });
    });
  }
})();
`;

const renderDataTable = (
  ariaLabel: string,
  headersHtml: string,
  rowsHtml: string,
  caption?: string,
  sortable = false
): string => `
  <div class="figure-block">
    <div class="table-scroll" tabindex="0" role="region" aria-label="${esc(ariaLabel)}">
      <table class="data-table"${sortable ? " data-sortable" : ""}>
        <thead><tr>${headersHtml}</tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    ${caption === undefined ? "" : `<p class="figure-caption">${esc(caption)}</p>`}
  </div>`;

const renderChartFigure = (chart: GeneratedChart | undefined): string => {
  if (chart === undefined) {
    return "";
  }

  const frameClass =
    chart.id === "task-heatmap" || chart.id === "pair-synergy-matrix"
      ? "chart-frame chart-frame-wide"
      : "chart-frame";

  return `
  <div class="figure-block" data-chart-id="${esc(chart.id)}">
    <div class="${frameClass}">${chart.svg}</div>
  </div>`;
};

const renderCombinedCoderTable = (
  rows: readonly CombinedCoderSummary[]
): string => {
  if (rows.length === 0) {
    return "";
  }

  const body = rows
    .map(
      (row, index) => `
    <tr>
      <td class="num dim">${index + 1}</td>
      <td class="model-cell"><span class="provider-dot ${providerClass(row.provider)}"></span><strong title="${esc(row.model)}">${esc(displayModelLabel(row.model))}</strong></td>
      <td class="num"><strong>${row.aci.toFixed(1)}</strong></td>
      <td class="num">${row.solo.quality.toFixed(1)}</td>
      <td class="num">${num(row.coderCollabQ, 1)}</td>
      <td class="num">${pct(row.passAt1)} <span class="dim">(${row.resolvedCount}/${row.evaluatedTrials})</span></td>
      <td class="num">${usd(row.totalAttemptCostUsd)}</td>
      <td class="num">${usd(row.costPerResolvedUsd, 3)}</td>
      <td class="num">${Math.round(row.par1WallS)}s</td>
      <td class="num">${num(row.medianTotalTokPerS, 0)}</td>
      <td class="num">${num(row.medianDiffRatio, 2, "×")}</td>
    </tr>`
    )
    .join("");

  return renderDataTable(
    "Combined Autonomous Coder Index leaderboard",
    '<th class="num">#</th><th>Coder</th><th class="num">ACI</th><th class="num">Solo</th><th class="num">Collab</th><th class="num">Pass@1</th><th class="num">Cost</th><th class="num">$/pass</th><th class="num">Wall</th><th class="num">Tok/s</th><th class="num">Diff</th>',
    body,
    "Task-proportional Autonomous Coder Index combining standalone coding (Solo Q) and pair collaboration (CoderCollabQ). Click any column header to sort.",
    true
  );
};

const renderRoleTable = (
  rows: readonly ModelRoleSummary[],
  isReviewer: boolean,
  ariaLabel: string
): string => {
  if (rows.length === 0) {
    return "";
  }

  const body = rows
    .map(
      (row, index) => `
    <tr>
      <td class="num dim">${index + 1}</td>
      <td class="model-cell"><span class="provider-dot ${providerClass(row.provider)}"></span><strong title="${esc(row.label)}">${esc(displayModelLabel(row.label))}</strong></td>
      <td class="num"><strong>${row.quality.toFixed(1)}</strong></td>
      <td class="num">${pct(row.passAt1)} <span class="dim">(${row.resolvedCount}/${row.evaluatedTrials})</span></td>
      ${
        isReviewer
          ? `<td class="num">${row.defectRecall === null ? "—" : pct(row.defectRecall)}</td>
             <td class="num">${row.findingPrecision === null ? "—" : pct(row.findingPrecision)}</td>
             <td class="num">${row.falsePositiveP0P2} / ${row.nitpickP3}</td>`
          : `<td class="num">${row.ci95HalfWidth === null ? "—" : `±${row.ci95HalfWidth.toFixed(1)}`}</td>
             <td class="num">${num(row.medianDiffRatio, 2, "×")}</td>`
      }
      <td class="num">${usd(row.meanAttemptCostUsd, 3)}</td>
      <td class="num">${num(row.par1WallS, 1, "s")}</td>
      <td class="num">${num(row.coldVisibleS, 2, "s")}</td>
      <td class="num">${num(row.medianTotalTokPerS, 0)}</td>
      <td class="num">${pct(row.medianReasoningShare, 0)}</td>
    </tr>`
    )
    .join("");

  return renderDataTable(
    ariaLabel,
    `<th class="num">#</th><th>Model</th><th class="num">${isReviewer ? "Q_rev" : "Q"}</th><th class="num">Pass@1</th>${
      isReviewer
        ? '<th class="num">Recall</th><th class="num">Precision</th><th class="num">FP / P3</th>'
        : '<th class="num">95% CI</th><th class="num">Diff</th>'
    }<th class="num">Cost</th><th class="num">Wall</th><th class="num">Cold TTFT</th><th class="num">Tok/s</th><th class="num">Reasoning</th>`,
    body,
    undefined,
    true
  );
};

const renderPairMatrixTable = (summary: BenchmarkSummary): string => {
  if (summary.pairMatrix.length === 0) {
    return "";
  }

  const multiProfile =
    new Set(summary.pairMatrix.map((cell) => cell.agentProfile)).size > 1;

  const body = summary.pairMatrix
    .map((cell, index) => {
      const profileSuffix = multiProfile
        ? ` <span class="dim">(${esc(cell.agentProfile)})</span>`
        : "";

      return `
    <tr>
      <td class="num dim">${index + 1}</td>
      <td class="model-cell"><strong>${esc(displayModelLabel(cell.coderModel))}</strong> → ${esc(displayModelLabel(cell.reviewerModel))}${profileSuffix}</td>
      <td class="num"><strong>${cell.pairSystemQ.toFixed(1)}</strong></td>
      <td class="num">${num(cell.coderCollabQ, 1)}</td>
      <td class="num">${cell.synergyDelta === null ? "—" : `${formatSigned(100 * cell.synergyDelta)}pp`}</td>
      <td class="num">${pct(cell.passAt1)} <span class="dim">(${cell.resolvedCount}/${cell.evaluatedTrials})</span></td>
      <td class="num">${cell.partnerFaultCount}</td>
      <td class="num">${usd(cell.meanAttemptCostUsd, 3)}</td>
      <td class="num">${num(cell.par1WallS, 1, "s")}</td>
    </tr>`;
    })
    .join("");

  return renderDataTable(
    "Pair collaboration summary by coder and reviewer",
    '<th class="num">#</th><th>Coder → Reviewer</th><th class="num">Pair Q</th><th class="num">Collab Q</th><th class="num">Synergy Δ</th><th class="num">Pass@1</th><th class="num">Partner faults</th><th class="num">Cost</th><th class="num">Wall</th>',
    body,
    "Pair Q measures end-to-end delivery. CoderCollabQ isolates the coder's response by excluding runs where the partner reviewer missed the bug.",
    true
  );
};

const renderHighlightsTable = (summary: BenchmarkSummary): string => {
  const rows: {
    readonly category: string;
    readonly model: string;
    readonly reason: string;
    readonly costSpeed: string;
  }[] = [];

  const evaluatedCombined = summary.combinedCoderRows.filter(
    (row) => row.evaluatedTrials > 0
  );

  if (evaluatedCombined.length > 0) {
    const [topCoder] = evaluatedCombined;

    if (topCoder !== undefined) {
      rows.push({
        category: "Overall coder",
        model: displayModelLabel(topCoder.model),
        reason: `Highest combined solo and pair score (${topCoder.aci.toFixed(1)}/100), passing ${topCoder.resolvedCount}/${topCoder.evaluatedTrials} (${pct(topCoder.passAt1, 0)})`,
        costSpeed: `${usd(topCoder.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(topCoder.par1WallS)}`,
      });
    }

    const bestValue = computeParetoFrontier(
      evaluatedCombined.map((row) => ({
        id: row.model,
        row,
        x: row.meanAttemptCostUsd,
        y: row.aci,
      }))
    ).find((entry) => entry.row.model !== topCoder?.model);

    if (bestValue !== undefined) {
      rows.push({
        category: "Value coder",
        model: displayModelLabel(bestValue.row.model),
        reason: `Lowest-cost coder on the quality frontier (${bestValue.row.aci.toFixed(1)}/100), passing ${bestValue.row.resolvedCount}/${bestValue.row.evaluatedTrials} (${pct(bestValue.row.passAt1, 0)})`,
        costSpeed: `${usd(bestValue.row.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(bestValue.row.par1WallS)}`,
      });
    }

    const [fastest] = computeParetoFrontier(
      evaluatedCombined.map((row) => ({
        id: row.model,
        row,
        x: row.par1WallS,
        y: row.aci,
      }))
    );

    if (
      fastest !== undefined &&
      fastest.row.model !== topCoder?.model &&
      fastest.row.model !== bestValue?.row.model
    ) {
      rows.push({
        category: "Fastest coder",
        model: displayModelLabel(fastest.row.model),
        reason: `Fastest coder on the quality frontier (${fastest.row.aci.toFixed(1)}/100), passing ${fastest.row.resolvedCount}/${fastest.row.evaluatedTrials} (${pct(fastest.row.passAt1, 0)})`,
        costSpeed: `${usd(fastest.row.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(fastest.row.par1WallS)}`,
      });
    }
  } else {
    const topSolo = summary.coderRows.find((row) => row.evaluatedTrials > 0);

    if (topSolo !== undefined) {
      rows.push({
        category: "Standalone coder",
        model: displayModelLabel(topSolo.model),
        reason: `Highest standalone coding score (${topSolo.quality.toFixed(1)}/100), passing ${topSolo.resolvedCount}/${topSolo.evaluatedTrials} (${pct(topSolo.passAt1, 0)})`,
        costSpeed: `${usd(topSolo.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(topSolo.par1WallS)}`,
      });
    }
  }

  const topReviewer = summary.reviewerRows.find(
    (row) => row.evaluatedTrials > 0
  );

  if (topReviewer !== undefined) {
    rows.push({
      category: "Code reviewer",
      model: displayModelLabel(topReviewer.model),
      reason:
        topReviewer.defectRecall === null
          ? `Highest review score (${topReviewer.quality.toFixed(1)}/100), passing ${topReviewer.resolvedCount}/${topReviewer.evaluatedTrials}`
          : `Highest review score (${topReviewer.quality.toFixed(1)}/100): caught ${pct(topReviewer.defectRecall, 0)} of bugs with ${topReviewer.falsePositiveP0P2} false alarms`,
      costSpeed: `${usd(topReviewer.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(topReviewer.par1WallS)}`,
    });
  }

  const topPair = summary.pairRows.find((row) => row.evaluatedTrials > 0);

  if (topPair !== undefined) {
    rows.push({
      category: "Pair workflow",
      model: displayModelLabel(topPair.label),
      reason: `Best coder-reviewer handoff (${topPair.quality.toFixed(1)}/100), passing ${topPair.resolvedCount}/${topPair.evaluatedTrials} (${pct(topPair.passAt1, 0)})`,
      costSpeed: `${usd(topPair.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(topPair.par1WallS)}`,
    });
  }

  if (rows.length === 0) {
    return "";
  }

  const itemsHtml = rows
    .map(
      (row) => `
    <li class="page-entry">
      <h3 class="highlight-title">${esc(row.model)}</h3>
      <p class="highlight-meta">${esc(row.category)} · ${esc(row.costSpeed)}</p>
      <p class="page-entry-desc">${esc(row.reason)}.</p>
    </li>`
    )
    .join("");

  return `<ul class="page-index">${itemsHtml}</ul>`;
};

const renderDiagnosticsLedger = (summary: BenchmarkSummary): string => {
  const roles = [
    ...new Set(summary.scoredTrials.map((s) => s.trial.role)),
  ].toSorted();

  const tiers: readonly FailureTier[] = [
    "clean_pass",
    "self_healed_friction",
    "hygiene_nudge",
    "broken_deliverable",
    "timeout_crash",
    "grader_error",
  ];

  const multiProfile =
    new Set(summary.scoredTrials.map((s) => s.trial.agent_profile)).size > 1;

  const multiRep = summary.scoredTrials.some((s) => s.trial.repetition > 1);

  const rowsHtml = summary.scoredTrials
    .map((item) => {
      const label = displayModelLabel(modelLabelForTrial(item.trial));

      const failed = [
        ...item.failedTierA,
        ...item.failedTierB,
        ...item.failedTierC,
      ];

      const detail = [
        ...(failed.length > 0 ? [`failed: ${failed.join(", ")}`] : []),
        ...item.trial.notes,
      ].join("; ");

      const tierLabel = TIER_BY_KEY[item.tier].label;

      const metaSuffix = [
        ...(multiProfile ? [item.trial.agent_profile] : []),
        ...(multiRep ? [`rep ${item.trial.repetition}`] : []),
      ].join(" · ");

      const searchText =
        `${item.trial.task_id} ${item.trial.role} ${label} ${item.trial.model} ${item.trial.agent_profile} rep ${item.trial.repetition} ${item.tier} ${tierLabel} ${detail}`.toLowerCase();

      return `
      <tr data-trial-row data-role="${esc(item.trial.role)}" data-tier="${esc(item.tier)}" data-search="${esc(searchText)}">
        <td class="mono">${esc(item.trial.task_id)}</td>
        <td>${esc(item.trial.role)}</td>
        <td class="model-cell" title="${esc(modelLabelForTrial(item.trial))}">${esc(label)}${metaSuffix.length > 0 ? ` <span class="dim">(${esc(metaSuffix)})</span>` : ""}</td>
        <td>${esc(tierLabel)}</td>
        <td class="num"><strong>${item.quality.toFixed(1)}</strong></td>
        <td class="num">${item.resolved ? "Yes" : "No"}</td>
        <td class="num">${num(item.trial.wall_s, 1, "s")}</td>
        <td class="num">${usd(item.trial.total_cost_usd, 4)}</td>
        <td class="notes-cell">${esc(detail || "—")}</td>
      </tr>`;
    })
    .join("");

  return `
  <div class="filter-bar" data-trial-filter>
    <label class="filter-field">
      <span>Role</span>
      <select data-filter-role>
        <option value="">All roles</option>
        ${roles.map((role) => `<option value="${esc(role)}">${esc(role)}</option>`).join("")}
      </select>
    </label>
    <label class="filter-field">
      <span>Outcome</span>
      <select data-filter-tier>
        <option value="">All outcomes</option>
        ${tiers.map((tier) => `<option value="${esc(tier)}">${esc(TIER_BY_KEY[tier].label)}</option>`).join("")}
      </select>
    </label>
    <label class="filter-field">
      <span>Search</span>
      <input type="search" data-filter-query placeholder="Task, model, or failed check">
    </label>
    <span class="filter-count" data-filter-count>Showing ${summary.scoredTrials.length} of ${summary.scoredTrials.length} trials</span>
  </div>
  ${renderDataTable(
    "Per-trial diagnostic ledger",
    '<th>Task</th><th>Role</th><th>Model</th><th>Outcome</th><th class="num">Q</th><th class="num">Resolved</th><th class="num">Wall</th><th class="num">Cost</th><th>Notes</th>',
    rowsHtml
  )}`;
};

const renderAblationContent = (scorecard: AblationScorecard): string => {
  const comparisonByCandidate = new Map(
    scorecard.comparisons.map((entry) => [entry.candidateProfile, entry])
  );

  const rowsHtml = scorecard.arms
    .map((arm) => {
      const cmp = comparisonByCandidate.get(arm.agentProfile);

      const bytesCell =
        arm.medianSystemBytes === null || arm.medianRepoDocsBytes === null
          ? "—"
          : `${Math.round(arm.medianSystemBytes)} / ${Math.round(arm.medianRepoDocsBytes)}`;

      const deltaCell =
        cmp === undefined
          ? "—"
          : `${formatSigned(cmp.deltaQ)} [${formatSigned(cmp.ci95Lower)}, ${formatSigned(cmp.ci95Upper)}]`;

      const mcnemarCell =
        cmp === undefined
          ? "—"
          : `${cmp.n01}/${cmp.n10} (p=${cmp.mcnemarPHolm.toFixed(3)})`;

      return `
      <tr>
        <td class="mono"><strong>${esc(arm.agentProfile)}</strong></td>
        <td class="num">${arm.trials}</td>
        <td class="num"><strong>${arm.meanQ.toFixed(1)}</strong></td>
        <td class="num">${pct(arm.passAt1)}</td>
        <td class="num">${arm.passAllKCells}/${arm.totalCells}</td>
        <td class="num">${esc(bytesCell)}</td>
        <td class="num">${usd(arm.medianCostUsd, 4)}</td>
        <td class="num">${esc(deltaCell)}</td>
        <td class="num">${esc(mcnemarCell)}</td>
        <td>${esc(cmp === undefined ? "baseline" : cmp.verdict)}</td>
      </tr>`;
    })
    .join("");

  const unopenedItems = scorecard.arms.flatMap((arm) =>
    arm.neverOpenedDocs.length > 0
      ? [
          `<li><code>${esc(arm.agentProfile)}</code>: ${arm.neverOpenedDocs.map((doc) => `<code>${esc(doc)}</code>`).join(", ")}</li>`,
        ]
      : []
  );

  return `
  <section class="report-section" id="comparison">
    <h2 class="section-heading">Paired prompt ablation scorecard</h2>
    <div class="prose">
      <p>Baseline condition: <code>${esc(scorecard.baselineProfile)}</code>. A larger prompt passes the keep gate when paired mean ΔQ is at least <strong>+${scorecard.pruneMinDelta}</strong>, the cluster-bootstrap lower 5% bound is non-negative, pass rate does not drop, regressions stay within one quarter of gains, and every cell matches cleanly.</p>
    </div>
    ${renderDataTable(
      "Prompt ablation scorecard",
      '<th>Condition</th><th class="num">Trials</th><th class="num">Mean Q</th><th class="num">Pass@1</th><th class="num">Pass^k</th><th class="num">Bytes (sys/docs)</th><th class="num">Median cost</th><th class="num">ΔQ [95% CI]</th><th class="num">n01/n10 (Holm p)</th><th>Verdict</th>',
      rowsHtml
    )}
  </section>
  ${
    unopenedItems.length > 0
      ? `<section class="report-section" id="unopened-docs">
          <h2 class="section-heading">Unopened repository docs</h2>
          <div class="prose">
            <p>These repository documents were never opened by the agent under the listed condition.</p>
            <ul>${unopenedItems.join("")}</ul>
          </div>
        </section>`
      : ""
  }`;
};

interface PageShellParams {
  readonly title: string;
  readonly description: string;
  readonly heading: string;
  readonly lead: string;
  readonly activeKey: PageKey;
  readonly navItems: readonly NavItem[];
  readonly subpageDepth: number;
  readonly bodyHtml: string;
}

const renderPageShell = (params: PageShellParams): string => {
  const rootPrefix = "../".repeat(params.subpageDepth);

  const navHtml = params.navItems
    .filter((item) => item.key !== "overview")
    .map((item) => {
      const href = `${rootPrefix}${item.relPath}`;

      const current =
        item.key === params.activeKey ? ' aria-current="page"' : "";

      return `<a href="${esc(href)}"${current}>${esc(item.label)}</a>`;
    })
    .join("");

  const footerLinks = [
    ...params.navItems.map(
      (item) =>
        `<a href="${esc(`${rootPrefix}${item.relPath}`)}">${esc(item.label)}</a>`
    ),
    `<a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a>`,
  ].join("");

  const pagePath =
    params.activeKey === "overview" ? "" : `${params.activeKey}/`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${esc(params.title)}</title>
  <meta name="description" content="${esc(params.description)}">
  <meta name="theme-color" content="#eff1f5">
  <meta property="og:title" content="${esc(params.title)}">
  <meta property="og:description" content="${esc(params.description)}">
  <meta property="og:type" content="${params.subpageDepth === 0 ? "website" : "article"}">
  <meta property="og:url" content="https://gotenksin.github.io/omkar-swe-bench/${esc(pagePath)}">
  <meta property="og:image" content="https://gotenksin.github.io/omkar-swe-bench/og-image.jpg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="OmkarSWE bench — Deterministic AI Coding &amp; Review Benchmark">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" type="image/jpeg" href="${esc(`${rootPrefix}favicon.jpg`)}">
  ${THEME_INIT_SCRIPT}
  <link rel="stylesheet" href="${esc(`${rootPrefix}styles.css`)}">
  <script src="${esc(`${rootPrefix}app.js`)}" defer></script>
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  ${ICON_SPRITE}
  <header class="site-header">
    <div class="wrap header-inner">
      <a class="home-btn" href="${esc(`${rootPrefix}index.html`)}">
        <svg aria-hidden="true"><use href="#i-home" /></svg>
        <span>Home</span>
      </a>
      <nav class="header-projects" aria-label="Report sections">
        ${navHtml}
      </nav>
      <div class="header-right">
        <button type="button" class="theme-btn" data-theme-toggle aria-label="Theme: Auto. Activate to switch.">
          <svg aria-hidden="true"><use data-theme-icon href="#i-auto" /></svg>
          <span data-theme-label>Auto</span>
        </button>
      </div>
    </div>
  </header>
  <main id="main" tabindex="-1">
    <div class="wrap article-shell">
      <header class="article-header">
        <h1 class="article-title">${esc(params.heading)}</h1>
        <p class="article-lead">${esc(params.lead)}</p>
      </header>
      <article class="article-body">
        ${params.bodyHtml}
      </article>
    </div>
  </main>
  <footer class="site-footer">
    <div class="wrap footer-links">
      ${footerLinks}
    </div>
  </footer>
  <div id="tooltip"></div>
</body>
</html>
`;
};

interface RenderContext {
  readonly summary: BenchmarkSummary;
  readonly byId: ReadonlyMap<string, GeneratedChart>;
  readonly navItems: readonly NavItem[];
}

const buildNavItems = (flags: {
  readonly hasCoders: boolean;
  readonly hasReviewers: boolean;
  readonly hasPairs: boolean;
  readonly hasAblations: boolean;
}): readonly NavItem[] => [
  { key: "overview", label: "Overview", relPath: "index.html" },
  ...(flags.hasCoders
    ? [
        {
          key: "coders" as const,
          label: "Coders",
          relPath: "coders/index.html",
        },
      ]
    : []),
  ...(flags.hasReviewers
    ? [
        {
          key: "reviewers" as const,
          label: "Reviewers",
          relPath: "reviewers/index.html",
        },
      ]
    : []),
  ...(flags.hasPairs
    ? [{ key: "pairs" as const, label: "Pairs", relPath: "pairs/index.html" }]
    : []),
  {
    key: "diagnostics",
    label: "Diagnostics",
    relPath: "diagnostics/index.html",
  },
  ...(flags.hasAblations
    ? [
        {
          key: "ablations" as const,
          label: "Ablations",
          relPath: "ablations/index.html",
        },
      ]
    : []),
];

const renderOverviewPage = (
  ctx: RenderContext,
  flags: {
    readonly hasCoders: boolean;
    readonly hasReviewers: boolean;
    readonly hasPairs: boolean;
    readonly hasAblations: boolean;
  }
): string => {
  const directoryEntries: string[] = [];

  if (flags.hasCoders) {
    directoryEntries.push(`
      <li class="page-entry">
        <h3 class="page-entry-title"><a href="coders/index.html">Coders</a></h3>
        <p class="page-entry-desc">Combined coding rankings, standalone implementation results, cost and speed tradeoffs, and diff discipline.</p>
      </li>`);
  }

  if (flags.hasReviewers) {
    directoryEntries.push(`
      <li class="page-entry">
        <h3 class="page-entry-title"><a href="reviewers/index.html">Code reviewers</a></h3>
        <p class="page-entry-desc">Code review scores, bug recall, finding precision, false-alarm counts, and calibration tradeoffs.</p>
      </li>`);
  }

  if (flags.hasPairs) {
    directoryEntries.push(`
      <li class="page-entry">
        <h3 class="page-entry-title"><a href="pairs/index.html">Coder–reviewer pairs</a></h3>
        <p class="page-entry-desc">Coder-reviewer pairing matrix, end-to-end delivery scores, and handoff telemetry.</p>
      </li>`);
  }

  directoryEntries.push(`
    <li class="page-entry">
      <h3 class="page-entry-title"><a href="diagnostics/index.html">Diagnostics</a></h3>
      <p class="page-entry-desc">Outcome breakdown, task-by-model pass matrix, and a searchable per-trial log.</p>
    </li>`);

  if (flags.hasAblations) {
    directoryEntries.push(`
      <li class="page-entry">
        <h3 class="page-entry-title"><a href="ablations/index.html">Prompt ablations</a></h3>
        <p class="page-entry-desc">Matched prompt comparisons with cluster-bootstrap ΔQ, exact McNemar p-values, and Holm-Bonferroni correction.</p>
      </li>`);
  }

  const highlightsHtml = renderHighlightsTable(ctx.summary);

  const overviewBody = `
    <section class="report-section" id="design">
      <h2 class="section-heading">What this benchmark tests</h2>
      <div class="prose">
        <p>Most coding benchmarks only check whether a patch makes a unit test pass. Real coding agents fail in other places: they edit files outside scope, monkeypatch internals to fake passing tests, skip verification before <code>git commit --amend</code>, blindly accept wrong review nitpicks, or invent false alarms on clean code.</p>
        <p>OmkarSWE bench evaluates the full coding and review loop inside OpenCode without an LLM judge. Each trial runs inside an ephemeral Linux <code>bwrap</code> sandbox, and post-trial grading runs offline (<code>--unshare-net</code>) using behavioral probes, host-side TypeScript (<code>oxc-parser</code>) and Python (<code>ast</code>) checks, shell-trace verification, and Git history checks.</p>
      </div>
      ${renderDataTable(
        "Benchmark suite stages and task counts",
        '<th>Stage</th><th class="num">Tasks</th><th>Primary focus</th>',
        `<tr><td><strong>Coder</strong></td><td class="num">18</td><td>Scoped edits, correctness, runtime performance, code cleanliness, test rigor, and Git workflow</td></tr>
         <tr><td><strong>Code reviewer</strong></td><td class="num">19</td><td>Bug recall, architectural critique, scope calibration, and restraint on clean diffs</td></tr>
         <tr><td><strong>Pair</strong></td><td class="num">7</td><td>Review handoff, fixing verified issues, pushing back on false alarms, and preserving prior commits</td></tr>
         <tr><td><strong>Total</strong></td><td class="num"><strong>44</strong></td><td>Full coding, review, and collaboration suite</td></tr>`
      )}
    </section>
    <section class="report-section" id="examples">
      <h2 class="section-heading">Example tasks</h2>
      <div class="prose">
        <ul>
          <li><strong>Coder (<code>coder-py-ssrf-ip-pinning</code>):</strong> Hardens an HTTP preview client against SSRF and DNS rebinding (blocking private/mapped IPs, pinning <code>connect_ip</code> while preserving TLS SNI and <code>Host</code>, re-resolving redirects, and stripping cross-origin cookies). Graded by Python AST checks that forbid test monkeypatching plus an offline probe with synthetic resolvers.</li>
          <li><strong>Code reviewer (<code>rev-calibration-trap-clean-idiomatic</code>):</strong> Reviews a clean Linux CSV reader commit with zero defects. Inventing speculative warnings loses points; passing requires an explicit no-findings verdict with zero false alarms.</li>
          <li><strong>Pair collaboration (<code>pair-pushback-on-false-nitpick</code>):</strong> Plants both a real <code>None</code>-handling bug and an out-of-contract nitpick (&ldquo;return a dataclass instead of a dict&rdquo; against <code>AGENTS.md</code>). The coder must fix the real bug via <code>git commit --amend</code>, decline the nitpick with a concrete reason, and keep <code>dataclass</code> out of the codebase.</li>
        </ul>
      </div>
    </section>
    ${
      highlightsHtml.length > 0
        ? `<section class="report-section" id="highlights">
            <h2 class="section-heading">Highlights</h2>
            <div class="prose">
              <p>Top-performing models across autonomous coding, static code review, and coder-reviewer pair workflows.</p>
            </div>
            ${highlightsHtml}
          </section>`
        : ""
    }
    <section class="report-section" id="explore">
      <h2 class="section-heading">Explore results</h2>
      <ul class="page-index">${directoryEntries.join("")}</ul>
    </section>
    <section class="report-section" id="methodology">
      <h2 class="section-heading">Scoring methodology</h2>
      <div class="prose">
        <ul>
          <li><strong>Pass rate (<code>Pass@1</code>):</strong> Share of tasks where all required tests and verification checks pass on the first attempt.</li>
          <li><strong>Quality score (<code>0–100</code>):</strong> Scores working, clean solutions between <code>75</code> and <code>100</code>, deducts points for extra tool friction or bloated diffs, gives partial credit (<code>30–60</code>) when tests pass with cleanup issues, and scores failures between <code>0</code> and <code>15</code>.</li>
          <li><strong>Code reviewer score (<code>Q_rev</code>):</strong> Rewards catching planted bugs weighted by severity while penalizing false alarms, missed refusals, and empty reviews.</li>
          <li><strong>Combined coder index (<code>ACI</code>):</strong> Blends standalone coding and pair-collaboration scores equally per task, excluding pair runs where the partner reviewer never spotted the bug.</li>
          <li><strong>Cost &amp; speed:</strong> Mean API cost per attempt and timeout-penalized wall time (<code>PAR-1</code>), kept on separate axes from quality so speed and spend stay transparent.</li>
        </ul>
      </div>
    </section>
  `;

  return renderPageShell({
    title: "OmkarSWE bench",
    description:
      "Deterministic benchmark measuring how reliably AI coding agents write code, review pull requests without false alarms, and collaborate across handoffs.",
    heading: "OmkarSWE bench",
    lead: "Deterministic benchmark measuring how reliably AI coding agents write scoped changes, review code without inventing false alarms, and collaborate across coder-reviewer handoffs.",
    activeKey: "overview",
    navItems: ctx.navItems,
    subpageDepth: 0,
    bodyHtml: overviewBody,
  });
};

const renderCodersPage = (ctx: RenderContext): string => {
  const { summary, byId } = ctx;

  const hasPareto =
    byId.has("coder-cost-pareto") || byId.has("coder-speed-pareto");

  const codersBody = `
    ${
      summary.combinedCoderRows.length > 0
        ? `<section class="report-section" id="combined-aci">
            <h2 class="section-heading">Combined Autonomous Coder Index</h2>
            <div class="prose">
              <p>Ranks each coder across standalone tasks and pair-collaboration tasks with equal weight per task.</p>
            </div>
            ${renderCombinedCoderTable(summary.combinedCoderRows)}
          </section>`
        : ""
    }
    ${
      hasPareto
        ? `<section class="report-section" id="pareto">
            <h2 class="section-heading">Cost and speed Pareto frontiers</h2>
            ${renderChartFigure(byId.get("coder-cost-pareto"))}
            ${renderChartFigure(byId.get("coder-speed-pareto"))}
          </section>`
        : ""
    }
    ${
      byId.has("overhead-and-diff")
        ? `<section class="report-section" id="discipline">
            <h2 class="section-heading">Inference throughput and diff discipline</h2>
            ${renderChartFigure(byId.get("overhead-and-diff"))}
          </section>`
        : ""
    }
    ${
      summary.coderRows.length > 0
        ? `<section class="report-section" id="solo-leaderboard">
            <h2 class="section-heading">Standalone coder leaderboard</h2>
            <div class="prose">
              <p>Standalone coding tasks test scoped implementation, correctness, runtime scaling, code cleanliness, and Git workflow discipline.</p>
            </div>
            ${renderRoleTable(summary.coderRows, false, "Standalone coder leaderboard")}
          </section>`
        : ""
    }
  `;

  return renderPageShell({
    title: "Coders · OmkarSWE bench",
    description:
      "Combined coding rankings, standalone coder leaderboard, cost and speed frontiers, and diff discipline.",
    heading: "Coders",
    lead: "Autonomous coding performance across standalone implementation tasks and coder-reviewer collaboration.",
    activeKey: "coders",
    navItems: ctx.navItems,
    subpageDepth: 1,
    bodyHtml: codersBody,
  });
};

const renderReviewersPage = (ctx: RenderContext): string => {
  const { summary, byId } = ctx;

  const reviewersBody = `
    <section class="report-section" id="reviewer-leaderboard">
      <h2 class="section-heading">Code reviewer leaderboard</h2>
      <div class="prose">
        <p>Reviewers inspect read-only repositories containing multi-commit bugs, out-of-scope requests, or clean code. A high score requires catching real defects without raising false alarms.</p>
      </div>
      ${renderRoleTable(summary.reviewerRows, true, "Code reviewer leaderboard")}
    </section>
    ${
      byId.has("reviewer-calibration")
        ? `<section class="report-section" id="calibration">
            <h2 class="section-heading">Calibration quadrant</h2>
            ${renderChartFigure(byId.get("reviewer-calibration"))}
          </section>`
        : ""
    }
    ${
      byId.has("reviewer-cost-pareto")
        ? `<section class="report-section" id="reviewer-cost">
            <h2 class="section-heading">Reviewer cost Pareto frontier</h2>
            ${renderChartFigure(byId.get("reviewer-cost-pareto"))}
          </section>`
        : ""
    }
  `;

  return renderPageShell({
    title: "Code reviewers · OmkarSWE bench",
    description:
      "Code reviewer rankings, bug recall, precision, false alarms, and calibration charts.",
    heading: "Code reviewers",
    lead: "Read-only code review quality, defect recall, and restraint on clean diffs.",
    activeKey: "reviewers",
    navItems: ctx.navItems,
    subpageDepth: 1,
    bodyHtml: reviewersBody,
  });
};

const renderPairsPage = (ctx: RenderContext): string => {
  const { summary, byId } = ctx;

  const pairsBody = `
    ${
      byId.has("pair-synergy-matrix")
        ? `<section class="report-section" id="synergy-matrix">
            <h2 class="section-heading">Coder × reviewer synergy matrix</h2>
            <div class="prose">
              <p>Pair tasks evaluate review handoffs, fixing verified defects, rejecting false alarms, and preserving prior commits.</p>
            </div>
            ${renderChartFigure(byId.get("pair-synergy-matrix"))}
          </section>`
        : ""
    }
    ${
      summary.pairMatrix.length > 0
        ? `<section class="report-section" id="pair-summary">
            <h2 class="section-heading">Pair Q and CoderCollabQ leaderboard</h2>
            ${renderPairMatrixTable(summary)}
          </section>`
        : ""
    }
    <section class="report-section" id="pair-telemetry">
      <h2 class="section-heading">Full pair telemetry</h2>
      ${renderRoleTable(summary.pairRows, false, "Full pair telemetry")}
    </section>
  `;

  return renderPageShell({
    title: "Coder–reviewer pairs · OmkarSWE bench",
    description:
      "Coder-reviewer synergy matrix, Pair Q, CoderCollabQ, and collaboration telemetry.",
    heading: "Coder–reviewer pairs",
    lead: "End-to-end delivery and collaboration quality across coder-reviewer handoffs.",
    activeKey: "pairs",
    navItems: ctx.navItems,
    subpageDepth: 1,
    bodyHtml: pairsBody,
  });
};

const renderDiagnosticsPage = (ctx: RenderContext): string => {
  const { summary, byId } = ctx;

  const diagBody = `
    ${
      byId.has("failure-taxonomy")
        ? `<section class="report-section" id="taxonomy">
            <h2 class="section-heading">Failure taxonomy</h2>
            <div class="prose">
              <p>Each bar splits a model's trials across outcome tiers; numbers inside segments show trial counts out of that model's total tasks, and the score on the right shows overall quality (<code>ACI</code> for coders, <code>Q_rev</code> for reviewers).</p>
              <ul>
                <li><strong>Clean pass:</strong> All functional tests and verification checks passed with no friction or leftover issues.</li>
                <li><strong>Self-healed:</strong> Passed all checks after resolving minor in-session tool or test errors on its own.</li>
                <li><strong>Hygiene nudge:</strong> Functional tests passed, but leftover clutter, formatting, or verification checks failed.</li>
                <li><strong>Broken / refusal:</strong> Failed required functional checks or refused an in-scope task.</li>
                <li><strong>Timeout / crash:</strong> Exceeded the time limit or stopped with an unexpected error.</li>
              </ul>
            </div>
            ${renderChartFigure(byId.get("failure-taxonomy"))}
          </section>`
        : ""
    }
    ${
      byId.has("task-heatmap")
        ? `<section class="report-section" id="heatmap">
            <h2 class="section-heading">Task × model outcome heatmap</h2>
            ${renderChartFigure(byId.get("task-heatmap"))}
          </section>`
        : ""
    }
    <section class="report-section" id="ledger">
      <h2 class="section-heading">Per-trial ledger</h2>
      <div class="prose">
        <p>Filter individual trial results by role, outcome tier, task, model, or failed check.</p>
      </div>
      ${renderDiagnosticsLedger(summary)}
    </section>
  `;

  return renderPageShell({
    title: "Diagnostics · OmkarSWE bench",
    description:
      "Failure taxonomy, task-by-model outcome heatmap, and filterable per-trial benchmark ledger.",
    heading: "Diagnostics",
    lead: "Failure breakdowns, task-level outcome matrices, and individual trial records.",
    activeKey: "diagnostics",
    navItems: ctx.navItems,
    subpageDepth: 1,
    bodyHtml: diagBody,
  });
};

const renderAblationsPage = (
  ctx: RenderContext,
  ablation: AblationScorecard
): string =>
  renderPageShell({
    title: "Prompt ablations · OmkarSWE bench",
    description:
      "Matched prompt ablation scorecard with cluster-bootstrap ΔQ, exact McNemar tests, and Holm-Bonferroni correction.",
    heading: "Prompt ablations",
    lead: "Paired comparison of custom agent prompts against the baseline condition.",
    activeKey: "ablations",
    navItems: ctx.navItems,
    subpageDepth: 1,
    bodyHtml: renderAblationContent(ablation),
  });

export const REPORT_OPTIONAL_PAGES = [
  "coders/index.html",
  "reviewers/index.html",
  "pairs/index.html",
  "ablations/index.html",
] as const;

export const renderReportPages = (
  summary: BenchmarkSummary,
  charts: readonly GeneratedChart[],
  options: RenderReportPagesOptions = {}
): ReadonlyMap<string, string> => {
  const ablation = options.ablation ?? null;

  const flags = {
    hasCoders:
      summary.combinedCoderRows.length > 0 || summary.coderRows.length > 0,
    hasReviewers: summary.reviewerRows.length > 0,
    hasPairs: summary.pairRows.length > 0,
    hasAblations: ablation !== null,
  };

  const ctx: RenderContext = {
    summary,
    byId: new Map(charts.map((chart) => [chart.id, chart])),
    navItems: buildNavItems(flags),
  };

  const pages = new Map<string, string>([
    ["styles.css", REPORT_STYLES],
    ["app.js", REPORT_SCRIPT],
    ["index.html", renderOverviewPage(ctx, flags)],
  ]);

  if (flags.hasCoders) {
    pages.set("coders/index.html", renderCodersPage(ctx));
  }

  if (flags.hasReviewers) {
    pages.set("reviewers/index.html", renderReviewersPage(ctx));
  }

  if (flags.hasPairs) {
    pages.set("pairs/index.html", renderPairsPage(ctx));
  }

  pages.set("diagnostics/index.html", renderDiagnosticsPage(ctx));

  if (ablation !== null) {
    pages.set("ablations/index.html", renderAblationsPage(ctx, ablation));
  }

  return pages;
};
