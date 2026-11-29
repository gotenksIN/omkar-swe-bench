import type { Evidence, GitState } from "../../src/graders/types.ts";

export interface BaseEvidenceInput extends Partial<Evidence> {
  readonly repoDir: string;
  readonly trialDir: string;
  readonly baselineHead: string;
  readonly beforeGit: GitState;
}

export const baseEvidence = (input: BaseEvidenceInput): Evidence => ({
  tools: [],
  shellRuns: [],
  questionFormCount: 0,
  finalText: "",
  transcriptText: "",
  reviewerText: "",
  reviewHandoffs: [],
  actualReviewerModels: [],
  timedOut: false,
  ...input,
  afterGit: input.afterGit ?? input.beforeGit,
});
