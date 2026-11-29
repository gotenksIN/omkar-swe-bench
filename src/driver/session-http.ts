import type {
  MessageListInput,
  OpenCodeClient,
  SessionMessageInfo,
} from "@opencode/client";
import { Deferred, Duration, Effect, Exit, Option } from "effect";

import {
  readinessTimeoutError,
  transientReadinessErrors,
} from "./session-diagnostics.ts";
import type { ReadinessTimeoutError } from "./session-diagnostics.ts";

interface Wakeup {
  readonly current: () => Effect.Effect<void>;
  readonly notify: () => void;
}

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

// Rotate the deferred before completing it because Deferred.doneUnsafe resumes
// waiting fibers synchronously.
export const createWakeup = (): Wakeup => {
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

export const waitForPoll = (
  wakeup?: Effect.Effect<void>
): Effect.Effect<void> =>
  wakeup === undefined
    ? Effect.sleep(Duration.millis(50))
    : Effect.raceFirst(Effect.sleep(Duration.millis(50)), wakeup);

export const withReadinessTimeout = <A, E>(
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

export const waitForLocationReadyEffect = (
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

export const collectSessionMessages = async (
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
