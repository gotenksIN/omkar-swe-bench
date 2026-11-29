#!/usr/bin/env bun
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Stdio,
  Terminal,
} from "effect";
import {
  CliConfig,
  CliError,
  CliOutput,
  Command,
  Flag,
  GlobalFlag,
} from "effect/cli";
import { ChildProcessSpawner } from "effect/process";

import { craft, judge, report } from "./cli/artifacts.ts";
import { run } from "./cli/run.ts";
import { tasksForPhase } from "./tasks/index.ts";

const usageMessage =
  "Usage: omkar-swe-bench <list|run|report|judge|craft> [options]";

const phaseFlag = Flag.Literals("phase", [
  "all",
  "coder",
  "reviewer",
  "pair",
]).pipe(Flag.withDescription("Filter tasks by phase"), Flag.withDefault("all"));

const inputFlag = Flag.String("input").pipe(
  Flag.withDescription("Path to a results.json file (repeatable)"),
  Flag.atLeast(1)
);

const outFlag = Flag.String("out").pipe(
  Flag.withDescription("Output file path"),
  Flag.optional
);

const globalValueFlags = new Set(["--completions", "--log-level"]);

const scalarValueFlags = new Set([
  "--phase",
  "--trials-per-cell",
  "--workers",
  "--api-retries",
  "--sandbox",
  "--providers-file",
  "--agents-file",
  "--out",
  "--out-dir",
  "--workspace-root",
  "--timeout-scale",
  "--answers",
  "--target",
]);

const globalBooleanFlags = new Set(["--help", "-h", "--version", "-v"]);

const scalarBooleanFlagNames = [
  "json",
  "all-pairs",
  "keep-workspaces",
  "dry-run",
  "png",
  "no-normalize",
  "markdown",
  "all",
];

const scalarBooleanFlags = new Set(
  scalarBooleanFlagNames.flatMap((name) => [`--${name}`, `--no-${name}`])
);

const canonicalBooleanFlag = (flagName: string): string =>
  flagName.startsWith("--no-") && flagName !== "--no-normalize"
    ? `--${flagName.slice(5)}`
    : flagName;

const repeatableValueFlags = new Set([
  "--input",
  "--task",
  "--coder-model",
  "--reviewer-model",
]);

const isOptionToken = (token: string): boolean =>
  token.startsWith("-") && token !== "-";

const recordScalarSpan = (
  lastOccurrence: Map<string, readonly number[]>,
  dropped: Set<number>,
  flagName: string,
  span: readonly number[]
): void => {
  const previous = lastOccurrence.get(flagName);

  if (previous !== undefined) {
    for (const pos of previous) {
      dropped.add(pos);
    }
  }

  lastOccurrence.set(flagName, span);
};

const valueFlagSpan = (
  index: number,
  eqIndex: number,
  next: string | undefined
): readonly number[] | null => {
  if (eqIndex !== -1) {
    return [index];
  }

  return next === undefined || isOptionToken(next) ? null : [index, index + 1];
};

// Preserve parseArgs last-value-wins semantics for scalar flags while keeping
// every occurrence of repeatable flags (--input, --task, --coder-model, --reviewer-model).
// Validate every token so stray positional operands or unsupported options cannot
// bypass validation or shift boolean flag arguments.
const normalizeScalarFlags = (argv: readonly string[]): readonly string[] => {
  const dropped = new Set<number>();
  const lastOccurrence = new Map<string, readonly number[]>();
  let subcommandSeen = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === undefined) {
      break;
    }

    if (token === "--") {
      const stray = argv[index + 1];

      if (stray !== undefined) {
        throw new Error(`Unexpected argument: ${stray}`);
      }

      break;
    }

    if (!isOptionToken(token)) {
      if (!subcommandSeen) {
        subcommandSeen = true;
        continue;
      }

      throw new Error(`Unexpected argument: ${token}`);
    }

    const eqIndex = token.indexOf("=");
    const flagName = eqIndex === -1 ? token : token.slice(0, eqIndex);
    const next = argv[index + 1];

    if (globalBooleanFlags.has(flagName)) {
      if (eqIndex !== -1) {
        throw new Error(`Option ${flagName} does not take a value.`);
      }

      continue;
    }

    if (globalValueFlags.has(flagName)) {
      const span = valueFlagSpan(index, eqIndex, next);

      if (span === null) {
        throw new Error(`Missing value for option: ${flagName}`);
      }

      recordScalarSpan(lastOccurrence, dropped, flagName, span);
      index += span.length - 1;
      continue;
    }

    if (!subcommandSeen) {
      throw new Error(`Unknown option: ${flagName}`);
    }

    if (repeatableValueFlags.has(flagName)) {
      const span = valueFlagSpan(index, eqIndex, next);

      if (span === null) {
        throw new Error(`Missing value for option: ${flagName}`);
      }

      index += span.length - 1;
    } else if (scalarBooleanFlags.has(flagName)) {
      if (eqIndex !== -1) {
        throw new Error(`Option ${flagName} does not take a value.`);
      }

      recordScalarSpan(
        lastOccurrence,
        dropped,
        canonicalBooleanFlag(flagName),
        [index]
      );
    } else if (scalarValueFlags.has(flagName)) {
      const span = valueFlagSpan(index, eqIndex, next);

      if (span === null) {
        throw new Error(`Missing value for option: ${flagName}`);
      }

      recordScalarSpan(lastOccurrence, dropped, flagName, span);
      index += span.length - 1;
    } else {
      throw new Error(`Unknown option: ${flagName}`);
    }
  }

  if (dropped.size === 0) {
    return argv;
  }

  return argv.filter((_token, index) => !dropped.has(index));
};

const decimalIntFlag = (
  name: string,
  fallback: number,
  minimum: number,
  description: string
) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.mapTryCatch(
      (raw) => {
        const parsed = Number(raw);

        if (
          !/^\d+$/u.test(raw) ||
          !Number.isSafeInteger(parsed) ||
          parsed < minimum
        ) {
          throw new Error(
            `Set --${name} to an integer of at least ${minimum}.`
          );
        }

        return parsed;
      },
      (cause) => (cause instanceof Error ? cause.message : String(cause))
    ),
    Flag.withDefault(fallback)
  );

const formatter = CliOutput.defaultFormatter({ colors: false });

const cliLayer = Layer.mergeAll(
  FileSystem.layerNoop({}),
  Path.layer,
  Stdio.layerTest({}),
  CliConfig.layer({
    builtIns: [
      GlobalFlag.Help,
      GlobalFlag.Version,
      GlobalFlag.Completions,
      GlobalFlag.LogLevel,
    ],
  }),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(process.stdout.columns ?? 80),
      rows: Effect.succeed(process.stdout.rows ?? 24),
      size: Effect.die("Terminal resize stream is unavailable."),
      readInput: Effect.die("Interactive terminal input is unavailable."),
      readLine: Effect.die("Interactive terminal input is unavailable."),
      display: (text) =>
        Effect.sync(() => {
          process.stdout.write(text);
        }),
    })
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.die("CLI child process spawning is unavailable.")
    )
  ),
  CliOutput.layer(formatter),
  CliOutput.layerPresenter({
    present: (event) => {
      if (event._tag === "Help" && event.reason === "Requested") {
        return Effect.sync(() => {
          console.log(formatter.formatHelpDoc(event.helpDoc));
        });
      }

      if (event._tag === "Version") {
        return Effect.sync(() => {
          console.log(formatter.formatVersion(event.name, event.version));
        });
      }

      return Effect.void;
    },
  })
);

const buildRootCommand = (setExitCode: (code: number) => void) => {
  const listCommand = Command.make(
    "list",
    {
      phase: phaseFlag,
      json: Flag.Boolean("json").pipe(
        Flag.withDescription("Print task metadata as JSON"),
        Flag.withDefault(false)
      ),
    },
    ({ phase, json }) =>
      Effect.sync(() => {
        const tasks = tasksForPhase(phase).map(
          ({ id, role, category, language, timeoutSeconds, commitGuard }) => ({
            id,
            role,
            category,
            language,
            timeoutSeconds,
            commitGuard,
          })
        );

        if (json) {
          console.log(JSON.stringify(tasks, null, 2));
        } else {
          console.log(
            "ID\tRole\tCategory\tLanguage\tTimeout (s)\tCommit guard"
          );

          for (const {
            id,
            role,
            category,
            language,
            timeoutSeconds,
            commitGuard,
          } of tasks) {
            console.log(
              [id, role, category, language, timeoutSeconds, commitGuard].join(
                "\t"
              )
            );
          }
        }
      })
  ).pipe(Command.withDescription("List benchmark tasks"));

  const runCommand = Command.make(
    "run",
    {
      phase: phaseFlag,
      task: Flag.String("task").pipe(
        Flag.withDescription("Run only the named task ID (repeatable)"),
        Flag.atLeast(0)
      ),
      coderModel: Flag.String("coder-model").pipe(
        Flag.withDescription("Coder model spec (repeatable)"),
        Flag.atLeast(0)
      ),
      reviewerModel: Flag.String("reviewer-model").pipe(
        Flag.withDescription("Reviewer model spec (repeatable)"),
        Flag.atLeast(0)
      ),
      allPairs: Flag.Boolean("all-pairs").pipe(
        Flag.withDescription("Pair every coder model with every reviewer"),
        Flag.withDefault(false)
      ),
      trialsPerCell: decimalIntFlag(
        "trials-per-cell",
        1,
        1,
        "Repetitions per task/model cell"
      ),
      workers: decimalIntFlag("workers", 4, 1, "Maximum concurrent workers"),
      apiRetries: decimalIntFlag(
        "api-retries",
        3,
        0,
        "Outer retries for transient API failures"
      ),
      sandbox: Flag.Literals("sandbox", ["require", "auto", "off"]).pipe(
        Flag.withDescription("Sandbox isolation mode"),
        Flag.withDefault("require")
      ),
      providersFile: Flag.String("providers-file").pipe(
        Flag.withDescription("Path to provider credentials JSON/JSONC"),
        Flag.optional
      ),
      agentsFile: Flag.String("agents-file").pipe(
        Flag.withDescription("Path to custom agent prompts JSON/JSONC"),
        Flag.optional
      ),
      out: outFlag,
      workspaceRoot: Flag.String("workspace-root").pipe(
        Flag.withDescription("Root directory for trial workspaces"),
        Flag.optional
      ),
      timeoutScale: Flag.String("timeout-scale").pipe(
        Flag.withDescription("Multiplier applied to task timeouts"),
        Flag.optional
      ),
      keepWorkspaces: Flag.Boolean("keep-workspaces").pipe(
        Flag.withDescription("Retain trial workspaces after completion"),
        Flag.withDefault(false)
      ),
      dryRun: Flag.Boolean("dry-run").pipe(
        Flag.withDescription("Prepare fixtures without launching OpenCode"),
        Flag.withDefault(false)
      ),
    },
    (values) =>
      Effect.tryPromise({
        try: async () =>
          await run({
            phase: values.phase,
            task: values.task,
            coderModel: values.coderModel,
            reviewerModel: values.reviewerModel,
            allPairs: values.allPairs,
            trialsPerCell: values.trialsPerCell,
            workers: values.workers,
            apiRetries: values.apiRetries,
            sandbox: values.sandbox,
            providersFile: Option.getOrUndefined(values.providersFile),
            agentsFile: Option.getOrUndefined(values.agentsFile),
            out: Option.getOrUndefined(values.out),
            workspaceRoot: Option.getOrUndefined(values.workspaceRoot),
            timeoutScale: Option.getOrUndefined(values.timeoutScale),
            keepWorkspaces: values.keepWorkspaces,
            dryRun: values.dryRun,
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.tap((code) =>
          Effect.sync(() => {
            setExitCode(code);
          })
        ),
        Effect.asVoid
      )
  ).pipe(Command.withDescription("Execute benchmark trials"));

  const reportCommand = Command.make(
    "report",
    {
      input: inputFlag,
      out: outFlag,
      outDir: Flag.String("out-dir").pipe(
        Flag.withDescription("Output directory for HTML, Markdown, and charts"),
        Flag.optional
      ),
      png: Flag.Boolean("png").pipe(
        Flag.withDescription("Also export PNG charts alongside SVGs"),
        Flag.withDefault(false)
      ),
    },
    (values) =>
      Effect.try({
        try: () => {
          setExitCode(
            report({
              input: values.input,
              out: Option.getOrUndefined(values.out),
              outDir: Option.getOrUndefined(values.outDir),
              png: values.png,
            })
          );
        },
        catch: (cause) => cause,
      })
  ).pipe(Command.withDescription("Render benchmark reports from results.json"));

  const judgeCommand = Command.make(
    "judge",
    {
      input: inputFlag,
      out: outFlag,
      answers: Flag.String("answers").pipe(
        Flag.withDescription("Path to blind-judge answers JSON to validate"),
        Flag.optional
      ),
      target: Flag.Literals("target", ["reviewer", "coder"]).pipe(
        Flag.withDescription("Packet target role"),
        Flag.withDefault("reviewer")
      ),
      noNormalize: Flag.Boolean("no-normalize").pipe(
        Flag.withDescription("Skip diff normalization for coder packets"),
        Flag.withDefault(false)
      ),
    },
    (values) =>
      Effect.tryPromise({
        try: async () =>
          await judge({
            input: values.input,
            out: Option.getOrUndefined(values.out),
            answers: Option.getOrUndefined(values.answers),
            target: values.target,
            noNormalize: values.noNormalize,
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.tap((code) =>
          Effect.sync(() => {
            setExitCode(code);
          })
        ),
        Effect.asVoid
      )
  ).pipe(Command.withDescription("Export or validate blind-judging packets"));

  const craftCommand = Command.make(
    "craft",
    {
      input: inputFlag,
      out: outFlag,
      markdown: Flag.Boolean("markdown").pipe(
        Flag.withDescription("Render craft report as Markdown"),
        Flag.withDefault(false)
      ),
      all: Flag.Boolean("all").pipe(
        Flag.withDescription("Include failing trials in craft analysis"),
        Flag.withDefault(false)
      ),
    },
    (values) =>
      Effect.tryPromise({
        try: async () =>
          await craft({
            input: values.input,
            out: Option.getOrUndefined(values.out),
            markdown: values.markdown,
            all: values.all,
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.tap((code) =>
          Effect.sync(() => {
            setExitCode(code);
          })
        ),
        Effect.asVoid
      )
  ).pipe(Command.withDescription("Analyze code craft metrics on trial diffs"));

  return Command.make("omkar-swe-bench").pipe(
    Command.withDescription("OmkarSWE benchmark harness"),
    Command.withSubcommands([
      listCommand,
      runCommand,
      reportCommand,
      judgeCommand,
      craftCommand,
    ])
  );
};

const formatCliFailure = (cause: unknown): string => {
  if (CliError.isCliError(cause)) {
    if (cause._tag === "ShowHelp") {
      return cause.errors.length > 0
        ? cause.errors.map((error) => error.message).join("\n")
        : usageMessage;
    }

    return cause.message;
  }

  return cause instanceof Error ? cause.message : String(cause);
};

export const runCli = async (argv: readonly string[]): Promise<number> => {
  let normalizedArgv: readonly string[];

  try {
    normalizedArgv = normalizeScalarFlags(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));

    return 1;
  }

  let exitCode = 0;

  const root = buildRootCommand((code) => {
    exitCode = code;
  });

  const exit = await Effect.runPromiseExit(
    Command.runWith(root, { version: "0.1.0", renderErrors: false })(
      normalizedArgv
    ).pipe(Effect.provide(cliLayer))
  );

  if (Exit.isSuccess(exit)) {
    return exitCode;
  }

  const failure = Cause.squash(exit.cause);
  console.error(formatCliFailure(failure));

  return 1;
};

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
