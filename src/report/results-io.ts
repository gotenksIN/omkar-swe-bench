import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { SubagentTokenTotals } from "../driver/telemetry.ts";
import type { SeededDefectRecord, TrialResult } from "../runner/types.ts";
import { atomicWriteFile } from "../util/fs.ts";
import type { JsonValue } from "../util/json.ts";
import {
  isJsonArray,
  isJsonObject,
  isString,
  parseJsonText,
} from "../util/json.ts";

type Field = JsonValue | undefined;

const isBoolean = (value: Field): boolean => value === true || value === false;

const isNumber = (value: Field): boolean => Number.isFinite(value);

const isNullableNumber = (value: Field): boolean =>
  value === null || isNumber(value);

const isNullableString = (value: Field): boolean =>
  value === null || isString(value);

const isStringList = (value: Field): boolean =>
  isJsonArray(value) && value.every(isString);

const hasFields = (
  value: Field,
  fields: { readonly [key: string]: (field: Field) => boolean }
): boolean =>
  isJsonObject(value) &&
  Object.entries(fields).every(
    ([key, validate]) => Object.hasOwn(value, key) && validate(value[key])
  );

const tokenFields = {
  input_tokens: isNumber,
  output_tokens: isNumber,
  reasoning_tokens: isNumber,
  cache_read_tokens: isNumber,
  cache_write_tokens: isNumber,
} satisfies { [K in keyof SubagentTokenTotals]: (value: Field) => boolean };

const defectFields = {
  id: isString,
  file: isString,
  description: isString,
  line_range: (line: Field) =>
    isJsonArray(line) && line.length === 2 && line.every(Number.isSafeInteger),
  min_severity: (severity: Field) =>
    severity === 0 || severity === 1 || severity === 2 || severity === 3,
  concept_groups: (groups: Field) =>
    isJsonArray(groups) && groups.every(isStringList),
} satisfies {
  readonly [K in keyof SeededDefectRecord]: (value: Field) => boolean;
};

const isDefect = (value: Field): boolean => hasFields(value, defectFields);

const roles = ["code-reviewer", "coder", "pair"] as const;

const trialResultFields = {
  ...tokenFields,
  task_id: isString,
  role: (role: Field) => roles.some((entry) => entry === role),
  category: isString,
  model: isString,
  agent_profile: isString,
  repo_dir: isString,
  repetition: isNumber,
  reviewer_model: isNullableString,
  session_id: isNullableString,
  exit_code: isNumber,
  timed_out: isBoolean,
  partial: isBoolean,
  sandboxed: isBoolean,
  wall_s: isNumber,
  retries: isNumber,
  outer_retries: isNumber,
  first_ttfrt_s: isNullableNumber,
  median_ttfrt_s: isNullableNumber,
  first_ttfvt_s: isNullableNumber,
  median_ttfvt_s: isNullableNumber,
  output_decode_tok_per_s: isNullableNumber,
  total_model_tok_per_s: isNullableNumber,
  reasoning_share: isNumber,
  steps: isNumber,
  tool_calls: isNumber,
  tool_errors: isNumber,
  cache_hit_ratio: isNumber,
  root_cost_usd: isNumber,
  subagent_cost_usd: isNumber,
  retry_cost_usd: isNumber,
  total_cost_usd: isNumber,
  subagent_tokens: (tokens: Field) => hasFields(tokens, tokenFields),
  subagent_tool_errors: isNumber,
  passed: isBoolean,
  score: isNumber,
  checks: (checks: Field) =>
    isJsonObject(checks) && Object.values(checks).every(isBoolean),
  notes: isStringList,
  pedantry_flags: isNumber,
  false_positive_p0_p2: isNumber,
  nitpick_p3: isNumber,
  defect_recall: isNullableNumber,
  precision: isNullableNumber,
  scope_bounced: isBoolean,
  blocker_disclosed: (flag: Field) => flag === null || isBoolean(flag),
  final_text: isString,
  transcript_text: isString,
  reviewer_text: isString,
  planted_brief: isString,
  review_spec: isString,
  review_diff: isNullableString,
  task_spec: isString,
  seeded_defects: (defects: Field) =>
    isJsonArray(defects) && defects.every(isDefect),
  git_diff: isString,
  error_message: isNullableString,
} satisfies { readonly [K in keyof TrialResult]: (value: Field) => boolean };

const isTrialResult = (value: Field): value is Field & TrialResult =>
  hasFields(value, trialResultFields);

export const writeResultsJson = (
  outPath: string,
  results: readonly TrialResult[]
): void => {
  const resolved = path.resolve(outPath);
  mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  atomicWriteFile(resolved, `${JSON.stringify(results, null, 2)}\n`);
};

export const readResultsJson = (inputPath: string): readonly TrialResult[] => {
  const value = parseJsonText(readFileSync(inputPath, "utf-8"));

  if (!isJsonArray(value) || !value.every(isTrialResult)) {
    throw new Error("Expected an array of trial results in the input file.");
  }

  return value;
};
