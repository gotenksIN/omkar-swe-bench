/* oxlint-disable eslint/max-classes-per-file -- Effect v4 Schema.TaggedError defines one class per tagged error. */
import { ClientError } from "@opencode/client";
import type {
  MessageListInput,
  OpenCodeClient,
  OpenCodeEvent,
  SessionMessageInfo,
  SessionStructuredError,
} from "@opencode/client";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberSet,
  Latch,
  Option,
  Predicate,
  Schema,
} from "effect";

import { parseModelRef } from "../config/models.ts";
import { isSafeReviewerShellCommand } from "../graders/reviewer-policy.ts";

/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError is a class factory, not an error constructor. */
export class ReadinessTimeoutError extends Schema.TaggedError<ReadinessTimeoutError>()(
  "ReadinessTimeoutError",
  { message: Schema.String }
) {}

class WallClockTimeoutError extends Schema.TaggedError<WallClockTimeoutError>()(
  "WallClockTimeoutError",
  { message: Schema.String }
) {}
/* oxlint-enable unicorn/throw-new-error */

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
  readonly pollIntervalMs?: number;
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

const decodeStatus = Schema.decodeUnknownOption(
  Schema.Struct({ status: Schema.Finite })
);

const decodeErrorCode = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.String })
);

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

export const errorDiagnostic = (cause: unknown): ErrorDiagnostic => {
  if (!(cause instanceof Error)) {
    return diagnostic({ type: "Error", message: String(cause) });
  }

  const details: SessionStructuredError = {
    type: cause instanceof ClientError ? cause.reason : cause.name,
    message: cause.message,
  };

  const directStatus = decodeStatus(cause);

  if (Option.isSome(directStatus)) {
    details.status = directStatus.value.status;
  } else if (
    cause instanceof ClientError &&
    cause.reason === "UnexpectedStatus"
  ) {
    const nestedStatus = decodeStatus(cause.cause);

    if (Option.isSome(nestedStatus)) {
      details.status = nestedStatus.value.status;
    }
  } else {
    const status = declaredStatuses.get(cause.name);

    if (status !== undefined) {
      details.status = status;
    }
  }

  if (
    "retryAfterMs" in cause &&
    Predicate.isNumber(cause.retryAfterMs) &&
    Number.isFinite(cause.retryAfterMs)
  ) {
    details.retryAfterMs = cause.retryAfterMs;
  }

  const errorCode = decodeErrorCode(cause);

  if (Option.isSome(errorCode) && transientErrors.has(errorCode.value.code)) {
    details.type = errorCode.value.code;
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

const waitForPoll = (
  wakeup?: Latch.Latch,
  pollIntervalMs = 50
): Effect.Effect<void> =>
  wakeup === undefined
    ? Effect.sleep(Duration.millis(pollIntervalMs))
    : Effect.raceFirst(
        Effect.sleep(Duration.millis(pollIntervalMs)),
        wakeup.await
      );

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
      return yield* new ReadinessTimeoutError({
        message: "Timed out waiting for OpenCode readiness.",
      });
    }

    return outcome.value;
  });

const waitForLocationReadyEffect = (
  client: OpenCodeClient,
  repoDir: string,
  activeProviderIds: Iterable<string>,
  timeoutMs = 10_000,
  wakeup?: Latch.Latch,
  pollIntervalMs = 50
): Effect.Effect<void, Error | ReadinessTimeoutError> => {
  const providers = new Set(activeProviderIds);
  const location = { directory: repoDir };

  return withReadinessTimeout(
    timeoutMs,
    Effect.gen(function* pollLocationReady() {
      for (;;) {
        if (wakeup !== undefined) {
          yield* wakeup.close;
        }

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

        yield* waitForPoll(wakeup, pollIntervalMs);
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
  wakeup?: Latch.Latch,
  pollIntervalMs = 50
): Promise<void> => {
  await Effect.runPromise(
    waitForLocationReadyEffect(
      client,
      repoDir,
      activeProviderIds,
      timeoutMs,
      wakeup,
      pollIntervalMs
    ),
    { signal }
  );
};

const collectSessionMessagesEffect = Effect.fnUntraced(
  function* fetchSessionMessages(
    client: OpenCodeClient,
    sessionID: string,
    messages: SessionMessageInfo[]
  ) {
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
  }
);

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
  pollIntervalMs = 50,
  signal,
}: RunSessionOptions): Promise<SessionRunResult> => {
  const owned = new Set<string>();
  const unowned = new Map<string, OwnedEvent[]>();
  const textStartedMsByMessageId = new Map<string, number>();
  const rootMessages: SessionMessageInfo[] = [];
  const childMessagesBySessionId = new Map<string, SessionMessageInfo[]>();
  let rootSessionId: string | null = null;
  let scheduledRetries = 0;
  let questionFormCount = 0;
  let connected = false;
  let rootIdle = false;
  let quiescent = false;
  let timedOut = false;
  let treeActivity = 0;
  const sessionActivity = new Map<string, number>();
  const inboxPendingAt = new Map<string, number>();
  let streamFailure: ErrorDiagnostic | null = null;
  let executionFailure: ErrorDiagnostic | null = null;
  const childExecutionFailures = new Map<string, ErrorDiagnostic>();
  let failure: ErrorDiagnostic | null = null;

  const discoverChildrenEffect = Effect.fnUntraced(function* discoverChildren(
    sessionID: string,
    replayUnowned: boolean,
    onOwn?: (childId: string) => void
  ) {
    const jobs = yield* Effect.tryPromise({
      try: async (abortSignal) =>
        await client.experimental.job.list(
          { sessionID, descendants: true },
          { signal: abortSignal }
        ),
      catch: toError,
    });

    let running = false;

    for (const job of jobs) {
      if (job.kind === "subagent") {
        if (replayUnowned && onOwn !== undefined) {
          onOwn(job.childSessionID);
        } else {
          owned.add(job.childSessionID);
        }
      }

      running ||= job.status === "running";
    }

    return running;
  });

  const sessionWorkflow = Effect.scoped(
    Effect.gen(function* runScopedSession() {
      const updates = yield* Latch.make();
      const activity = yield* Latch.make();
      const replyFibers = yield* FiberSet.make<null, never>();
      const fatalFailure = yield* Deferred.make<ErrorDiagnostic>();

      const recordActivity = (sessionID: string): void => {
        treeActivity += 1;
        sessionActivity.set(
          sessionID,
          (sessionActivity.get(sessionID) ?? 0) + 1
        );
        activity.openUnsafe();
      };

      const fail = (error: ErrorDiagnostic): void => {
        failure ??= error;
        Deferred.doneUnsafe(fatalFailure, Exit.succeed(error));
      };

      const runReply = (effect: Effect.Effect<void, Error>): void => {
        const fiber = Effect.runFork(
          effect.pipe(
            Effect.match({
              onSuccess: () => null,
              onFailure: (replyError) => {
                if (!settledReplyErrors.has(replyError.name)) {
                  fail(errorDiagnostic(replyError));
                }

                return null;
              },
            }),
            Effect.ensuring(activity.open)
          )
        );

        FiberSet.addUnsafe(replyFibers, fiber);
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
            runReply(
              Effect.tryPromise({
                try: async (abortSignal) => {
                  await client.permission.reply(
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
                    { signal: abortSignal }
                  );
                },
                catch: toError,
              })
            );
          } else {
            runReply(
              Effect.tryPromise({
                try: async (abortSignal) => {
                  await client.permission.reply(
                    { sessionID, requestID: event.data.id, decision: "once" },
                    { signal: abortSignal }
                  );
                },
                catch: toError,
              })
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
          runReply(
            Effect.tryPromise({
              try: async (abortSignal) => {
                await client.session.form.cancel(
                  {
                    sessionID,
                    formID: event.data.form.id,
                    message:
                      "Interactive questions are disabled in benchmark runs. Make a reasonable, reversible choice within task scope and continue.",
                  },
                  { signal: abortSignal }
                );
              },
              catch: toError,
            })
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
            (event.type === "session.status" &&
              event.data.status.type === "idle");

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
          activity.openUnsafe();
        } else if (
          event.type === "agent.updated" ||
          event.type === "provider.updated"
        ) {
          updates.openUnsafe();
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
            activity.openUnsafe();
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

      yield* Effect.forkScoped(
        Effect.tryPromise({
          try: async (abortSignal) => {
            let disconnected = diagnostic({
              type: "PrematureSseDisconnectError",
              message: "The OpenCode event stream closed before quiescence.",
            });

            try {
              for await (const event of client.event.subscribe({
                signal: abortSignal,
              })) {
                onEvent(event);
              }
            } catch (error) {
              disconnected = errorDiagnostic(error);
            }

            if (!abortSignal.aborted) {
              streamFailure = disconnected;

              if (!rootIdle) {
                fail(disconnected);
              }

              activity.openUnsafe();
            }
          },
          catch: () => null,
        }).pipe(Effect.ignore)
      );

      if (exitPromise !== undefined) {
        yield* Effect.forkScoped(
          Effect.tryPromise({
            try: async (_abortSignal) => await exitPromise,
            catch: toError,
          }).pipe(
            Effect.match({
              onSuccess: (code) => {
                if (!quiescent) {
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
              },
              onFailure: (error) => {
                fail(errorDiagnostic(error));
              },
            })
          )
        );
      }

      const waitUntilConnected = Effect.gen(function* awaitServerConnected() {
        for (;;) {
          yield* activity.close;

          if (connected) {
            return;
          }

          yield* waitForPoll(activity, pollIntervalMs);
        }
      });

      const checkQuiescent = Effect.fnUntraced(function* pollQuiescent(
        id: string,
        generation: number
      ) {
        const running = yield* discoverChildrenEffect(id, true, own);

        if (!rootIdle) {
          return false;
        }

        const polledSessions = Array.from(owned, (sessionID) => ({
          sessionID,
          activityBefore: sessionActivity.get(sessionID) ?? 0,
        }));

        const inboxes = yield* Effect.all(
          polledSessions.map(({ sessionID }) =>
            Effect.tryPromise({
              try: async (abortSignal) =>
                await client.session.inbox.list(
                  { sessionID },
                  { signal: abortSignal }
                ),
              catch: toError,
            })
          ),
          { concurrency: "unbounded" }
        );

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

        const activeReplies = yield* FiberSet.size(replyFibers);

        if (!(
          rootIdle &&
          generation === treeActivity &&
          !hasUnresolvedInbox &&
          !running &&
          activeReplies === 0 &&
          unowned.size === 0
        )) {
          return false;
        }

        // An inbox item can be consumed before its SSE delivery or busy event reaches us.
        const active = yield* Effect.tryPromise({
          try: async (abortSignal) =>
            await client.session.active({ signal: abortSignal }),
          catch: toError,
        });

        const repliesAfterActive = yield* FiberSet.size(replyFibers);

        if (
          !rootIdle ||
          owned
            .values()
            .some((sessionID) => Object.hasOwn(active, sessionID)) ||
          unowned.size > 0 ||
          generation !== treeActivity ||
          repliesAfterActive !== 0
        ) {
          return false;
        }

        quiescent = true;
        failure ??= executionFailure;

        return true;
      });

      const waitForQuiescence = Effect.fnUntraced(function* pollQuiescence(
        id: string
      ) {
        for (;;) {
          yield* activity.close;
          const generation = treeActivity;

          if (rootIdle || unowned.size > 0) {
            const isQuiescent = yield* checkQuiescent(id, generation);

            if (isQuiescent) {
              return;
            }
          }

          if (streamFailure !== null) {
            fail(streamFailure);
          }

          yield* waitForPoll(activity, pollIntervalMs);
        }
      });

      const mainWorkflow = Effect.gen(function* driveSession() {
        yield* withReadinessTimeout(readinessTimeoutMs, waitUntilConnected);

        const model = parseModelRef(modelSpec);
        yield* waitForLocationReadyEffect(
          client,
          repoDir,
          new Set([model.providerID, ...activeProviderIds]),
          readinessTimeoutMs,
          updates,
          pollIntervalMs
        );

        const { id } = yield* Effect.tryPromise({
          try: async (abortSignal) =>
            await client.session.create(
              {
                agent: activeRole,
                model,
                location: { directory: repoDir },
                title: `eval-${trialId}`,
              },
              { signal: abortSignal }
            ),
          catch: toError,
        });

        rootSessionId = id;
        own(id);

        yield* Effect.tryPromise({
          try: async (abortSignal) => {
            await client.session.prompt(
              { sessionID: id, text: prompt },
              { signal: abortSignal }
            );
          },
          catch: toError,
        });

        yield* waitForQuiescence(id);
      });

      yield* Effect.raceFirst(
        mainWorkflow,
        Deferred.await(fatalFailure).pipe(Effect.flatMap(Effect.fail))
      );
    })
  ).pipe(Effect.timeoutOption(Duration.millis(wallTimeoutMs)));

  const runExit = await Effect.runPromiseExit(sessionWorkflow, { signal });

  if (Exit.isSuccess(runExit)) {
    if (Option.isNone(runExit.value)) {
      timedOut = true;
      failure ??= errorDiagnostic(
        new WallClockTimeoutError({
          message: "The trial exceeded its wall-clock timeout.",
        })
      );
    }
  } else if (signal.aborted && Cause.hasInterruptsOnly(runExit.cause)) {
    failure ??= errorDiagnostic(signal.reason);
  } else {
    failure ??= errorDiagnostic(Cause.squash(runExit.cause));
  }

  const abortedBeforeQuiescence = !quiescent && !timedOut && signal.aborted;
  let sentInterrupt = false;

  const cancelSessionTree = Effect.fnUntraced(function* interruptSessionTree(
    sessionID: string,
    timeoutMs?: number
  ) {
    sentInterrupt = true;

    const interruptRoot = Effect.ignore(
      Effect.tryPromise({
        try: async (abortSignal) => {
          await client.session.interrupt(
            { sessionID },
            { signal: abortSignal }
          );
        },
        catch: toError,
      })
    );

    const cancelDescendants = Effect.gen(function* cancelChildJobs() {
      const jobs = yield* Effect.tryPromise({
        try: async (abortSignal) =>
          await client.experimental.job.list(
            { sessionID, descendants: true },
            { signal: abortSignal }
          ),
        catch: toError,
      }).pipe(Effect.catch(() => Effect.succeed([])));

      const cancellations: Effect.Effect<void>[] = [];
      const interruptedSessions = new Set<string>([sessionID]);

      for (const job of jobs) {
        if (job.kind === "subagent") {
          owned.add(job.childSessionID);
        }

        if (job.status !== "running") {
          continue;
        }

        if (
          job.kind === "subagent" &&
          !interruptedSessions.has(job.childSessionID)
        ) {
          interruptedSessions.add(job.childSessionID);
          cancellations.push(
            Effect.ignore(
              Effect.tryPromise({
                try: async (abortSignal) => {
                  await client.session.interrupt(
                    { sessionID: job.childSessionID },
                    { signal: abortSignal }
                  );
                },
                catch: toError,
              })
            )
          );
        } else if (job.kind === "shell") {
          cancellations.push(
            Effect.ignore(
              Effect.tryPromise({
                try: async (abortSignal) => {
                  await client.shell.remove(
                    { id: job.shellID, location: { directory: repoDir } },
                    { signal: abortSignal }
                  );
                },
                catch: toError,
              })
            )
          );
        } else if (job.kind === "codemode") {
          cancellations.push(
            Effect.ignore(
              Effect.tryPromise({
                try: async (abortSignal) => {
                  await client.experimental.job.cancel(
                    { id: job.id },
                    { signal: abortSignal }
                  );
                },
                catch: toError,
              })
            )
          );
        }
      }

      if (cancellations.length > 0) {
        yield* Effect.all(cancellations, { concurrency: "unbounded" });
      }
    });

    yield* Effect.all([interruptRoot, cancelDescendants], {
      concurrency: "unbounded",
    }).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs ?? 1000)),
      Effect.asVoid
    );
  });

  const collectAfterRun = Effect.fnUntraced(function* collectSessionArtifacts(
    sessionID: string
  ) {
    if (abortedBeforeQuiescence) {
      yield* cancelSessionTree(sessionID, 500);

      return;
    }

    if (
      !quiescent &&
      (timedOut || signal.aborted || failure?.errorType === "ExternalFormError")
    ) {
      yield* cancelSessionTree(sessionID);
    }

    const collectedExits: (Exit.Exit<void, Error> | undefined)[] = [];

    const collected = yield* Effect.gen(function* fetchCollectedMessages() {
      // The last job snapshot can contain children spawned right before quiescence or cancellation.
      yield* Effect.ignore(discoverChildrenEffect(sessionID, false));

      const sessionIds = [...owned];
      collectedExits.length = sessionIds.length;

      yield* Effect.all(
        sessionIds.map((id, index) => {
          const messages: SessionMessageInfo[] =
            id === sessionID ? rootMessages : [];

          if (id !== sessionID) {
            childMessagesBySessionId.set(id, messages);
          }

          return Effect.exit(
            collectSessionMessagesEffect(client, id, messages)
          ).pipe(
            Effect.tap((exit) =>
              Effect.sync(() => {
                collectedExits[index] = exit;
              })
            ),
            Effect.asVoid
          );
        }),
        { concurrency: "unbounded" }
      );
    }).pipe(Effect.timeoutOption(Duration.millis(3000)));

    for (const exit of collectedExits) {
      if (exit !== undefined && Exit.isFailure(exit)) {
        failure ??= errorDiagnostic(Cause.squash(exit.cause));
      }
    }

    if (Option.isNone(collected)) {
      failure ??= diagnostic({
        type: "TimeoutError",
        message: "Timed out collecting OpenCode session messages.",
      });
    }
  });

  if (rootSessionId !== null) {
    await Effect.runPromise(collectAfterRun(rootSessionId));
  }

  failure ??= pickChildFailure(owned, rootSessionId, childExecutionFailures);
  failure ??= pickAssistantFailure(rootMessages, childMessagesBySessionId);

  const interrupted = !timedOut && signal.aborted;

  if (interrupted) {
    if (!sentInterrupt && rootSessionId !== null) {
      await Effect.runPromise(cancelSessionTree(rootSessionId));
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
