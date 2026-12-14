import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { runPool, scheduleTrials } from "../../src/runner/pool.ts";
import { runTrial } from "../../src/runner/run-trial.ts";
import type { TrialResult } from "../../src/runner/types.ts";
import { RunController } from "../../src/sandbox/process.ts";
import { tasksForPhase } from "../../src/tasks/index.ts";
import { overrideEnv } from "../helpers/env.ts";
import type { EnvSnapshot } from "../helpers/env.ts";
import { withTempDir } from "../helpers/fs.ts";
import { makeTrial } from "../helpers/trial.ts";

const poolTrial = (overrides: Partial<TrialResult> = {}): TrialResult =>
  makeTrial({
    task_id: "test-pool",
    role: "code-reviewer",
    category: "test",
    model: "stub/coder",
    ...overrides,
  });

const poolJobs = () =>
  scheduleTrials({
    tasks: tasksForPhase("pair").slice(0, 1),
    coderModels: ["stub/coder"],
    reviewerModels: [],
    pairReviewerModels: ["stub/reviewer"],
    trialsPerCell: 3,
  });

test("preserves schedule order after out-of-order completion", async () => {
  const jobs = scheduleTrials({
    tasks: tasksForPhase("coder").slice(0, 1),
    coderModels: ["openai/a", "openai/b"],
    reviewerModels: [],
    pairReviewerModels: [],
    trialsPerCell: 1,
  });

  const finishes: string[] = [];
  const holdFirst = Promise.withResolvers<undefined>();

  const results = await runPool(
    jobs,
    async ({ model }) => {
      if (model === "openai/a") {
        await holdFirst.promise;
      }

      finishes.push(model);

      if (model === "openai/b") {
        holdFirst.resolve(undefined);
      }

      return poolTrial({ model });
    },
    { workers: 2, maxPerProvider: 2, signal: new AbortController().signal }
  );

  expect(finishes).toEqual(["openai/b", "openai/a"]);
  expect(results.map(({ model }) => model)).toEqual(["openai/a", "openai/b"]);
});

test("interrupts active work and never dispatches waiting jobs after abort", async () => {
  const controller = new RunController();
  const starts: number[] = [];
  const interrupted = Promise.withResolvers<undefined>();

  try {
    const results = await runPool(
      poolJobs(),
      async ({ repetition }, signal) => {
        starts.push(repetition);

        if (repetition === 1) {
          signal.addEventListener(
            "abort",
            () => {
              interrupted.resolve(undefined);
            },
            { once: true }
          );
          await interrupted.promise;
        } else {
          controller.abort();
        }

        return poolTrial({ repetition });
      },
      { workers: 2, signal: controller.signal }
    );

    expect(starts).toEqual([1, 2]);
    expect(
      results.map(({ repetition, partial, passed, exit_code }) => [
        repetition,
        partial,
        passed,
        exit_code,
      ])
    ).toEqual([
      [1, true, false, 130],
      [2, true, false, 130],
    ]);
  } finally {
    controller.shutdown();
  }
});

test("keeps completed rows when an interrupted fixture setup rejects", async () => {
  await withTempDir("bench-interrupt-", async (directory) => {
    const controller = new RunController();
    const [first, second, third] = poolJobs();

    try {
      if (!first || !second || !third) {
        throw new Error("Expected three scheduled jobs.");
      }

      const providersFile = path.join(directory, "providers.jsonc");
      writeFileSync(providersFile, '{"providers":{"stub":{}}}');

      const interruptedJob = {
        ...second,
        task: {
          ...second.task,
          setupRepo: async (): Promise<never> => {
            controller.abort();

            return await Promise.reject(
              new Error("Fixture Git process interrupted.")
            );
          },
        },
      };

      const results = await runPool(
        [first, interruptedJob, third],
        async (job, signal) =>
          job === first
            ? await Promise.resolve(poolTrial({ repetition: 1 }))
            : await runTrial(job, {
                runId: "interrupt",
                workspaceRoot: directory,
                sandboxed: false,
                providersFile,
                timeoutScale: 1,
                apiRetries: 0,
                keepWorkspaces: false,
                dryRun: true,
                signal,
              }),
        { workers: 1, signal: controller.signal }
      );

      expect(
        results.map(({ repetition, partial, exit_code }) => [
          repetition,
          partial,
          exit_code,
        ])
      ).toEqual([
        [1, false, 0],
        [2, true, 130],
      ]);
    } finally {
      controller.shutdown();
    }
  });
});

test("rejects cleanly without hanging when a runPool executor throws synchronously", async () => {
  const started: number[] = [];
  const expectedError = new Error("sync boom 1");

  const [settled] = await Promise.allSettled([
    runPool(
      poolJobs(),
      ({ repetition }) => {
        started.push(repetition);

        throw repetition === 1
          ? expectedError
          : new Error(`sync boom ${repetition}`);
      },
      { workers: 2, signal: new AbortController().signal }
    ),
  ]);

  expect(settled?.status === "rejected" ? settled.reason : null).toBe(
    expectedError
  );
  expect(started).toEqual([1]);
});

test("retries transient API failures with cost folding, isolates grading errors, and unlinks opencode.jsonc under keepWorkspaces", async () => {
  await withTempDir("bench-live-trial-", async (directory) => {
    let pathEnv: EnvSnapshot | undefined;

    try {
      const binDir = path.join(directory, "bin");
      const stateFile = path.join(directory, "attempt-count");
      const credsSeenFile = path.join(directory, "creds-seen");
      const providersFile = path.join(directory, "providers.jsonc");

      mkdirSync(binDir);
      writeFileSync(providersFile, '{"providers":{"stub":{}}}');
      writeFileSync(stateFile, "0");
      writeFileSync(credsSeenFile, "");

      const fakeServer = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
const credsPath = (process.env.XDG_CONFIG_HOME ?? "") + "/opencode/opencode.jsonc";
const credsMode = statSync(credsPath).mode % 0o1000;
if (credsMode !== 0o600) throw new Error("Expected 0600 opencode.jsonc, got " + credsMode.toString(8));
appendFileSync(${JSON.stringify(credsSeenFile)}, "0600\\n");
const count = Number(readFileSync(${JSON.stringify(stateFile)}, "utf8")) + 1;
writeFileSync(${JSON.stringify(stateFile)}, String(count));
let sse;
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/info") return Response.json({ version: "2.3.2", pid: process.pid, urls: [], paths: { tmp: "/tmp" } });
    if (url.pathname === "/api/event") {
      return new Response(new ReadableStream({
        start(c) {
          sse = c;
          setTimeout(() => c.enqueue('data: {"id":"e1","type":"server.connected","created":1000,"data":{}}\\n\\n'), 5);
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/api/agent") return Response.json({ data: [{ id: "coder" }, { id: "code-reviewer" }] });
    if (url.pathname === "/api/provider") return Response.json({ data: [{ id: "stub" }] });
    if (url.pathname === "/api/session" && req.method === "POST") return Response.json({ data: { id: "root" } });
    if (url.pathname === "/api/session/root/prompt") {
      setTimeout(() => {
        if (count === 1) {
          sse.enqueue('data: {"id":"e2","type":"session.execution.failed","created":1010,"data":{"sessionID":"root","error":{"type":"ServiceUnavailableError","status":503,"message":"Busy","retryAfterMs":1}}}\\n\\n');
        } else {
          sse.enqueue('data: {"id":"e2","type":"session.execution.succeeded","created":1010,"data":{"sessionID":"root"}}\\n\\n');
        }
      }, 5);
      return Response.json({ data: {} });
    }
    if (url.pathname === "/api/experimental/job") return Response.json({ data: [] });
    if (url.pathname === "/api/session/root/inbox") return Response.json({ data: [] });
    if (url.pathname === "/api/session/active") return Response.json({ data: {} });
    if (url.pathname === "/api/session/root/message") {
      const msg = {
        id: "m1", type: "assistant", agent: "code-reviewer",
        model: { id: "review", providerID: "stub" },
        time: { created: 1000, firstToken: 1005, completed: 1020 },
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: count === 1 ? 0.05 : 0.03,
        finish: count === 1 ? "error" : "stop",
        content: [{ type: "text", text: "No actionable findings." }],
      };
      return Response.json({ data: [msg], cursor: { next: null } });
    }
    return new Response(null, { status: 404 });
  },
});
console.log(JSON.stringify({ url: server.url.origin }));
const reader = Bun.stdin.stream().getReader();
while (!(await reader.read()).done) {}
await server.stop(true);
`;

      writeFileSync(path.join(binDir, "opencode"), fakeServer, { mode: 0o755 });
      pathEnv = overrideEnv({
        PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      });

      const [reviewTask] = tasksForPhase("reviewer");

      if (!reviewTask) {
        throw new Error("Expected a reviewer task.");
      }

      const checkpoints: number[] = [];

      const crashingTask = {
        ...reviewTask,
        id: "synthetic-grade-crash",
        grade: async (): Promise<never> =>
          await Promise.reject(new Error("Synthetic host grader crash.")),
      };

      const jobs = [
        {
          task: reviewTask,
          model: "stub/review",
          reviewerModel: null,
          repetition: 1,
        },
        {
          task: crashingTask,
          model: "stub/review",
          reviewerModel: null,
          repetition: 2,
        },
      ];

      const results = await runPool(
        jobs,
        async (job, signal) =>
          await runTrial(job, {
            runId: "live-retry",
            workspaceRoot: path.join(directory, "workspaces"),
            sandboxed: false,
            providersFile,
            timeoutScale: 1,
            apiRetries: 2,
            retryBaseMs: 0,
            keepWorkspaces: true,
            dryRun: false,
            signal,
          }),
        {
          workers: 1,
          signal: new AbortController().signal,
          onResult: (completed) => {
            checkpoints.push(completed.length);
          },
        }
      );

      expect(checkpoints).toEqual([1, 2]);
      expect(results[0]).toMatchObject({
        passed: true,
        status: "evaluated",
        outer_retries: 1,
        retry_cost_usd: 0.05,
        root_cost_usd: 0.03,
        total_cost_usd: 0.08,
        exit_code: 0,
      });
      expect(results[1]).toMatchObject({
        passed: false,
        status: "infra_error",
        exit_code: 0,
        partial: false,
        checks: { grader_error: false },
        error_message: "grader_error: Error: Synthetic host grader crash.",
      });

      expect(readFileSync(credsSeenFile, "utf-8").trim().split("\n")).toEqual([
        "0600",
        "0600",
        "0600",
      ]);

      for (const result of results) {
        const trialDir = path.dirname(result.repo_dir);
        expect(existsSync(trialDir)).toBe(true);
        expect(
          existsSync(
            path.join(trialDir, "config", "opencode", "opencode.jsonc")
          )
        ).toBe(false);
      }
    } finally {
      pathEnv?.restore();
    }
  });
}, 20_000);
