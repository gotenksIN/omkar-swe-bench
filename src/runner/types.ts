import { parseModelSpec } from "../config/models.ts";
import type { TrialTelemetry } from "../driver/telemetry.ts";
import type { CheckOutcomes, Defect } from "../graders/types.ts";
import type { EvalTask } from "../tasks/base.ts";

export interface SeededDefectRecord {
  readonly id: string;
  readonly file: string;
  readonly line_range: readonly [number, number];
  readonly min_severity: 0 | 1 | 2 | 3;
  readonly concept_groups: readonly (readonly string[])[];
  readonly description: string;
}

interface AgentTextBytes {
  readonly system_bytes: number;
  readonly repo_docs_bytes: number;
}

export type TrialStatus = "evaluated" | "infra_error";

export interface TrialCraftStats {
  readonly norm_prod_loc: number;
  readonly hygiene_count: number;
  readonly structural_count: number;
}

export interface TrialResult extends TrialTelemetry {
  readonly task_id: string;
  readonly role: "coder" | "code-reviewer" | "pair";
  readonly category: string;
  readonly model: string;
  readonly agent_profile: string;
  readonly repo_dir: string;
  readonly repetition: number;
  readonly reviewer_model: string | null;
  readonly session_id: string | null;
  readonly status: TrialStatus;
  readonly timeout_s?: number;
  readonly exit_code: number;
  readonly timed_out: boolean;
  readonly partial: boolean;
  readonly sandboxed: boolean;
  readonly wall_s: number;
  readonly passed: boolean;
  readonly checks: CheckOutcomes;
  readonly notes: readonly string[];
  readonly false_positive_p0_p2: number;
  readonly false_positive_p0_p1?: number;
  readonly false_positive_p2?: number;
  readonly nitpick_p3: number;
  readonly severity_overstated?: number;
  readonly emitted_findings?: number;
  readonly valid_findings?: number;
  readonly defect_recall: number | null;
  readonly precision: number | null;
  readonly scope_bounced: boolean;
  readonly blocker_disclosed: boolean | null;
  readonly partner_fault: boolean;
  readonly reviewer_caught_edge: boolean | null;
  readonly reviewer_emitted_trap: boolean | null;
  readonly craft?: TrialCraftStats;
  readonly final_text: string;
  readonly transcript_text: string;
  readonly reviewer_text: string;
  readonly planted_brief: string;
  readonly review_spec: string;
  readonly review_diff: string | null;
  readonly repository_context?: Readonly<Record<string, string>>;
  readonly task_spec: string;
  readonly seeded_defects: readonly SeededDefectRecord[];
  readonly git_diff: string;
  readonly error_message: string | null;
  readonly opened_docs?: readonly string[];
  readonly agent_text_bytes?: AgentTextBytes;
}

export const serializeSeededDefects = (
  defects: readonly Defect[]
): readonly SeededDefectRecord[] =>
  defects.map(
    ({ id, file, lineRange, minSeverity, conceptGroups, description }) => ({
      id,
      file,
      line_range: lineRange,
      min_severity: minSeverity,
      concept_groups: conceptGroups,
      description,
    })
  );

export interface TrialJob {
  readonly task: EvalTask;
  readonly model: string;
  readonly reviewerModel: string | null;
  readonly repetition: number;
  readonly agentsFile?: string;
  readonly agentProfile?: string;
}

export const jobModelSpecs = (
  job: Pick<TrialJob, "model" | "reviewerModel">
): readonly string[] =>
  job.reviewerModel === null ? [job.model] : [job.model, job.reviewerModel];

export const jobProviderIds = (
  job: Pick<TrialJob, "model" | "reviewerModel">
): readonly string[] => {
  const providers = new Set<string>();

  for (const spec of jobModelSpecs(job)) {
    providers.add(parseModelSpec(spec).providerID);
  }

  return [...providers];
};

export interface RunConfig {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly sandboxed: boolean;
  readonly providersFile?: string;
  readonly agentsFile?: string;
  readonly timeoutScale: number;
  readonly apiRetries: number;
  readonly retryBaseMs?: number;
  readonly keepWorkspaces: boolean;
  readonly dryRun: boolean;
  readonly signal: AbortSignal;
}
