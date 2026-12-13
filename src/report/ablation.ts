import { median } from "../driver/telemetry.ts";
import type { TrialResult } from "../runner/types.ts";
import { round1, round4, scoreTrial, taskMedianProdLines } from "./scoring.ts";

interface AblationArmSummary {
  readonly agentProfile: string;
  readonly trials: number;
  readonly resolvedCount: number;
  readonly passAt1: number;
  readonly passAllKCells: number;
  readonly totalCells: number;
  readonly passAllKRate: number;
  readonly meanQ: number;
  readonly minQ: number;
  readonly maxQ: number;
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
  readonly matchedCells: number;
  readonly unmatchedCells: number;
  readonly deltaQ: number;
  readonly ci95Lower: number;
  readonly ci95Upper: number;
  readonly ciLower5: number;
  readonly deltaPass: number;
  readonly n01: number;
  readonly n10: number;
  readonly mcnemarP: number;
  readonly mcnemarPHolm: number;
  readonly byteDelta: number | null;
  readonly costDeltaUsd: number;
  readonly pruneMinDelta: number;
  readonly verdict: "keep" | "prune";
}

export interface AblationScorecard {
  readonly pruneMinDelta: number;
  readonly baselineProfile: string;
  readonly arms: readonly AblationArmSummary[];
  readonly comparisons: readonly AblationComparison[];
}

interface ScoredCellBucket {
  readonly taskId: string;
  readonly qualities: number[];
  readonly resolved: boolean[];
  readonly repetitions: number[];
}

interface MatchedCellDelta {
  readonly taskId: string;
  readonly deltaQ: number;
  readonly deltaPass: number;
  readonly baseAllPass: boolean;
  readonly candAllPass: boolean;
}

const BOOTSTRAP_REPLICATES = 10_000;

const cellKey = (trial: TrialResult): string =>
  `${trial.role}\0${trial.task_id}\0${trial.model}\0${trial.reviewer_model ?? ""}`;

const isDryRunTrial = (trial: TrialResult): boolean =>
  trial.checks.dry_run_fixture_ready === true &&
  Object.keys(trial.checks).length === 1;

const medianOrNull = (values: readonly number[]): number | null =>
  values.length === 0 ? null : median(values);

const mean = (values: readonly number[]): number => {
  if (values.length === 0) {
    return 0;
  }

  let sum = 0;

  for (const value of values) {
    sum += value;
  }

  return sum / values.length;
};

// Deterministic Park-Miller LCG PRNG seeded from a string key (no bitwise ops).
const PRNG_MODULUS = 2_147_483_647;
const PRNG_MULTIPLIER = 48_271;

const hashSeed = (input: string): number => {
  let hash = 104_729;

  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    hash = (hash * 31 + code) % PRNG_MODULUS;
  }

  return hash === 0 ? 1 : hash;
};

const createPrng = (seed: number): (() => number) => {
  let state = seed % PRNG_MODULUS;

  if (state <= 0) {
    state += PRNG_MODULUS - 1;
  }

  return () => {
    state = (state * PRNG_MULTIPLIER) % PRNG_MODULUS;

    return (state - 1) / (PRNG_MODULUS - 1);
  };
};

// Log-factorial cache for numerically stable exact binomial McNemar p-values.
const logFactorial = (n: number): number => {
  let sum = 0;

  for (let i = 2; i <= n; i += 1) {
    sum += Math.log(i);
  }

  return sum;
};

export const exactMcNemarPValue = (n01: number, n10: number): number => {
  const n = n01 + n10;

  if (n <= 0) {
    return 1;
  }

  const k = Math.min(n01, n10);
  const logN = logFactorial(n);
  const logHalfPowN = -n * Math.LN2;
  let tail = 0;

  for (let j = 0; j <= k; j += 1) {
    const logTerm = logN - logFactorial(j) - logFactorial(n - j) + logHalfPowN;
    tail += Math.exp(logTerm);
  }

  return Math.min(1, 2 * tail);
};

const clusterPairedBootstrap = (
  matched: readonly MatchedCellDelta[],
  seedKey: string
) => {
  if (matched.length === 0) {
    return { ci95Lower: 0, ci95Upper: 0, ciLower5: 0, rawCiLower5: 0 };
  }

  const byTask = new Map<string, number[]>();

  for (const cell of matched) {
    const list = byTask.get(cell.taskId) ?? [];
    list.push(cell.deltaQ);
    byTask.set(cell.taskId, list);
  }

  const clusters = [...byTask.values()].map((deltas) => ({
    sum: deltas.reduce((acc, value) => acc + value, 0),
    count: deltas.length,
  }));

  const clusterCount = clusters.length;

  if (clusterCount === 1) {
    const [only] = clusters;
    const rawValue = only === undefined ? 0 : only.sum / only.count;
    const value = round1(rawValue);

    return {
      ci95Lower: value,
      ci95Upper: value,
      ciLower5: value,
      rawCiLower5: rawValue,
    };
  }

  const nextRand = createPrng(hashSeed(seedKey));
  const samples = new Float64Array(BOOTSTRAP_REPLICATES);

  for (let b = 0; b < BOOTSTRAP_REPLICATES; b += 1) {
    let sum = 0;
    let count = 0;

    for (let i = 0; i < clusterCount; i += 1) {
      const idx = Math.floor(nextRand() * clusterCount);
      const cluster = clusters[idx];

      if (cluster !== undefined) {
        sum += cluster.sum;
        count += cluster.count;
      }
    }

    samples[b] = count === 0 ? 0 : sum / count;
  }

  samples.sort();

  const rawAt = (quantile: number): number =>
    samples[
      Math.min(
        BOOTSTRAP_REPLICATES - 1,
        Math.floor(quantile * BOOTSTRAP_REPLICATES)
      )
    ] ?? 0;

  const rawCiLower5 = rawAt(0.05);

  return {
    ci95Lower: round1(rawAt(0.025)),
    ci95Upper: round1(rawAt(0.975)),
    ciLower5: round1(rawCiLower5),
    rawCiLower5,
  };
};

const applyHolmBonferroni = (
  comparisons: readonly AblationComparison[]
): readonly AblationComparison[] => {
  const m = comparisons.length;

  if (m <= 1) {
    return comparisons;
  }

  const order = comparisons
    .map((entry, index) => ({ index, p: entry.mcnemarP }))
    .toSorted((left, right) => left.p - right.p || left.index - right.index);

  const adjusted = Array.from<number>({ length: m });
  let runningMax = 0;

  for (let rank = 0; rank < m; rank += 1) {
    const item = order[rank];

    if (item === undefined) {
      continue;
    }

    const scaled = Math.min(1, item.p * (m - rank));
    runningMax = Math.max(runningMax, scaled);
    adjusted[item.index] = runningMax;
  }

  return comparisons.map((entry, index) => ({
    ...entry,
    mcnemarPHolm: adjusted[index] ?? entry.mcnemarP,
  }));
};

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
  allObservedDocs: ReadonlySet<string>,
  taskProdMedians: ReadonlyMap<string, number>
): AblationArmSummary => {
  const qualities: number[] = [];
  const costs: number[] = [];
  const tokens: number[] = [];
  const sysBytes: number[] = [];
  const docBytes: number[] = [];
  const totalBytes: number[] = [];
  const docCounts = new Map<string, number>();
  const cells = new Map<string, boolean[]>();
  let resolvedCount = 0;

  for (const trial of trials) {
    const scored = scoreTrial(trial, taskProdMedians.get(trial.task_id));

    if (scored.status === "infra_error") {
      continue;
    }

    qualities.push(scored.quality);
    costs.push(trial.root_cost_usd + trial.subagent_cost_usd);
    tokens.push(trial.input_tokens + trial.output_tokens);
    resolvedCount += scored.resolved ? 1 : 0;

    const key = cellKey(trial);
    const cellPasses = cells.get(key) ?? [];
    cellPasses.push(scored.resolved);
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

  const evaluatedCount = qualities.length;
  const cellValues = [...cells.values()];

  let targetK = 1;

  for (const passes of cellValues) {
    targetK = Math.max(targetK, passes.length);
  }

  const eligibleCells = cellValues.filter((passes) => passes.length >= targetK);

  const passAllKCells = eligibleCells.filter((passes) =>
    passes.every(Boolean)
  ).length;

  const totalCells = eligibleCells.length;

  const { openedDocRates, neverOpenedDocs } = summarizeDocRates(
    docCounts,
    evaluatedCount,
    allObservedDocs
  );

  return {
    agentProfile,
    trials: evaluatedCount,
    resolvedCount,
    passAt1: evaluatedCount === 0 ? 0 : round4(resolvedCount / evaluatedCount),
    passAllKCells,
    totalCells,
    passAllKRate: totalCells === 0 ? 0 : round4(passAllKCells / totalCells),
    meanQ: round1(mean(qualities)),
    minQ: qualities.length === 0 ? 0 : round1(Math.min(...qualities)),
    maxQ: qualities.length === 0 ? 0 : round1(Math.max(...qualities)),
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

const bucketScoredCells = (
  trials: readonly TrialResult[],
  taskProdMedians: ReadonlyMap<string, number>
): Map<string, ScoredCellBucket> => {
  const map = new Map<string, ScoredCellBucket>();

  for (const trial of trials) {
    const scored = scoreTrial(trial, taskProdMedians.get(trial.task_id));

    if (scored.status === "infra_error") {
      continue;
    }

    const key = cellKey(trial);

    const bucket = map.get(key) ?? {
      taskId: trial.task_id,
      qualities: [],
      resolved: [],
      repetitions: [],
    };

    bucket.qualities.push(scored.quality);
    bucket.resolved.push(scored.resolved);
    bucket.repetitions.push(trial.repetition);
    map.set(key, bucket);
  }

  return map;
};

const pairCellOutcomes = (
  baselineTrials: readonly TrialResult[],
  candidateTrials: readonly TrialResult[],
  taskProdMedians: ReadonlyMap<string, number>
) => {
  const baselineByCell = bucketScoredCells(baselineTrials, taskProdMedians);
  const candidateByCell = bucketScoredCells(candidateTrials, taskProdMedians);
  const matched: MatchedCellDelta[] = [];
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

    const basePassRate = mean(base.resolved.map((ok) => (ok ? 1 : 0)));
    const candPassRate = mean(cand.resolved.map((ok) => (ok ? 1 : 0)));

    matched.push({
      taskId: base.taskId,
      deltaQ: mean(cand.qualities) - mean(base.qualities),
      deltaPass: candPassRate - basePassRate,
      baseAllPass: base.resolved.every(Boolean),
      candAllPass: cand.resolved.every(Boolean),
    });
  }

  for (const key of candidateByCell.keys()) {
    if (!baselineByCell.has(key)) {
      unmatchedCells += 1;
    }
  }

  return { matched, unmatchedCells };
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

  const taskProdMedians = taskMedianProdLines(realTrials);

  const arms = [...byProfile.entries()]
    .map(([profile, trials]) =>
      summarizeArm(profile, trials, allObservedDocs, taskProdMedians)
    )
    .toSorted((left, right) => right.meanQ - left.meanQ);

  const baseline = selectBaseline(arms);
  const baselineTrials = byProfile.get(baseline.agentProfile) ?? [];
  const rawComparisons: AblationComparison[] = [];

  for (const candidate of arms) {
    if (candidate.agentProfile === baseline.agentProfile) {
      continue;
    }

    const candidateTrials = byProfile.get(candidate.agentProfile) ?? [];

    const { matched, unmatchedCells } = pairCellOutcomes(
      baselineTrials,
      candidateTrials,
      taskProdMedians
    );

    const rawDeltaQ = mean(matched.map((cell) => cell.deltaQ));
    const rawDeltaPass = mean(matched.map((cell) => cell.deltaPass));
    const deltaQ = round1(rawDeltaQ);
    const deltaPass = round4(rawDeltaPass);

    const n01 = matched.filter(
      (cell) => !cell.baseAllPass && cell.candAllPass
    ).length;

    const n10 = matched.filter(
      (cell) => cell.baseAllPass && !cell.candAllPass
    ).length;

    const { ci95Lower, ci95Upper, ciLower5, rawCiLower5 } =
      clusterPairedBootstrap(
        matched,
        `${baseline.agentProfile}\0${candidate.agentProfile}`
      );

    const mcnemarP = exactMcNemarPValue(n01, n10);

    const byteDelta =
      candidate.medianTotalBytes !== null && baseline.medianTotalBytes !== null
        ? Math.round(candidate.medianTotalBytes - baseline.medianTotalBytes)
        : null;

    const costDeltaUsd = round4(
      candidate.medianCostUsd - baseline.medianCostUsd
    );

    const verdict =
      unmatchedCells === 0 &&
      rawDeltaQ >= pruneMinDelta &&
      rawCiLower5 >= 0 &&
      rawDeltaPass >= 0 &&
      n10 <= Math.max(0, Math.floor(0.25 * n01))
        ? "keep"
        : "prune";

    rawComparisons.push({
      baselineProfile: baseline.agentProfile,
      candidateProfile: candidate.agentProfile,
      matchedCells: matched.length,
      unmatchedCells,
      deltaQ,
      ci95Lower,
      ci95Upper,
      ciLower5,
      deltaPass,
      n01,
      n10,
      mcnemarP,
      mcnemarPHolm: mcnemarP,
      byteDelta,
      costDeltaUsd,
      pruneMinDelta,
      verdict,
    });
  }

  return {
    pruneMinDelta,
    baselineProfile: baseline.agentProfile,
    arms,
    comparisons: applyHolmBonferroni(rawComparisons),
  };
};

const fmtSigned = (value: number, digits = 1): string =>
  `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;

export const renderAblationMarkdown = (
  scorecard: AblationScorecard
): string => {
  const lines: string[] = [
    "## Ablation scorecard",
    "",
    `Baseline: \`${scorecard.baselineProfile}\` · Gate: paired ΔQ >= +${scorecard.pruneMinDelta}, 95% cluster-bootstrap lower 5% >= 0, ΔPass >= 0, n10 <= floor(0.25 × n01), unmatchedCells = 0.`,
    "",
    "| Condition | Trials | Mean Q | Pass@1 | Pass^k | Median Bytes (sys/docs) | Median Cost | ΔQ [95% CI] | n01/n10 (p) | Verdict |",
    "| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |",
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

    const deltaCell =
      cmp === undefined
        ? "—"
        : `${fmtSigned(cmp.deltaQ)} [${fmtSigned(cmp.ci95Lower)}, ${fmtSigned(cmp.ci95Upper)}]`;

    const mcnemarCell =
      cmp === undefined
        ? "—"
        : `${cmp.n01}/${cmp.n10} (p=${cmp.mcnemarPHolm.toFixed(3)})`;

    const verdict = cmp === undefined ? "baseline" : cmp.verdict;

    lines.push(
      `| \`${arm.agentProfile}\` | ${arm.trials} | ${arm.meanQ.toFixed(1)} | ${(100 * arm.passAt1).toFixed(1)}% | ${passK} | ${bytesCell} | $${arm.medianCostUsd.toFixed(4)} | ${deltaCell} | ${mcnemarCell} | ${verdict} |`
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
