import { mkdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { analyzeTrialsCodeCraft } from "../graders/craft.ts";
import {
  exportBlindJudgePacket,
  exportCoderDiffJudgePacket,
  validateBlindJudgeAnswers,
} from "../judge/blind.ts";
import { renderBenchmarkCharts } from "../report/charts.ts";
import { renderCraftMarkdown } from "../report/craft.ts";
import { renderHtmlReport } from "../report/html.ts";
import {
  renderDetailedReport,
  renderMarkdownReport,
} from "../report/markdown.ts";
import { readResultsJson } from "../report/results-io.ts";
import { summarizeBenchmark } from "../report/scoring.ts";
import type { TrialResult } from "../runner/types.ts";
import { atomicWriteFile } from "../util/fs.ts";
import { parseJsonText } from "../util/json.ts";
import { progress } from "./run.ts";

const output = (text: string, path: string | undefined): void => {
  if (path === undefined) {
    process.stdout.write(text);
  } else {
    const resolved = nodePath.resolve(path);
    mkdirSync(nodePath.dirname(resolved), { recursive: true, mode: 0o700 });
    atomicWriteFile(resolved, text);
  }
};

const resolvePngCommand = (svgPath: string, pngPath: string): string[] => {
  const rsvg = Bun.which("rsvg-convert");

  if (rsvg !== null) {
    return [rsvg, "--background-color=#0b1120", "-o", pngPath, svgPath];
  }

  const resvg = Bun.which("resvg");

  if (resvg !== null) {
    return [resvg, svgPath, pngPath];
  }

  throw new Error("PNG export requires host rsvg-convert or resvg on PATH.");
};

const exportPng = (svgPath: string, pngPath: string): void => {
  const cmd = resolvePngCommand(svgPath, pngPath);
  const proc = Bun.spawnSync(cmd, { stdout: "ignore", stderr: "pipe" });

  if (proc.exitCode !== 0) {
    throw new Error(
      `PNG export failed for ${svgPath}: ${proc.stderr.toString().trim()}`
    );
  }
};

interface ReportOptions {
  readonly input: readonly string[];
  readonly out: string | undefined;
  readonly outDir: string | undefined;
  readonly png: boolean;
}

export const report = (values: ReportOptions): number => {
  const results = readInputResults(values.input);

  if (values.outDir !== undefined) {
    const outDir = nodePath.resolve(values.outDir);
    const chartsDir = nodePath.join(outDir, "charts");
    mkdirSync(chartsDir, { recursive: true, mode: 0o700 });

    const summary = summarizeBenchmark(results);
    const charts = renderBenchmarkCharts(summary);

    for (const chart of charts) {
      const svgPath = nodePath.join(chartsDir, chart.filename);
      atomicWriteFile(svgPath, `${chart.svg}\n`);

      if (values.png) {
        exportPng(
          svgPath,
          nodePath.join(chartsDir, chart.filename.replace(/\.svg$/u, ".png"))
        );
      }
    }

    atomicWriteFile(
      nodePath.join(outDir, "summary.md"),
      renderDetailedReport(summary, charts, "charts")
    );
    atomicWriteFile(
      nodePath.join(outDir, "report.html"),
      renderHtmlReport(summary, charts)
    );
    progress(
      `Wrote ${charts.length} chart(s), summary.md, and report.html -> ${outDir}`
    );

    return 0;
  }

  output(renderMarkdownReport(results), values.out);

  return 0;
};

const readInputResults = (inputs: readonly string[]): TrialResult[] => {
  const results: TrialResult[] = [];

  for (const inputPath of inputs) {
    results.push(...readResultsJson(inputPath));
  }

  return results;
};

interface JudgeOptions {
  readonly input: readonly string[];
  readonly out: string | undefined;
  readonly answers: string | undefined;
  readonly target: "reviewer" | "coder";
  readonly noNormalize: boolean;
}

export const judge = async (values: JudgeOptions): Promise<number> => {
  const results = readInputResults(values.input);

  const packet =
    values.target === "coder"
      ? await exportCoderDiffJudgePacket(results, {
          normalize: !values.noNormalize,
        })
      : exportBlindJudgePacket(results);

  const result =
    values.answers === undefined
      ? packet
      : validateBlindJudgeAnswers(
          packet,
          parseJsonText(readFileSync(values.answers, "utf-8"))
        );

  output(`${JSON.stringify(result, null, 2)}\n`, values.out);

  return 0;
};

interface CraftOptions {
  readonly input: readonly string[];
  readonly out: string | undefined;
  readonly markdown: boolean;
  readonly all: boolean;
}

export const craft = async (values: CraftOptions): Promise<number> => {
  const results = readInputResults(values.input);

  const craftReport = await analyzeTrialsCodeCraft(results, {
    passingOnly: !values.all,
  });

  const asMarkdown =
    values.markdown || values.out?.toLowerCase().endsWith(".md") === true;

  const rendered = asMarkdown
    ? renderCraftMarkdown(craftReport)
    : `${JSON.stringify(craftReport, null, 2)}\n`;

  output(rendered, values.out);

  return 0;
};
