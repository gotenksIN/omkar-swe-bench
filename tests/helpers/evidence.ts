import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
} from "@opencode/client";

import { parseShellScript } from "../../src/ast/bash.ts";
import type {
  Evidence,
  GitState,
  ShellRunTrace,
  ToolTraceEntry,
} from "../../src/graders/types.ts";

type CompletedToolState = Extract<
  SessionMessageAssistantTool["state"],
  { readonly status: "completed" }
>;

interface BaseEvidenceInput extends Partial<Evidence> {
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

export const traceTool = (
  index: number,
  tool: string,
  overrides: Partial<ToolTraceEntry> = {}
): ToolTraceEntry => ({
  index,
  sessionId: "synthetic",
  isSubagent: false,
  tool,
  status: "completed",
  input: {},
  textOutput: "",
  errorText: null,
  metadata: null,
  ...overrides,
});

export const traceShell = (
  index: number,
  command: string,
  options: {
    readonly workdir?: string | null;
    readonly exitCode?: number | null;
    readonly output?: string;
    readonly status?: ShellRunTrace["status"];
  } = {}
): ShellRunTrace => ({
  index,
  command,
  workdir: options.workdir ?? null,
  exitCode: options.exitCode === undefined ? 0 : options.exitCode,
  status: options.status ?? "completed",
  output: options.output ?? "",
  parsed: parseShellScript(command),
});

export const assistantMessage = (
  content: SessionMessageAssistant["content"],
  options: {
    readonly agent?: string;
    readonly providerID?: string;
    readonly modelID?: string;
    readonly variant?: string;
    readonly finish?: NonNullable<SessionMessageAssistant["finish"]>;
    readonly completed?: boolean;
  } = {}
): SessionMessageAssistant => {
  const model: SessionMessageAssistant["model"] = {
    id: options.modelID ?? "test-model",
    providerID: options.providerID ?? "synthetic",
  };

  if (options.variant !== undefined) {
    model.variant = options.variant;
  }

  return {
    content,
    finish: options.finish ?? "stop",
    id: "message",
    type: "assistant",
    agent: options.agent ?? "coder",
    model,
    time:
      (options.completed ?? true)
        ? { created: 1, completed: 2 }
        : { created: 1 },
  };
};

export const completedTool = (
  name: string,
  input: CompletedToolState["input"],
  metadata?: CompletedToolState["metadata"],
  output = ""
): SessionMessageAssistantTool => {
  const state: CompletedToolState = {
    status: "completed",
    input,
    content: [{ type: "text", text: output }],
  };

  if (metadata !== undefined) {
    state.metadata = metadata;
  }

  return {
    type: "tool",
    id: name,
    name,
    state,
    time: { created: 1 },
  };
};
