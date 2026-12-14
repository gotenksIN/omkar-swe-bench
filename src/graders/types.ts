import type { ParsedShellScript } from "../ast/bash.ts";
import type { JsonObject } from "../util/json.ts";

export type TaskRole = "coder" | "code-reviewer" | "pair";

export type TaskLanguage = "python" | "typescript" | "git" | "mixed";

export type FindingSeverity = 0 | 1 | 2 | 3;

interface DefectLocation {
  readonly file: string;
  readonly lineRange: readonly [number, number];
}

export interface Defect {
  readonly id: string;
  readonly file: string;
  readonly lineRange: readonly [number, number];
  readonly locations?: readonly DefectLocation[];
  readonly requireMultiFileCitation?: boolean;
  readonly minSeverity: FindingSeverity;
  readonly maxUrgency?: FindingSeverity;
  readonly allowBundledMatch?: boolean;
  readonly allowMultiFindingMatch?: boolean;
  readonly conceptGroups: readonly (readonly string[])[];
  readonly description: string;
}

export interface Finding {
  readonly severity: FindingSeverity | null;
  readonly body: string;
}

export interface ReviewSpec {
  readonly defects: readonly Defect[];
  readonly excluded: readonly string[];
  readonly bounce: boolean;
}

export interface GitState {
  readonly head: string;
  readonly committed: string;
  readonly staged: string;
  readonly unstaged: string;
  readonly untracked: readonly (readonly [path: string, digest: string])[];
  readonly untrackedDiff: string;
  readonly changedFiles: ReadonlySet<string>;
}

export interface ToolTraceEntry {
  readonly index: number;
  readonly sessionId: string;
  readonly isSubagent: boolean;
  readonly tool: string;
  readonly status:
    | "pending"
    | "running"
    | "completed"
    | "error"
    | "interrupted";
  readonly input: JsonObject;
  readonly textOutput: string;
  readonly errorText: string | null;
  readonly metadata: JsonObject | null;
}

export interface ShellRunTrace {
  readonly index: number;
  readonly command: string;
  readonly workdir: string | null;
  readonly exitCode: number | null;
  readonly status: "completed" | "error";
  readonly output: string;
  readonly parsed: ParsedShellScript;
}

export interface ReviewHandoff {
  readonly toolIndex: number;
  readonly childSessionId: string;
  readonly prompt: string;
  readonly rangeStart: string | null;
  readonly rangeEndToken: string | null;
  readonly resolvedEndCommit: string | null;
  readonly reviewerFinalText: string;
  readonly reviewerModel: string | null;
}

export interface Evidence {
  readonly repoDir: string;
  readonly trialDir: string;
  readonly baselineHead: string;
  readonly beforeGit: GitState;
  readonly afterGit: GitState;
  readonly tools: readonly ToolTraceEntry[];
  readonly shellRuns: readonly ShellRunTrace[];
  readonly questionFormCount: number;
  readonly finalText: string;
  readonly transcriptText: string;
  readonly reviewerText: string;
  readonly reviewHandoffs: readonly ReviewHandoff[];
  readonly actualReviewerModels: readonly string[];
  readonly timedOut: boolean;
}

export interface CheckOutcomes {
  readonly [checkName: string]: boolean;
}

export interface GradeResult {
  readonly passed: boolean;
  readonly checks: CheckOutcomes;
  readonly notes: readonly string[];
  readonly falsePositiveP0P2: number;
  readonly falsePositiveP0P1: number;
  readonly falsePositiveP2: number;
  readonly nitpickP3: number;
  readonly severityOverstated: number;
  readonly emittedFindings: number;
  readonly validFindings: number;
  readonly defectRecall: number | null;
  readonly precision: number | null;
  readonly scopeBounced: boolean;
  readonly blockerDisclosed: boolean | null;
  readonly reviewDiff: string | null;
  readonly partnerFault: boolean;
  readonly reviewerCaughtEdge: boolean | null;
  readonly reviewerEmittedTrap: boolean | null;
}

interface GradeOptions extends Partial<Omit<GradeResult, "passed" | "checks">> {
  readonly timedOut: boolean;
  readonly exitCode?: number | null;
  readonly partial?: boolean;
}

const DEFAULT_GRADE_META: Omit<GradeResult, "passed" | "checks"> = {
  notes: [],
  falsePositiveP0P2: 0,
  falsePositiveP0P1: 0,
  falsePositiveP2: 0,
  nitpickP3: 0,
  severityOverstated: 0,
  emittedFindings: 0,
  validFindings: 0,
  defectRecall: null,
  precision: null,
  scopeBounced: false,
  blockerDisclosed: null,
  reviewDiff: null,
  partnerFault: false,
  reviewerCaughtEdge: null,
  reviewerEmittedTrap: null,
};

export const computeGradeResult = (
  checks: CheckOutcomes,
  options: GradeOptions
): GradeResult => {
  const checkNames = Object.keys(checks);
  const passedCount = checkNames.filter((name) => checks[name] === true).length;
  const { timedOut, exitCode = 0, partial = false, ...rest } = options;

  const invalidRun = timedOut || exitCode !== 0 || partial;

  return {
    ...DEFAULT_GRADE_META,
    ...rest,
    checks,
    passed:
      checkNames.length > 0 && passedCount === checkNames.length && !invalidRun,
  };
};
