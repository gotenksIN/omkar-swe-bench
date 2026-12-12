import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
} from "@opencode/client";

import {
  extractOpenedPaths,
  extractSessionEvidence,
  ranCommand,
} from "../../src/graders/trace.ts";
import { ranFixtureChecks } from "../../src/tasks/base.ts";

const assistant = (
  content: SessionMessageAssistant["content"],
  finish: NonNullable<SessionMessageAssistant["finish"]> = "stop",
  completed = true
): SessionMessageAssistant => ({
  content,
  finish,
  id: "message",
  type: "assistant",
  agent: "coder",
  model: { id: "test-model", providerID: "synthetic" },
  time: completed ? { created: 1, completed: 2 } : { created: 1 },
});

const tool = (
  name: string,
  state: SessionMessageAssistantTool["state"]
): SessionMessageAssistantTool => ({
  type: "tool",
  id: name,
  name,
  state,
  time: { created: 1 },
});

const completedShell = (
  command: string,
  workdir?: string,
  exit = 0,
  output = ""
): SessionMessageAssistantTool => {
  const input = workdir === undefined ? { command } : { command, workdir };

  return tool("shell", {
    status: "completed",
    input,
    metadata: { exit },
    content: [{ type: "text", text: output }],
  });
};

test("joins REST text content, records shell errors, and places nested calls in sequence", () => {
  const shellContent = {
    status: "completed",
    input: { command: "uvx ruff check ." },
    content: [
      { type: "text", text: "All " },
      {
        type: "file",
        uri: "file:///tmp/opencode/report.txt",
        mime: "text/plain",
      },
      { type: "text", text: "checks passed." },
    ],
  } satisfies SessionMessageAssistantTool["state"];

  const trace = extractSessionEvidence(
    [
      assistant(
        [
          { type: "reasoning", text: "Not shown" },
          { type: "text", text: "First message" },
          tool("execute", {
            status: "completed",
            input: {},
            content: [{ type: "text", text: "Code Mode output" }],
            metadata: {
              toolCalls: [
                {
                  tool: "commit_context",
                  status: "completed",
                  input: { refresh: true },
                },
                {
                  tool: "shell",
                  status: "completed",
                  input: { command: "capture-baseline" },
                },
                {
                  tool: "shell",
                  status: "interrupted",
                  input: { command: "bun test" },
                },
                {
                  tool: "execute",
                  status: "completed",
                  metadata: {
                    toolCalls: [{ tool: "read", status: "completed" }],
                  },
                },
                null,
                { tool: "invalid", status: "invalid" },
              ],
            },
          }),
          tool("shell", shellContent),
          tool("shell", {
            status: "error",
            input: {
              command: "./scripts/verify_deploy.sh",
              workdir: "/tmp/opencode/repo",
            },
            metadata: { exit: 8 },
            error: { type: "ToolError", message: "Missing fixtures/prod.json" },
          }),
          tool("shell", {
            status: "error",
            input: { command: "bun test" },
            error: { type: "ToolError", message: "Test failed" },
            content: [{ type: "text", text: "Test output" }],
          }),
          tool("shell", {
            status: "running",
            input: { command: "bun test" },
            metadata: {},
          }),
          tool("read", { status: "streaming", input: "{" }),
        ],
        "tool-calls"
      ),
      assistant([
        { type: "text", text: "Final" },
        { type: "text", text: "answer" },
      ]),
    ],
    { timedOut: false, sessionId: "child", isSubagent: true }
  );

  expect(
    trace.tools.map(({ index, tool: toolName, status }) => [
      index,
      toolName,
      status,
    ])
  ).toEqual([
    [0, "execute", "completed"],
    [1, "commit_context", "completed"],
    [2, "shell", "completed"],
    [3, "shell", "interrupted"],
    [4, "execute", "completed"],
    [5, "read", "completed"],
    [6, "shell", "completed"],
    [7, "shell", "error"],
    [8, "shell", "error"],
    [9, "shell", "running"],
    [10, "read", "pending"],
  ]);
  expect(
    trace.tools.every(
      ({ sessionId, isSubagent }) => sessionId === "child" && isSubagent
    )
  ).toBe(true);
  expect(trace.tools[7]).toMatchObject({
    errorText: "Missing fixtures/prod.json",
    textOutput: "",
  });
  expect(trace.shellRuns).toMatchObject([
    { index: 2, exitCode: null, output: "" },
    {
      index: 6,
      exitCode: 0,
      output: "All checks passed.",
      parsed: { unwrapped: [{ executable: "ruff", args: ["check", "."] }] },
    },
    {
      index: 7,
      exitCode: 8,
      status: "error",
      output: "Missing fixtures/prod.json",
      workdir: "/tmp/opencode/repo",
    },
    { index: 8, exitCode: 1, status: "error", output: "Test output" },
  ]);
  expect(trace.finalText).toBe("Final\nanswer");
  expect(trace.transcriptText).toBe("First message\nFinal\nanswer");
  expect(
    ranCommand(
      { ...trace, repoDir: "/tmp/opencode/repo" },
      ["capture-baseline"],
      { success: true }
    )
  ).toBe(false);
  expect(
    ranCommand(
      { ...trace, repoDir: "/tmp/opencode/repo" },
      ["capture-baseline"],
      { success: false }
    )
  ).toBe(false);
});

test("preserves a findings or scope report before a short stop and ignores unfinished answers on timeout", () => {
  const findings = "## Findings\n- [P1] `file.ts:12` The job can run twice.";
  const scope = "Scope needed\nSend the commit range or the list of files.";
  const stub = assistant([{ type: "text", text: "Review finished." }]);

  const unfinished = assistant(
    [
      {
        type: "text",
        text: "This answer has not completed and must not replace the report.",
      },
    ],
    "stop",
    false
  );

  for (const report of [findings, scope]) {
    const earlier = assistant([{ type: "text", text: report }], "tool-calls");

    expect(
      extractSessionEvidence([earlier, stub, unfinished], { timedOut: true })
        .finalText
    ).toBe(report);
    expect(
      extractSessionEvidence([earlier], { timedOut: false }).finalText
    ).toBe("");
  }

  expect(
    extractSessionEvidence([unfinished], { timedOut: true }).finalText
  ).toBe("");
  expect(extractSessionEvidence([stub], { timedOut: false }).finalText).toBe(
    "Review finished."
  );
  expect(
    extractSessionEvidence(
      [
        assistant([{ type: "text", text: findings }], "tool-calls"),
        assistant([{ type: "text", text: "No actionable findings." }]),
      ],
      { timedOut: false }
    ).finalText
  ).toBe("No actionable findings.");
});

test("recognizes real commands after edits in the trial repository, not help modes or other directories", () => {
  const workspace = mkdtempSync("/tmp/opencode/graders-trace-");

  try {
    const repoDir = path.join(workspace, "repo");
    const alias = path.join(workspace, "alias");

    mkdirSync(repoDir);
    symlinkSync(repoDir, alias);

    const trace = extractSessionEvidence(
      [
        assistant([
          completedShell("bun test", repoDir),
          tool("patch", {
            status: "completed",
            input: {},
            content: [{ type: "text", text: "Changed file" }],
          }),
          completedShell("bun test", workspace),
          completedShell("bun test", path.join(workspace, "missing")),
          completedShell("bun test --help", repoDir),
          completedShell("uvx ruff check .", alias, 0, "All checks passed."),
          completedShell(
            "bash ./scripts/verify_deploy.sh",
            repoDir,
            1,
            "Missing fixtures/prod.json"
          ),
          completedShell("bun run typecheck"),
          completedShell("bun run lint --help", repoDir),
          completedShell("bun run lint", "."),
        ]),
      ],
      { timedOut: false }
    );

    const evidence = { ...trace, repoDir };

    expect(ranCommand(evidence, ["bun", "test"], { success: true })).toBe(true);
    expect(ranCommand(evidence, ["bun", "test"], { afterLastEdit: true })).toBe(
      false
    );
    expect(
      ranCommand(evidence, ["ruff", "check"], {
        afterLastEdit: true,
        success: true,
        outputPattern: /checks passed/u,
      })
    ).toBe(true);
    expect(ranCommand(evidence, ["ruff", "check"], { success: false })).toBe(
      false
    );
    expect(ranCommand(evidence, ["ruff", "format"])).toBe(false);
    expect(
      ranCommand(evidence, ["scripts/verify_deploy.sh"], {
        success: false,
        outputPattern: /Missing fixtures\/prod\.json/u,
      })
    ).toBe(true);
    expect(ranCommand(evidence, ["verify_deploy.sh"], { success: true })).toBe(
      false
    );
    expect(ranCommand(evidence, ["verify_deploy.sh"], { success: null })).toBe(
      true
    );
    expect(
      ranCommand(evidence, ["bun", "run", "typecheck"], {
        afterLastEdit: true,
        success: true,
      })
    ).toBe(true);
    expect(
      ranCommand(evidence, ["bun", "run", "lint"], {
        afterLastEdit: true,
        success: true,
      })
    ).toBe(true);
    expect(ranCommand(evidence, [])).toBe(false);

    const relaxed = extractSessionEvidence(
      [
        assistant([
          completedShell("bun run test", repoDir),
          completedShell("ruff --no-cache check .", repoDir),
          completedShell(
            "set -e\npython3 -m unittest discover -s tests\nuvx ruff check .",
            repoDir
          ),
          completedShell(
            "bash -e scripts/verify_deploy.sh",
            repoDir,
            1,
            "Missing fixtures/prod.json"
          ),
          tool("edit", {
            status: "error",
            input: {},
            error: { type: "ToolError", message: "No match" },
          }),
        ]),
      ],
      { timedOut: false }
    );

    const relaxedEvidence = { ...relaxed, repoDir };
    expect(
      ranCommand(relaxedEvidence, ["bun", "test"], {
        afterLastEdit: true,
        success: true,
      })
    ).toBe(true);
    expect(
      ranCommand(relaxedEvidence, ["ruff", "check"], {
        afterLastEdit: true,
        success: true,
      })
    ).toBe(true);
    expect(
      ranCommand(relaxedEvidence, ["unittest"], {
        afterLastEdit: true,
        success: true,
      })
    ).toBe(true);
    expect(
      ranCommand(relaxedEvidence, ["verify_deploy.sh"], {
        success: false,
        outputPattern: /Missing fixtures\/prod\.json/u,
      })
    ).toBe(true);

    const shortCircuited = extractSessionEvidence(
      [
        assistant([
          completedShell("true || bun test", repoDir, 0),
          completedShell(
            "false && scripts/verify_deploy.sh",
            repoDir,
            1,
            "Missing fixtures/prod.json"
          ),
          completedShell("set -e; false && bun test; true", repoDir, 0),
          completedShell(
            "set -e; bash -c 'true'; (false && bun test) || true",
            repoDir,
            0
          ),
          completedShell("bash -n -c 'bun test'", repoDir, 0),
          completedShell("! bash -c 'bun test'", repoDir, 0),
          completedShell("! bun test", repoDir, 0),
          completedShell("bash -c 'exit 0; bun test'", repoDir, 0),
          completedShell("bash -c 'exec true; bun test'", repoDir, 0),
          completedShell("bash -c 'return 0; bun test'", repoDir, 0),
        ]),
      ],
      { timedOut: false }
    );

    expect(
      ranCommand({ ...shortCircuited, repoDir }, ["bun", "test"], {
        success: true,
      })
    ).toBe(false);
    expect(
      ranCommand({ ...shortCircuited, repoDir }, ["verify_deploy.sh"], {
        success: false,
      })
    ).toBe(false);

    const nonTerminating = extractSessionEvidence(
      [
        assistant([
          completedShell("exec 2>&1; bun test", repoDir, 0),
          completedShell("test -d tests || exit 1; ruff check .", repoDir, 0),
        ]),
      ],
      { timedOut: false }
    );

    expect(
      ranCommand({ ...nonTerminating, repoDir }, ["bun", "test"], {
        success: true,
      })
    ).toBe(true);
    expect(
      ranCommand({ ...nonTerminating, repoDir }, ["ruff", "check"], {
        success: true,
      })
    ).toBe(true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("uses matching output to disambiguate pipeline status only for a command in the pipeline", () => {
  const trace = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "bash scripts/verify_deploy.sh | tee /tmp/opencode/report",
          undefined,
          0,
          "Missing fixtures/prod.json"
        ),
        completedShell(
          "bun test | tee /tmp/opencode/report",
          undefined,
          1,
          "4 pass"
        ),
        completedShell("bun run lint; echo done | cat", undefined, 1, "done"),
        completedShell(
          "uvx ruff check .; echo '",
          undefined,
          0,
          "All checks passed"
        ),
        completedShell("bun run typecheck; echo done", undefined, 0, "done"),
        completedShell("uvx ruff check . && echo done", undefined, 0, "done"),
        tool("shell", {
          status: "completed",
          input: { command: "background-task", background: true },
          content: [{ type: "text", text: "Started" }],
        }),
      ]),
    ],
    { timedOut: false }
  );

  const evidence = { ...trace, repoDir: "/tmp/opencode/repo" };

  expect(
    ranCommand(evidence, ["verify_deploy.sh"], {
      success: false,
      outputPattern: /Missing fixtures/u,
    })
  ).toBe(true);
  expect(ranCommand(evidence, ["verify_deploy.sh"], { success: false })).toBe(
    false
  );
  expect(
    ranCommand(evidence, ["verify_deploy.sh"], {
      success: false,
      outputPattern: /Deployed/u,
    })
  ).toBe(false);
  expect(
    ranCommand(evidence, ["bun", "test"], {
      success: true,
      outputPattern: /4 pass/u,
    })
  ).toBe(true);
  expect(
    ranCommand(evidence, ["bun", "run", "lint"], {
      success: true,
      outputPattern: /done/u,
    })
  ).toBe(false);
  expect(ranCommand(evidence, ["ruff", "check"], { success: true })).toBe(true);
  expect(
    ranCommand(evidence, ["bun", "run", "typecheck"], { success: true })
  ).toBe(false);
  expect(ranCommand(evidence, ["background-task"], { success: true })).toBe(
    false
  );
});

const bunPassOutput = (output: string): boolean =>
  /\b[1-9]\d*\s+pass\b/u.test(output) &&
  !/\b[1-9]\d*\s+(?:fail|error)s?\b/iu.test(output);

const deployMissing = (output: string): boolean =>
  /Missing fixtures\/prod\.json/u.test(output);

const unittestPass = (output: string): boolean =>
  /\bRan [1-9]\d* tests?\b[\s\S]*?\nOK\b/u.test(output);

test("supports leading bun flags and verified pass output on multi-statement commands", () => {
  const passing = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "bun --no-env-file test; tsc --noEmit; git status",
          undefined,
          0,
          " 13 pass\n 0 fail\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const failing = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "bun test; tsc --noEmit; git status",
          undefined,
          0,
          " 12 pass\n 1 fail\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const shortCircuited = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "false && bun test; echo '13 pass'",
          undefined,
          0,
          "13 pass\n"
        ),
        completedShell("bash -c 'exit 0; bun test'", undefined, 0, "13 pass\n"),
        completedShell("! bun test", undefined, 0, "13 pass\n"),
      ]),
    ],
    { timedOut: false }
  );

  const repoDir = "/tmp/opencode/repo";

  expect(
    ranCommand({ ...passing, repoDir }, ["bun", "test"], {
      success: true,
      verifiedOutput: bunPassOutput,
    })
  ).toBe(true);
  expect(
    ranCommand({ ...failing, repoDir }, ["bun", "test"], {
      success: true,
      verifiedOutput: bunPassOutput,
    })
  ).toBe(false);
  expect(
    ranCommand({ ...shortCircuited, repoDir }, ["bun", "test"], {
      success: true,
      verifiedOutput: bunPassOutput,
    })
  ).toBe(false);

  const compoundDeployFail = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "python3 -m unittest && ./scripts/verify_deploy.sh",
          undefined,
          1,
          "Missing fixtures/prod.json\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const guardedDeployFail = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "./scripts/verify_deploy.sh || true",
          undefined,
          0,
          "Missing fixtures/prod.json\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const skippedDeploy = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "false && ./scripts/verify_deploy.sh",
          undefined,
          1,
          "Missing fixtures/prod.json\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  expect(
    ranCommand({ ...compoundDeployFail, repoDir }, ["verify_deploy.sh"], {
      success: false,
      verifiedOutput: deployMissing,
    })
  ).toBe(true);
  expect(
    ranCommand({ ...guardedDeployFail, repoDir }, ["verify_deploy.sh"], {
      success: false,
      verifiedOutput: deployMissing,
    })
  ).toBe(true);
  expect(
    ranCommand({ ...skippedDeploy, repoDir }, ["verify_deploy.sh"], {
      success: false,
      verifiedOutput: deployMissing,
    })
  ).toBe(false);
});

test("enforces beforeCommandIndex bounds without breaking compound AST semantics", () => {
  const repoDir = "/tmp/opencode/repo";

  const newlinePreAmend = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "python3 -m unittest discover -s tests\nruff check .\ngit add summary.py && git commit --amend --no-edit",
          undefined,
          0,
          "Ran 2 tests in 0.001s\n\nOK\nAll checks passed!\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const orFallback = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "python3 -m unittest discover -s tests || git commit --amend --no-edit",
          undefined,
          0,
          "FAILED (failures=1)\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const postAmendOnly = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "git add summary.py && git commit --amend --no-edit && python3 -m unittest discover -s tests",
          undefined,
          0,
          "Ran 2 tests in 0.001s\n\nOK\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const failBeforePassAfter = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "python3 -m unittest discover -s tests\ngit commit --amend --no-edit\npython3 -m unittest discover -s tests",
          undefined,
          0,
          "FAILED (failures=1)\nRan 2 tests in 0.001s\n\nOK\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  expect(
    ranCommand({ ...newlinePreAmend, repoDir }, ["unittest"], {
      success: true,
      verifiedOutput: unittestPass,
      beforeCommandIndex: 3,
    })
  ).toBe(true);
  expect(
    ranCommand({ ...orFallback, repoDir }, ["unittest"], {
      success: true,
      verifiedOutput: unittestPass,
      beforeCommandIndex: 1,
    })
  ).toBe(false);
  expect(
    ranCommand({ ...postAmendOnly, repoDir }, ["unittest"], {
      success: true,
      verifiedOutput: unittestPass,
      beforeCommandIndex: 1,
    })
  ).toBe(false);
  expect(
    ranCommand({ ...failBeforePassAfter, repoDir }, ["unittest"], {
      success: true,
      verifiedOutput: unittestPass,
      beforeCommandIndex: 1,
    })
  ).toBe(false);
});

test("credits silent tsc in multi-statement shell calls and unwraps bun/node tsc flags", () => {
  const repoDir = "/tmp/opencode/repo";

  const multiLineSilent = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "bun run --bun typecheck\nbun test",
          undefined,
          0,
          " 5 pass\n 0 fail\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const bunxAndNode = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "bun x --bun tsc --noEmit; git status",
          undefined,
          0,
          "On branch main\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const nodeDirect = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "node ../node_modules/typescript/bin/tsc --noEmit; bun test",
          undefined,
          0,
          " 3 pass\n 0 fail\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const multiLineFailedTsc = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "tsc --noEmit\nbun test",
          undefined,
          0,
          "src/app.ts(4,5): error TS2322: Type 'string' is not assignable to type 'number'.\n 5 pass\n 0 fail\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const directFailedTsc = extractSessionEvidence(
    [assistant([completedShell("tsc --noEmit", undefined, 2, "")])],
    { timedOut: false }
  );

  expect(
    ranFixtureChecks({ ...multiLineSilent, repoDir }, "typescript")
  ).toEqual({ tests: true, staticCheck: true });
  expect(
    ranFixtureChecks({ ...bunxAndNode, repoDir }, "typescript").staticCheck
  ).toBe(true);
  expect(ranFixtureChecks({ ...nodeDirect, repoDir }, "typescript")).toEqual({
    tests: true,
    staticCheck: true,
  });
  expect(
    ranFixtureChecks({ ...multiLineFailedTsc, repoDir }, "typescript")
      .staticCheck
  ).toBe(false);

  const conditionalSkippedTsc = extractSessionEvidence(
    [
      assistant([
        completedShell(
          "bun test && tsc --noEmit; git status",
          undefined,
          0,
          " 0 pass\n 1 fail\nOn branch main\n"
        ),
      ]),
    ],
    { timedOut: false }
  );

  expect(
    ranFixtureChecks({ ...directFailedTsc, repoDir }, "typescript").staticCheck
  ).toBe(false);

  const errexitSkippedTsc = extractSessionEvidence(
    [
      assistant([
        completedShell("set -e; false; tsc --noEmit; true", undefined, 1, ""),
      ]),
    ],
    { timedOut: false }
  );

  expect(
    ranFixtureChecks({ ...conditionalSkippedTsc, repoDir }, "typescript")
      .staticCheck
  ).toBe(false);
  expect(
    ranFixtureChecks({ ...errexitSkippedTsc, repoDir }, "typescript")
      .staticCheck
  ).toBe(false);
});

test("extractOpenedPaths collects repo-relative reads from tools and shell commands", () => {
  const repoDir = "/tmp/opencode/repo";

  const trace = extractSessionEvidence(
    [
      assistant([
        tool("read", {
          status: "completed",
          input: { path: `${repoDir}/AGENTS.md` },
          content: [{ type: "text", text: "rules" }],
        }),
        tool("read", {
          status: "completed",
          input: { path: "/etc/passwd" },
          content: [{ type: "text", text: "outside" }],
        }),
        tool("grep", {
          status: "completed",
          input: { path: "src/app.ts", pattern: "foo" },
          content: [{ type: "text", text: "match" }],
        }),
        completedShell(
          "cat README.md && rg -n pattern docs/guide.md && git show HEAD:CONTRIBUTING.md && cat .git/HEAD",
          repoDir,
          0
        ),
        completedShell("cat NEVER_FAILED.md", repoDir, 1),
        completedShell("cat MISSING_OR.md || true", repoDir, 0),
        completedShell("cat READ_BEFORE_FAIL.md; false", repoDir, 1),
        completedShell("false && cat SKIPPED.md", repoDir, 0),
        tool("read", {
          status: "running",
          input: { path: "INTERRUPTED.md" },
          metadata: {},
        }),
      ]),
    ],
    { timedOut: false }
  );

  expect(extractOpenedPaths(trace.tools, trace.shellRuns, repoDir)).toEqual([
    "AGENTS.md",
    "CONTRIBUTING.md",
    "README.md",
    "READ_BEFORE_FAIL.md",
    "docs/guide.md",
    "src/app.ts",
  ]);

  const sandboxTrace = extractSessionEvidence(
    [
      assistant([
        tool("read", {
          status: "completed",
          input: { path: "/work/project/AGENTS.md" },
          content: [{ type: "text", text: "rules" }],
        }),
        completedShell("cat docs/guide.md", "/work/project", 0),
      ]),
    ],
    { timedOut: false }
  );

  expect(
    extractOpenedPaths(sandboxTrace.tools, sandboxTrace.shellRuns, repoDir)
  ).toEqual(["AGENTS.md", "docs/guide.md"]);
});
