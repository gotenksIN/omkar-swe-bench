import { OpenCode } from "@opencode/client";
import type { OpenCodeClient } from "@opencode/client";
import { Cause, Data, Duration, Effect, Exit, Option, Schema } from "effect";

import { toBwrapEnvArgs } from "../sandbox/env.ts";
import type { MountPlan } from "../sandbox/mount-plan.ts";
import { killProcessGroup } from "../sandbox/process.ts";
import { parseJsonText } from "../util/json.ts";
import {
  isReadinessTimeoutError,
  readinessTimeoutError,
} from "./session-diagnostics.ts";

const SandboxLaunchError = Data.TaggedError("SandboxLaunchError");
const ServerStartupError = Data.TaggedError("ServerStartupError");
const UnexpectedServerExitError = Data.TaggedError("UnexpectedServerExitError");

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

const StartupPayloadSchema = Schema.Struct({
  url: Schema.String.check(
    Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d{1,5}$/u),
    Schema.makeFilter((url) => URL.canParse(url))
  ),
});

const decodeStartupPayload = Schema.decodeUnknownSync(StartupPayloadSchema);

const startupUrl = (line: string): string => {
  try {
    return decodeStartupPayload(parseJsonText(line)).url;
  } catch (error) {
    throw new Error("Invalid OpenCode startup URL on stdout.", {
      cause: error,
    });
  }
};

const awaitPromiseInterruptible = <A>(
  promise: Promise<A>
): Effect.Effect<A, Error> =>
  Effect.callback<A, Error>((resume) => {
    const onRejected = (cause: unknown): null => {
      resume(
        Effect.fail(cause instanceof Error ? cause : new Error(String(cause)))
      );

      return null;
    };

    void promise
      .then((value) => {
        resume(Effect.succeed(value));

        return value;
      })
      .catch(onRejected);
  });

const isClassifiedStartupError = (cause: unknown): boolean =>
  cause instanceof SandboxLaunchError ||
  cause instanceof ServerStartupError ||
  cause instanceof UnexpectedServerExitError ||
  isReadinessTimeoutError(cause);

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

        const exitedInGrace = yield* awaitPromiseInterruptible(
          exitPromise
        ).pipe(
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

  const classifyExit = (code: number | null) =>
    Effect.gen(function* classifyServerExit() {
      yield* awaitPromiseInterruptible(stderrDrained).pipe(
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
        return yield* new SandboxLaunchError<{ readonly message: string }>({
          message,
        });
      }

      if (code === 0) {
        return yield* new ServerStartupError<{ readonly message: string }>({
          message,
        });
      }

      return yield* new UnexpectedServerExitError<{ readonly message: string }>(
        { message }
      );
    });

  const exitedEffect = awaitPromiseInterruptible(exitPromise).pipe(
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
      const chunk = yield* awaitPromiseInterruptible(stdout.read());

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

    const baseUrl = yield* Effect.try({
      try: () => startupUrl(accumulated),
      catch: (cause) => cause,
    });

    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const client = OpenCode.make({ baseUrl, headers: { authorization } });

    void drainStdout();

    yield* Effect.tryPromise({
      try: async (abortSignal) =>
        await client.server.info({ signal: abortSignal }),
      catch: (cause) => cause,
    });

    return { baseUrl, client };
  });

  const recoverStartupFailure = (cause: unknown) =>
    Effect.gen(function* handleStartupFailure() {
      if (!signal.aborted && !isClassifiedStartupError(cause)) {
        const exitedCode = yield* awaitPromiseInterruptible(exitPromise).pipe(
          Effect.timeoutOption(Duration.millis(50))
        );

        if (Option.isSome(exitedCode)) {
          return yield* classifyExit(exitedCode.value);
        }
      }

      return yield* Effect.fail(cause);
    });

  const startupEffect = Effect.gen(function* startServer() {
    const raced = yield* Effect.raceFirst(connectEffect, exitedEffect).pipe(
      Effect.timeoutOption(Duration.millis(startupTimeoutMs))
    );

    if (Option.isNone(raced)) {
      return yield* readinessTimeoutError(
        "Timed out waiting for OpenCode server startup."
      );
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
