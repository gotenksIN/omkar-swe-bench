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

interface TocItem {
  readonly id: string;
  readonly label: string;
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
  --bg: #0e1013;
  --surface: #15181d;
  --surface-raised: #191d23;
  --card: #15181d;
  --card-subtle: #191d23;
  --muted-bg: #1e232c;
  --text: #eceef1;
  --text-secondary: #c2c8d0;
  --muted: #8e97a4;
  --dim: #727b88;
  --border: #242932;
  --border-strong: #363d49;
  --accent: #73abff;
  --accent-hover: #9ec5ff;
  --code-bg: #14171c;
  --code-text: #e4e7ec;
  --p-anthropic: #e88b6d;
  --p-google: #60a5fa;
  --p-openai: #eceef1;
  --p-deepseek: #738bff;
  --p-other: #8e97a4;
`;

const REPORT_STYLES = `/* OmkarSWE bench — Editorial Report Styles */

:root {
  color-scheme: light;
  --bg: #fcfcfd;
  --surface: #f4f5f7;
  --surface-raised: #ffffff;
  --card: #ffffff;
  --card-subtle: #f4f5f7;
  --muted-bg: #eef0f4;
  --text: #111316;
  --text-secondary: #374151;
  --muted: #5f6b7a;
  --dim: #717d8c;
  --border: #e4e7ec;
  --border-strong: #cbd2d9;
  --accent: #1d4ed8;
  --accent-hover: #1e3a8a;
  --code-bg: #f3f4f6;
  --code-text: #18181b;
  --p-anthropic: #d97757;
  --p-google: #4285f4;
  --p-openai: #18181b;
  --p-deepseek: #4d6bfe;
  --p-other: #52525b;

  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

  --frame: 74rem;
  --measure: 64ch;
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
td code,
.article-meta code {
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

.site-brand {
  display: inline-flex;
  align-items: center;
  min-height: 2.75rem;
  font-size: 0.9375rem;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--text);
  white-space: nowrap;
}

.site-brand:hover {
  color: var(--accent);
}

.nav-sep {
  color: var(--border-strong);
  font-size: 0.875rem;
  user-select: none;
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

/* Article Layout & Sticky Rail */
.article-shell {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 11.5rem;
  gap: 2rem 3rem;
  padding-top: clamp(1.5rem, 3.2vw, 2.5rem);
  padding-bottom: clamp(2rem, 4vw, 3.25rem);
  align-items: start;
}

.article-content {
  min-width: 0;
  order: 1;
}

.article-rail {
  order: 2;
  position: sticky;
  top: 2rem;
  padding-top: 0.4rem;
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  text-align: right;
}

.rail-group-title {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--muted);
  margin-bottom: 0.35rem;
}

.rail-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.rail-list a {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0.28rem 0;
  font-size: 0.875rem;
  line-height: 1.35;
  color: var(--text-secondary);
}

.rail-list a:hover,
.rail-list a[aria-current="true"] {
  color: var(--accent);
}

.rail-list a[aria-current="true"] {
  font-weight: 600;
}

.rail-repos {
  padding-top: 0.8rem;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0.1rem;
}

.rail-repos a {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0.28rem 0;
  font-size: 0.875rem;
  line-height: 1.35;
  font-weight: 500;
  color: var(--muted);
}

.rail-repos a:hover {
  color: var(--accent);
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
  max-width: var(--measure);
}

.article-meta {
  margin-top: 0.85rem;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.35rem 1.25rem;
  font-size: 0.875rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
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

.prose > * + * {
  margin-top: 0.95rem;
}

.prose p,
.prose li {
  color: var(--text-secondary);
  max-width: var(--measure);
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

.notice-line {
  padding: 0.75rem 0 0.75rem 0.95rem;
  border-left: 2px solid var(--accent);
  margin-bottom: 1.75rem;
  font-size: 0.9375rem;
  color: var(--text-secondary);
  max-width: var(--measure);
}

.notice-line strong {
  color: var(--text);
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
  max-width: 50ch;
}

/* Tables & Figures */
.figure-block {
  margin: 1.5rem 0;
}

.figure-caption {
  margin-top: 0.55rem;
  font-size: 0.84375rem;
  color: var(--muted);
  max-width: var(--measure);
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
  font-size: 0.875rem;
  font-variant-numeric: tabular-nums;
}

.data-table th,
.data-table td {
  padding: 0.6rem 0.8rem;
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
  .nav-sep {
    display: none;
  }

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

@media (max-width: 1023px) {
  .article-shell {
    grid-template-columns: minmax(0, 1fr);
    gap: 1.5rem;
  }

  .article-rail {
    display: none;
  }
}

@media (max-width: 720px) {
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
  const themeHex = { light: "#fcfcfd", dark: "#0e1013" };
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

  const tocLinks = Array.from(document.querySelectorAll(".rail-toc a[href^='#']"));
  if (tocLinks.length) {
    const targets = tocLinks
      .map((link) => {
        const href = link.getAttribute("href");
        const el = href ? document.getElementById(href.slice(1)) : null;
        return el ? { link, el } : null;
      })
      .filter(Boolean);

    if (targets.length) {
      const setActive = (activeLink) => {
        for (const { link } of targets) {
          if (link === activeLink) {
            link.setAttribute("aria-current", "true");
          } else {
            link.removeAttribute("aria-current");
          }
        }
      };

      const updateActive = () => {
        const atBottom =
          window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
        if (atBottom) {
          setActive(targets[targets.length - 1].link);
          return;
        }
        const cutoff = Math.min(200, Math.round(window.innerHeight * 0.28));
        let active = targets[0];
        for (const t of targets) {
          if (t.el.getBoundingClientRect().top <= cutoff) {
            active = t;
          }
        }
        setActive(active.link);
      };

      updateActive();
      window.addEventListener("scroll", updateActive, { passive: true });
      window.addEventListener("resize", updateActive, { passive: true });
    }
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
})();
`;

const renderDataTable = (
  ariaLabel: string,
  headersHtml: string,
  rowsHtml: string,
  caption?: string
): string => `
  <div class="figure-block">
    <div class="table-scroll" tabindex="0" role="region" aria-label="${esc(ariaLabel)}">
      <table class="data-table">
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

  return `
  <div class="figure-block" data-chart-id="${esc(chart.id)}">
    <div class="chart-frame">${chart.svg}</div>
    <p class="figure-caption">${esc(chart.subtitle)}</p>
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
    '<th class="num">#</th><th>Coder model</th><th class="num">ACI</th><th class="num">Solo Q</th><th class="num">Collab Q</th><th class="num">Pass@1</th><th class="num">Attempt cost</th><th class="num">$/resolved</th><th class="num">PAR-1 wall</th><th class="num">Active tok/s</th><th class="num">Diff ratio</th>',
    body,
    "Task-proportional Autonomous Coder Index combining standalone coding (Solo Q) and pair collaboration (CoderCollabQ)."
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
          : `<td class="num">${num(row.ci95HalfWidth, 1, " ±")}</td>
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
        ? '<th class="num">Micro-recall</th><th class="num">Precision</th><th class="num">FP / P3</th>'
        : '<th class="num">95% CI</th><th class="num">Diff ratio</th>'
    }<th class="num">Cost / task</th><th class="num">PAR-1 wall</th><th class="num">Cold TTFT</th><th class="num">Active tok/s</th><th class="num">Reasoning %</th>`,
    body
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
    '<th class="num">#</th><th>Coder → Reviewer</th><th class="num">Pair Q</th><th class="num">CoderCollabQ</th><th class="num">Synergy Δ</th><th class="num">Pass@1</th><th class="num">Partner faults</th><th class="num">Cost / task</th><th class="num">PAR-1 wall</th>',
    body,
    "Pair System Q measures end-to-end delivery. CoderCollabQ excludes unstimulated partner-fault cells where the reviewer missed a required defect."
  );
};

const renderHighlightsTable = (summary: BenchmarkSummary): string => {
  const rows: {
    readonly category: string;
    readonly model: string;
    readonly score: string;
    readonly outcome: string;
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
        score: `ACI ${topCoder.aci.toFixed(1)}`,
        outcome: `${topCoder.resolvedCount}/${topCoder.evaluatedTrials} (${pct(topCoder.passAt1, 0)})`,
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
        score: `ACI ${bestValue.row.aci.toFixed(1)}`,
        outcome: `${bestValue.row.resolvedCount}/${bestValue.row.evaluatedTrials} (${pct(bestValue.row.passAt1, 0)})`,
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
        category: "Fastest Pareto coder",
        model: displayModelLabel(fastest.row.model),
        score: `ACI ${fastest.row.aci.toFixed(1)}`,
        outcome: `${fastest.row.resolvedCount}/${fastest.row.evaluatedTrials} (${pct(fastest.row.passAt1, 0)})`,
        costSpeed: `${usd(fastest.row.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(fastest.row.par1WallS)}`,
      });
    }
  } else {
    const topSolo = summary.coderRows.find((row) => row.evaluatedTrials > 0);

    if (topSolo !== undefined) {
      rows.push({
        category: "Standalone coder",
        model: displayModelLabel(topSolo.model),
        score: `Q ${topSolo.quality.toFixed(1)}`,
        outcome: `${topSolo.resolvedCount}/${topSolo.evaluatedTrials} (${pct(topSolo.passAt1, 0)})`,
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
      score: `Q_rev ${topReviewer.quality.toFixed(1)}`,
      outcome:
        topReviewer.defectRecall === null
          ? `${topReviewer.resolvedCount}/${topReviewer.evaluatedTrials} pass`
          : `${pct(topReviewer.defectRecall, 0)} recall · ${topReviewer.falsePositiveP0P2} FP`,
      costSpeed: `${usd(topReviewer.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(topReviewer.par1WallS)}`,
    });
  }

  const topPair = summary.pairRows.find((row) => row.evaluatedTrials > 0);

  if (topPair !== undefined) {
    rows.push({
      category: "Pair workflow",
      model: displayModelLabel(topPair.label),
      score: `Pair Q ${topPair.quality.toFixed(1)}`,
      outcome: `${topPair.resolvedCount}/${topPair.evaluatedTrials} (${pct(topPair.passAt1, 0)})`,
      costSpeed: `${usd(topPair.meanAttemptCostUsd, 3)}/task · ${formatWallCompact(topPair.par1WallS)}`,
    });
  }

  if (rows.length === 0) {
    return "";
  }

  const body = rows
    .map(
      (row) => `
    <tr>
      <td>${esc(row.category)}</td>
      <td><strong>${esc(row.model)}</strong></td>
      <td class="num"><strong>${esc(row.score)}</strong></td>
      <td class="num">${esc(row.outcome)}</td>
      <td class="num">${esc(row.costSpeed)}</td>
    </tr>`
    )
    .join("");

  return renderDataTable(
    "Summary highlights across benchmark stages",
    '<th>Category</th><th>Model</th><th class="num">Score</th><th class="num">Pass@1 / Recall</th><th class="num">Cost · PAR-1</th>',
    body
  );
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
  readonly metaItems: readonly string[];
  readonly activeKey: PageKey;
  readonly navItems: readonly NavItem[];
  readonly tocItems: readonly TocItem[];
  readonly subpageDepth: number;
  readonly bodyHtml: string;
}

const renderPageShell = (params: PageShellParams): string => {
  const rootPrefix = "../".repeat(params.subpageDepth);

  const navHtml = params.navItems
    .map((item) => {
      const href = `${rootPrefix}${item.relPath}`;

      const current =
        item.key === params.activeKey ? ' aria-current="page"' : "";

      return `<a href="${esc(href)}"${current}>${esc(item.label)}</a>`;
    })
    .join("");

  const tocHtml =
    params.tocItems.length > 0
      ? `<aside class="article-rail" aria-label="On this page">
          <div class="rail-toc">
            <p class="rail-group-title">On this page</p>
            <ul class="rail-list">
              ${params.tocItems.map((item) => `<li><a href="#${esc(item.id)}">${esc(item.label)}</a></li>`).join("")}
            </ul>
          </div>
          <div class="rail-repos">
            <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
          </div>
        </aside>`
      : "";

  const footerLinks = [
    ...params.navItems.map(
      (item) =>
        `<a href="${esc(`${rootPrefix}${item.relPath}`)}">${esc(item.label)}</a>`
    ),
    `<a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a>`,
  ].join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${esc(params.title)}</title>
  <meta name="description" content="${esc(params.description)}">
  <meta name="theme-color" content="#fcfcfd">
  ${THEME_INIT_SCRIPT}
  <link rel="stylesheet" href="${esc(`${rootPrefix}styles.css`)}">
  <script src="${esc(`${rootPrefix}app.js`)}" defer></script>
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  ${ICON_SPRITE}
  <header class="site-header">
    <div class="wrap header-inner">
      <a class="site-brand" href="${esc(`${rootPrefix}index.html`)}">OmkarSWE bench</a>
      <span class="nav-sep" aria-hidden="true">/</span>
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
      <div class="article-content">
        <header class="article-header">
          <h1 class="article-title">${esc(params.heading)}</h1>
          <p class="article-lead">${esc(params.lead)}</p>
          ${params.metaItems.length > 0 ? `<div class="article-meta">${params.metaItems.map((item) => `<span>${item}</span>`).join("")}</div>` : ""}
        </header>
        <article class="article-body">
          ${params.bodyHtml}
        </article>
      </div>
      ${tocHtml}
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
  readonly sharedMeta: readonly string[];
  readonly coverageNoticeHtml: string;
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
        <p class="page-entry-desc">Combined ACI rankings, standalone Phase 1 leaderboards, cost and speed Pareto frontiers, and diff discipline.</p>
      </li>`);
  }

  if (flags.hasReviewers) {
    directoryEntries.push(`
      <li class="page-entry">
        <h3 class="page-entry-title"><a href="reviewers/index.html">Code reviewers</a></h3>
        <p class="page-entry-desc">Phase 2 Q_rev rankings, defect micro-recall, finding precision, false-alarm counts, and calibration quadrant.</p>
      </li>`);
  }

  if (flags.hasPairs) {
    directoryEntries.push(`
      <li class="page-entry">
        <h3 class="page-entry-title"><a href="pairs/index.html">Coder–reviewer pairs</a></h3>
        <p class="page-entry-desc">Phase 3 synergy matrix, Pair System Q, CoderCollabQ excluding partner faults, and full pairing telemetry.</p>
      </li>`);
  }

  directoryEntries.push(`
    <li class="page-entry">
      <h3 class="page-entry-title"><a href="diagnostics/index.html">Diagnostics</a></h3>
      <p class="page-entry-desc">Failure taxonomy, task-by-model outcome heatmap, and a filterable per-trial ledger.</p>
    </li>`);

  if (flags.hasAblations) {
    directoryEntries.push(`
      <li class="page-entry">
        <h3 class="page-entry-title"><a href="ablations/index.html">Prompt ablations</a></h3>
        <p class="page-entry-desc">Matched prompt comparisons with cluster-bootstrap ΔQ, exact McNemar p-values, and Holm-Bonferroni correction.</p>
      </li>`);
  }

  const highlightsHtml = renderHighlightsTable(ctx.summary);

  const overviewToc: TocItem[] = [
    ...(highlightsHtml.length > 0
      ? [{ id: "highlights", label: "Highlights" }]
      : []),
    { id: "explore", label: "Report sections" },
    { id: "design", label: "Benchmark design" },
    { id: "methodology", label: "Scoring methodology" },
  ];

  const overviewBody = `
    ${ctx.coverageNoticeHtml}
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
    <section class="report-section" id="design">
      <h2 class="section-heading">Benchmark design</h2>
      <div class="prose">
        <p>OmkarSWE bench evaluates coding agents without an LLM judge. Each trial runs inside an isolated Linux namespace, and post-trial behavioral probes execute offline under <code>bwrap --unshare-net</code>.</p>
        <p>Deterministic graders combine TypeScript AST checks via <code>oxc-parser</code>, Python <code>ast</code> checks, Git history and SSH commit-signing checks, and <code>opencode-commit-guard</code> workflow verification.</p>
      </div>
      ${renderDataTable(
        "Benchmark suite stages and task counts",
        '<th>Stage</th><th class="num">Tasks</th><th>Primary focus</th>',
        `<tr><td><strong>Coder</strong></td><td class="num">18</td><td>Scoped edits, behavioral correctness, performance, AST hygiene, test rigor, and Git workflow</td></tr>
         <tr><td><strong>Code reviewer</strong></td><td class="num">19</td><td>Defect recall, architectural critique, scope calibration, and restraint on clean diffs</td></tr>
         <tr><td><strong>Pair</strong></td><td class="num">7</td><td>Review handoff, substantiated <code>HEAD</code> amendments, false-alarm pushback, and non-<code>HEAD</code> preservation</td></tr>
         <tr><td><strong>Total</strong></td><td class="num"><strong>44</strong></td><td>Full coding, review, and collaboration suite</td></tr>`
      )}
    </section>
    <section class="report-section" id="methodology">
      <h2 class="section-heading">Scoring methodology</h2>
      <div class="prose">
        <ul>
          <li><strong>Resolved (<code>Pass@1</code> / <code>Pass@k</code> / <code>Pass^k</code>):</strong> Requires every outcome check and verification hygiene check to pass. Self-healed in-session tool errors do not flip <code>Resolved</code> to false.</li>
          <li><strong>Banded Quality Score (<code>Q</code>, 0–100):</strong> Timeouts score <code>0</code>, broken deliverables score <code>[0, 15]</code>, hygiene-nudge deliverables score <code>[30, 60]</code>, and resolved deliverables score <code>[75, 100]</code> minus tool friction and production-LOC-normalized craft penalties.</li>
          <li><strong>Code Reviewer <code>Q_rev</code>:</strong> Empty or malformed reviews and missed bounce checks score <code>0</code>. Seeded defect tasks use severity-weighted precision and recall decay alongside micro-recall and finding precision.</li>
          <li><strong>Task-Proportional <code>ACI</code> &amp; <code>CoderCollabQ</code>:</strong> Combines standalone coding (<code>Q</code>) and pair collaboration (<code>CoderCollabQ</code>) with equal weight per task, excluding unstimulated partner-fault cells where the paired reviewer missed a planted bug.</li>
          <li><strong>Cost &amp; <code>PAR-1</code> Pareto axes:</strong> Mean attempt cost per task (excluding transient API retries) and <code>PAR-1</code> timeout-penalized wall time stay on separate axes so speed and spend never distort quality rankings.</li>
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
    metaItems: ctx.sharedMeta,
    activeKey: "overview",
    navItems: ctx.navItems,
    tocItems: overviewToc,
    subpageDepth: 0,
    bodyHtml: overviewBody,
  });
};

const renderCodersPage = (ctx: RenderContext): string => {
  const { summary, byId } = ctx;

  const hasPareto =
    byId.has("coder-cost-pareto") || byId.has("coder-speed-pareto");

  const coderToc: TocItem[] = [
    ...(summary.combinedCoderRows.length > 0
      ? [{ id: "combined-aci", label: "Combined ACI" }]
      : []),
    ...(hasPareto ? [{ id: "pareto", label: "Pareto frontiers" }] : []),
    ...(byId.has("overhead-and-diff")
      ? [{ id: "discipline", label: "Throughput & diff" }]
      : []),
    ...(summary.coderRows.length > 0
      ? [{ id: "solo-leaderboard", label: "Phase 1 Solo Q" }]
      : []),
  ];

  const codersBody = `
    ${ctx.coverageNoticeHtml}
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
            <h2 class="section-heading">Phase 1 standalone coder leaderboard</h2>
            <div class="prose">
              <p>Standalone coding tasks test scoped implementation, behavioral correctness, performance scaling, AST hygiene, and Git workflow discipline.</p>
            </div>
            ${renderRoleTable(summary.coderRows, false, "Phase 1 standalone coder leaderboard")}
          </section>`
        : ""
    }
  `;

  return renderPageShell({
    title: "Coders · OmkarSWE bench",
    description:
      "Combined ACI rankings, Phase 1 standalone coder Q leaderboard, Pareto frontiers, and diff discipline.",
    heading: "Coders",
    lead: "Autonomous coding performance across standalone implementation tasks and coder-reviewer collaboration.",
    metaItems: ctx.sharedMeta,
    activeKey: "coders",
    navItems: ctx.navItems,
    tocItems: coderToc,
    subpageDepth: 1,
    bodyHtml: codersBody,
  });
};

const renderReviewersPage = (ctx: RenderContext): string => {
  const { summary, byId } = ctx;

  const reviewerToc: TocItem[] = [
    { id: "reviewer-leaderboard", label: "Phase 2 Q_rev" },
    ...(byId.has("reviewer-calibration")
      ? [{ id: "calibration", label: "Calibration quadrant" }]
      : []),
    ...(byId.has("reviewer-cost-pareto")
      ? [{ id: "reviewer-cost", label: "Cost Pareto" }]
      : []),
  ];

  const reviewersBody = `
    ${ctx.coverageNoticeHtml}
    <section class="report-section" id="reviewer-leaderboard">
      <h2 class="section-heading">Phase 2 code reviewer leaderboard</h2>
      <div class="prose">
        <p>Reviewers inspect read-only repositories containing real multi-commit regressions, out-of-scope requests, or clean idiomatic diffs. High <code>Q_rev</code> requires catching real defects without raising false alarms.</p>
      </div>
      ${renderRoleTable(summary.reviewerRows, true, "Phase 2 code reviewer leaderboard")}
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
      "Phase 2 code reviewer Q_rev rankings, defect micro-recall, precision, false alarms, and calibration charts.",
    heading: "Code reviewers",
    lead: "Read-only code review quality, defect recall, and restraint on clean diffs.",
    metaItems: ctx.sharedMeta,
    activeKey: "reviewers",
    navItems: ctx.navItems,
    tocItems: reviewerToc,
    subpageDepth: 1,
    bodyHtml: reviewersBody,
  });
};

const renderPairsPage = (ctx: RenderContext): string => {
  const { summary, byId } = ctx;

  const pairsToc: TocItem[] = [
    ...(byId.has("pair-synergy-matrix")
      ? [{ id: "synergy-matrix", label: "Synergy matrix" }]
      : []),
    ...(summary.pairMatrix.length > 0
      ? [{ id: "pair-summary", label: "Pair Q & Collab Q" }]
      : []),
    { id: "pair-telemetry", label: "Full telemetry" },
  ];

  const pairsBody = `
    ${ctx.coverageNoticeHtml}
    ${
      byId.has("pair-synergy-matrix")
        ? `<section class="report-section" id="synergy-matrix">
            <h2 class="section-heading">Phase 3 coder × reviewer synergy matrix</h2>
            <div class="prose">
              <p>Pair tasks evaluate review handoffs, substantiated <code>HEAD</code> amendments, pushback against false nitpicks, and preservation of earlier commits.</p>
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
      ${renderRoleTable(summary.pairRows, false, "Full Phase 3 pair telemetry")}
    </section>
  `;

  return renderPageShell({
    title: "Coder–reviewer pairs · OmkarSWE bench",
    description:
      "Phase 3 coder-reviewer synergy matrix, Pair System Q, CoderCollabQ, and collaboration telemetry.",
    heading: "Coder–reviewer pairs",
    lead: "End-to-end delivery and collaboration quality across coder-reviewer handoffs.",
    metaItems: ctx.sharedMeta,
    activeKey: "pairs",
    navItems: ctx.navItems,
    tocItems: pairsToc,
    subpageDepth: 1,
    bodyHtml: pairsBody,
  });
};

const renderDiagnosticsPage = (ctx: RenderContext): string => {
  const { summary, byId } = ctx;

  const diagToc: TocItem[] = [
    ...(byId.has("failure-taxonomy")
      ? [{ id: "taxonomy", label: "Failure taxonomy" }]
      : []),
    ...(byId.has("task-heatmap")
      ? [{ id: "heatmap", label: "Outcome heatmap" }]
      : []),
    { id: "ledger", label: "Per-trial ledger" },
  ];

  const diagBody = `
    ${ctx.coverageNoticeHtml}
    ${
      byId.has("failure-taxonomy")
        ? `<section class="report-section" id="taxonomy">
            <h2 class="section-heading">Failure taxonomy</h2>
            <div class="prose">
              <p>Classifies every trial from clean first-shot passes to self-healed friction, hygiene nudges, broken deliverables, and timeouts.</p>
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
        <p>Filter individual trial results by benchmark role, outcome tier, task ID, model name, or failed check.</p>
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
    metaItems: ctx.sharedMeta,
    activeKey: "diagnostics",
    navItems: ctx.navItems,
    tocItems: diagToc,
    subpageDepth: 1,
    bodyHtml: diagBody,
  });
};

const renderAblationsPage = (
  ctx: RenderContext,
  ablation: AblationScorecard
): string => {
  const ablationToc: TocItem[] = [
    { id: "comparison", label: "Scorecard" },
    ...(ablation.arms.some((arm) => arm.neverOpenedDocs.length > 0)
      ? [{ id: "unopened-docs", label: "Unopened docs" }]
      : []),
  ];

  return renderPageShell({
    title: "Prompt ablations · OmkarSWE bench",
    description:
      "Matched prompt ablation scorecard with cluster-bootstrap ΔQ, exact McNemar tests, and Holm-Bonferroni correction.",
    heading: "Prompt ablations",
    lead: "Paired comparison of custom agent prompts against the baseline condition.",
    metaItems: ctx.sharedMeta,
    activeKey: "ablations",
    navItems: ctx.navItems,
    tocItems: ablationToc,
    subpageDepth: 1,
    bodyHtml: renderAblationContent(ablation),
  });
};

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

  const passPct = pct(
    summary.evaluatedTrials === 0
      ? 0
      : summary.totalResolved / summary.evaluatedTrials
  );

  const ctx: RenderContext = {
    summary,
    byId: new Map(charts.map((chart) => [chart.id, chart])),
    navItems: buildNavItems(flags),
    sharedMeta: [
      `${summary.evaluatedTrials}/${summary.scheduledTrials} evaluated trials`,
      `${summary.totalResolved}/${summary.evaluatedTrials} Pass@1 (${passPct})`,
      `${usd(summary.totalAttemptCostUsd)} attempt spend`,
    ],
    coverageNoticeHtml:
      summary.infraErrorCount > 0
        ? `<p class="notice-line"><strong>Coverage notice:</strong> Excluded ${summary.infraErrorCount} <code>infra_error</code> trial(s) (${summary.graderErrorCount} <code>grader_error</code>) from capability means (${summary.evaluatedTrials}/${summary.scheduledTrials} evaluated).</p>`
        : "",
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
