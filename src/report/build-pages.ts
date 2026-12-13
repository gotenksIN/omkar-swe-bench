import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import type { TrialResult } from "../runner/types.ts";
import { evaluateAblation } from "./ablation.ts";
import { renderBenchmarkCharts } from "./charts.ts";
import { REPORT_OPTIONAL_PAGES, renderReportPages } from "./html.ts";
import { summarizeBenchmark } from "./scoring.ts";

interface BuildPagesOptions {
  readonly inPath: string;
  readonly outDir: string;
}

interface BuildPagesResult {
  readonly fileCount: number;
  readonly files: readonly string[];
}

const resolveResultsFile = (inPath: string): string => {
  const resolved = path.resolve(inPath);

  return statSync(resolved).isDirectory()
    ? path.join(resolved, "results.json")
    : resolved;
};

const loadTrials = (filePath: string): readonly TrialResult[] => {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));

  if (!Array.isArray(parsed)) {
    throw new TypeError(`Expected an array of trial results in ${filePath}.`);
  }

  // SAFETY: results.json is produced by writeResultsJson and checked as an array; this Node.js entry avoids effect Schema.
  return parsed as readonly TrialResult[];
};

export const buildPagesSite = (
  options: BuildPagesOptions
): BuildPagesResult => {
  const resultsFile = resolveResultsFile(options.inPath);
  const outDir = path.resolve(options.outDir);
  const trials = loadTrials(resultsFile);
  const summary = summarizeBenchmark(trials);
  const ablation = evaluateAblation(trials);
  const charts = renderBenchmarkCharts(summary);
  const pages = renderReportPages(summary, charts, { ablation });
  const written: string[] = [];

  mkdirSync(outDir, { recursive: true });

  for (const relPath of REPORT_OPTIONAL_PAGES) {
    if (!pages.has(relPath)) {
      rmSync(path.join(outDir, relPath), { force: true });
    }
  }

  for (const [relPath, content] of pages) {
    const targetPath = path.join(outDir, relPath);
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf-8");
    written.push(relPath);
  }

  for (const asset of ["og-image.jpg", "favicon.jpg"] as const) {
    const srcAsset = path.join(import.meta.dirname, asset);

    if (existsSync(srcAsset)) {
      copyFileSync(srcAsset, path.join(outDir, asset));
      written.push(asset);
    }
  }

  return {
    fileCount: written.length,
    files: written.toSorted(),
  };
};

const parseCliArgs = (argv: readonly string[]): BuildPagesOptions => {
  let inPath = "results";
  let outDir = "_site";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === "--in" && next !== undefined) {
      inPath = next;
      i += 1;
    } else if (arg === "--out" && next !== undefined) {
      outDir = next;
      i += 1;
    }
  }

  return { inPath, outDir };
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === import.meta.filename
) {
  const options = parseCliArgs(process.argv.slice(2));
  const result = buildPagesSite(options);
  console.log(
    `Built ${result.fileCount} site file(s) -> ${path.resolve(options.outDir)}`
  );
}
