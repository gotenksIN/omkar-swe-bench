import type { BatchCraftReport } from "../graders/craft.ts";
import { displayModelLabel } from "./scoring.ts";

export const renderCraftMarkdown = (report: BatchCraftReport): string => {
  const passingCount = report.trials.filter((trial) => trial.passed).length;

  const summaryLine =
    passingCount === report.trials.length
      ? `Evaluated **${report.trials.length}** passing coder/pair diffs with host-side Ruff, Oxfmt, and Oxlint anti-slop checks (never mounted into trial sandboxes).`
      : `Evaluated **${report.trials.length}** coder/pair diffs (**${passingCount}** passing) with host-side Ruff, Oxfmt, and Oxlint anti-slop checks (never mounted into trial sandboxes).`;

  const lines = [
    "# Host-Side Code Craft Summary",
    "",
    summaryLine,
    "",
    "Back to [`summary.md`](summary.md) or [`report.html`](report.html).",
    "",
    "| Model | Trials | Norm +LOC | Hygiene | Structural | Diff Ratio |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
  ];

  const detailedLines = [
    "| Model | Trials | Norm +LOC | Py Churn | TS Spacing | TS Curly | Curly / 100 LOC | Complexity | Nesting | Perf / Slop | Med Log Ratio |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const row of report.models) {
    const hygiene =
      row.pythonFormatChurnLines +
      row.tsSpacingViolations +
      row.tsCurlyViolations;

    const structural =
      row.complexityViolations +
      row.nestingViolations +
      row.perfAndSlopViolations;

    const diffRatio =
      row.medianLogDiffExpansion === null
        ? "—"
        : `${Math.exp(row.medianLogDiffExpansion).toFixed(2)}×`;

    const curlyRate =
      row.tsCurlyPer100Loc === null ? "—" : row.tsCurlyPer100Loc.toFixed(1);

    const logRatio =
      row.medianLogDiffExpansion === null
        ? "—"
        : row.medianLogDiffExpansion.toFixed(2);

    lines.push(
      `| ${displayModelLabel(row.model)} | ${row.trials} | ${row.totalAddedProdLines} | ${hygiene} | ${structural} | ${diffRatio} |`
    );

    detailedLines.push(
      `| \`${row.model}\` | ${row.trials} | ${row.totalAddedProdLines} | ${row.pythonFormatChurnLines} | ${row.tsSpacingViolations} | ${row.tsCurlyViolations} | ${curlyRate} | ${row.complexityViolations} | ${row.nestingViolations} | ${row.perfAndSlopViolations} | ${logRatio} |`
    );
  }

  lines.push(
    "",
    "<details>",
    "<summary>Detailed craft metrics (11 columns)</summary>",
    "",
    ...detailedLines,
    "",
    "</details>"
  );

  return `${lines.join("\n")}\n`;
};
