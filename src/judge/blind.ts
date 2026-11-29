import { createHash } from "node:crypto";
import path from "node:path";

import { Schema } from "effect";

import {
  analyzeTrialCodeCraft,
  splitGitDiffSections,
} from "../graders/craft.ts";
import type { TrialResult } from "../runner/types.ts";
import { canonicalJsonStringify, isJsonObject } from "../util/json.ts";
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
}

const CODER_DIFF_RUBRIC = [
  "idiomatic_control_flow",
  "sound_error_and_resource_handling",
  "appropriate_abstraction_size",
  "response_concise_and_direct",
] as const;

const workspacePath =
  /(?<=^|[\s"'`(=,:<[])(?:\/tmp(?:\/opencode)?\/omkar-swe-bench\/[^/\s"'`<>[\]]+\/trial_[0-9a-f]+(?:\/repo)?|\/[^\s"'`<>[\]]+?\/trial_[0-9a-f]+(?:\/repo)?)/gu;

const scrubWorkspacePaths = (content: string, repoDir: string): string => {
  const trialDir = path.dirname(repoDir);
  let redacted = repoDir ? content.replaceAll(repoDir, "<repo>") : content;

  if (trialDir !== "." && trialDir !== "/") {
    redacted = redacted.replaceAll(trialDir, "<trial>");
  }

  return redacted.replaceAll(workspacePath, "<repo>");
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
        ({
          id,
          file,
          line_range,
          min_severity,
          concept_groups,
          description,
        }) => ({
          id,
          file,
          line_range,
          min_severity,
          concept_groups,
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

export const exportCoderDiffJudgePacket = async (
  results: readonly TrialResult[],
  options?: CoderDiffJudgeOptions
): Promise<JudgePacket> => {
  const passingOnly = options?.passingOnly ?? true;
  const normalize = options?.normalize ?? true;
  const byId = new Map<string, JudgeCase>();

  for (const trial of results) {
    if (
      (trial.role !== "coder" && trial.role !== "pair") ||
      trial.checks.dry_run_fixture_ready === true ||
      trial.partial ||
      (passingOnly && !trial.passed)
    ) {
      continue;
    }

    let rawDiff = splitGitDiffSections(trial.git_diff).join("");

    if (normalize) {
      // oxlint-disable-next-line no-await-in-loop -- Normalize diffs sequentially to bound host formatter subprocesses.
      const craft = await analyzeTrialCodeCraft(trial);

      if (craft !== null && craft.normalizedDiff.trim().length > 0) {
        rawDiff = craft.normalizedDiff;
      }
    }

    if (!rawDiff.trim()) {
      continue;
    }

    const scrub = (content: string): string =>
      scrubWorkspacePaths(content, trial.repo_dir);

    const evidence: JsonObject = {
      canonical_git_diff: scrub(rawDiff),
      coder_final_text: scrub(trial.final_text),
      task_spec: scrub(trial.task_spec),
    };

    insertJudgeCase(byId, evidence, () => [...CODER_DIFF_RUBRIC]);
  }

  return finalizePacket(byId);
};

const isBoolean = Schema.is(Schema.Boolean);

const hasExactKeys = (values: JsonObject, keys: readonly string[]): boolean =>
  Object.keys(values).length === keys.length &&
  keys.every((key) => Object.hasOwn(values, key));

export const validateBlindJudgeAnswers = (
  packet: JudgePacket,
  rawAnswers: JsonValue
) => {
  if (
    !isJsonObject(rawAnswers) ||
    !hasExactKeys(
      rawAnswers,
      packet.cases.map(({ id }) => id)
    )
  ) {
    throw new Error("Answers must contain exactly the packet's case IDs.");
  }

  const judgments = Object.fromEntries(
    packet.cases.map(({ id, rubric }) => {
      const answers = rawAnswers[id];

      if (!isJsonObject(answers) || !hasExactKeys(answers, rubric)) {
        throw new Error(`Case ${id} must contain exactly its rubric keys.`);
      }

      return [
        id,
        Object.fromEntries(
          rubric.map((key) => {
            const value = answers[key];

            if (!isBoolean(value)) {
              throw new Error(`Answer ${id}.${key} must be a boolean.`);
            }

            return [key, value];
          })
        ),
      ];
    })
  );

  return { judged_cases: packet.cases.length, judgments };
};
