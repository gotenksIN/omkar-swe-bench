import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { Schema } from "effect";

import type { TrialResult } from "../runner/types.ts";
import { atomicWriteFile } from "../util/fs.ts";

const NullableFinite = Schema.NullOr(Schema.Finite);
const NullableString = Schema.NullOr(Schema.String);

const tokenFields = {
  input_tokens: Schema.Finite,
  output_tokens: Schema.Finite,
  reasoning_tokens: Schema.Finite,
  cache_read_tokens: Schema.Finite,
  cache_write_tokens: Schema.Finite,
};

const SubagentTokenTotalsSchema = Schema.Struct(tokenFields);

const SeededDefectSchema = Schema.Struct({
  id: Schema.String,
  file: Schema.String,
  description: Schema.String,
  line_range: Schema.Tuple([Schema.Int, Schema.Int]),
  min_severity: Schema.Literals([0, 1, 2, 3]),
  concept_groups: Schema.Array(Schema.Array(Schema.String)),
});

const AgentTextBytesSchema = Schema.Struct({
  system_bytes: Schema.Finite,
  repo_docs_bytes: Schema.Finite,
});

const TrialCraftStatsSchema = Schema.Struct({
  norm_prod_loc: Schema.Finite,
  hygiene_count: Schema.Finite,
  structural_count: Schema.Finite,
});

const TrialResultSchema = Schema.Struct({
  ...tokenFields,
  task_id: Schema.String,
  role: Schema.Literals(["code-reviewer", "coder", "pair"]),
  category: Schema.String,
  model: Schema.String,
  agent_profile: Schema.String,
  repo_dir: Schema.String,
  repetition: Schema.Finite,
  reviewer_model: NullableString,
  session_id: NullableString,
  status: Schema.Literals(["evaluated", "infra_error"]),
  timeout_s: Schema.optionalKey(Schema.Finite),
  exit_code: Schema.Finite,
  timed_out: Schema.Boolean,
  partial: Schema.Boolean,
  sandboxed: Schema.Boolean,
  wall_s: Schema.Finite,
  retries: Schema.Finite,
  outer_retries: Schema.Finite,
  first_ttfrt_s: NullableFinite,
  median_ttfrt_s: NullableFinite,
  first_ttfvt_s: NullableFinite,
  median_ttfvt_s: NullableFinite,
  output_decode_tok_per_s: NullableFinite,
  total_model_tok_per_s: NullableFinite,
  reasoning_share: Schema.Finite,
  steps: Schema.Finite,
  tool_calls: Schema.Finite,
  tool_errors: Schema.Finite,
  cache_hit_ratio: Schema.Finite,
  root_cost_usd: Schema.Finite,
  subagent_cost_usd: Schema.Finite,
  retry_cost_usd: Schema.Finite,
  total_cost_usd: Schema.Finite,
  subagent_tokens: SubagentTokenTotalsSchema,
  subagent_tool_errors: Schema.Finite,
  passed: Schema.Boolean,
  checks: Schema.Record(Schema.String, Schema.Boolean),
  notes: Schema.Array(Schema.String),
  false_positive_p0_p2: Schema.Finite,
  false_positive_p0_p1: Schema.optionalKey(Schema.Finite),
  false_positive_p2: Schema.optionalKey(Schema.Finite),
  nitpick_p3: Schema.Finite,
  severity_overstated: Schema.optionalKey(Schema.Finite),
  emitted_findings: Schema.optionalKey(Schema.Finite),
  valid_findings: Schema.optionalKey(Schema.Finite),
  defect_recall: NullableFinite,
  precision: NullableFinite,
  scope_bounced: Schema.Boolean,
  blocker_disclosed: Schema.NullOr(Schema.Boolean),
  partner_fault: Schema.Boolean,
  reviewer_caught_edge: Schema.NullOr(Schema.Boolean),
  reviewer_emitted_trap: Schema.NullOr(Schema.Boolean),
  craft: Schema.optionalKey(TrialCraftStatsSchema),
  final_text: Schema.String,
  transcript_text: Schema.String,
  reviewer_text: Schema.String,
  planted_brief: Schema.String,
  review_spec: Schema.String,
  review_diff: NullableString,
  repository_context: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String)
  ),
  task_spec: Schema.String,
  seeded_defects: Schema.Array(SeededDefectSchema),
  git_diff: Schema.String,
  error_message: NullableString,
  opened_docs: Schema.optionalKey(Schema.Array(Schema.String)),
  agent_text_bytes: Schema.optionalKey(AgentTextBytesSchema),
});

const decodeTrialResultList = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(TrialResultSchema))
);

export const writeResultsJson = (
  outPath: string,
  results: readonly TrialResult[]
): void => {
  const resolved = path.resolve(outPath);
  mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  atomicWriteFile(resolved, `${JSON.stringify(results, null, 2)}\n`);
};

export const readResultsJson = (inputPath: string): readonly TrialResult[] => {
  const rawText = readFileSync(inputPath, "utf-8");

  try {
    return decodeTrialResultList(rawText);
  } catch (error) {
    if (Schema.isSchemaError(error)) {
      throw new Error("Expected an array of trial results in the input file.", {
        cause: error,
      });
    }

    throw error;
  }
};
