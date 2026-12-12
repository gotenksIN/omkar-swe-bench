import { median } from "../driver/telemetry.ts";
import type { TrialResult } from "../runner/types.ts";
import { scoreTrial } from "./scoring.ts";

interface AblationArmSummary {
  readonly agentProfile: string;
  readonly trials: number;
  readonly passedCount: number;
  readonly passRate: number;
  readonly passAllKCells: number;
  readonly totalCells: number;
  readonly passAllKRate: number;
  readonly medianLsas: number;
  readonly minLsas: number;
  readonly maxLsas: number;
  readonly medianSystemBytes: number | null;
  readonly medianRepoDocsBytes: number | null;
  readonly medianTotalBytes: number | null;
  readonly medianCostUsd: number;
  readonly medianTotalTokens: number;
  readonly openedDocRates: Readonly<Record<string, number>>;
  readonly neverOpenedDocs: readonly string[];
}

interface AblationComparison {
  readonly baselineProfile: string;
  readonly candidateProfile: string;
  readonly medianLsasDelta: number;
  readonly byteDelta: number | null;
  readonly costDeltaUsd: number;
  readonly probeRegressions: number;
  readonly pruneMinDelta: number;
  readonly verdict: "keep" | "prune";
}

export interface AblationScorecard {
  readonly pruneMinDelta: number;
  readonly baselineProfile: string;
  readonly arms: readonly AblationArmSummary[];
  readonly comparisons: readonly AblationComparison[];
}

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

const cellKey = (trial: TrialResult): string =>
  `${trial.role}\0${trial.task_id}\0${trial.model}\0${trial.reviewer_model ?? ""}`;

const isDryRunTrial = (trial: TrialResult): boolean =>
  trial.checks.dry_run_fixture_ready === true &&
  Object.keys(trial.checks).length === 1;

const medianOrNull = (values: readonly number[]): number | null =>
  values.length === 0 ? null : median(values);

const summarizeDocRates = (
  docCounts: ReadonlyMap<string, number>,
  trialCount: number,
  allObservedDocs: ReadonlySet<string>
) => {
  const openedDocRates: Record<string, number> = {};
  const neverOpenedDocs: string[] = [];

  for (const doc of [...allObservedDocs].toSorted()) {
    const count = docCounts.get(doc) ?? 0;
    openedDocRates[doc] = trialCount === 0 ? 0 : round4(count / trialCount);

    if (count === 0) {
      neverOpenedDocs.push(doc);
    }
  }

  return { openedDocRates, neverOpenedDocs };
};

const summarizeArm = (
  agentProfile: string,
  trials: readonly TrialResult[],
  allObservedDocs: ReadonlySet<string>
): AblationArmSummary => {
  const lsasValues: number[] = [];
  const costs: number[] = [];
  const tokens: number[] = [];
  const sysBytes: number[] = [];
  const docBytes: number[] = [];
  const totalBytes: number[] = [];
  const docCounts = new Map<string, number>();
  const cells = new Map<string, boolean[]>();
  let passedCount = 0;

  for (const trial of trials) {
    lsasValues.push(scoreTrial(trial).lsas);
    costs.push(trial.total_cost_usd);
    tokens.push(trial.input_tokens + trial.output_tokens);
    passedCount += trial.passed ? 1 : 0;

    const key = cellKey(trial);
    const cellPasses = cells.get(key) ?? [];
    cellPasses.push(trial.passed);
    cells.set(key, cellPasses);

    if (trial.agent_text_bytes !== undefined) {
      sysBytes.push(trial.agent_text_bytes.system_bytes);
      docBytes.push(trial.agent_text_bytes.repo_docs_bytes);
      totalBytes.push(
        trial.agent_text_bytes.system_bytes +
          trial.agent_text_bytes.repo_docs_bytes
      );
    }

    if (trial.opened_docs !== undefined) {
      for (const doc of new Set(trial.opened_docs)) {
        docCounts.set(doc, (docCounts.get(doc) ?? 0) + 1);
      }
    }
  }

  const passAllKCells = [...cells.values()].filter(
    (passes) => passes.length > 0 && passes.every(Boolean)
  ).length;

  const { openedDocRates, neverOpenedDocs } = summarizeDocRates(
    docCounts,
    trials.length,
    allObservedDocs
  );

  const medLsas = median(lsasValues) ?? 0;

  return {
    agentProfile,
    trials: trials.length,
    passedCount,
    passRate: trials.length === 0 ? 0 : round4(passedCount / trials.length),
    passAllKCells,
    totalCells: cells.size,
    passAllKRate: cells.size === 0 ? 0 : round4(passAllKCells / cells.size),
    medianLsas: round1(medLsas),
    minLsas: lsasValues.length === 0 ? 0 : round1(Math.min(...lsasValues)),
    maxLsas: lsasValues.length === 0 ? 0 : round1(Math.max(...lsasValues)),
    medianSystemBytes: medianOrNull(sysBytes),
    medianRepoDocsBytes: medianOrNull(docBytes),
    medianTotalBytes: medianOrNull(totalBytes),
    medianCostUsd: round4(median(costs) ?? 0),
    medianTotalTokens: Math.round(median(tokens) ?? 0),
    openedDocRates,
    neverOpenedDocs,
  };
};

const selectBaseline = (
  arms: readonly AblationArmSummary[]
): AblationArmSummary => {
  const sorted = [...arms].toSorted((left, right) => {
    if (left.medianTotalBytes !== null && right.medianTotalBytes !== null) {
      if (left.medianTotalBytes !== right.medianTotalBytes) {
        return left.medianTotalBytes - right.medianTotalBytes;
      }
    } else if (left.medianTotalBytes !== null) {
      return -1;
    } else if (right.medianTotalBytes !== null) {
      return 1;
    }

    if (left.agentProfile === "neutral" && right.agentProfile !== "neutral") {
      return -1;
    }

    if (right.agentProfile === "neutral" && left.agentProfile !== "neutral") {
      return 1;
    }

    return left.agentProfile.localeCompare(right.agentProfile);
  });

  const [first] = sorted;

  if (first === undefined) {
    throw new Error("Expected at least one ablation arm");
  }

  return first;
};

const sameRepetitionMultiset = (
  left: readonly number[],
  right: readonly number[]
): boolean => {
  if (left.length !== right.length) {
    return false;
  }

  const sortedLeft = left.toSorted((a, b) => a - b);
  const sortedRight = right.toSorted((a, b) => a - b);

  return sortedLeft.every((value, idx) => value === sortedRight[idx]);
};

const countCoverageAndRegressions = (
  baselineTrials: readonly TrialResult[],
  candidateTrials: readonly TrialResult[]
) => {
  const baselineByCell = new Map<
    string,
    { passed: boolean; repetitions: number[] }
  >();

  for (const trial of baselineTrials) {
    const key = cellKey(trial);
    const prev = baselineByCell.get(key) ?? { passed: true, repetitions: [] };
    prev.passed &&= trial.passed;
    prev.repetitions.push(trial.repetition);
    baselineByCell.set(key, prev);
  }

  const candidateByCell = new Map<
    string,
    { passed: boolean; repetitions: number[] }
  >();

  for (const trial of candidateTrials) {
    const key = cellKey(trial);
    const prev = candidateByCell.get(key) ?? { passed: true, repetitions: [] };
    prev.passed &&= trial.passed;
    prev.repetitions.push(trial.repetition);
    candidateByCell.set(key, prev);
  }

  let regressions = 0;
  let unmatchedCells = 0;

  for (const [key, base] of baselineByCell) {
    const cand = candidateByCell.get(key);

    if (
      cand === undefined ||
      !sameRepetitionMultiset(base.repetitions, cand.repetitions)
    ) {
      unmatchedCells += 1;
      continue;
    }

    if (base.passed && !cand.passed) {
      regressions += 1;
    }
  }

  for (const key of candidateByCell.keys()) {
    if (!baselineByCell.has(key)) {
      unmatchedCells += 1;
    }
  }

  return { regressions, unmatchedCells };
};

export const evaluateAblation = (
  results: readonly TrialResult[],
  pruneMinDelta = 2
): AblationScorecard | null => {
  const realTrials = results.filter((trial) => !isDryRunTrial(trial));
  const byProfile = new Map<string, TrialResult[]>();
  const allObservedDocs = new Set<string>();

  for (const trial of realTrials) {
    const list = byProfile.get(trial.agent_profile) ?? [];
    list.push(trial);
    byProfile.set(trial.agent_profile, list);

    if (trial.opened_docs !== undefined) {
      for (const doc of trial.opened_docs) {
        allObservedDocs.add(doc);
      }
    }
  }

  if (byProfile.size < 2) {
    return null;
  }

  const arms = [...byProfile.entries()]
    .map(([profile, trials]) => summarizeArm(profile, trials, allObservedDocs))
    .toSorted((left, right) => right.medianLsas - left.medianLsas);

  const baseline = selectBaseline(arms);
  const baselineTrials = byProfile.get(baseline.agentProfile) ?? [];
  const comparisons: AblationComparison[] = [];

  for (const candidate of arms) {
    if (candidate.agentProfile === baseline.agentProfile) {
      continue;
    }

    const candidateTrials = byProfile.get(candidate.agentProfile) ?? [];
    const medianLsasDelta = round1(candidate.medianLsas - baseline.medianLsas);

    const byteDelta =
      candidate.medianTotalBytes !== null && baseline.medianTotalBytes !== null
        ? Math.round(candidate.medianTotalBytes - baseline.medianTotalBytes)
        : null;

    const costDeltaUsd = round4(
      candidate.medianCostUsd - baseline.medianCostUsd
    );

    const { regressions: probeRegressions, unmatchedCells } =
      countCoverageAndRegressions(baselineTrials, candidateTrials);

    const verdict =
      medianLsasDelta >= pruneMinDelta &&
      probeRegressions === 0 &&
      unmatchedCells === 0
        ? "keep"
        : "prune";

    comparisons.push({
      baselineProfile: baseline.agentProfile,
      candidateProfile: candidate.agentProfile,
      medianLsasDelta,
      byteDelta,
      costDeltaUsd,
      probeRegressions,
      pruneMinDelta,
      verdict,
    });
  }

  return {
    pruneMinDelta,
    baselineProfile: baseline.agentProfile,
    arms,
    comparisons,
  };
};

const fmtSigned = (value: number): string =>
  value > 0 ? `+${value}` : `${value}`;

export const renderAblationMarkdown = (
  scorecard: AblationScorecard
): string => {
  const lines: string[] = [
    "## Ablation scorecard",
    "",
    `Baseline: \`${scorecard.baselineProfile}\` · Pre-registered prune threshold: median LSAS delta >= +${scorecard.pruneMinDelta} with 0 probe regressions.`,
    "",
    "| Condition | Trials | Median LSAS | Min–Max | Pass^k | Median Bytes (sys/docs) | Median Cost | Δ LSAS | Regressions | Verdict |",
    "| --- | ---: | ---: | --- | ---: | --- | ---: | ---: | ---: | --- |",
  ];

  const comparisonByCandidate = new Map(
    scorecard.comparisons.map((entry) => [entry.candidateProfile, entry])
  );

  for (const arm of scorecard.arms) {
    const cmp = comparisonByCandidate.get(arm.agentProfile);

    const bytesCell =
      arm.medianSystemBytes === null || arm.medianRepoDocsBytes === null
        ? "n/a"
        : `${Math.round(arm.medianSystemBytes)} / ${Math.round(arm.medianRepoDocsBytes)}`;

    const passK = `${arm.passAllKCells}/${arm.totalCells}`;
    const delta = cmp === undefined ? "—" : fmtSigned(cmp.medianLsasDelta);
    const regressions = cmp === undefined ? "—" : `${cmp.probeRegressions}`;
    const verdict = cmp === undefined ? "baseline" : cmp.verdict;

    lines.push(
      `| \`${arm.agentProfile}\` | ${arm.trials} | ${arm.medianLsas.toFixed(1)} | ${arm.minLsas.toFixed(1)}–${arm.maxLsas.toFixed(1)} | ${passK} | ${bytesCell} | $${arm.medianCostUsd.toFixed(4)} | ${delta} | ${regressions} | ${verdict} |`
    );
  }

  const unusedLines = scorecard.arms.flatMap((arm) =>
    arm.neverOpenedDocs.length > 0
      ? [
          `- \`${arm.agentProfile}\`: never opened ${arm.neverOpenedDocs.map((doc) => `\`${doc}\``).join(", ")}`,
        ]
      : []
  );

  if (unusedLines.length > 0) {
    lines.push("", "### Unopened docs by condition", "", ...unusedLines);
  }

  return `${lines.join("\n")}\n`;
};
