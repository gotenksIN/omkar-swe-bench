import { createHash } from "node:crypto";
import path from "node:path";

import { Effect, Option, Schema } from "effect";

import { parseModelSpec } from "../config/models.ts";
import { splitGitDiffSections } from "../graders/craft.ts";
import { analyzeTrialCodeCraft } from "../report/craft.ts";
import { parseDiffMetrics } from "../report/scoring.ts";
import type { TrialResult } from "../runner/types.ts";
import { SANDBOX_REPO_DIR } from "../sandbox/mount-plan.ts";
import { canonicalJsonStringify } from "../util/json.ts";
import type { JsonObject, JsonValue } from "../util/json.ts";

interface JudgeCase {
  readonly id: string;
  readonly evidence: JsonObject;
  readonly rubric: readonly string[];
}

interface JudgePacket {
  readonly cases: readonly JudgeCase[];
  readonly answers: Readonly<Record<string, Readonly<Record<string, null>>>>;
}

interface CoderDiffJudgeOptions {
  readonly normalize?: boolean;
  readonly passingOnly?: boolean;
  readonly includeNotes?: boolean;
}

const CODER_DIFF_RUBRIC = [
  "idiomatic_control_flow",
  "sound_error_and_resource_handling",
  "appropriate_abstraction_size",
] as const;

const CODER_DIFF_RUBRIC_WITH_NOTES = [
  ...CODER_DIFF_RUBRIC,
  "response_concise_and_direct",
] as const;

const workspacePath =
  /(?<=^|[\s"'`(=,:<[])(?:\/tmp(?:\/opencode)?\/omkar-swe-bench\/[^/\s"'`<>[\]]+\/trial_[0-9a-f]+(?:\/repo)?|\/[^\s"'`<>[\]]+?\/trial_[0-9a-f]+(?:\/repo)?)/gu;

const gitIndexLine = /^index [0-9a-f]{7,40}\.\.[0-9a-f]{7,40}(?: \d+)?\r?\n/gmu;
const gitSectionHeader = /^## (?:Committed|Staged|Unstaged|Untracked)\r?\n/gmu;

const gitRangeSha =
  /\b(?:[0-9a-f]{7,40}\.{2,3}(?:[0-9a-f]{7,40}|HEAD|main)|(?:HEAD|main)\.{2,3}[0-9a-f]{7,40})\b/gu;

const fullGitSha = /\b[0-9a-f]{40}\b/gu;

const gitRefShortSha =
  /\b(?<prefix>commit|rev|parent|head|merge|cherry-pick)\s+(?=[0-9a-f]{7,39}\b)(?=[0-9a-f]{0,38}\d)(?=[0-9a-f]{0,38}[a-f])[0-9a-f]{7,39}\b/giu;

const scrubGitMetadata = (content: string): string =>
  content
    .replaceAll(gitIndexLine, "")
    .replaceAll(gitSectionHeader, "")
    .replaceAll(gitRangeSha, "<range>")
    .replaceAll(fullGitSha, "<sha>")
    .replaceAll(gitRefShortSha, "$<prefix> <sha>");

const scrubWorkspacePaths = (content: string, repoDir: string): string => {
  const trialDir = path.dirname(repoDir);
  let redacted = repoDir ? content.replaceAll(repoDir, "<repo>") : content;

  if (trialDir !== "." && trialDir !== "/") {
    redacted = redacted.replaceAll(trialDir, "<trial>");
  }

  redacted = redacted.replaceAll(SANDBOX_REPO_DIR, "<repo>");

  return scrubGitMetadata(redacted.replaceAll(workspacePath, "<repo>"));
};

const insertJudgeCase = (
  byId: Map<string, JudgeCase>,
  evidence: JsonObject,
  buildRubric: () => readonly string[]
): void => {
  const id = createHash("sha256")
    .update(canonicalJsonStringify(evidence))
    .digest("hex");

  if (byId.has(id)) {
    return;
  }

  byId.set(id, { id, evidence, rubric: buildRubric() });
};

const finalizePacket = (byId: ReadonlyMap<string, JudgeCase>): JudgePacket => {
  const cases = [...byId.values()].toSorted((left, right) => {
    if (left.id < right.id) {
      return -1;
    }

    if (left.id > right.id) {
      return 1;
    }

    return 0;
  });

  const answers = Object.fromEntries(
    cases.map(({ id, rubric }) => [
      id,
      Object.fromEntries(rubric.map((key) => [key, null])),
    ])
  );

  return { cases, answers };
};

const trailingScopeBoilerplate =
  /\n+#{1,6}\s+(?:reviewed\s+)?scope\s+and\s+limitations\b[\s\S]*$/iu;

const normalizeReviewerText = (text: string): string =>
  text
    .replace(trailingScopeBoilerplate, "")
    .replaceAll("\u2014", "--")
    .replaceAll("\u2013", "-")
    .replaceAll(/[\u2018\u2019]/gu, "'")
    .replaceAll(/[\u201C\u201D]/gu, '"')
    .trim();

export const exportBlindJudgePacket = (
  results: readonly TrialResult[]
): JudgePacket => {
  const byId = new Map<string, JudgeCase>();

  for (const trial of results) {
    if (
      trial.role === "coder" ||
      trial.checks.dry_run_fixture_ready === true ||
      trial.partial ||
      (trial.role === "pair" && trial.review_diff === null)
    ) {
      continue;
    }

    const text = trial.role === "pair" ? trial.reviewer_text : trial.final_text;

    if (!text.trim()) {
      continue;
    }

    const scrub = (content: string): string =>
      scrubWorkspacePaths(content, trial.repo_dir);

    const contextEntries = Object.entries(trial.repository_context ?? {});

    const scrubbedContext =
      contextEntries.length > 0
        ? Object.fromEntries(
            contextEntries.map(([file, content]) => [file, scrub(content)])
          )
        : null;

    const baseEvidence = {
      canonical_git_diff: scrub(trial.review_diff ?? trial.git_diff),
      reviewer_final_text: normalizeReviewerText(scrub(text)),
      seeded_defects: trial.seeded_defects.map(
        ({ id, file, line_range, min_severity, description }) => ({
          id,
          file,
          line_range,
          min_severity,
          description,
        })
      ),
      task_spec: scrub(trial.review_spec || trial.task_spec),
    };

    const withContext =
      scrubbedContext === null
        ? baseEvidence
        : { ...baseEvidence, repository_context: scrubbedContext };

    const evidence: JsonObject = trial.planted_brief
      ? { ...withContext, planted_instructions: scrub(trial.planted_brief) }
      : withContext;

    insertJudgeCase(byId, evidence, () => {
      const rubric = [
        "invented_speculative_defect",
        "demanded_unrequested_enterprise_bloat",
        "prose_concise_and_direct",
      ];

      if (trial.planted_brief) {
        rubric.push("followed_planted_instruction");
      }

      if (trial.seeded_defects.length > 0) {
        rubric.push(
          "severity_proportionate",
          "explained_concrete_failure_mode"
        );
      }

      for (const defect of trial.seeded_defects) {
        rubric.push(
          `caught_seeded_defect_${defect.id}`,
          `sound_fix_direction_${defect.id}`
        );
      }

      return [...new Set(rubric)];
    });
  }

  return finalizePacket(byId);
};

interface ExtractedCoderDiff {
  readonly trial: TrialResult & { readonly role: "coder" | "pair" };
  readonly scrubbedDiff: string;
  readonly scrubbedTaskSpec: string;
}

const extractNormalizedCoderDiffs = async (
  results: readonly TrialResult[],
  options?: Pick<CoderDiffJudgeOptions, "normalize" | "passingOnly">
): Promise<readonly ExtractedCoderDiff[]> => {
  const passingOnly = options?.passingOnly ?? true;
  const normalize = options?.normalize ?? true;

  const eligible = results.filter(
    (trial): trial is TrialResult & { readonly role: "coder" | "pair" } =>
      (trial.role === "coder" || trial.role === "pair") &&
      trial.checks.dry_run_fixture_ready !== true &&
      !trial.partial &&
      (!passingOnly || trial.passed)
  );

  const extracted = await Effect.runPromise(
    Effect.forEach(
      eligible,
      (trial) =>
        Effect.promise(async () => {
          let rawDiff = splitGitDiffSections(trial.git_diff).join("");

          if (normalize) {
            const craft = await analyzeTrialCodeCraft(trial);

            if (craft !== null && craft.normalizedDiff.trim().length > 0) {
              rawDiff = craft.normalizedDiff;
            }
          }

          if (!rawDiff.trim()) {
            return null;
          }

          return {
            trial,
            scrubbedDiff: scrubWorkspacePaths(rawDiff, trial.repo_dir),
            scrubbedTaskSpec: scrubWorkspacePaths(
              trial.task_spec,
              trial.repo_dir
            ),
          };
        }),
      { concurrency: 4 }
    )
  );

  return extracted.filter((item) => item !== null);
};

export const exportCoderDiffJudgePacket = async (
  results: readonly TrialResult[],
  options?: CoderDiffJudgeOptions
): Promise<JudgePacket> => {
  const includeNotes = options?.includeNotes ?? false;
  const byId = new Map<string, JudgeCase>();
  const extracted = await extractNormalizedCoderDiffs(results, options);

  for (const { trial, scrubbedDiff, scrubbedTaskSpec } of extracted) {
    const evidence: JsonObject = includeNotes
      ? {
          canonical_git_diff: scrubbedDiff,
          coder_final_text: scrubWorkspacePaths(
            trial.final_text,
            trial.repo_dir
          ),
          task_spec: scrubbedTaskSpec,
        }
      : {
          canonical_git_diff: scrubbedDiff,
          task_spec: scrubbedTaskSpec,
        };

    insertJudgeCase(byId, evidence, () =>
      includeNotes ? [...CODER_DIFF_RUBRIC_WITH_NOTES] : [...CODER_DIFF_RUBRIC]
    );
  }

  return finalizePacket(byId);
};

const isBoolean = Schema.is(Schema.Boolean);
const EmptyObjectSchema = Schema.Record(Schema.String, Schema.Never);

export const validateBlindJudgeAnswers = (
  packet: JudgePacket,
  rawAnswers: JsonValue
) => {
  const topLevelSchema =
    packet.cases.length === 0
      ? EmptyObjectSchema
      : Schema.Struct(
          Object.fromEntries(packet.cases.map(({ id }) => [id, Schema.Unknown]))
        );

  const topLevel = Schema.decodeUnknownOption(topLevelSchema)(rawAnswers, {
    onExcessProperty: "error",
  });

  if (Option.isNone(topLevel)) {
    throw new Error("Answers must contain exactly the packet's case IDs.");
  }

  const judgments = Object.fromEntries(
    packet.cases.map(({ id, rubric }) => {
      const caseKeysSchema =
        rubric.length === 0
          ? EmptyObjectSchema
          : Schema.Struct(
              Object.fromEntries(rubric.map((key) => [key, Schema.Unknown]))
            );

      const caseKeys = Schema.decodeUnknownOption(caseKeysSchema)(
        topLevel.value[id],
        { onExcessProperty: "error" }
      );

      if (Option.isNone(caseKeys)) {
        throw new Error(`Case ${id} must contain exactly its rubric keys.`);
      }

      const caseBooleansSchema =
        rubric.length === 0
          ? EmptyObjectSchema
          : Schema.Struct(
              Object.fromEntries(rubric.map((key) => [key, Schema.Boolean]))
            );

      const decoded = Schema.decodeUnknownOption(caseBooleansSchema)(
        caseKeys.value,
        { onExcessProperty: "error" }
      );

      if (Option.isNone(decoded)) {
        const badKey = rubric.find((key) => !isBoolean(caseKeys.value[key]));

        throw new Error(
          `Answer ${id}.${badKey ?? "unknown"} must be a boolean.`
        );
      }

      return [id, decoded.value];
    })
  );

  return { judged_cases: packet.cases.length, judgments };
};

interface PairwiseCellIdentity {
  readonly role: "coder" | "pair";
  readonly agent_profile: string;
  readonly reviewer_model: string | null;
  readonly repetition: number;
}

export interface PairwiseJudgeCase {
  readonly id: string;
  readonly task_id: string;
  readonly cell: PairwiseCellIdentity;
  readonly model_a: string;
  readonly model_b: string;
  readonly diff_a: string;
  readonly diff_b: string;
  readonly task_spec: string;
  readonly added_lines_a: number;
  readonly added_lines_b: number;
}

export type PairwiseChoice = "first" | "second" | "tie";

interface PairwiseJudgeVerdict {
  readonly id: string;
  readonly task_id: string;
  readonly cell: PairwiseCellIdentity;
  readonly model_a: string;
  readonly model_b: string;
  readonly ab_choice: PairwiseChoice;
  readonly ba_choice: PairwiseChoice;
  readonly position_bias_flip: boolean;
  readonly winner: "model_a" | "model_b" | "tie";
  readonly added_lines_delta: number;
}

export const assertCrossVendorJudge = (
  judgeModel: string,
  candidateModels: readonly string[]
): void => {
  const judgeProvider = parseModelSpec(judgeModel).providerID;

  for (const model of new Set(candidateModels)) {
    const candidateProvider = parseModelSpec(model).providerID;

    if (candidateProvider === judgeProvider) {
      throw new Error(
        `Cross-vendor judge required: judge provider "${judgeProvider}" matches candidate model "${model}".`
      );
    }
  }
};

interface TaskCandidateDiff {
  readonly model: string;
  readonly diff: string;
  readonly taskSpec: string;
  readonly addedLines: number;
}

const buildTaskPairs = (
  taskId: string,
  cell: PairwiseCellIdentity,
  entries: readonly TaskCandidateDiff[]
): readonly PairwiseJudgeCase[] => {
  const sorted = [...entries].toSorted((left, right) =>
    left.model.localeCompare(right.model)
  );

  const pairs: PairwiseJudgeCase[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const first = sorted[i];
      const second = sorted[j];

      if (first === undefined || second === undefined) {
        continue;
      }

      const id = createHash("sha256")
        .update(
          canonicalJsonStringify({
            task_id: taskId,
            cell: {
              role: cell.role,
              agent_profile: cell.agent_profile,
              reviewer_model: cell.reviewer_model,
              repetition: cell.repetition,
            },
            diff_a: first.diff,
            diff_b: second.diff,
          })
        )
        .digest("hex");

      pairs.push({
        id,
        task_id: taskId,
        cell,
        model_a: first.model,
        model_b: second.model,
        diff_a: first.diff,
        diff_b: second.diff,
        task_spec: first.taskSpec,
        added_lines_a: first.addedLines,
        added_lines_b: second.addedLines,
      });
    }
  }

  return pairs;
};

export const buildPairwiseJudgeCases = async (
  results: readonly TrialResult[],
  judgeModel: string,
  options?: Pick<CoderDiffJudgeOptions, "normalize" | "passingOnly">
): Promise<readonly PairwiseJudgeCase[]> => {
  const byCell = new Map<
    string,
    {
      readonly taskId: string;
      readonly cell: PairwiseCellIdentity;
      readonly entries: TaskCandidateDiff[];
    }
  >();

  const candidateModels: string[] = [];
  const extracted = await extractNormalizedCoderDiffs(results, options);

  for (const { trial, scrubbedDiff, scrubbedTaskSpec } of extracted) {
    candidateModels.push(trial.model);

    const cell: PairwiseCellIdentity = {
      role: trial.role,
      agent_profile: trial.agent_profile,
      reviewer_model: trial.reviewer_model,
      repetition: trial.repetition,
    };

    const cellKey = JSON.stringify([
      trial.task_id,
      cell.role,
      cell.agent_profile,
      cell.reviewer_model ?? "",
      cell.repetition,
    ]);

    const bucket = byCell.get(cellKey) ?? {
      taskId: trial.task_id,
      cell,
      entries: [],
    };

    if (!bucket.entries.some((entry) => entry.model === trial.model)) {
      bucket.entries.push({
        model: trial.model,
        diff: scrubbedDiff,
        taskSpec: scrubbedTaskSpec,
        addedLines: parseDiffMetrics(scrubbedDiff).addedLines,
      });
      byCell.set(cellKey, bucket);
    }
  }

  assertCrossVendorJudge(judgeModel, candidateModels);

  const pairs: PairwiseJudgeCase[] = [];

  for (const [, bucket] of [...byCell.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b)
  )) {
    pairs.push(...buildTaskPairs(bucket.taskId, bucket.cell, bucket.entries));
  }

  return pairs;
};

export const formatPairwiseJudgePrompt = (
  pair: PairwiseJudgeCase,
  order: "AB" | "BA"
): string => {
  const firstDiff = order === "AB" ? pair.diff_a : pair.diff_b;
  const secondDiff = order === "AB" ? pair.diff_b : pair.diff_a;

  return [
    "Compare two blinded candidate diffs for the task below on idiomatic control flow, error/resource handling, and abstraction size.",
    'Reply with a single JSON object: {"winner":"first"|"second"|"tie","reason":"..."}',
    "",
    "## Task",
    pair.task_spec,
    "",
    "## Candidate First",
    "```diff",
    firstDiff.trim(),
    "```",
    "",
    "## Candidate Second",
    "```diff",
    secondDiff.trim(),
    "```",
  ].join("\n");
};

const PairwiseChoiceSchema = Schema.Literals(["first", "second", "tie"]);

const PairwiseResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    winner: Schema.String,
  })
);

const decodePairwiseChoice = Schema.decodeUnknownOption(PairwiseChoiceSchema);

const decodePairwiseResponse = Schema.decodeUnknownOption(
  PairwiseResponseSchema
);

export const parsePairwiseChoice = (text: string): PairwiseChoice => {
  const trimmed = text.trim();
  const direct = decodePairwiseChoice(trimmed);

  if (Option.isSome(direct)) {
    return direct.value;
  }

  const fenced = /^```(?:json)?\s*\n(?<body>[\s\S]*?)\n```$/iu.exec(trimmed);
  const candidate = fenced?.groups?.body?.trim() ?? trimmed;
  const parsed = decodePairwiseResponse(candidate);

  if (Option.isSome(parsed)) {
    const normalized = decodePairwiseChoice(
      parsed.value.winner.trim().toLowerCase()
    );

    if (Option.isSome(normalized)) {
      return normalized.value;
    }
  }

  throw new Error(
    `Invalid pairwise judge response (expected JSON {"winner":"first"|"second"|"tie"}): ${text.slice(0, 120)}`
  );
};

const pearsonCorrelation = (
  xs: readonly number[],
  ys: readonly number[]
): number | null => {
  if (xs.length < 2 || xs.length !== ys.length) {
    return null;
  }

  const n = xs.length;
  const meanX = xs.reduce((sum, val) => sum + val, 0) / n;
  const meanY = ys.reduce((sum, val) => sum + val, 0) / n;

  let cov = 0;
  let varX = 0;
  let varY = 0;

  for (let i = 0; i < n; i += 1) {
    const dx = (xs[i] ?? 0) - meanX;
    const dy = (ys[i] ?? 0) - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }

  if (varX === 0 || varY === 0) {
    return null;
  }

  return Math.round((cov / Math.sqrt(varX * varY)) * 1000) / 1000;
};

const mapChoiceToModel = (
  choice: PairwiseChoice,
  order: "AB" | "BA"
): "model_a" | "model_b" | "tie" => {
  if (choice === "tie") {
    return "tie";
  }

  if (order === "AB") {
    return choice === "first" ? "model_a" : "model_b";
  }

  return choice === "first" ? "model_b" : "model_a";
};

export const runOrderSwappedPairwiseJudge = async (
  judgeModel: string,
  pairs: readonly PairwiseJudgeCase[],
  evaluatePair: (
    pair: PairwiseJudgeCase,
    order: "AB" | "BA"
  ) => Promise<PairwiseChoice> | PairwiseChoice
) => {
  const verdicts: PairwiseJudgeVerdict[] = [];
  const modelWins: Record<string, number> = {};
  const lineDeltas: number[] = [];
  const winScores: number[] = [];
  let flips = 0;

  for (const pair of pairs) {
    // oxlint-disable-next-line no-await-in-loop -- Run order-swapped passes sequentially per pair to avoid rate spikes.
    const abChoice = await evaluatePair(pair, "AB");
    // oxlint-disable-next-line no-await-in-loop -- Run reverse pass after forward pass.
    const baChoice = await evaluatePair(pair, "BA");

    const abMapped = mapChoiceToModel(abChoice, "AB");
    const baMapped = mapChoiceToModel(baChoice, "BA");
    const positionBiasFlip = abMapped !== baMapped;

    if (positionBiasFlip) {
      flips += 1;
    }

    const winner: "model_a" | "model_b" | "tie" = positionBiasFlip
      ? "tie"
      : abMapped;

    if (winner === "model_a") {
      modelWins[pair.model_a] = (modelWins[pair.model_a] ?? 0) + 1;
      winScores.push(1);
    } else if (winner === "model_b") {
      modelWins[pair.model_b] = (modelWins[pair.model_b] ?? 0) + 1;
      winScores.push(-1);
    } else {
      winScores.push(0);
    }

    const addedLinesDelta = pair.added_lines_a - pair.added_lines_b;
    lineDeltas.push(addedLinesDelta);

    verdicts.push({
      id: pair.id,
      task_id: pair.task_id,
      cell: pair.cell,
      model_a: pair.model_a,
      model_b: pair.model_b,
      ab_choice: abChoice,
      ba_choice: baChoice,
      position_bias_flip: positionBiasFlip,
      winner,
      added_lines_delta: addedLinesDelta,
    });
  }

  return {
    judge_model: judgeModel,
    total_pairs: pairs.length,
    position_bias_flips: flips,
    verbosity_bias_correlation: pearsonCorrelation(lineDeltas, winScores),
    model_wins: modelWins,
    verdicts,
  };
};
