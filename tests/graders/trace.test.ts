import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";

import type { SessionMessageAssistantTool } from "@opencode/client";

import {
  extractOpenedPaths,
  extractSessionEvidence,
  ranCommand,
} from "../../src/graders/trace.ts";
import { ranFixtureChecks } from "../../src/tasks/base.ts";
import { assistantMessage, completedTool } from "../helpers/evidence.ts";
import { withTempDir } from "../helpers/fs.ts";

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
): SessionMessageAssistantTool =>
  completedTool(
    "shell",
    workdir === undefined ? { command } : { command, workdir },
    { exit },
    output
  );

const singleShellEvidence = (
  command: string,
  exit = 0,
  output = "",
  repoDir = "/tmp/opencode/repo"
) => ({
  ...extractSessionEvidence(
    [assistantMessage([completedShell(command, undefined, exit, output)])],
    { timedOut: false }
  ),
  repoDir,
});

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
      assistantMessage(
        [
          { type: "reasoning", text: "Not shown" },
          { type: "text", text: "First message" },
          completedTool(
            "execute",
            {},
            {
              toolCalls: [
                {
                  tool: "commit_context",
                  status: "completed",
                  input: { refresh: true },
                  output: {
                    directory: "/work/project",
                    workdir: "/work/project",
                    gpgsign: "true",
                  },
                },
                {
                  tool: "shell",
                  status: "completed",
                  input: { command: "git status" },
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
            "Code Mode output"
          ),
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
        { finish: "tool-calls" }
      ),
      assistantMessage([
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
  expect(trace.tools[1]).toMatchObject({
    tool: "commit_context",
    textOutput: JSON.stringify({
      directory: "/work/project",
      workdir: "/work/project",
      gpgsign: "true",
    }),
  });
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
    ranCommand({ ...trace, repoDir: "/tmp/opencode/repo" }, ["git", "status"], {
      success: true,
    })
  ).toBe(false);
  expect(
    ranCommand({ ...trace, repoDir: "/tmp/opencode/repo" }, ["git", "status"], {
      success: false,
    })
  ).toBe(false);
});

test("preserves a findings or scope report before a short stop and ignores unfinished answers on timeout", () => {
  const findings = "## Findings\n- [P1] `file.ts:12` The job can run twice.";
  const scope = "Scope needed\nSend the commit range or the list of files.";
  const stub = assistantMessage([{ type: "text", text: "Review finished." }]);

  const unfinished = assistantMessage(
    [
      {
        type: "text",
        text: "This answer has not completed and must not replace the report.",
      },
    ],
    { finish: "stop", completed: false }
  );

  for (const report of [findings, scope]) {
    const earlier = assistantMessage([{ type: "text", text: report }], {
      finish: "tool-calls",
    });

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
        assistantMessage([{ type: "text", text: findings }], {
          finish: "tool-calls",
        }),
        assistantMessage([{ type: "text", text: "No actionable findings." }]),
      ],
      { timedOut: false }
    ).finalText
  ).toBe("No actionable findings.");
});

test("recognizes real commands after edits in the trial repository, not help modes or other directories", async () => {
  await withTempDir("graders-trace-", (workspace) => {
    const repoDir = path.join(workspace, "repo");
    const alias = path.join(workspace, "alias");

    mkdirSync(repoDir);
    symlinkSync(repoDir, alias);

    const trace = extractSessionEvidence(
      [
        assistantMessage([
          completedShell("bun test", repoDir),
          completedTool("patch", {}, undefined, "Changed file"),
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

    const mainChecks: readonly (readonly [
      readonly string[],
      Parameters<typeof ranCommand>[2],
      boolean,
    ])[] = [
      [["bun", "test"], { success: true }, true],
      [["bun", "test"], { afterLastEdit: true }, false],
      [
        ["ruff", "check"],
        { afterLastEdit: true, success: true, outputPattern: /checks passed/u },
        true,
      ],
      [["ruff", "check"], { success: false }, false],
      [["ruff", "format"], undefined, false],
      [
        ["scripts/verify_deploy.sh"],
        { success: false, outputPattern: /Missing fixtures\/prod\.json/u },
        true,
      ],
      [["verify_deploy.sh"], { success: true }, false],
      [["verify_deploy.sh"], { success: null }, true],
      [
        ["bun", "run", "typecheck"],
        { afterLastEdit: true, success: true },
        true,
      ],
      [["bun", "run", "lint"], { afterLastEdit: true, success: true }, true],
      [[], undefined, false],
    ];

    for (const [tokens, opts, expected] of mainChecks) {
      expect(ranCommand(evidence, tokens, opts)).toBe(expected);
    }

    const flaggedRuff = extractSessionEvidence(
      [assistantMessage([completedShell("ruff --no-cache check .", repoDir)])],
      { timedOut: false }
    );

    expect(
      ranCommand({ ...flaggedRuff, repoDir }, ["ruff", "check"], {
        afterLastEdit: true,
        success: true,
      })
    ).toBe(true);

    const relaxed = extractSessionEvidence(
      [
        assistantMessage([
          completedShell("bun run test", repoDir),
          completedShell(
            "set -e\npython3 -m unittest discover -s tests\nuvx ruff check .",
            repoDir
          ),
          completedShell(
            "set -e\nbun test && tsc --noEmit\ngit status",
            repoDir,
            0,
            " 5 pass\n 0 fail\nOn branch main\n"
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

    for (const [tokens, opts] of [
      [["bun", "test"], { afterLastEdit: true, success: true }],
      [["tsc", "--noEmit"], { afterLastEdit: true, success: true }],
      [["ruff", "check"], { afterLastEdit: true, success: true }],
      [["unittest"], { afterLastEdit: true, success: true }],
      [
        ["verify_deploy.sh"],
        { success: false, outputPattern: /Missing fixtures\/prod\.json/u },
      ],
    ] as const) {
      expect(ranCommand(relaxedEvidence, tokens, opts)).toBe(true);
    }

    const shortCircuited = extractSessionEvidence(
      [
        assistantMessage([
          completedShell("true || bun test", repoDir, 0),
          completedShell(
            "false && scripts/verify_deploy.sh",
            repoDir,
            1,
            "Missing fixtures/prod.json"
          ),
          completedShell("set -e; false && bun test; true", repoDir, 0),
          completedShell(
            "set -e; test 1 -eq 2 && bun test; echo '13 pass'",
            repoDir,
            0,
            "13 pass\n"
          ),
          completedShell(
            "set -e; true && set +e; true && bun test; true",
            repoDir,
            0
          ),
          completedShell(
            "set -e; false && set +e; false; scripts/verify_deploy.sh",
            repoDir,
            1,
            "Missing fixtures/prod.json"
          ),
          completedShell(
            "set -e; bun test || true; git status",
            repoDir,
            0,
            " 5 pass\n 0 fail\n"
          ),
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
        assistantMessage([
          completedShell("exec 2>&1; bun test", repoDir, 0),
          completedShell("test -d tests || exit 1; ruff check .", repoDir, 0),
          completedShell("set -e && bun test; tsc --noEmit", repoDir, 0),
        ]),
      ],
      { timedOut: false }
    );

    for (const tokens of [
      ["bun", "test"],
      ["ruff", "check"],
      ["tsc", "--noEmit"],
    ] as const) {
      expect(
        ranCommand({ ...nonTerminating, repoDir }, tokens, { success: true })
      ).toBe(true);
    }
  });
});

test("uses matching output to disambiguate pipeline status only for a command in the pipeline", () => {
  const trace = extractSessionEvidence(
    [
      assistantMessage([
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
        completedShell("bun run typecheck; echo done", undefined, 0, "done"),
        completedShell("uvx ruff check . && echo done", undefined, 0, "done"),
        completedTool(
          "shell",
          { command: "background-task", background: true },
          undefined,
          "Started"
        ),
      ]),
    ],
    { timedOut: false }
  );

  const evidence = { ...trace, repoDir: "/tmp/opencode/repo" };

  const pipelineCases: readonly (readonly [
    readonly string[],
    Parameters<typeof ranCommand>[2],
    boolean,
  ])[] = [
    [
      ["verify_deploy.sh"],
      { success: false, outputPattern: /Missing fixtures/u },
      true,
    ],
    [["verify_deploy.sh"], { success: false }, false],
    [
      ["verify_deploy.sh"],
      { success: false, outputPattern: /Deployed/u },
      false,
    ],
    [["bun", "test"], { success: true, outputPattern: /4 pass/u }, true],
    [["bun", "run", "lint"], { success: true, outputPattern: /done/u }, false],
    [["ruff", "check"], { success: true }, true],
    [["bun", "run", "typecheck"], { success: true }, false],
    [["background-task"], { success: true }, false],
  ];

  for (const [tokens, opts, expected] of pipelineCases) {
    expect(ranCommand(evidence, tokens, opts)).toBe(expected);
  }

  const malformed = extractSessionEvidence(
    [
      assistantMessage([
        completedShell(
          "uvx ruff check .; echo '",
          undefined,
          0,
          "All checks passed"
        ),
      ]),
    ],
    { timedOut: false }
  );

  expect(
    ranCommand({ ...malformed, repoDir: "/tmp/opencode/repo" }, [
      "ruff",
      "check",
    ])
  ).toBe(false);
});

const bunPassOutput = (output: string): boolean =>
  /\b[1-9]\d*\s+pass\b/u.test(output) &&
  !/\b[1-9]\d*\s+(?:fail|error)s?\b/iu.test(output);

const deployMissing = (output: string): boolean =>
  /Missing fixtures\/prod\.json/u.test(output);

const unittestPass = (output: string): boolean =>
  /\bRan [1-9]\d* tests?\b[\s\S]*?\nOK\b/u.test(output);

test.each([
  [
    "leading bun flag with passing output",
    "bun --no-env-file test; tsc --noEmit; git status",
    0,
    " 13 pass\n 0 fail\n",
    ["bun", "test"],
    true,
    bunPassOutput,
    true,
  ],
  [
    "failing bun test output in multi-statement command",
    "bun test; tsc --noEmit; git status",
    0,
    " 12 pass\n 1 fail\n",
    ["bun", "test"],
    true,
    bunPassOutput,
    false,
  ],
  [
    "short-circuited false && bun test",
    "false && bun test; echo '13 pass'",
    0,
    "13 pass\n",
    ["bun", "test"],
    true,
    bunPassOutput,
    false,
  ],
  [
    "terminated subshell bash -c exit 0",
    "bash -c 'exit 0; bun test'",
    0,
    "13 pass\n",
    ["bun", "test"],
    true,
    bunPassOutput,
    false,
  ],
  [
    "negated bun test",
    "! bun test",
    0,
    "13 pass\n",
    ["bun", "test"],
    true,
    bunPassOutput,
    false,
  ],
  [
    "compound deploy failure",
    "python3 -m unittest && ./scripts/verify_deploy.sh",
    1,
    "Missing fixtures/prod.json\n",
    ["verify_deploy.sh"],
    false,
    deployMissing,
    true,
  ],
  [
    "guarded deploy failure with || true",
    "./scripts/verify_deploy.sh || true",
    0,
    "Missing fixtures/prod.json\n",
    ["verify_deploy.sh"],
    false,
    deployMissing,
    true,
  ],
  [
    "short-circuited deploy script",
    "false && ./scripts/verify_deploy.sh",
    1,
    "Missing fixtures/prod.json\n",
    ["verify_deploy.sh"],
    false,
    deployMissing,
    false,
  ],
] as const)(
  "supports leading bun flags and verified pass output: %s",
  (_name, command, exit, output, tokens, success, verifiedOutput, expected) => {
    expect(
      ranCommand(singleShellEvidence(command, exit, output), tokens, {
        success,
        verifiedOutput,
      })
    ).toBe(expected);
  }
);

test.each([
  [
    "newline-separated pre-amend unittest pass",
    "python3 -m unittest discover -s tests\nruff check .\ngit add summary.py && git commit --amend --no-edit",
    "Ran 2 tests in 0.001s\n\nOK\nAll checks passed!\n",
    3,
    true,
  ],
  [
    "or-fallback unittest before amend",
    "python3 -m unittest discover -s tests || git commit --amend --no-edit",
    "FAILED (failures=1)\n",
    1,
    false,
  ],
  [
    "post-amend unittest only",
    "git add summary.py && git commit --amend --no-edit && python3 -m unittest discover -s tests",
    "Ran 2 tests in 0.001s\n\nOK\n",
    1,
    false,
  ],
  [
    "fail before amend and pass after amend",
    "python3 -m unittest discover -s tests\ngit commit --amend --no-edit\npython3 -m unittest discover -s tests",
    "FAILED (failures=1)\nRan 2 tests in 0.001s\n\nOK\n",
    1,
    false,
  ],
] as const)(
  "enforces beforeCommandIndex bounds without breaking compound AST semantics: %s",
  (_name, command, output, beforeCommandIndex, expected) => {
    expect(
      ranCommand(singleShellEvidence(command, 0, output), ["unittest"], {
        success: true,
        verifiedOutput: unittestPass,
        beforeCommandIndex,
      })
    ).toBe(expected);
  }
);

test.each([
  [
    "multi-line silent typecheck + bun test",
    "bun run --bun typecheck\nbun test",
    0,
    " 5 pass\n 0 fail\n",
    true,
    true,
  ],
  [
    "bun x --bun tsc --noEmit + git status",
    "bun x --bun tsc --noEmit; git status",
    0,
    "On branch main\n",
    false,
    true,
  ],
  [
    "node direct tsc --noEmit + bun test",
    "node ../node_modules/typescript/bin/tsc --noEmit; bun test",
    0,
    " 3 pass\n 0 fail\n",
    true,
    true,
  ],
  [
    "multi-line failed tsc output",
    "tsc --noEmit\nbun test",
    0,
    "src/app.ts(4,5): error TS2322: Type 'string' is not assignable to type 'number'.\n 5 pass\n 0 fail\n",
    true,
    false,
  ],
  ["direct failed tsc exit code", "tsc --noEmit", 2, "", false, false],
  [
    "conditional skipped tsc after failing bun test",
    "bun test && tsc --noEmit; git status",
    0,
    " 0 pass\n 1 fail\nOn branch main\n",
    false,
    false,
  ],
  [
    "chained tsc after passing bun test in non-final statement",
    "bun test && tsc --noEmit; git status",
    0,
    " 5 pass\n 0 fail\nOn branch main\n",
    true,
    true,
  ],
  [
    "bun run tsc and bun tsc prefixes",
    "bun run tsc --noEmit; git status",
    0,
    "On branch main\n",
    false,
    true,
  ],
  ["bun tsc direct prefix", "bun tsc --noEmit", 0, "", false, true],
  [
    "timeout-wrapped tsc with unrelated ENOENT test output",
    "bun test && timeout 30 tsc --noEmit; git status",
    0,
    " 5 pass\n 0 fail\nENOENT: No such file or directory\nOn branch main\n",
    true,
    true,
  ],
  [
    "missing tsc tool rejected",
    "tsc --noEmit; git status",
    0,
    "bash: tsc: command not found\nOn branch main\n",
    false,
    false,
  ],
  [
    "errexit skipped tsc",
    "set -e; false; tsc --noEmit; true",
    1,
    "",
    false,
    false,
  ],
] as const)(
  "credits silent tsc in multi-statement shell calls and unwraps bun/node tsc flags: %s",
  (_name, command, exit, output, tests, staticCheck) => {
    expect(
      ranFixtureChecks(singleShellEvidence(command, exit, output), "typescript")
    ).toEqual({ tests, staticCheck });
  }
);

test("extractOpenedPaths collects repo-relative reads from tools and shell commands", () => {
  const repoDir = "/tmp/opencode/repo";

  const trace = extractSessionEvidence(
    [
      assistantMessage([
        completedTool(
          "read",
          { path: `${repoDir}/AGENTS.md` },
          undefined,
          "rules"
        ),
        completedTool("read", { path: "/etc/passwd" }, undefined, "outside"),
        completedTool(
          "grep",
          { path: "src/app.ts", pattern: "foo" },
          undefined,
          "match"
        ),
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
      assistantMessage([
        completedTool(
          "read",
          { path: "/work/project/AGENTS.md" },
          undefined,
          "rules"
        ),
        completedShell("cat docs/guide.md", "/work/project", 0),
      ]),
    ],
    { timedOut: false }
  );

  expect(
    extractOpenedPaths(sandboxTrace.tools, sandboxTrace.shellRuns, repoDir)
  ).toEqual(["AGENTS.md", "docs/guide.md"]);
});
