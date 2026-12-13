import { expect } from "bun:test";

import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageIdle,
  SessionMessageUser,
} from "@opencode/client";

import { parseShellScript } from "../../src/ast/bash.ts";
import type {
  Evidence,
  GitState,
  GradeResult,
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

export const reviewerAssistant = (
  content: SessionMessageAssistant["content"],
  variant = "high",
  finish: NonNullable<SessionMessageAssistant["finish"]> = "stop"
): SessionMessageAssistant => {
  if (variant) {
    return assistantMessage(content, {
      agent: "code-reviewer",
      modelID: "review",
      finish,
      variant,
    });
  }

  return assistantMessage(content, {
    agent: "code-reviewer",
    modelID: "review",
    finish,
  });
};

export const userMessage = (text: string): SessionMessageUser => ({
  id: "synthetic-user",
  type: "user",
  text,
  time: { created: 1 },
});

export const idleMessage = (
  outcome: SessionMessageIdle["outcome"] = "succeeded"
): SessionMessageIdle => ({
  id: "synthetic-idle",
  type: "idle",
  outcome,
  time: { created: 2 },
});

export const expectChecksPass = (grade: GradeResult): void => {
  expect(
    Object.entries(grade.checks).flatMap(([name, passed]) =>
      passed ? [] : [name]
    )
  ).toEqual([]);
  expect(grade.passed).toBe(true);
};

export const expectCheckFails = (
  grade: GradeResult,
  checkName: string
): void => {
  expect(grade.checks[checkName]).toBe(false);
  expect(grade.passed).toBe(false);
};
