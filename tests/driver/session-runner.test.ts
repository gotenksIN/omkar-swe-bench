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
  readonly useExitPromise?: boolean;
}

const RUNNING_DESCENDANT_JOBS: readonly JsonObject[] = [
  {
    id: "job-sub",
    kind: "subagent",
    sessionID: "root",
    childSessionID: "child",
    status: "running",
  },
  {
    id: "job-sh",
    kind: "shell",
    sessionID: "root",
    shellID: "sh-1",
    status: "running",
  },
  {
    id: "cm-1",
    kind: "codemode",
    sessionID: "root",
    status: "running",
  },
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
    if (pathname === "/api/agent") {
      expect(initialized).toBe(true);
      expect(searchParams.get("location[directory]")).toBe(repoDir);

      if (transientReadinessPending) {
        return Response.json(
          { _tag: "LocationNotFoundError", message: "Location booting" },
          { status: 404 }
        );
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

      return Response.json({ data });
    }

    if (pathname === "/api/provider") {
      expect(initialized).toBe(true);
      expect(searchParams.get("location[directory]")).toBe(repoDir);

      if (transientReadinessPending) {
        transientReadinessPending = false;

        return Response.json(
          { _tag: "ServiceUnavailableError", message: "Provider warming" },
          { status: 503 }
        );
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

      return Response.json({ data });
    }

    return null;
  };

  const handlePermissionOrForm = async (
    pathname: string,
    request: Request,
    searchParams: URLSearchParams
  ): Promise<Response | null> => {
    if (pathname === "/api/session/child/permission/ask/reply") {
      expect(decodeJsonString(await request.text())).toMatchObject({
        decision: "reject",
      });
      actions.push({ type: "permission" });

      return new Response(null, { status: 204 });
    }

    if (pathname === "/api/session/root/permission/ask-ext/reply") {
      expect(decodeJsonString(await request.text())).toMatchObject({
        decision: "reject",
      });
      actions.push({ type: "permission-reject" });

      return new Response(null, { status: 204 });
    }

    if (pathname === "/api/session/root/permission/ask-settled/reply") {
      actions.push({ type: "permission-settled" });

      return Response.json(
        {
          _tag: "PermissionNotFoundError",
          message: "Permission already settled",
        },
        { status: 404 }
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

      return Response.json(
        { _tag: "FormAlreadySettledError", message: "Form already settled" },
        { status: 409 }
      );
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
      return Response.json(
        {
          _tag: "InvalidCursorError",
          message: "Cursor cannot be combined with order",
        },
        { status: 400 }
      );
    }

    if (cursor === null) {
      expect(order).toBe("asc");
    }

    if (pathname === "/api/session/root/message") {
      expect([null, "page-2", "page-3"]).toContain(cursor);

      if (
        options.isRootMessagesReady !== undefined &&
        !options.isRootMessagesReady()
      ) {
        return Response.json({
          data: [idle("premature")],
          cursor: { previous: null, next: null },
        });
      }

      if (cursor === "page-2" && messagesGate !== undefined) {
        onPage2Entered?.();
        await messagesGate;
      }

      if (cursor === "page-3") {
        return Response.json({
          data: [],
          cursor: { previous: null, next: null },
        });
      }

      return Response.json({
        data: [idle(cursor === null ? "first" : "second")],
        cursor: { next: cursor === null ? "page-2" : "page-3" },
      });
    }

    if (
      pathname === "/api/session/grandchild/message" &&
      options.isGrandchildMessagesReady !== undefined &&
      !options.isGrandchildMessagesReady()
    ) {
      return Response.json({
        data: [idle("premature")],
        cursor: { previous: null, next: null },
      });
    }

    if (cursor !== null) {
      return Response.json({
        data: [],
        cursor: { previous: null, next: null },
      });
    }

    return Response.json({
      data: [idle(pathname.includes("grandchild") ? "nested" : "review")],
      cursor: { next: "done" },
    });
  };

  const handleCancelOrInterrupt = (
    method: string,
    pathname: string
  ): Response | null => {
    const interruptMatch = /^\/api\/session\/(?<id>[^/]+)\/interrupt$/u.exec(
      pathname
    );

    if (method === "POST" && interruptMatch?.groups?.id !== undefined) {
      interrupts.push(interruptMatch.groups.id);

      return Response.json({ interrupted: true });
    }

    const shellMatch = /^\/api\/shell\/(?<id>[^/]+)$/u.exec(pathname);

    if (method === "DELETE" && shellMatch?.groups?.id !== undefined) {
      cancelledShells.push(shellMatch.groups.id);

      return new Response(null, { status: 204 });
    }

    const jobCancelMatch =
      /^\/api\/experimental\/job\/(?<id>[^/]+)\/cancel$/u.exec(pathname);

    if (method === "POST" && jobCancelMatch?.groups?.id !== undefined) {
      cancelledJobs.push(jobCancelMatch.groups.id);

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

        return result instanceof Response
          ? result
          : Response.json({ data: result });
      }

      case "/api/session/active": {
        activePolls += 1;

        return Response.json({
          data: options.onActive?.(activePolls, emit) ?? {},
        });
      }

      case "/api/session/root/inbox": {
        return Response.json({
          data: options.onRootInbox?.(jobPolls, emit) ?? [],
        });
      }

      case "/api/session/child/inbox": {
        return Response.json({ data: [] });
      }

      case "/api/session/grandchild/inbox": {
        grandchildInboxPolls += 1;

        return Response.json({
          data: options.onGrandchildInbox?.(grandchildInboxPolls, emit) ?? [],
        });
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
    const pollingResponse = handlePollingRoute(pathname, searchParams);

    if (pollingResponse !== null) {
      return pollingResponse;
    }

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
          return Response.json(
            { _tag: "ServiceUnavailableError", message: "Not ready" },
            { status: 503 }
          );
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

        return Response.json({ data: { id: "root" } });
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

        return Response.json({ data: {} });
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

      const readinessResponse = handleReadiness(pathname, searchParams);

      if (readinessResponse !== null) {
        return readinessResponse;
      }

      const interactionResponse = await handlePermissionOrForm(
        pathname,
        request,
        searchParams
      );

      if (interactionResponse !== null) {
        return interactionResponse;
      }

      const cancelResponse = handleCancelOrInterrupt(request.method, pathname);

      if (cancelResponse !== null) {
        return cancelResponse;
      }

      return await handleSessionRoute(pathname, request, searchParams);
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

  const fixture = startFakeOpenCode({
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
      emit("form.created", {
        form: {
          id: "question",
          sessionID: "root",
          title: "Continue?",
          fields: [{ type: "boolean", key: "continue" }],
        },
      });
      emit("session.idle", { sessionID: "root" });
    },
    onJobs: (poll) => [
      {
        id: "job",
        kind: "subagent",
        sessionID: "root",
        childSessionID: "child",
        status: poll === 1 ? "running" : "completed",
      },
      ...(poll >= 2
        ? [
            {
              id: "nested",
              kind: "subagent",
              sessionID: "child",
              childSessionID: "grandchild",
              status: "completed",
            },
          ]
        : []),
    ],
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
  });

  try {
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
  } finally {
    await fixture.server.stop(true);
  }
});

test.concurrent("retries transient readiness errors and ignores already-settled permission and form replies", async () => {
  const fixture = startFakeOpenCode({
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
      emit("form.created", {
        form: {
          id: "form-settled",
          sessionID: "root",
          title: "Continue?",
          fields: [{ type: "boolean", key: "continue" }],
        },
      });
      emit("session.idle", { sessionID: "root" });
    },
  });

  try {
    const result = await fixture.run();
    expect(result.exitCode).toBe(0);
    expect(result.errorDiagnostic).toBeNull();
    expect(fixture.actions).toContainEqual({ type: "permission-settled" });
    expect(fixture.actions).toContainEqual({ type: "form-settled" });

    const invalidCursor = new Error("Cursor cannot be combined with order");
    invalidCursor.name = "InvalidCursorError";
    expect(errorDiagnostic(invalidCursor)).toMatchObject({
      status: 400,
      retryable: false,
    });

    const unknownError = new Error("Unexpected server failure");
    unknownError.name = "UnknownError";
    expect(errorDiagnostic(unknownError)).toMatchObject({
      status: 500,
      retryable: true,
    });
  } finally {
    await fixture.server.stop(true);
  }
});

test.concurrent("completes quiescence when session.active clears without a follow-up SSE event", async () => {
  let activeCleared = false;

  const fixture = startFakeOpenCode({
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
  });

  try {
    const result = await fixture.run(1000);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.rootMessages.map(({ id }) => id)).toEqual([
      "first",
      "second",
    ]);
  } finally {
    await fixture.server.stop(true);
  }
});

test.concurrent("propagates child subagent execution failures as retryable diagnostics", async () => {
  const fixture = startFakeOpenCode({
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
    onJobs: (poll) => [
      {
        id: "job",
        kind: "subagent",
        sessionID: "root",
        childSessionID: "child",
        status: "completed",
      },
      ...(poll >= 2
        ? [
            {
              id: "nested",
              kind: "subagent",
              sessionID: "child",
              childSessionID: "grandchild",
              status: "completed",
            },
          ]
        : []),
    ],
  });

  try {
    const result = await fixture.run(1000);
    expect(result.exitCode).toBe(1);
    expect(result.errorDiagnostic).toMatchObject({
      errorType: "ServiceUnavailableError",
      status: 503,
      retryable: true,
    });
  } finally {
    await fixture.server.stop(true);
  }
});

test.concurrent("waits for buffered unowned events and owned children listed in session.active before quiescence", async () => {
  let activeCleared = false;

  const fixture = startFakeOpenCode({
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
      poll >= 2
        ? [
            {
              id: "job",
              kind: "subagent",
              sessionID: "root",
              childSessionID: "child",
              status: "completed",
            },
          ]
        : [],
    onActive: (poll) => {
      if (poll === 1) {
        return { child: { type: "running" } };
      }

      activeCleared = true;

      return {};
    },
    isRootMessagesReady: () => activeCleared,
  });

  try {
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
  } finally {
    await fixture.server.stop(true);
  }
});

test.concurrent("does not replay buffered unowned child interactions or overwrite primary failure during teardown", async () => {
  const fixture = startFakeOpenCode({
    onPrompt: ({ emit }) => {
      emit("permission.asked", {
        id: "ask",
        sessionID: "child",
        action: "edit",
        resources: ["fixture"],
      });
      emit("form.created", {
        form: {
          id: "child-question",
          sessionID: "child",
          title: "Continue?",
          fields: [{ type: "boolean", key: "continue" }],
        },
      });
      emit("session.idle", { sessionID: "root" });
    },
    onJobs: (poll) =>
      poll === 1
        ? Response.json(
            { _tag: "InternalServerError", message: "Job list failed" },
            { status: 500 }
          )
        : [
            {
              id: "job",
              kind: "subagent",
              sessionID: "root",
              childSessionID: "child",
              status: "completed",
            },
          ],
  });

  try {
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
  } finally {
    await fixture.server.stop(true);
  }
});

const startReportRaceFixture = () => {
  let reportDelivered = false;
  let activeCleared = false;

  return startFakeOpenCode({
    onPrompt: ({ emit }) => {
      emit("session.idle", { sessionID: "root" });
    },
    onJobs: (poll) => [
      {
        id: "job",
        kind: "subagent",
        sessionID: "root",
        childSessionID: "child",
        status: "completed",
      },
      ...(poll >= 2
        ? [
            {
              id: "nested",
              kind: "subagent",
              sessionID: "child",
              childSessionID: "grandchild",
              status: "completed",
            },
          ]
        : []),
    ],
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
  });
};

test.concurrent("does not treat an empty inbox as idle while the root processes a report", async () => {
  const fixture = startReportRaceFixture();

  try {
    const result = await fixture.run();
    expect(result.exitCode).toBe(0);
    expect(result.rootMessages.map(({ id }) => id)).toEqual([
      "first",
      "second",
    ]);
  } finally {
    await fixture.server.stop(true);
  }
});

test.concurrent("reports an interrupt when abort arrives during message pagination", async () => {
  const fixture = startReportRaceFixture();
  const abort = new AbortController();
  const page = Promise.withResolvers<undefined>();
  const page2Entered = Promise.withResolvers<undefined>();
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
    await fixture.server.stop(true);
  }
});

test.concurrent.each([
  {
    label: "external",
    options: {
      onPrompt: ({ emit }: { readonly emit: EmitFn }) => {
        emit("form.created", {
          form: {
            id: "oauth",
            sessionID: "root",
            title: "Login",
            fields: [
              {
                type: "external",
                key: "login",
                url: "http://127.0.0.1/oauth",
              },
            ],
          },
        });
      },
    },
    errorType: "ExternalFormError",
    retryable: false,
  },
  {
    label: "disconnected",
    options: {
      onPrompt: ({ closeEvents }: { readonly closeEvents: () => void }) => {
        closeEvents();
      },
    },
    errorType: "PrematureSseDisconnectError",
    retryable: true,
  },
  {
    label: "not-connected",
    options: { connectOnSse: false },
    errorType: "ReadinessTimeoutError",
    retryable: true,
  },
])(
  "classifies $label sessions",
  async ({ label, options, errorType, retryable }) => {
    const fixture = startFakeOpenCode(options);

    try {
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
    } finally {
      await fixture.server.stop(true);
    }
  }
);

test.concurrent("interrupts on wall timeout, cancels descendant subagent/shell/codemode jobs, and collects partial messages", async () => {
  const fixture = startFakeOpenCode({
    onJobs: () => RUNNING_DESCENDANT_JOBS,
  });

  try {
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
  } finally {
    await fixture.server.stop(true);
  }
});

test.concurrent("distinguishes external abort from wall timeout and cancels descendant jobs", async () => {
  const fixture = startFakeOpenCode({
    onJobs: () => RUNNING_DESCENDANT_JOBS,
  });

  const abort = new AbortController();

  try {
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
  } finally {
    await fixture.server.stop(true);
  }
});

test.each([
  {
    group: "retryable HTTP statuses",
    cases: [
      408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 528,
      529,
    ].map((status) => ({
      errorType: "UnexpectedStatus",
      status,
      message: "",
    })),
    expected: true,
  },
  {
    group: "non-retryable HTTP statuses",
    cases: [400, 401, 403, 404, 422, 501, 519, 530].map((status) => ({
      errorType: "UnexpectedStatus",
      status,
      message: "",
    })),
    expected: false,
  },
  {
    group: "provider errors with 429 status",
    cases: ["ProviderRequestError", "APICallError"].map((errorType) => ({
      errorType,
      status: 429,
      message: "",
    })),
    expected: true,
  },
  {
    group: "provider errors without status",
    cases: ["ProviderRequestError", "APICallError"].map((errorType) => ({
      errorType,
      status: null,
      message: "",
    })),
    expected: false,
  },
  {
    group: "retryable transient & transport error types",
    cases: [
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
    expected: true,
  },
  {
    group: "non-retryable terminal error types",
    cases: [
      "ModelNotFoundError",
      "UnsupportedModelError",
      "AgentNotFoundError",
      "ConfigInvalidError",
      "SchemaValidationError",
      "ExternalFormError",
      "WallClockTimeoutError",
      "SandboxLaunchError",
    ].map((errorType) => ({
      errorType,
      status: 500,
      message: "fetch failed",
    })),
    expected: false,
  },
])("classifies HTTP and provider errors: $group", ({ cases, expected }) => {
  for (const failure of cases) {
    expect(isRetryableApiFailure(failure)).toBe(expected);
  }
});

const permissionPolicyCases: readonly {
  readonly label: string;
  readonly activeRole: "code-reviewer" | "coder";
  readonly sessionID: string;
  readonly resources: readonly string[];
  readonly metadata?: JsonObject;
  readonly expected: string;
}[] = [
  {
    label: "approves standalone reviewer worktree git diff",
    activeRole: "code-reviewer",
    sessionID: "root",
    resources: ["git diff --no-ext-diff --no-textconv HEAD"],
    expected: "once",
  },
  {
    label: "rejects pair child worktree git diff",
    activeRole: "coder",
    sessionID: "child",
    resources: ["git diff --no-ext-diff --no-textconv HEAD"],
    expected: "reject",
  },
  {
    label: "rejects background reviewer shell prompt",
    activeRole: "code-reviewer",
    sessionID: "root",
    resources: ["git diff --no-ext-diff --no-textconv HEAD"],
    metadata: { background: true },
    expected: "reject",
  },
  {
    label: "rejects multi-resource reviewer shell prompt",
    activeRole: "code-reviewer",
    sessionID: "root",
    resources: [
      "git diff --no-ext-diff --no-textconv HEAD",
      "git log --no-ext-diff --no-textconv -n 1",
    ],
    expected: "reject",
  },
];

test.concurrent.each(permissionPolicyCases)(
  "runSession permission policy: $label",
  async ({ activeRole, sessionID, resources, metadata, expected }) => {
    const fixture = startFakeOpenCode({
      activeRole,
      modelSpec: "synthetic/model",
      activeProviderIds: ["synthetic"],
      onJobs: () =>
        sessionID === "root"
          ? []
          : [
              {
                id: "job-child",
                kind: "subagent",
                sessionID: "root",
                childSessionID: sessionID,
                status: "completed",
              },
            ],
      onPrompt: ({ emit }) => {
        const permissionData: JsonObject =
          metadata === undefined
            ? {
                id: "perm-shell",
                sessionID,
                action: "shell",
                resources: [...resources],
              }
            : {
                id: "perm-shell",
                sessionID,
                action: "shell",
                resources: [...resources],
                metadata,
              };

        emit("permission.asked", permissionData);
        emit("session.execution.succeeded", { sessionID: "root" });
      },
    });

    try {
      await fixture.run(5000, 2000);
      expect(fixture.permissionReplies).toEqual([
        { id: "perm-shell", decision: expected },
      ]);
    } finally {
      await fixture.server.stop(true);
    }
  }
);

test.each([
  [0, "PrematureSseDisconnectError"],
  [1, "UnexpectedServerExitError"],
] as const)(
  "runSession maps mid-session exitPromise code %d to %s",
  async (code, expectedErrorType) => {
    const fixture = startFakeOpenCode({
      modelSpec: "synthetic/model",
      activeProviderIds: ["synthetic"],
      useExitPromise: true,
      onPrompt: ({ resolveExit }) => {
        queueMicrotask(() => {
          resolveExit(code);
        });
      },
    });

    try {
      const result = await fixture.run(5000, 2000);
      expect(result.errorDiagnostic?.errorType).toBe(expectedErrorType);
    } finally {
      await fixture.server.stop(true);
    }
  }
);
