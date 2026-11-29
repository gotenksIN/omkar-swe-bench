import type {
  OpenCodeClient,
  OpenCodeEvent,
  SessionMessageInfo,
} from "@opencode/client";
import { Duration, Effect, Fiber } from "effect";

import { parseModelRef } from "../config/models.ts";
import { isSafeReviewerShellCommand } from "../graders/reviewer-policy.ts";
import {
  diagnostic,
  errorDiagnostic,
  isLifecycleEvent,
  isOwnedEvent,
  permissionRejectReason,
  pickAssistantFailure,
  pickChildFailure,
  resolveSessionExitCode,
  settledReplyErrors,
  wallClockTimeoutError,
} from "./session-diagnostics.ts";
import type { ErrorDiagnostic, OwnedEvent } from "./session-diagnostics.ts";
import {
  collectSessionMessages,
  createWakeup,
  waitForLocationReadyEffect,
  waitForPoll,
  withReadinessTimeout,
} from "./session-http.ts";

export {
  errorDiagnostic,
  isRetryableApiFailure,
} from "./session-diagnostics.ts";

export { waitForLocationReady } from "./session-http.ts";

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
