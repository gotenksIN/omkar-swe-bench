import { expect, test } from "bun:test";

import { OpenCode } from "@opencode/client";
import { Predicate, Schema } from "effect";

import {
  errorDiagnostic,
  isRetryableApiFailure,
  runSession,
} from "../../src/driver/session-runner.ts";
import { decodeJsonString } from "../../src/util/json.ts";
import type { JsonObject } from "../../src/util/json.ts";

const isJsonObject = Schema.is(Schema.JsonObject);
const repoDir = "/tmp/opencode/session-fixture";

const idle = (id: string): JsonObject => ({
  id,
  type: "idle",
  time: { created: 1000 },
});

const jsonData = (data: JsonObject | readonly JsonObject[]): Response =>
  Response.json({ data });

const jsonErr = (_tag: string, message: string, status: number): Response =>
  Response.json({ _tag, message }, { status });

const pageJson = (
  data: readonly JsonObject[],
  next: string | null = null
): Response =>
  Response.json({
    data,
    cursor: next === null ? { previous: null, next: null } : { next },
  });

const subagentJob = (
  id: string,
  sessionID: string,
  childSessionID: string,
  status: "running" | "completed" = "completed"
): JsonObject => ({
  id,
  kind: "subagent",
  sessionID,
  childSessionID,
  status,
});

const nestedJobs = (
  poll: number,
  rootStatus: "running" | "completed" = "completed"
): readonly JsonObject[] => [
  subagentJob("job", "root", "child", rootStatus),
  ...(poll >= 2 ? [subagentJob("nested", "child", "grandchild")] : []),
];

const questionForm = (id: string, sessionID = "root"): JsonObject => ({
  form: {
    id,
    sessionID,
    title: "Continue?",
    fields: [{ type: "boolean", key: "continue" }],
  },
});

const formatSseEvent = (
  seq: number,
  type: string,
  data: JsonObject = {},
  created = 1500
): string =>
  `data: ${JSON.stringify({
    id: `event-${seq}`,
    type,
    created,
    data,
    durable: { aggregateID: "root", seq, version: 1 },
  })}\n\n`;

type EmitFn = (type: string, data?: JsonObject, created?: number) => void;

interface FakeOpenCodeOptions {
  readonly activeRole?: "coder" | "code-reviewer";
  readonly modelSpec?: string;
  readonly activeProviderIds?: readonly string[];
  readonly connectOnSse?: boolean;
  readonly stagedReadiness?: boolean;
  readonly transientReadinessOnce?: boolean;
  readonly validateSessionCreate?: boolean;
  readonly onPrompt?: (context: {
    readonly emit: EmitFn;
    readonly closeEvents: () => void;
    readonly resolveExit: (code: number) => void;
  }) => void;
  readonly onJobs?: (poll: number) => Response | readonly JsonObject[];
  readonly onRootInbox?: (poll: number, emit: EmitFn) => readonly JsonObject[];
  readonly onGrandchildInbox?: (
    poll: number,
    emit: EmitFn
  ) => readonly JsonObject[];
  readonly onActive?: (poll: number, emit: EmitFn) => JsonObject;
  readonly isRootMessagesReady?: () => boolean;
  readonly isGrandchildMessagesReady?: () => boolean;
  readonly failRootMessages?: boolean;
  readonly useExitPromise?: boolean;
}

const RUNNING_DESCENDANT_JOBS: readonly JsonObject[] = [
  subagentJob("job-sub", "root", "child", "running"),
  {
    id: "job-sh",
    kind: "shell",
    sessionID: "root",
    shellID: "sh-1",
    status: "running",
  },
  { id: "cm-1", kind: "codemode", sessionID: "root", status: "running" },
];

const startFakeOpenCode = (options: FakeOpenCodeOptions = {}) => {
  const activeRole = options.activeRole ?? "coder";
  const modelSpec = options.modelSpec ?? "synthetic/test-model#fast";

  const activeProviderIds = options.activeProviderIds ?? [
    "synthetic",
    "review",
  ];

  const connectOnSse = options.connectOnSse ?? true;
  const stagedReadiness = options.stagedReadiness ?? false;
  const exitControl = Promise.withResolvers<number>();

  const calls: string[] = [];
  const actions: JsonObject[] = [];

  const permissionReplies: {
    readonly id: string;
    readonly decision: string;
  }[] = [];

  const interrupts: string[] = [];
  const cancelledShells: string[] = [];
  const cancelledJobs: string[] = [];

  let events: ReadableStreamDefaultController<string> | undefined;
  let sequence = 0;
  let initialized = false;
  let jobPolls = 0;
  let activePolls = 0;
  let grandchildInboxPolls = 0;
  let providersReady = !stagedReadiness;
  let agentsReady = !stagedReadiness;
  let servedCompleteProviders = !stagedReadiness;
  let servedCompleteAgents = !stagedReadiness;
  let transientReadinessPending = options.transientReadinessOnce ?? false;
  let messagesGate: Promise<undefined> | undefined;
  let onPage2Entered: (() => void) | undefined;

  const emit: EmitFn = (type, data = {}, created = 1500) => {
    sequence += 1;
    events?.enqueue(formatSseEvent(sequence, type, data, created));
  };

  const closeEvents = (): void => {
    events?.close();
    events = undefined;
  };

  const handleReadiness = (
    pathname: string,
    searchParams: URLSearchParams
  ): Response | null => {
    if (pathname !== "/api/agent" && pathname !== "/api/provider") {
      return null;
    }

    expect(initialized).toBe(true);
    expect(searchParams.get("location[directory]")).toBe(repoDir);

    if (pathname === "/api/agent") {
      if (transientReadinessPending) {
        return jsonErr("LocationNotFoundError", "Location booting", 404);
      }

      const data = agentsReady
        ? [{ id: "coder" }, { id: "code-reviewer" }]
        : [{ id: "coder" }];

      if (agentsReady) {
        servedCompleteAgents = true;
      } else {
        agentsReady = true;
        emit("agent.updated");
      }

      return jsonData(data);
    }

    if (transientReadinessPending) {
      transientReadinessPending = false;

      return jsonErr("ServiceUnavailableError", "Provider warming", 503);
    }

    const data = providersReady
      ? activeProviderIds.map((id) => ({ id }))
      : [{ id: activeProviderIds[0] ?? "synthetic" }];

    if (providersReady) {
      servedCompleteProviders = true;
    } else {
      providersReady = true;
      emit("provider.updated");
    }

    return jsonData(data);
  };

  const handlePermissionOrForm = async (
    pathname: string,
    request: Request,
    searchParams: URLSearchParams
  ): Promise<Response | null> => {
    if (
      pathname === "/api/session/child/permission/ask/reply" ||
      pathname === "/api/session/root/permission/ask-ext/reply"
    ) {
      expect(decodeJsonString(await request.text())).toMatchObject({
        decision: "reject",
      });
      actions.push({
        type: pathname.includes("ask-ext") ? "permission-reject" : "permission",
      });

      return new Response(null, { status: 204 });
    }

    if (pathname === "/api/session/root/permission/ask-settled/reply") {
      actions.push({ type: "permission-settled" });

      return jsonErr(
        "PermissionNotFoundError",
        "Permission already settled",
        404
      );
    }

    if (request.method === "POST" && pathname.includes("/permission/")) {
      const body = decodeJsonString(await request.text());

      if (isJsonObject(body) && Predicate.isString(body.decision)) {
        permissionReplies.push({
          id: pathname.split("/").at(-2) ?? "",
          decision: body.decision,
        });
      }

      return new Response(null, { status: 204 });
    }

    if (pathname === "/api/session/root/form/question") {
      expect(request.method).toBe("DELETE");
      expect(searchParams.get("message")).toContain(
        "Make a reasonable, reversible choice"
      );
      actions.push({ type: "form" });

      return new Response(null, { status: 204 });
    }

    if (pathname === "/api/session/root/form/form-settled") {
      actions.push({ type: "form-settled" });

      return jsonErr("FormAlreadySettledError", "Form already settled", 409);
    }

    return null;
  };

  const handleMessages = async (
    pathname: string,
    searchParams: URLSearchParams
  ): Promise<Response> => {
    expect(searchParams.get("limit")).toBe("200");
    const cursor = searchParams.get("cursor");
    const order = searchParams.get("order");

    if (cursor !== null && order !== null) {
      return jsonErr(
        "InvalidCursorError",
        "Cursor cannot be combined with order",
        400
      );
    }

    if (cursor === null) {
      expect(order).toBe("asc");
    }

    if (pathname === "/api/session/root/message") {
      expect([null, "page-2", "page-3"]).toContain(cursor);

      if (options.failRootMessages === true) {
        return jsonErr("ServiceUnavailable", "Teardown collection failed", 503);
      }

      if (options.isRootMessagesReady?.() === false) {
        return pageJson([idle("premature")]);
      }

      if (cursor === "page-2" && messagesGate !== undefined) {
        onPage2Entered?.();
        await messagesGate;
      }

      if (cursor === "page-3") {
        return pageJson([]);
      }

      return pageJson(
        [idle(cursor === null ? "first" : "second")],
        cursor === null ? "page-2" : "page-3"
      );
    }

    if (
      pathname === "/api/session/grandchild/message" &&
      options.isGrandchildMessagesReady?.() === false
    ) {
      return pageJson([idle("premature")]);
    }

    return cursor === null
      ? pageJson(
          [idle(pathname.includes("grandchild") ? "nested" : "review")],
          "done"
        )
      : pageJson([]);
  };

  const handleCancelOrInterrupt = (
    method: string,
    pathname: string
  ): Response | null => {
    const interruptId = /^\/api\/session\/(?<id>[^/]+)\/interrupt$/u.exec(
      pathname
    )?.groups?.id;

    if (method === "POST" && interruptId !== undefined) {
      interrupts.push(interruptId);

      return Response.json({ interrupted: true });
    }

    const shellId = /^\/api\/shell\/(?<id>[^/]+)$/u.exec(pathname)?.groups?.id;

    if (method === "DELETE" && shellId !== undefined) {
      cancelledShells.push(shellId);

      return new Response(null, { status: 204 });
    }

    const jobId = /^\/api\/experimental\/job\/(?<id>[^/]+)\/cancel$/u.exec(
      pathname
    )?.groups?.id;

    if (method === "POST" && jobId !== undefined) {
      cancelledJobs.push(jobId);

      return Response.json({ cancelled: true });
    }

    return null;
  };

  const handlePollingRoute = (
    pathname: string,
    searchParams: URLSearchParams
  ): Response | null => {
    switch (pathname) {
      case "/api/experimental/job": {
        expect(searchParams.get("sessionID")).toBe("root");
        expect(searchParams.get("descendants")).toBe("true");
        jobPolls += 1;
        const result = options.onJobs?.(jobPolls) ?? [];

        return result instanceof Response ? result : jsonData(result);
      }

      case "/api/session/active": {
        activePolls += 1;

        return jsonData(options.onActive?.(activePolls, emit) ?? {});
      }

      case "/api/session/root/inbox": {
        return jsonData(options.onRootInbox?.(jobPolls, emit) ?? []);
      }

      case "/api/session/child/inbox": {
        return jsonData([]);
      }

      case "/api/session/grandchild/inbox": {
        grandchildInboxPolls += 1;

        return jsonData(
          options.onGrandchildInbox?.(grandchildInboxPolls, emit) ?? []
        );
      }

      default: {
        return null;
      }
    }
  };

  const handleSessionRoute = async (
    pathname: string,
    request: Request,
    searchParams: URLSearchParams
  ): Promise<Response> => {
    switch (pathname) {
      case "/api/event": {
        return new Response(
          new ReadableStream({
            start(controller) {
              events = controller;

              if (connectOnSse) {
                setTimeout(() => {
                  initialized = true;
                  emit("server.connected");
                }, 1);
              }
            },
            cancel() {
              events = undefined;
            },
          }),
          { headers: { "content-type": "text/event-stream" } }
        );
      }

      case "/api/session": {
        if (!initialized || !servedCompleteAgents || !servedCompleteProviders) {
          return jsonErr("ServiceUnavailableError", "Not ready", 503);
        }

        if (options.validateSessionCreate === true) {
          expect(decodeJsonString(await request.text())).toEqual({
            agent: activeRole,
            model: {
              id: "test-model",
              providerID: "synthetic",
              variant: "fast",
            },
            location: { directory: repoDir },
            title: "eval-fixture",
          });
        }

        return jsonData({ id: "root" });
      }

      case "/api/session/root/prompt": {
        expect(decodeJsonString(await request.text())).toEqual({
          text: "Synthetic task",
        });
        options.onPrompt?.({
          emit,
          closeEvents,
          resolveExit: exitControl.resolve,
        });

        return jsonData({});
      }

      case "/api/session/root/message":
      case "/api/session/child/message":
      case "/api/session/grandchild/message": {
        return await handleMessages(pathname, searchParams);
      }

      default: {
        return new Response(null, { status: 404 });
      }
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      calls.push(`${request.method} ${pathname}`);

      return (
        handleReadiness(pathname, searchParams) ??
        (await handlePermissionOrForm(pathname, request, searchParams)) ??
        handleCancelOrInterrupt(request.method, pathname) ??
        handlePollingRoute(pathname, searchParams) ??
        (await handleSessionRoute(pathname, request, searchParams))
      );
    },
  });

  return {
    server,
    calls,
    actions,
    permissionReplies,
    interrupts,
    cancelledShells,
    cancelledJobs,
    holdSecondPage: (gate: Promise<undefined>, onEntered: () => void): void => {
      messagesGate = gate;
      onPage2Entered = onEntered;
    },
    run: async (
      wallTimeoutMs = 2000,
      readinessTimeoutMs = 1000,
      signal = new AbortController().signal
    ) => {
      const baseOptions = {
        client: OpenCode.make({ baseUrl: server.url.origin }),
        repoDir,
        trialId: "fixture",
        activeRole,
        modelSpec,
        activeProviderIds,
        prompt: "Synthetic task",
        wallTimeoutMs,
        readinessTimeoutMs,
        pollIntervalMs: 5,
        signal,
      };

      return options.useExitPromise === true
        ? await runSession({ ...baseOptions, exitPromise: exitControl.promise })
        : await runSession(baseOptions);
    },
  };
};

type FakeFixture = ReturnType<typeof startFakeOpenCode>;

const withFakeOpenCode = async (
  options: FakeOpenCodeOptions,
  fn: (fixture: FakeFixture) => Promise<void>
): Promise<void> => {
  const fixture = startFakeOpenCode(options);

  try {
    await fn(fixture);
  } finally {
    await fixture.server.stop(true);
  }
};

const waitUntil = async (
  condition: () => boolean,
  deadline: number
): Promise<void> => {
  if (condition() || Date.now() >= deadline) {
    return;
  }

  await Bun.sleep(5);
  await waitUntil(condition, deadline);
};

test.concurrent("waits for both readiness barriers and collects quiescent root and descendant messages", async () => {
  let completeReportDelivered = false;
  let grandchildInboxDelivered = false;

  await withFakeOpenCode(
    {
      stagedReadiness: true,
      validateSessionCreate: true,
      onPrompt: ({ emit }) => {
        emit("permission.asked", {
          id: "ask",
          sessionID: "child",
          action: "edit",
          resources: ["fixture"],
        });
        emit("permission.asked", {
          id: "ask-ext",
          sessionID: "root",
          action: "external_directory",
          resources: ["/etc/passwd"],
        });
        emit(
          "session.text.started",
          { sessionID: "root", assistantMessageID: "answer", ordinal: 0 },
          1520
        );
        emit(
          "session.text.started",
          { sessionID: "root", assistantMessageID: "answer", ordinal: 1 },
          1620
        );
        emit("session.retry.scheduled", {
          sessionID: "child",
          assistantMessageID: "child-answer",
          attempt: 1,
        });
        emit("form.created", questionForm("question"));
        emit("session.idle", { sessionID: "root" });
      },
      onJobs: (poll) => nestedJobs(poll, poll === 1 ? "running" : "completed"),
      onRootInbox: (poll, emit) => {
        if (poll <= 2) {
          return [{ id: "child-report" }];
        }

        if (poll === 3) {
          emit("session.inbox.delivered", {
            sessionID: "root",
            inboxID: "child-report",
          });
          emit("session.status", {
            sessionID: "root",
            status: { type: "busy" },
          });
          setTimeout(() => {
            completeReportDelivered = true;
            emit("session.execution.succeeded", { sessionID: "root" });
          }, 5);
        }

        return [];
      },
      onGrandchildInbox: (poll, emit) => {
        if (poll === 1) {
          return [{ id: "nested-task" }];
        }

        if (!grandchildInboxDelivered) {
          grandchildInboxDelivered = true;
          emit("session.inbox.delivered", {
            sessionID: "grandchild",
            inboxID: "nested-task",
          });
        }

        return [];
      },
      isRootMessagesReady: () => completeReportDelivered,
      isGrandchildMessagesReady: () => grandchildInboxDelivered,
    },
    async (fixture) => {
      const result = await fixture.run();
      expect(result.exitCode).toBe(0);
      expect(result.errorDiagnostic).toBeNull();
      expect(result.rootSessionId).toBe("root");
      expect(fixture.actions).toContainEqual({ type: "permission" });
      expect(fixture.actions).toContainEqual({ type: "permission-reject" });
      expect(fixture.actions).toContainEqual({ type: "form" });
      expect(result.questionFormCount).toBe(1);
      expect(result.scheduledRetries).toBe(1);
      expect(result.textStartedMsByMessageId).toEqual(
        new Map([["answer", 1520]])
      );
      expect(result.rootMessages.map(({ id }) => id)).toEqual([
        "first",
        "second",
      ]);
      expect(
        result.childMessagesBySessionId.get("child")?.map(({ id }) => id)
      ).toEqual(["review"]);
      expect(
        result.childMessagesBySessionId.get("grandchild")?.map(({ id }) => id)
      ).toEqual(["nested"]);
    }
  );
});

test.concurrent("retries transient readiness errors and ignores already-settled permission and form replies", async () => {
  await withFakeOpenCode(
    {
      stagedReadiness: true,
      transientReadinessOnce: true,
      onPrompt: ({ emit }) => {
        emit("permission.asked", {
          id: "ask-ext",
          sessionID: "root",
          action: "external_directory",
          resources: ["/etc/passwd"],
        });
        emit("permission.asked", {
          id: "ask-settled",
          sessionID: "root",
          action: "external_directory",
          resources: ["/etc/hosts"],
        });
        emit("form.created", questionForm("form-settled"));
        emit("session.idle", { sessionID: "root" });
      },
    },
    async (fixture) => {
      const result = await fixture.run();
      expect(result.exitCode).toBe(0);
      expect(result.errorDiagnostic).toBeNull();
      expect(fixture.actions).toContainEqual({ type: "permission-settled" });
      expect(fixture.actions).toContainEqual({ type: "form-settled" });

      for (const [name, msg, status, retryable] of [
        [
          "InvalidCursorError",
          "Cursor cannot be combined with order",
          400,
          false,
        ],
        ["UnknownError", "Unexpected server failure", 500, true],
      ] as const) {
        const err = new Error(msg);
        err.name = name;
        expect(errorDiagnostic(err)).toMatchObject({ status, retryable });
      }
    }
  );
});

test.concurrent("completes quiescence when session.active clears without a follow-up SSE event", async () => {
  let activeCleared = false;

  await withFakeOpenCode(
    {
      onPrompt: ({ emit }) => {
        emit("session.idle", { sessionID: "root" });
      },
      onActive: (poll) => {
        if (poll === 1) {
          return { root: { type: "running" } };
        }

        activeCleared = true;

        return {};
      },
      isRootMessagesReady: () => activeCleared,
    },
    async (fixture) => {
      const result = await fixture.run(1000);
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.rootMessages.map(({ id }) => id)).toEqual([
        "first",
        "second",
      ]);
    }
  );
});

test.concurrent("propagates child subagent execution failures as retryable diagnostics", async () => {
  await withFakeOpenCode(
    {
      onPrompt: ({ emit }) => {
        emit("session.execution.failed", {
          sessionID: "child",
          error: {
            type: "ServiceUnavailableError",
            status: 503,
            message: "Upstream busy",
          },
        });
        emit("session.idle", { sessionID: "root" });
      },
      onJobs: (poll) => nestedJobs(poll),
    },
    async (fixture) => {
      const result = await fixture.run(1000);
      expect(result.exitCode).toBe(1);
      expect(result.errorDiagnostic).toMatchObject({
        errorType: "ServiceUnavailableError",
        status: 503,
        retryable: true,
      });
    }
  );
});

test.concurrent("waits for buffered unowned events and owned children listed in session.active before quiescence", async () => {
  let activeCleared = false;

  await withFakeOpenCode(
    {
      onPrompt: ({ emit }) => {
        emit("permission.asked", {
          id: "ask",
          sessionID: "child",
          action: "edit",
          resources: ["fixture"],
        });
        emit("session.idle", { sessionID: "root" });
      },
      onJobs: (poll) =>
        poll >= 2 ? [subagentJob("job", "root", "child")] : [],
      onActive: (poll) => {
        if (poll === 1) {
          return { child: { type: "running" } };
        }

        activeCleared = true;

        return {};
      },
      isRootMessagesReady: () => activeCleared,
    },
    async (fixture) => {
      const result = await fixture.run(1500);
      expect(result.exitCode).toBe(0);
      expect(result.errorDiagnostic).toBeNull();
      expect(fixture.actions).toContainEqual({ type: "permission" });
      expect(result.rootMessages.map(({ id }) => id)).toEqual([
        "first",
        "second",
      ]);
      expect(
        result.childMessagesBySessionId.get("child")?.map(({ id }) => id)
      ).toEqual(["review"]);
    }
  );
});

test.concurrent("does not replay buffered unowned child interactions or overwrite primary failure during teardown", async () => {
  await withFakeOpenCode(
    {
      onPrompt: ({ emit }) => {
        emit("permission.asked", {
          id: "ask",
          sessionID: "child",
          action: "edit",
          resources: ["fixture"],
        });
        emit("form.created", questionForm("child-question", "child"));
        emit("session.idle", { sessionID: "root" });
      },
      onJobs: (poll) =>
        poll === 1
          ? jsonErr("InternalServerError", "Job list failed", 500)
          : [subagentJob("job", "root", "child")],
      failRootMessages: true,
    },
    async (fixture) => {
      const result = await fixture.run(1500);
      expect(result.exitCode).toBe(1);
      expect(result.errorDiagnostic).toMatchObject({
        errorType: "UnexpectedStatus",
        status: 500,
        retryable: true,
      });
      expect(result.questionFormCount).toBe(0);
      expect(fixture.actions).toEqual([]);
      expect(
        fixture.calls.some(
          (call) => call.includes("/permission/") || call.includes("/form/")
        )
      ).toBe(false);
      expect(
        result.childMessagesBySessionId.get("child")?.map(({ id }) => id)
      ).toEqual(["review"]);
    }
  );
});

const reportRaceOptions = (): FakeOpenCodeOptions => {
  let reportDelivered = false;
  let activeCleared = false;

  return {
    onPrompt: ({ emit }) => {
      emit("session.idle", { sessionID: "root" });
    },
    onJobs: (poll) => nestedJobs(poll),
    onActive: (poll, emit) => {
      if (poll === 1) {
        setTimeout(() => {
          reportDelivered = true;
          emit("session.inbox.delivered", {
            sessionID: "root",
            inboxID: "child-report",
          });
          emit("session.execution.succeeded", { sessionID: "root" });
        }, 5);

        return { root: { type: "running" } };
      }

      activeCleared = true;

      return {};
    },
    isRootMessagesReady: () => activeCleared && reportDelivered,
  };
};

test.concurrent("does not treat an empty inbox as idle while the root processes a report", async () => {
  await withFakeOpenCode(reportRaceOptions(), async (fixture) => {
    const result = await fixture.run();
    expect(result.exitCode).toBe(0);
    expect(result.rootMessages.map(({ id }) => id)).toEqual([
      "first",
      "second",
    ]);
  });
});

test.concurrent("reports an interrupt when abort arrives during message pagination", async () => {
  const abort = new AbortController();
  const page = Promise.withResolvers<undefined>();
  const page2Entered = Promise.withResolvers<undefined>();

  await withFakeOpenCode(reportRaceOptions(), async (fixture) => {
    fixture.holdSecondPage(page.promise, () => {
      page2Entered.resolve(undefined);
    });

    try {
      const resultPromise = fixture.run(2000, 1000, abort.signal);

      const entered = await Promise.race([
        page2Entered.promise.then(() => true),
        resultPromise.then(() => false),
      ]);

      expect(entered).toBe(true);
      abort.abort();
      page.resolve(undefined);
      const result = await resultPromise;
      expect(result).toMatchObject({
        exitCode: 130,
        timedOut: false,
        interrupted: true,
      });
      expect(result.rootMessages.map(({ id }) => id)).toEqual([
        "first",
        "second",
      ]);
      expect(fixture.interrupts).toEqual(["root"]);
    } finally {
      page.resolve(undefined);
    }
  });
});

const sessionClassifyCases: readonly (readonly [
  string,
  FakeOpenCodeOptions,
  string,
  boolean,
])[] = [
  [
    "external",
    {
      onPrompt: ({ emit }) => {
        emit("form.created", {
          form: {
            id: "oauth",
            sessionID: "root",
            title: "Login",
            fields: [
              { type: "external", key: "login", url: "http://127.0.0.1/oauth" },
            ],
          },
        });
      },
    },
    "ExternalFormError",
    false,
  ],
  [
    "disconnected",
    {
      onPrompt: ({ closeEvents }) => {
        closeEvents();
      },
    },
    "PrematureSseDisconnectError",
    true,
  ],
  ["not-connected", { connectOnSse: false }, "ReadinessTimeoutError", true],
];

test.concurrent.each(sessionClassifyCases)(
  "classifies %s sessions",
  async (label, options, errorType, retryable) => {
    await withFakeOpenCode(options, async (fixture) => {
      const result = await fixture.run(
        2000,
        label === "not-connected" ? 40 : 1000
      );

      expect(result.errorDiagnostic).toMatchObject({ errorType, retryable });
      expect(result.exitCode).toBe(1);
      expect(result.questionFormCount).toBe(0);
      expect(fixture.actions).toEqual([]);

      if (label === "not-connected") {
        expect(fixture.calls).toEqual(["GET /api/event"]);
      }
    });
  }
);

test.concurrent("interrupts on wall timeout, cancels descendant subagent/shell/codemode jobs, and collects partial messages", async () => {
  await withFakeOpenCode(
    { onJobs: () => RUNNING_DESCENDANT_JOBS },
    async (fixture) => {
      const result = await fixture.run(250);
      expect(result).toMatchObject({
        exitCode: 124,
        timedOut: true,
        interrupted: false,
        errorDiagnostic: { retryable: false },
      });
      expect(fixture.interrupts).toContain("root");
      expect(fixture.interrupts).toContain("child");
      expect(fixture.cancelledShells).toEqual(["sh-1"]);
      expect(fixture.cancelledJobs).toEqual(["cm-1"]);
      expect(result.rootMessages.map(({ id }) => id)).toEqual([
        "first",
        "second",
      ]);
    }
  );
});

test.concurrent("distinguishes external abort from wall timeout and cancels descendant jobs", async () => {
  const abort = new AbortController();

  await withFakeOpenCode(
    { onJobs: () => RUNNING_DESCENDANT_JOBS },
    async (fixture) => {
      const resultPromise = fixture.run(2000, 1000, abort.signal);
      await waitUntil(
        () => fixture.calls.includes("POST /api/session/root/prompt"),
        Date.now() + 1000
      );

      abort.abort();
      const result = await resultPromise;
      expect(result).toMatchObject({
        exitCode: 130,
        timedOut: false,
        interrupted: true,
      });
      expect(fixture.interrupts).toContain("root");
      expect(fixture.interrupts).toContain("child");
      expect(fixture.cancelledShells).toEqual(["sh-1"]);
      expect(fixture.cancelledJobs).toEqual(["cm-1"]);
    }
  );
});

test.each([
  [
    "retryable HTTP statuses",
    [
      408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 528,
      529,
    ].map((status) => ({ errorType: "UnexpectedStatus", status, message: "" })),
    true,
  ],
  [
    "non-retryable HTTP statuses",
    [
      ...[400, 401, 403, 404, 422].map((status) => ({
        errorType: "UnexpectedStatus",
        status,
        message: "fetch failed",
      })),
      ...[501, 519, 530].map((status) => ({
        errorType: "UnexpectedStatus",
        status,
        message: "",
      })),
    ],
    false,
  ],
  [
    "provider errors with 429 status",
    ["ProviderRequestError", "APICallError"].map((errorType) => ({
      errorType,
      status: 429,
      message: "",
    })),
    true,
  ],
  [
    "provider errors without status",
    ["ProviderRequestError", "APICallError"].map((errorType) => ({
      errorType,
      status: null,
      message: "",
    })),
    false,
  ],
  [
    "retryable transient & transport error types",
    [
      "OverloadedError",
      "RateLimitError",
      "ServerStartupError",
      "Transport",
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EPIPE",
      "UND_ERR_SOCKET",
      "fetch failed",
      "PrematureSseDisconnectError",
      "UnexpectedServerExitError",
      "ReadinessTimeoutError",
    ].map((errorType) => ({ errorType, status: null, message: "" })),
    true,
  ],
  [
    "non-retryable terminal error types",
    [
      "ModelNotFoundError",
      "UnsupportedModelError",
      "AgentNotFoundError",
      "ConfigInvalidError",
      "SchemaValidationError",
      "ExternalFormError",
      "WallClockTimeoutError",
      "SandboxLaunchError",
    ].map((errorType) => ({ errorType, status: 500, message: "fetch failed" })),
    false,
  ],
] as const)(
  "classifies HTTP and provider errors: %s",
  (_group, cases, expected) => {
    for (const failure of cases) {
      expect(isRetryableApiFailure(failure)).toBe(expected);
    }
  }
);

const permissionPolicyCases: readonly (readonly [
  string,
  "code-reviewer" | "coder",
  string,
  readonly string[],
  JsonObject | undefined,
  string,
])[] = [
  [
    "approves standalone reviewer worktree git diff",
    "code-reviewer",
    "root",
    ["git diff --no-ext-diff --no-textconv HEAD"],
    undefined,
    "once",
  ],
  [
    "rejects pair child worktree git diff",
    "coder",
    "child",
    ["git diff --no-ext-diff --no-textconv HEAD"],
    undefined,
    "reject",
  ],
  [
    "rejects background reviewer shell prompt",
    "code-reviewer",
    "root",
    ["git diff --no-ext-diff --no-textconv HEAD"],
    { background: true },
    "reject",
  ],
  [
    "rejects multi-resource reviewer shell prompt",
    "code-reviewer",
    "root",
    [
      "git diff --no-ext-diff --no-textconv HEAD",
      "git log --no-ext-diff --no-textconv -n 1",
    ],
    undefined,
    "reject",
  ],
];

test.concurrent.each(permissionPolicyCases)(
  "runSession permission policy: %s",
  async (_label, activeRole, sessionID, resources, metadata, expected) => {
    await withFakeOpenCode(
      {
        activeRole,
        modelSpec: "synthetic/model",
        activeProviderIds: ["synthetic"],
        onJobs: () =>
          sessionID === "root"
            ? []
            : [subagentJob("job-child", "root", sessionID)],
        onPrompt: ({ emit }) => {
          const base = {
            id: "perm-shell",
            sessionID,
            action: "shell",
            resources: [...resources],
          };

          emit(
            "permission.asked",
            metadata === undefined ? base : { ...base, metadata }
          );
          emit("session.execution.succeeded", { sessionID: "root" });
        },
      },
      async (fixture) => {
        await fixture.run(5000, 2000);
        expect(fixture.permissionReplies).toEqual([
          { id: "perm-shell", decision: expected },
        ]);
      }
    );
  }
);

test.each([
  [0, "PrematureSseDisconnectError"],
  [1, "UnexpectedServerExitError"],
] as const)(
  "runSession maps mid-session exitPromise code %d to %s",
  async (code, expectedErrorType) => {
    await withFakeOpenCode(
      {
        modelSpec: "synthetic/model",
        activeProviderIds: ["synthetic"],
        useExitPromise: true,
        onPrompt: ({ resolveExit }) => {
          queueMicrotask(() => {
            resolveExit(code);
          });
        },
      },
      async (fixture) => {
        const result = await fixture.run(5000, 2000);
        expect(result.errorDiagnostic?.errorType).toBe(expectedErrorType);
      }
    );
  }
);
