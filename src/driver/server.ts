/* oxlint-disable eslint/max-classes-per-file -- Effect v4 Schema.TaggedError defines one class per tagged error. */
import { OpenCode } from "@opencode/client";
import type { OpenCodeClient } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { Cause, Duration, Effect, Exit, Option, Schema } from "effect";

import { toBwrapEnvArgs } from "../sandbox/env.ts";
import type { MountPlan } from "../sandbox/mount-plan.ts";
import { killProcessGroup } from "../sandbox/process.ts";
import { ReadinessTimeoutError } from "./session-runner.ts";

/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError is a class factory, not an error constructor. */
class SandboxLaunchError extends Schema.TaggedError<SandboxLaunchError>()(
  "SandboxLaunchError",
  { message: Schema.String }
) {}

class ServerStartupError extends Schema.TaggedError<ServerStartupError>()(
  "ServerStartupError",
  { message: Schema.String }
) {}

class UnexpectedServerExitError extends Schema.TaggedError<UnexpectedServerExitError>()(
  "UnexpectedServerExitError",
  { message: Schema.String }
) {}
/* oxlint-enable unicorn/throw-new-error */

interface StartServerOptions {
  readonly repoDir: string;
  readonly sandboxed: boolean;
  readonly mountPlan: MountPlan | null;
  readonly envVars: ReadonlyMap<string, string>;
  readonly startupTimeoutMs: number;
  readonly shutdownGraceMs?: number;
  readonly signal: AbortSignal;
}

export interface ServerHandle {
  readonly baseUrl: string;
  readonly pid: number;
  readonly client: OpenCodeClient;
  readonly exitPromise: Promise<number | null>;
  readonly close: () => Promise<void>;
}

const StartupPayloadSchema = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String.check(
      Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d{1,5}$/u),
      Schema.makeFilter((url) => URL.canParse(url))
    ),
  })
);

const decodeStartupPayload = Schema.decodeUnknownEffect(StartupPayloadSchema);

const noTimeoutFetch: typeof globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: BunFetchRequestInit) =>
    await globalThis.fetch(input, { ...init, timeout: false }),
  { preconnect: globalThis.fetch.preconnect }
);

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

const fromPromiseInterruptible = <A>(
  promise: Promise<A>
): Effect.Effect<A, Error> =>
  Effect.tryPromise({
    try: async (_signal) => await promise,
    catch: toError,
  });

const isClassifiedStartupError = (cause: unknown): boolean =>
  cause instanceof SandboxLaunchError ||
  cause instanceof ServerStartupError ||
  cause instanceof UnexpectedServerExitError ||
  cause instanceof ReadinessTimeoutError;

export const startOpenCodeServer = async (
  options: StartServerOptions
): Promise<ServerHandle> => {
  const { envVars, mountPlan, repoDir, sandboxed, startupTimeoutMs, signal } =
    options;

  signal.throwIfAborted();
  const password = envVars.get("OPENCODE_PASSWORD");

  if (password === undefined || password.length === 0) {
    throw new Error("Set OPENCODE_PASSWORD before starting OpenCode.");
  }

  if (sandboxed && mountPlan === null) {
    throw new Error("A mount plan is required for sandboxed OpenCode.");
  }

  const command = [
    "opencode",
    "serve",
    "--stdio",
    "--hostname",
    "127.0.0.1",
    "--port",
    "0",
  ];

  const args =
    sandboxed && mountPlan !== null
      ? [
          "bwrap",
          ...mountPlan.bwrapArgs,
          ...toBwrapEnvArgs(envVars),
          "--",
          ...command,
        ]
      : command;

  const proc = Bun.spawn(args, {
    cwd: repoDir,
    env: sandboxed ? {} : Object.fromEntries(envVars),
    detached: true,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const exitPromise = proc.exited;
  const stdout = proc.stdout.getReader();
  const stderr = proc.stderr.getReader();
  const tailLimit = 16_384;
  let tail = "";
  let closing: Promise<void> | undefined;

  const stderrDrained = (async () => {
    const decoder = new TextDecoder();

    try {
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- Stream consumption must be iterative to keep memory O(1) across long-lived servers.
        const chunk = await stderr.read();
        tail = (
          tail + decoder.decode(chunk.value, { stream: !chunk.done })
        ).slice(-tailLimit);

        if (chunk.done) {
          return;
        }
      }
    } catch {
      // Retain the tail if the pipe breaks.
    }
  })();

  const closeProcess = async (): Promise<void> => {
    await Effect.runPromise(
      Effect.gen(function* closeServerProcess() {
        if (
          signal.aborted &&
          proc.exitCode === null &&
          proc.signalCode === null
        ) {
          killProcessGroup(proc.pid);
          yield* Effect.promise(async () => await exitPromise);

          return;
        }

        yield* Effect.ignore(
          Effect.tryPromise({
            try: async () => {
              await proc.stdin.end();
            },
            catch: () => null,
          })
        );

        const exitedInGrace = yield* fromPromiseInterruptible(exitPromise).pipe(
          Effect.timeoutOption(Duration.millis(options.shutdownGraceMs ?? 3000))
        );

        if (
          Option.isNone(exitedInGrace) &&
          proc.exitCode === null &&
          proc.signalCode === null
        ) {
          killProcessGroup(proc.pid);
          yield* Effect.promise(async () => await exitPromise);
        }
      }).pipe(
        Effect.ensuring(
          Effect.promise(
            async () =>
              await Promise.allSettled([stdout.cancel(), stderr.cancel()])
          )
        )
      )
    );
  };

  // oxlint-disable-next-line typescript/promise-function-async -- Return the cached promise directly so repeated close() calls share identity.
  const close = (): Promise<void> => {
    closing ??= closeProcess();

    return closing;
  };

  const classifyExit = Effect.fnUntraced(function* classifyServerExit(
    code: number | null
  ) {
    yield* fromPromiseInterruptible(stderrDrained).pipe(
      Effect.timeoutOption(Duration.millis(200))
    );

    const detail = tail.trim();
    const suffix = detail ? `: ${detail}` : "";
    const message = `OpenCode exited during startup (code ${code})${suffix}`;

    const deterministicLaunch =
      proc.signalCode === null &&
      /bwrap:|execvp|ConfigInvalid|Invalid config|ENOENT|Permission denied/iu.test(
        detail
      );

    if (deterministicLaunch) {
      return yield* new SandboxLaunchError({ message });
    }

    if (code === 0) {
      return yield* new ServerStartupError({ message });
    }

    return yield* new UnexpectedServerExitError({ message });
  });

  const exitedEffect = fromPromiseInterruptible(exitPromise).pipe(
    Effect.flatMap(classifyExit)
  );

  const drainStdout = async (): Promise<void> => {
    try {
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- Stream draining must be iterative to keep memory O(1) across long-lived servers.
        const chunk = await stdout.read();

        if (chunk.done) {
          return;
        }
      }
    } catch {
      // The pipe can close during teardown.
    }
  };

  const connectEffect = Effect.gen(function* connectToServer() {
    const decoder = new TextDecoder();
    let accumulated = "";

    for (;;) {
      const chunk = yield* fromPromiseInterruptible(stdout.read());

      if (chunk.done) {
        return yield* exitedEffect;
      }

      const nextLine =
        accumulated + decoder.decode(chunk.value, { stream: true });

      const newline = nextLine.indexOf("\n");

      if (newline !== -1) {
        accumulated = nextLine.slice(0, newline).trimEnd();
        break;
      }

      if (nextLine.length > tailLimit) {
        return yield* Effect.fail(
          new Error("Invalid OpenCode startup URL on stdout: line too long.")
        );
      }

      accumulated = nextLine;
    }

    const { url: baseUrl } = yield* decodeStartupPayload(accumulated).pipe(
      Effect.mapError(
        (error) =>
          new Error("Invalid OpenCode startup URL on stdout.", {
            cause: error,
          })
      )
    );

    const headers = Service.headers({
      url: baseUrl,
      auth: { type: "basic", username: "opencode", password },
    });

    const client = OpenCode.make(
      headers === undefined
        ? { baseUrl, fetch: noTimeoutFetch }
        : { baseUrl, fetch: noTimeoutFetch, headers }
    );

    void drainStdout();

    yield* Effect.tryPromise({
      try: async (abortSignal) =>
        await client.server.info({ signal: abortSignal }),
      catch: (cause) => cause,
    });

    return { baseUrl, client };
  });

  const recoverStartupFailure = Effect.fnUntraced(
    function* handleStartupFailure(cause: unknown) {
      if (!signal.aborted && !isClassifiedStartupError(cause)) {
        const exitedCode = yield* fromPromiseInterruptible(exitPromise).pipe(
          Effect.timeoutOption(Duration.millis(50))
        );

        if (Option.isSome(exitedCode)) {
          return yield* classifyExit(exitedCode.value);
        }
      }

      return yield* Effect.fail(cause);
    }
  );

  const startupEffect = Effect.gen(function* startServer() {
    const raced = yield* Effect.raceFirst(connectEffect, exitedEffect).pipe(
      Effect.timeoutOption(Duration.millis(startupTimeoutMs))
    );

    if (Option.isNone(raced)) {
      return yield* new ReadinessTimeoutError({
        message: "Timed out waiting for OpenCode server startup.",
      });
    }

    return raced.value;
  }).pipe(Effect.catch(recoverStartupFailure));

  const failStartup = async (cause: unknown): Promise<never> => {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [cause, cleanupError],
        "OpenCode startup and server cleanup both failed.",
        { cause: cleanupError }
      );
    }

    throw cause;
  };

  const exit = await Effect.runPromiseExit(startupEffect, { signal });

  if (Exit.isFailure(exit)) {
    return await failStartup(
      signal.aborted && Cause.hasInterruptsOnly(exit.cause)
        ? signal.reason
        : Cause.squash(exit.cause)
    );
  }

  const { baseUrl, client } = exit.value;

  return {
    baseUrl,
    pid: proc.pid,
    client,
    exitPromise,
    close,
  };
};
