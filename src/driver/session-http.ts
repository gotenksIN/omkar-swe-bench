import { setTimeout as delay } from "node:timers/promises";

import type {
  MessageListInput,
  OpenCodeClient,
  SessionMessageInfo,
} from "@opencode/client";

import { namedError, transientReadinessErrors } from "./session-diagnostics.ts";

// Rotate the signal on each event so a wakeup during an HTTP request is not lost.
export const createWakeup = () => {
  let controller = new AbortController();

  return {
    current: () => controller.signal,
    notify: (): void => {
      controller.abort();
      controller = new AbortController();
    },
  };
};

export const waitForPoll = async (
  signal: AbortSignal,
  wakeup?: AbortSignal
): Promise<void> => {
  try {
    await delay(50, undefined, {
      signal: wakeup === undefined ? signal : AbortSignal.any([signal, wakeup]),
    });
  } catch (error) {
    signal.throwIfAborted();

    if (wakeup?.aborted !== true) {
      throw error;
    }
  }
};

export const readiness = async <T>(
  signal: AbortSignal,
  timeoutMs: number,
  work: (boundedSignal: AbortSignal) => Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  const bounded = AbortSignal.any([signal, controller.signal]);

  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    return await work(bounded);
  } catch (error) {
    if (controller.signal.aborted && !signal.aborted) {
      throw namedError(
        "ReadinessTimeoutError",
        "Timed out waiting for OpenCode readiness."
      );
    }

    throw error;
  } finally {
    clearTimeout(timer);
  }
};

export const waitForLocationReady = async (
  client: OpenCodeClient,
  repoDir: string,
  activeProviderIds: Iterable<string>,
  signal: AbortSignal,
  timeoutMs = 10_000,
  wakeup?: () => AbortSignal
): Promise<void> => {
  const providers = new Set(activeProviderIds);
  const location = { directory: repoDir };

  await readiness(signal, timeoutMs, async (bounded) => {
    const poll = async (): Promise<void> => {
      bounded.throwIfAborted();

      const nextUpdate = wakeup?.();

      try {
        const [agents, configuredProviders] = await Promise.all([
          client.agent.list({ location }, { signal: bounded }),
          client.provider.list({ location }, { signal: bounded }),
        ]);

        const agentIds = new Set(agents.data.map(({ id }) => id));

        const providerIds = new Set(
          configuredProviders.data.map(({ id }) => id)
        );

        if (
          agentIds.has("coder") &&
          agentIds.has("code-reviewer") &&
          providers.values().every((id) => providerIds.has(id))
        ) {
          return;
        }
      } catch (error) {
        if (
          bounded.aborted ||
          !(error instanceof Error) ||
          !transientReadinessErrors.has(error.name)
        ) {
          throw error;
        }
      }

      await waitForPoll(bounded, nextUpdate);
      await poll();
    };

    await poll();
  });
};

export const collectSessionMessages = async (
  client: OpenCodeClient,
  sessionID: string,
  signal: AbortSignal,
  messages: SessionMessageInfo[]
): Promise<void> => {
  const visited = new Set<string>();

  const fetchPage = async (cursor?: string): Promise<void> => {
    const input: MessageListInput =
      cursor === undefined
        ? { sessionID, limit: 200, order: "asc" }
        : { sessionID, limit: 200, cursor };

    const page = await client.message.list(input, { signal });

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
    await fetchPage(nextCursor);
  };

  await fetchPage();
};
