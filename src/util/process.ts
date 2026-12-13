export const BASE_GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
} as const;

export const BASE_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
] as const;

export interface BufferedProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface BufferedSubprocess {
  readonly exited: Promise<number>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
}

interface BufferedProcessOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string | Uint8Array;
  readonly stdout?: "pipe" | "ignore";
  readonly stderr?: "pipe" | "ignore";
  readonly timeoutMs?: number;
  readonly killSignal?: NodeJS.Signals | number;
  readonly stderrLimit?: number;
  readonly signal?: AbortSignal;
}

const readLimitedStream = async (
  stream: ReadableStream<Uint8Array>,
  limit: number
): Promise<string> => {
  if (limit <= 0) {
    for await (const _chunk of stream) {
      // Drain and discard stderr when zero bytes are requested.
    }

    return "";
  }

  const decoder = new TextDecoder();
  let text = "";

  for await (const chunk of stream) {
    text = (text + decoder.decode(chunk, { stream: true })).slice(-limit);
  }

  return (text + decoder.decode()).slice(-limit);
};

export const collectBufferedProcess = async (
  child: BufferedSubprocess
): Promise<BufferedProcessResult> => {
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
};

const resolveStdin = (
  stdin: string | Uint8Array | undefined
): "ignore" | Uint8Array | Blob => {
  if (stdin === undefined) {
    return "ignore";
  }

  return stdin instanceof Uint8Array ? stdin : new Blob([stdin]);
};

const readStderrStream = async (
  stream: ReadableStream<Uint8Array> | number | undefined,
  mode: "pipe" | "ignore",
  limit?: number
): Promise<string> => {
  if (mode !== "pipe" || !(stream instanceof ReadableStream)) {
    return "";
  }

  return limit === undefined
    ? await new Response(stream).text()
    : await readLimitedStream(stream, limit);
};

export const runBufferedProcess = async (
  command: readonly string[],
  options: BufferedProcessOptions
): Promise<BufferedProcessResult> => {
  options.signal?.throwIfAborted();

  const stdoutMode = options.stdout ?? "pipe";
  const stderrMode = options.stderr ?? "pipe";

  const child = Bun.spawn([...command], {
    ...(options.cwd === undefined ? null : { cwd: options.cwd }),
    env: { ...options.env },
    stdin: resolveStdin(options.stdin),
    stdout: stdoutMode,
    stderr: stderrMode,
    ...(options.timeoutMs === undefined
      ? null
      : { timeout: options.timeoutMs }),
    ...(options.killSignal === undefined
      ? null
      : { killSignal: options.killSignal }),
  });

  const onAbort = (): void => {
    child.kill(options.killSignal ?? "SIGKILL");
  };

  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    const stdoutPromise =
      stdoutMode === "pipe" && child.stdout instanceof ReadableStream
        ? new Response(child.stdout).text()
        : Promise.resolve("");

    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      stdoutPromise,
      readStderrStream(child.stderr, stderrMode, options.stderrLimit),
    ]);

    return { exitCode, stdout, stderr };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
};
