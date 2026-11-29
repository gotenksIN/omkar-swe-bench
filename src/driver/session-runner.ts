import { ClientError } from "@opencode/client";
import type {
  MessageListInput,
  OpenCodeClient,
  OpenCodeEvent,
  SessionMessageInfo,
  SessionStructuredError,
} from "@opencode/client";
import { Data, Deferred, Duration, Effect, Exit, Fiber, Option } from "effect";

import { parseModelRef } from "../config/models.ts";
import { isSafeReviewerShellCommand } from "../graders/reviewer-policy.ts";
import { isFiniteNumber } from "../util/json.ts";

const ReadinessTimeoutErrorBase = Data.TaggedError("ReadinessTimeoutError");
const WallClockTimeoutErrorBase = Data.TaggedError("WallClockTimeoutError");

type ReadinessTimeoutError = InstanceType<
  typeof ReadinessTimeoutErrorBase<{ readonly message: string }>
>;

export const readinessTimeoutError = (message: string): ReadinessTimeoutError =>
  new ReadinessTimeoutErrorBase<{ readonly message: string }>({ message });

export const isReadinessTimeoutError = (
  cause: unknown
): cause is ReadinessTimeoutError => cause instanceof ReadinessTimeoutErrorBase;

const wallClockTimeoutError = (message: string) =>
  new WallClockTimeoutErrorBase<{ readonly message: string }>({ message });

interface ErrorDiagnostic {
  readonly retryable: boolean;
  readonly status: number | null;
  readonly errorType: string;
  readonly message: string;
  readonly retryAfterMs: number | null;
}

type OwnedEvent = Extract<
  OpenCodeEvent,
  {
    type:
      | "session.text.started"
      | "session.retry.scheduled"
      | "permission.asked"
      | "form.created";
  }
>;

interface Wakeup {
  readonly current: () => Effect.Effect<void>;
  readonly notify: () => void;
}

export interface SessionRunResult {
  readonly rootSessionId: string | null;
  readonly rootMessages: readonly SessionMessageInfo[];
  readonly childMessagesBySessionId: ReadonlyMap<
    string,
    readonly SessionMessageInfo[]
  >;
  readonly textStartedMsByMessageId: ReadonlyMap<string, number>;
  readonly scheduledRetries: number;
  readonly questionFormCount: number;
  readonly timedOut: boolean;
  readonly interrupted: boolean;
  readonly exitCode: number;
  readonly errorDiagnostic: ErrorDiagnostic | null;
}

interface RunSessionOptions {
  readonly client: OpenCodeClient;
  readonly exitPromise?: Promise<number | null>;
  readonly repoDir: string;
  readonly trialId: string;
  readonly activeRole: "coder" | "code-reviewer";
  readonly modelSpec: string;
  readonly activeProviderIds: Iterable<string>;
  readonly prompt: string;
  readonly wallTimeoutMs: number;
  readonly readinessTimeoutMs?: number;
  readonly signal: AbortSignal;
}

const terminalErrors = new Set([
  "ModelNotFoundError",
  "UnsupportedModelError",
  "AgentNotFoundError",
  "ConfigInvalidError",
  "SchemaError",
  "SchemaValidationError",
  "ValidationError",
  "ParseError",
  "MalformedResponse",
  "UnsupportedContentType",
  "SseEventTooLarge",
  "ExternalFormError",
  "WallClockTimeoutError",
  "AbortError",
  "InvalidCursorError",
  "InvalidRequestError",
  "UnauthorizedError",
  "ForbiddenError",
  "SandboxLaunchError",
]);

const transientErrors = new Set([
  "Transport",
  "PrematureSseDisconnectError",
  "UnexpectedServerExitError",
  "ReadinessTimeoutError",
  "ServerStartupError",
  "OverloadedError",
  "RateLimitError",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_SOCKET",
  "fetch failed",
]);

// The client preserves the declared error tag, but not its HTTP status.
const declaredStatuses = new Map([
  ["InvalidCursorError", 400],
  ["InvalidRequestError", 400],
  ["UnauthorizedError", 401],
  ["ForbiddenError", 403],
  ["InternalServerError", 500],
  ["UnknownError", 500],
  ["ServiceUnavailableError", 503],
]);

const transientReadinessErrors = new Set([
  "LocationNotFoundError",
  "ServiceUnavailableError",
]);

const settledReplyErrors = new Set([
  "PermissionNotFoundError",
  "FormNotFoundError",
  "FormAlreadySettledError",
]);

export const isRetryableApiFailure = ({
  status,
  errorType,
  message,
}: Omit<ErrorDiagnostic, "retryable" | "retryAfterMs">): boolean => {
  if (
    terminalErrors.has(errorType) ||
    (status !== null && [400, 401, 403, 404, 422].includes(status))
  ) {
    return false;
  }

  return (
    (status !== null &&
      ([408, 429, 500, 502, 503, 504].includes(status) ||
        (status >= 520 && status <= 529))) ||
    transientErrors.has(errorType) ||
    /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|fetch failed)\b/u.test(
      message
    )
  );
};

const diagnostic = ({
  type: errorType,
  message,
  status,
  retryAfterMs,
}: SessionStructuredError): ErrorDiagnostic => {
  const fields = { errorType, message, status: status ?? null };

  return {
    ...fields,
    retryAfterMs: retryAfterMs ?? null,
    retryable: isRetryableApiFailure(fields),
  };
};

const hasStatus = (value: unknown): value is { status: number } => {
  const boxed = new Object(value);

  return value === boxed && "status" in boxed && Number.isFinite(boxed.status);
};

export const errorDiagnostic = (cause: unknown): ErrorDiagnostic => {
  if (!(cause instanceof Error)) {
    return diagnostic({ type: "Error", message: String(cause) });
  }

  const details: SessionStructuredError = {
    type: cause instanceof ClientError ? cause.reason : cause.name,
    message: cause.message,
  };

  if (hasStatus(cause)) {
    details.status = cause.status;
  } else if (
    cause instanceof ClientError &&
    cause.reason === "UnexpectedStatus" &&
    hasStatus(cause.cause)
  ) {
    details.status = cause.cause.status;
  } else {
    const status = declaredStatuses.get(cause.name);

    if (status !== undefined) {
      details.status = status;
    }
  }

  if ("retryAfterMs" in cause && isFiniteNumber(cause.retryAfterMs)) {
    details.retryAfterMs = cause.retryAfterMs;
  }

  if ("code" in cause && transientErrors.has(String(cause.code))) {
    details.type = String(cause.code);
  }

  return diagnostic(details);
};

const permissionRejectReason = (
  rejectExternal: boolean,
  rejectReviewerShell: boolean,
  allowWorktreeDiff: boolean
): string => {
  if (rejectExternal) {
    return "Access outside the trial repository is disabled in benchmark runs.";
  }

  if (rejectReviewerShell) {
    return allowWorktreeDiff
      ? "Run one foreground git diff --no-ext-diff --no-textconv [<rev>..<rev> | <rev>] or git log --no-ext-diff --no-textconv command per shell call."
      : "Run one foreground git diff --no-ext-diff --no-textconv <rev>..<rev> or git log --no-ext-diff --no-textconv command per shell call.";
  }

  return "Write and execution actions are disabled for read-only reviews.";
};

const pickChildFailure = (
  owned: ReadonlySet<string>,
  rootSessionId: string | null,
  childExecutionFailures: ReadonlyMap<string, ErrorDiagnostic>
): ErrorDiagnostic | null => {
  let fallback: ErrorDiagnostic | null = null;

  for (const id of owned) {
    if (id === rootSessionId) {
      continue;
    }

    const childError = childExecutionFailures.get(id);

    if (childError === undefined) {
      continue;
    }

    if (childError.retryable) {
      return childError;
    }

    fallback ??= childError;
  }

  return fallback;
};

const pickAssistantFailure = (
  rootMessages: readonly SessionMessageInfo[],
  childMessagesBySessionId: ReadonlyMap<string, SessionMessageInfo[]>
): ErrorDiagnostic | null => {
  let fallback: ErrorDiagnostic | null = null;

  for (const messages of [rootMessages, ...childMessagesBySessionId.values()]) {
    const lastAssistant = messages.findLast(
      (message) => message.type === "assistant"
    );

    if (
      lastAssistant?.type === "assistant" &&
      lastAssistant.finish === "error" &&
      lastAssistant.error !== undefined
    ) {
      const candidate = diagnostic(lastAssistant.error);

      if (candidate.retryable) {
        return candidate;
      }

      fallback ??= candidate;
    }
  }

  return fallback;
};

const resolveSessionExitCode = (
  timedOut: boolean,
  interrupted: boolean,
  failure: ErrorDiagnostic | null
): number => {
  if (timedOut) {
    return 124;
  }

  if (interrupted) {
    return 130;
  }

  return failure === null ? 0 : 1;
};

const isOwnedEvent = (event: OpenCodeEvent): event is OwnedEvent =>
  event.type === "session.text.started" ||
  event.type === "session.retry.scheduled" ||
  event.type === "permission.asked" ||
  event.type === "form.created";

const isLifecycleEvent = (
  event: OpenCodeEvent
): event is Extract<
  OpenCodeEvent,
  {
    type:
      | "session.execution.started"
      | "session.execution.succeeded"
      | "session.execution.failed"
      | "session.idle"
      | "session.status";
  }
> =>
  event.type === "session.execution.started" ||
  event.type === "session.execution.succeeded" ||
  event.type === "session.execution.failed" ||
  event.type === "session.idle" ||
  event.type === "session.status";

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

// Rotate the deferred before completing it because Deferred.doneUnsafe resumes
// waiting fibers synchronously.
const createWakeup = (): Wakeup => {
  let gate = Deferred.makeUnsafe<boolean>();

  return {
    current: () => Deferred.await(gate).pipe(Effect.asVoid),
    notify: (): void => {
      const previous = gate;
      gate = Deferred.makeUnsafe<boolean>();
      Deferred.doneUnsafe(previous, Exit.succeed(true));
    },
  };
};

const waitForPoll = (wakeup?: Effect.Effect<void>): Effect.Effect<void> =>
  wakeup === undefined
    ? Effect.sleep(Duration.millis(50))
    : Effect.raceFirst(Effect.sleep(Duration.millis(50)), wakeup);

const withReadinessTimeout = <A, E>(
  timeoutMs: number,
  effect: Effect.Effect<A, E>
): Effect.Effect<A, E | ReadinessTimeoutError> =>
  Effect.gen(function* runWithReadinessTimeout() {
    const outcome = yield* Effect.timeoutOption(
      effect,
      Duration.millis(timeoutMs)
    );

    if (Option.isNone(outcome)) {
      return yield* readinessTimeoutError(
        "Timed out waiting for OpenCode readiness."
      );
    }

    return outcome.value;
  });

const waitForLocationReadyEffect = (
  client: OpenCodeClient,
  repoDir: string,
  activeProviderIds: Iterable<string>,
  timeoutMs = 10_000,
  wakeup?: () => Effect.Effect<void>
): Effect.Effect<void, Error | ReadinessTimeoutError> => {
  const providers = new Set(activeProviderIds);
  const location = { directory: repoDir };

  return withReadinessTimeout(
    timeoutMs,
    Effect.gen(function* pollLocationReady() {
      for (;;) {
        const nextUpdate = wakeup?.();

        const fetchAgents = Effect.tryPromise({
          try: async (abortSignal) =>
            await client.agent.list({ location }, { signal: abortSignal }),
          catch: toError,
        });

        const fetchProviders = Effect.tryPromise({
          try: async (abortSignal) =>
            await client.provider.list({ location }, { signal: abortSignal }),
          catch: toError,
        });

        const ready = yield* Effect.all([fetchAgents, fetchProviders], {
          concurrency: 2,
        }).pipe(
          Effect.map(([agents, configuredProviders]) => {
            const agentIds = new Set(agents.data.map(({ id }) => id));

            const providerIds = new Set(
              configuredProviders.data.map(({ id }) => id)
            );

            return (
              agentIds.has("coder") &&
              agentIds.has("code-reviewer") &&
              providers.values().every((id) => providerIds.has(id))
            );
          }),
          Effect.catch((error) =>
            transientReadinessErrors.has(error.name)
              ? Effect.succeed(false)
              : Effect.fail(error)
          )
        );

        if (ready) {
          return;
        }

        yield* waitForPoll(nextUpdate);
      }
    })
  );
};

export const waitForLocationReady = async (
  client: OpenCodeClient,
  repoDir: string,
  activeProviderIds: Iterable<string>,
  signal: AbortSignal,
  timeoutMs = 10_000,
  wakeup?: () => Effect.Effect<void>
): Promise<void> => {
  await Effect.runPromise(
    waitForLocationReadyEffect(
      client,
      repoDir,
      activeProviderIds,
      timeoutMs,
      wakeup
    ),
    { signal }
  );
};

const collectSessionMessages = async (
  client: OpenCodeClient,
  sessionID: string,
  signal: AbortSignal,
  messages: SessionMessageInfo[]
): Promise<void> => {
  await Effect.runPromise(
    Effect.gen(function* fetchSessionMessages() {
      const visited = new Set<string>();
      let cursor: string | undefined;

      for (;;) {
        const input: MessageListInput =
          cursor === undefined
            ? { sessionID, limit: 200, order: "asc" }
            : { sessionID, limit: 200, cursor };

        const page = yield* Effect.tryPromise({
          try: async (abortSignal) =>
            await client.message.list(input, { signal: abortSignal }),
          catch: toError,
        });

        if (page.data.length === 0) {
          return;
        }

        for (const message of page.data) {
          messages.push(message);
        }

        const nextCursor = page.cursor.next ?? undefined;

        if (nextCursor === undefined || visited.has(nextCursor)) {
          return;
        }

        visited.add(nextCursor);
        cursor = nextCursor;
      }
    }),
    { signal }
  );
};

export const runSession = async ({
  client,
  exitPromise,
  repoDir,
  trialId,
  activeRole,
  modelSpec,
  activeProviderIds,
  prompt,
  wallTimeoutMs,
  readinessTimeoutMs = 10_000,
  signal,
}: RunSessionOptions): Promise<SessionRunResult> => {
  const stop = new AbortController();
  const wall = new AbortController();
  const stream = new AbortController();
  const runSignal = AbortSignal.any([signal, stop.signal, wall.signal]);
  const request = { signal: runSignal };
  const updates = createWakeup();
  const activity = createWakeup();
  const owned = new Set<string>();
  const unowned = new Map<string, OwnedEvent[]>();
  const textStartedMsByMessageId = new Map<string, number>();
  const rootMessages: SessionMessageInfo[] = [];
  const childMessagesBySessionId = new Map<string, SessionMessageInfo[]>();
  let rootSessionId: string | null = null;
  let scheduledRetries = 0;
  let questionFormCount = 0;
  let pendingReplies = 0;
  let connected = false;
  let rootIdle = false;
  let treeActivity = 0;
  const sessionActivity = new Map<string, number>();
  const inboxPendingAt = new Map<string, number>();
  let streamFailure: ErrorDiagnostic | null = null;
  let executionFailure: ErrorDiagnostic | null = null;
  const childExecutionFailures = new Map<string, ErrorDiagnostic>();
  let failure: ErrorDiagnostic | null = null;

  const recordActivity = (sessionID: string): void => {
    treeActivity += 1;
    sessionActivity.set(sessionID, (sessionActivity.get(sessionID) ?? 0) + 1);
    activity.notify();
  };

  const wallTimerFiber = Effect.runFork(
    Effect.sleep(Duration.millis(wallTimeoutMs)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          wall.abort(
            wallClockTimeoutError("The trial exceeded its wall-clock timeout.")
          );
        })
      )
    )
  );

  const fail = (error: ErrorDiagnostic): void => {
    if (!runSignal.aborted) {
      failure ??= error;
      stop.abort();
    }
  };

  const reply = (work: Promise<void>): void => {
    pendingReplies += 1;

    const runReply = async (): Promise<void> => {
      try {
        await work;
      } catch (error) {
        if (error instanceof Error && settledReplyErrors.has(error.name)) {
          return;
        }

        fail(errorDiagnostic(error));
      } finally {
        pendingReplies -= 1;
        activity.notify();
      }
    };

    void runReply();
  };

  const handleOwned = (event: OwnedEvent, sessionID: string): void => {
    if (event.type === "session.text.started") {
      const id = event.data.assistantMessageID;

      if (!textStartedMsByMessageId.has(id)) {
        textStartedMsByMessageId.set(id, event.created);
      }
    } else if (event.type === "session.retry.scheduled") {
      scheduledRetries += 1;
    } else if (event.type === "permission.asked") {
      const rejectExternal = event.data.action === "external_directory";

      const isReviewerSession =
        activeRole === "code-reviewer" ||
        (rootSessionId !== null && sessionID !== rootSessionId);

      const rejectReviewerMutation =
        isReviewerSession &&
        ["edit", "write", "patch", "execute"].includes(event.data.action);

      const allowWorktreeDiff =
        activeRole === "code-reviewer" && sessionID === rootSessionId;

      const rejectReviewerShell =
        isReviewerSession &&
        event.data.action === "shell" &&
        (event.data.resources.length !== 1 ||
          event.data.metadata?.background === true ||
          !isSafeReviewerShellCommand(event.data.resources[0] ?? "", {
            allowWorktreeDiff,
          }));

      if (rejectExternal || rejectReviewerMutation || rejectReviewerShell) {
        reply(
          client.permission.reply(
            {
              sessionID,
              requestID: event.data.id,
              decision: "reject",
              message: permissionRejectReason(
                rejectExternal,
                rejectReviewerShell,
                allowWorktreeDiff
              ),
            },
            request
          )
        );
      } else {
        reply(
          client.permission.reply(
            { sessionID, requestID: event.data.id, decision: "once" },
            request
          )
        );
      }
    } else if (
      event.data.form.fields.some((field) => field.type === "external")
    ) {
      fail(
        diagnostic({
          type: "ExternalFormError",
          message: "External forms are disabled in benchmark runs.",
        })
      );
    } else {
      questionFormCount += 1;
      reply(
        client.session.form.cancel(
          {
            sessionID,
            formID: event.data.form.id,
            message:
              "Interactive questions are disabled in benchmark runs. Make a reasonable, reversible choice within task scope and continue.",
          },
          request
        )
      );
    }
  };

  const own = (sessionID: string): void => {
    if (!owned.has(sessionID)) {
      owned.add(sessionID);

      for (const event of unowned.get(sessionID) ?? []) {
        handleOwned(event, sessionID);
      }

      unowned.delete(sessionID);
    }
  };

  const handleExecutionOrStatusEvent = (
    event: Extract<
      OpenCodeEvent,
      {
        type:
          | "session.execution.started"
          | "session.execution.succeeded"
          | "session.execution.failed"
          | "session.idle"
          | "session.status";
      }
    >
  ): void => {
    if (event.data.sessionID === rootSessionId) {
      rootIdle =
        event.type === "session.idle" ||
        event.type === "session.execution.succeeded" ||
        event.type === "session.execution.failed" ||
        (event.type === "session.status" && event.data.status.type === "idle");

      if (event.type === "session.execution.failed") {
        executionFailure = diagnostic(event.data.error);
      } else if (
        event.type === "session.execution.succeeded" ||
        event.type === "session.execution.started"
      ) {
        executionFailure = null;
      }

      recordActivity(event.data.sessionID);

      return;
    }

    if (event.type === "session.execution.failed") {
      childExecutionFailures.set(
        event.data.sessionID,
        diagnostic(event.data.error)
      );
    } else if (
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.started"
    ) {
      childExecutionFailures.delete(event.data.sessionID);
    }

    if (rootSessionId !== null) {
      recordActivity(event.data.sessionID);
    }
  };

  const onEvent = (event: OpenCodeEvent): void => {
    if (event.type === "server.connected") {
      connected = true;
      activity.notify();
    } else if (
      event.type === "agent.updated" ||
      event.type === "provider.updated"
    ) {
      updates.notify();
    } else if (isOwnedEvent(event)) {
      const sessionID =
        event.type === "form.created"
          ? event.data.form.sessionID
          : event.data.sessionID;

      if (owned.has(sessionID)) {
        handleOwned(event, sessionID);
      } else if (rootSessionId !== null) {
        const pending = unowned.get(sessionID) ?? [];
        pending.push(event);
        unowned.set(sessionID, pending);
        activity.notify();
      }
    } else if (
      event.type === "session.inbox.enqueued" ||
      event.type === "session.inbox.delivered" ||
      event.type === "session.inbox.cancelled"
    ) {
      if (
        event.data.sessionID === rootSessionId ||
        owned.has(event.data.sessionID)
      ) {
        recordActivity(event.data.sessionID);
      }
    } else if (isLifecycleEvent(event)) {
      handleExecutionOrStatusEvent(event);
    }
  };

  const consumeEvents = async (): Promise<void> => {
    const eventSignal = AbortSignal.any([runSignal, stream.signal]);

    let disconnected = diagnostic({
      type: "PrematureSseDisconnectError",
      message: "The OpenCode event stream closed before quiescence.",
    });

    try {
      for await (const event of client.event.subscribe({
        signal: eventSignal,
      })) {
        onEvent(event);
      }
    } catch (error) {
      disconnected = errorDiagnostic(error);
    }

    if (!eventSignal.aborted) {
      streamFailure = disconnected;

      if (!rootIdle) {
        fail(disconnected);
      }

      activity.notify();
    }
  };

  const events = consumeEvents();
  let quiescent = false;

  const watchServerExit = async (): Promise<void> => {
    if (exitPromise === undefined) {
      return;
    }

    try {
      const code = await exitPromise;

      if (!quiescent && !stream.signal.aborted) {
        fail(
          diagnostic({
            type:
              code === 0
                ? "PrematureSseDisconnectError"
                : "UnexpectedServerExitError",
            message: `OpenCode exited before quiescence (code ${code}).`,
          })
        );
      }
    } catch (error) {
      fail(errorDiagnostic(error));
    }
  };

  void watchServerExit();

  const discoverChildren = async (
    sessionID: string,
    pollSignal: AbortSignal,
    replayUnowned: boolean
  ): Promise<boolean> => {
    const jobs = await client.experimental.job.list(
      { sessionID, descendants: true },
      { signal: pollSignal }
    );

    pollSignal.throwIfAborted();

    let running = false;

    for (const job of jobs) {
      if (job.kind === "subagent") {
        if (replayUnowned) {
          own(job.childSessionID);
        } else {
          owned.add(job.childSessionID);
        }
      }

      running ||= job.status === "running";
    }

    return running;
  };

  const waitUntilConnected = Effect.gen(function* awaitServerConnected() {
    for (;;) {
      if (connected) {
        return;
      }

      yield* waitForPoll(activity.current());
    }
  });

  const checkQuiescent = async (
    id: string,
    generation: number
  ): Promise<boolean> => {
    const running = await discoverChildren(id, runSignal, true);

    if (!rootIdle) {
      return false;
    }

    const polledSessions = Array.from(owned, (sessionID) => ({
      sessionID,
      activityBefore: sessionActivity.get(sessionID) ?? 0,
    }));

    const inboxes = await Promise.all(
      polledSessions.map(
        async ({ sessionID }) =>
          await client.session.inbox.list({ sessionID }, request)
      )
    );

    runSignal.throwIfAborted();

    let hasPendingInbox = false;

    for (const [
      index,
      { sessionID, activityBefore },
    ] of polledSessions.entries()) {
      const items = inboxes[index];

      if (items !== undefined && items.length > 0) {
        inboxPendingAt.set(sessionID, activityBefore);
        hasPendingInbox = true;
      }
    }

    if (hasPendingInbox) {
      return false;
    }

    const hasUnresolvedInbox = inboxPendingAt
      .entries()
      .some(
        ([sessionID, pendingAt]) =>
          (sessionActivity.get(sessionID) ?? 0) <= pendingAt
      );

    if (
      !(
        rootIdle &&
        generation === treeActivity &&
        !hasUnresolvedInbox &&
        !running &&
        pendingReplies === 0 &&
        unowned.size === 0
      )
    ) {
      return false;
    }

    // An inbox item can be consumed before its SSE delivery or busy event reaches us.
    const active = await client.session.active(request);
    runSignal.throwIfAborted();

    if (
      !rootIdle ||
      owned.values().some((sessionID) => Object.hasOwn(active, sessionID)) ||
      unowned.size > 0 ||
      generation !== treeActivity ||
      pendingReplies !== 0
    ) {
      return false;
    }

    quiescent = true;
    failure ??= executionFailure;

    return true;
  };

  let inflightQuiescenceCheck: Promise<boolean> | undefined;

  const runQuiescenceCheck = (id: string, generation: number) => {
    const check = checkQuiescent(id, generation);
    inflightQuiescenceCheck = check;

    const clearInflight = (): void => {
      if (inflightQuiescenceCheck === check) {
        inflightQuiescenceCheck = undefined;
      }
    };

    void check.finally(clearInflight).catch(() => null);

    return Effect.tryPromise({
      try: async () => await check,
      catch: (cause) => cause,
    });
  };

  const waitForQuiescence = async (id: string): Promise<void> => {
    await Effect.runPromise(
      Effect.gen(function* pollQuiescence() {
        for (;;) {
          if (runSignal.aborted) {
            yield* Effect.fail(runSignal.reason);
          }

          const wakeup = activity.current();
          const generation = treeActivity;

          if (rootIdle || unowned.size > 0) {
            const isQuiescent = yield* runQuiescenceCheck(id, generation);

            if (isQuiescent) {
              return;
            }
          }

          if (streamFailure !== null) {
            fail(streamFailure);
          }

          yield* waitForPoll(wakeup);
        }
      }),
      { signal: runSignal }
    );
  };

  try {
    await Effect.runPromise(
      withReadinessTimeout(readinessTimeoutMs, waitUntilConnected),
      { signal: runSignal }
    );

    const model = parseModelRef(modelSpec);
    await Effect.runPromise(
      waitForLocationReadyEffect(
        client,
        repoDir,
        new Set([model.providerID, ...activeProviderIds]),
        readinessTimeoutMs,
        updates.current
      ),
      { signal: runSignal }
    );

    const { id } = await client.session.create(
      {
        agent: activeRole,
        model,
        location: { directory: repoDir },
        title: `eval-${trialId}`,
      },
      request
    );

    rootSessionId = id;
    own(id);
    await client.session.prompt({ sessionID: id, text: prompt }, request);
    await waitForQuiescence(id);
  } catch (error) {
    failure ??= errorDiagnostic(runSignal.aborted ? runSignal.reason : error);
  } finally {
    await Effect.runPromise(Fiber.interrupt(wallTimerFiber));
    stop.abort();
    stream.abort();
    await Promise.allSettled([events, inflightQuiescenceCheck]);
  }

  const timedOut = wall.signal.aborted;
  const abortedBeforeQuiescence = !quiescent && !timedOut && signal.aborted;
  let sentInterrupt = false;

  const interrupt = async (
    sessionID: string,
    timeoutMs = 1000
  ): Promise<void> => {
    sentInterrupt = true;

    try {
      await client.session.interrupt(
        { sessionID },
        { signal: AbortSignal.timeout(timeoutMs) }
      );
    } catch {
      // Ignore interrupt errors during teardown.
    }
  };

  const collectAfterRun = async (sessionID: string): Promise<void> => {
    if (abortedBeforeQuiescence) {
      await interrupt(sessionID, 500);

      return;
    }

    const cleanupSignal = AbortSignal.timeout(3000);

    if (
      !quiescent &&
      (timedOut || signal.aborted || failure?.errorType === "ExternalFormError")
    ) {
      await interrupt(sessionID);
    }

    // The last job snapshot can contain children spawned right before quiescence or cancellation.
    try {
      await discoverChildren(sessionID, cleanupSignal, false);
    } catch {
      // Ignore child discovery errors during teardown.
    }

    const collected = await Promise.allSettled(
      Array.from(owned, async (id) => {
        const messages: SessionMessageInfo[] =
          id === sessionID ? rootMessages : [];

        if (id !== sessionID) {
          childMessagesBySessionId.set(id, messages);
        }

        await collectSessionMessages(client, id, cleanupSignal, messages);
      })
    );

    for (const result of collected) {
      if (result.status === "rejected") {
        failure ??= errorDiagnostic(result.reason);
      }
    }
  };

  if (rootSessionId !== null) {
    await collectAfterRun(rootSessionId);
  }

  failure ??= pickChildFailure(owned, rootSessionId, childExecutionFailures);
  failure ??= pickAssistantFailure(rootMessages, childMessagesBySessionId);

  const interrupted = !timedOut && signal.aborted;

  if (interrupted) {
    if (!sentInterrupt && rootSessionId !== null) {
      await interrupt(rootSessionId);
    }

    failure = diagnostic({
      type: "AbortError",
      message: "The trial was interrupted.",
    });
  }

  return {
    rootSessionId,
    rootMessages,
    childMessagesBySessionId,
    textStartedMsByMessageId,
    scheduledRetries,
    questionFormCount,
    timedOut,
    interrupted,
    exitCode: resolveSessionExitCode(timedOut, interrupted, failure),
    errorDiagnostic: failure,
  };
};
