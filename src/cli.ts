#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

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

import {
  CODER_MODELS,
  PAIR_REVIEWER_MODELS,
  REVIEWER_MODELS,
  validateModels,
} from "./config/models.ts";
import { analyzeTrialsCodeCraft } from "./graders/craft.ts";
import {
  buildPairwiseJudgeCases,
  exportBlindJudgePacket,
  exportCoderDiffJudgePacket,
  formatPairwiseJudgePrompt,
  parsePairwiseChoice,
  runOrderSwappedPairwiseJudge,
  validateBlindJudgeAnswers,
} from "./judge/blind.ts";
import { evaluateAblation, renderAblationMarkdown } from "./report/ablation.ts";
import { renderBenchmarkCharts } from "./report/charts.ts";
import { renderCraftMarkdown } from "./report/craft.ts";
import { renderHtmlReport } from "./report/html.ts";
import {
  renderDetailedReport,
  renderMarkdownReport,
} from "./report/markdown.ts";
import { readResultsJson, writeResultsJson } from "./report/results-io.ts";
import { formatModelPairLabel, summarizeBenchmark } from "./report/scoring.ts";
import { runPool, scheduleTrials } from "./runner/pool.ts";
import type { TrialCondition } from "./runner/pool.ts";
import { runTrial, validateTrialCatalog } from "./runner/run-trial.ts";
import { jobModelSpecs, jobProviderIds } from "./runner/types.ts";
import type { RunConfig, TrialJob, TrialResult } from "./runner/types.ts";
import { probeSandbox, RunController } from "./sandbox/process.ts";
import {
  COMMIT_GUARD_PACKAGE,
  discoverOpenCodeCaches,
  refreshOpenCodeModelsCache,
  requireGlobalRuff,
} from "./sandbox/tools.ts";
import type { EvalTask } from "./tasks/base.ts";
import { TASKS_BY_ID, tasksForPhase } from "./tasks/index.ts";
import { atomicWriteFile } from "./util/fs.ts";
import { parseJsonText } from "./util/json.ts";
import { runBufferedProcess } from "./util/process.ts";

type SandboxMode = "require" | "auto" | "off";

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
  "--out",
  "--out-dir",
  "--workspace-root",
  "--timeout-scale",
  "--answers",
  "--target",
  "--prune-min-delta",
  "--judge-model",
]);

const globalBooleanFlags = new Set(["--help", "-h", "--version", "-v"]);

const scalarBooleanFlagNames = [
  "json",
  "all-pairs",
  "keep-workspaces",
  "dry-run",
  "png",
  "no-normalize",
  "include-notes",
  "run",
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
  "--agents-file",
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

const progress = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

const output = (text: string, path: string | undefined): void => {
  if (path === undefined) {
    process.stdout.write(text);
  } else {
    const resolved = nodePath.resolve(path);
    mkdirSync(nodePath.dirname(resolved), { recursive: true, mode: 0o700 });
    atomicWriteFile(resolved, text);
  }
};

const readInputResults = (inputs: readonly string[]): TrialResult[] => {
  const results: TrialResult[] = [];

  for (const inputPath of inputs) {
    results.push(...readResultsJson(inputPath));
  }

  return results;
};

const resolvePngCommand = (svgPath: string, pngPath: string): string[] => {
  const rsvg = Bun.which("rsvg-convert");

  if (rsvg !== null) {
    return [rsvg, "--background-color=#0b1120", "-o", pngPath, svgPath];
  }

  const resvg = Bun.which("resvg");

  if (resvg !== null) {
    return [resvg, svgPath, pngPath];
  }

  throw new Error("PNG export requires host rsvg-convert or resvg on PATH.");
};

const exportPng = (svgPath: string, pngPath: string): void => {
  const cmd = resolvePngCommand(svgPath, pngPath);
  const proc = Bun.spawnSync(cmd, { stdout: "ignore", stderr: "pipe" });

  if (proc.exitCode !== 0) {
    throw new Error(
      `PNG export failed for ${svgPath}: ${proc.stderr.toString().trim()}`
    );
  }
};

const sandboxEnabled = async (mode: SandboxMode): Promise<boolean> => {
  if (mode === "off") {
    return false;
  }

  const { available, reason } = await probeSandbox();

  if (available) {
    return true;
  }

  if (mode === "require") {
    throw new Error(`Sandbox unavailable: ${reason}`);
  }

  console.warn(`Sandbox unavailable. Run without isolation: ${reason}`);

  return false;
};

const formatDuration = (seconds: number): string => {
  const totalTenths = Math.max(0, Math.round(seconds * 10));
  const hours = Math.floor(totalTenths / 36_000);
  const minutes = Math.floor((totalTenths % 36_000) / 600);
  const secs = ((totalTenths % 600) / 10).toFixed(1);

  if (hours > 0) {
    return `${hours}h ${minutes}m ${secs}s`;
  }

  if (minutes > 0) {
    return `${minutes}m ${secs}s`;
  }

  return `${secs}s`;
};

const failureDetail = (result: TrialResult): string => {
  if (result.error_message !== null) {
    return ` (${result.error_message})`;
  }

  const failed = Object.entries(result.checks).flatMap(([name, ok]) =>
    ok ? [] : [name]
  );

  return failed.length > 0 ? ` (${failed.join(", ")})` : "";
};

const preflightCatalogs = async (
  jobs: readonly TrialJob[],
  options: RunConfig
): Promise<void> => {
  const catalogs = Map.groupBy(jobs, (job) =>
    JSON.stringify(jobProviderIds(job).toSorted())
  );

  const groups = [...catalogs.values()];

  for (const [index, group] of groups.entries()) {
    const [job] = group;

    if (job === undefined || options.signal.aborted) {
      break;
    }

    const specs = new Set(group.flatMap(jobModelSpecs));
    const providers = jobProviderIds(job).toSorted();

    progress(
      `Preflighting catalog ${index + 1}/${groups.length} (${providers.join(", ")})...`
    );
    // oxlint-disable-next-line no-await-in-loop -- Preflight provider catalogs sequentially so early failures do not leak concurrent detached servers.
    await validateTrialCatalog(job, options, [...specs]);
  }
};

const formatTrialStatus = (result: TrialResult): string => {
  if (result.timed_out) {
    return "TIMEOUT";
  }

  return result.passed ? "PASS" : "FAIL";
};

const validateRunPrerequisites = (
  tasks: readonly EvalTask[],
  sandboxMode: SandboxMode,
  sandboxed: boolean,
  dryRun: boolean,
  aborted: boolean
): void => {
  if (aborted || dryRun) {
    return;
  }

  if (
    sandboxMode === "auto" &&
    !sandboxed &&
    tasks.some((task) => task.role !== "code-reviewer")
  ) {
    throw new Error(
      "Cannot grade coder or pair trials without bubblewrap. No model prompts were sent."
    );
  }

  if (
    tasks.some((task) => task.commitGuard) &&
    discoverOpenCodeCaches().commitGuardCacheDir === null
  ) {
    throw new Error(
      `Cache ${COMMIT_GUARD_PACKAGE} in OpenCode before running commit-guard tasks.`
    );
  }

  if (tasks.some((task) => task.needsRuff)) {
    requireGlobalRuff();
  }
};

const parseAgentConditions = (
  specs: readonly string[]
): readonly TrialCondition[] | undefined => {
  if (specs.length === 0) {
    return undefined;
  }

  const seenLabels = new Set<string>();

  return specs.map((raw): TrialCondition => {
    const eq = raw.indexOf("=");
    let condition: TrialCondition;

    if (eq > 0) {
      const label = raw.slice(0, eq).trim();
      const target = raw.slice(eq + 1).trim();

      if (label.length === 0 || target.length === 0) {
        throw new Error(`Invalid --agents-file condition: ${raw}`);
      }

      condition =
        target === "neutral"
          ? { label }
          : { label, agentsFile: nodePath.resolve(target) };
    } else if (raw === "neutral") {
      condition = { label: "neutral" };
    } else {
      const resolved = nodePath.resolve(raw);

      condition = {
        label: `file:${nodePath.basename(resolved)}`,
        agentsFile: resolved,
      };
    }

    if (seenLabels.has(condition.label)) {
      throw new Error(
        `Duplicate --agents-file condition label "${condition.label}"; pass explicit label=path prefixes to disambiguate.`
      );
    }

    seenLabels.add(condition.label);

    return condition;
  });
};

const selectPhaseTasks = (
  phase: "all" | "coder" | "reviewer" | "pair",
  requestedIds: readonly string[]
) => {
  const phaseTasks = tasksForPhase(phase);

  for (const id of requestedIds) {
    if (!TASKS_BY_ID.has(id)) {
      throw new Error(`Unknown task ID: ${id}`);
    }

    if (!phaseTasks.some((task) => task.id === id)) {
      throw new Error(`Task ${id} does not match --phase.`);
    }
  }

  const requested = new Set(requestedIds);

  return requested.size === 0
    ? phaseTasks
    : phaseTasks.filter((task) => requested.has(task.id));
};

const parsePruneMinDelta = (raw: string | undefined): number => {
  if (raw === undefined) {
    return 2;
  }

  const parsed = Number(raw);

  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("--prune-min-delta must be a non-negative number.");
  }

  return parsed;
};

const buildRunConfig = (
  runId: string,
  sandboxed: boolean,
  timeoutScale: number,
  apiRetries: number,
  dryRun: boolean,
  signal: AbortSignal,
  workspaceRoot: string | undefined,
  keepWorkspaces: boolean,
  providersFile: string | undefined,
  agentsFile: string | undefined
): RunConfig => {
  let options: RunConfig = {
    runId,
    workspaceRoot: nodePath.resolve(
      workspaceRoot ?? "/tmp/opencode/omkar-swe-bench"
    ),
    sandboxed,
    timeoutScale,
    apiRetries,
    keepWorkspaces,
    dryRun,
    signal,
  };

  if (providersFile !== undefined) {
    options = { ...options, providersFile };
  }

  if (agentsFile !== undefined) {
    options = { ...options, agentsFile };
  }

  return options;
};

const collectModelSpecs = (
  jobs: readonly TrialJob[],
  explicitCoders: readonly string[],
  explicitReviewers: readonly string[]
): string[] => {
  const modelSpecs = new Set([...explicitCoders, ...explicitReviewers]);

  for (const job of jobs) {
    for (const spec of jobModelSpecs(job)) {
      modelSpecs.add(spec);
    }
  }

  return [...modelSpecs];
};

const validateTimeoutScale = (
  raw: string | undefined,
  tasks: readonly EvalTask[]
): number => {
  const timeoutScale = Number(raw ?? "1");

  if (
    !Number.isFinite(timeoutScale) ||
    timeoutScale <= 0 ||
    tasks.some((task) => {
      const ms = Math.round(task.timeoutSeconds * timeoutScale * 1000);

      return ms < 1 || ms > 2_147_483_647;
    })
  ) {
    throw new Error(
      "Set --timeout-scale to a positive factor within timer limits."
    );
  }

  return timeoutScale;
};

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
        Flag.withDescription(
          "Custom agent prompts JSON/JSONC (repeatable; optional label=path or neutral)"
        ),
        Flag.atLeast(0)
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
        try: async () => {
          const tasks = selectPhaseTasks(values.phase, values.task);

          const coderModels =
            values.coderModel.length > 0 ? values.coderModel : CODER_MODELS;

          const reviewerModels =
            values.reviewerModel.length > 0
              ? values.reviewerModel
              : REVIEWER_MODELS;

          const defaultPairReviewers = values.allPairs
            ? reviewerModels
            : PAIR_REVIEWER_MODELS;

          const pairReviewerModels =
            values.reviewerModel.length > 0
              ? values.reviewerModel
              : defaultPairReviewers;

          const { trialsPerCell, workers, apiRetries, dryRun } = values;

          const timeoutScale = validateTimeoutScale(
            Option.getOrUndefined(values.timeoutScale),
            tasks
          );

          const conditions = parseAgentConditions(values.agentsFile);

          const jobs = scheduleTrials({
            tasks,
            coderModels,
            reviewerModels,
            pairReviewerModels,
            trialsPerCell,
            ...(conditions === undefined ? null : { conditions }),
          });

          const modelSpecs = collectModelSpecs(
            jobs,
            values.coderModel,
            values.reviewerModel
          );

          const syntaxWarnings = await validateModels(modelSpecs);

          if (dryRun) {
            for (const warning of syntaxWarnings) {
              console.warn(warning);
            }
          }

          const controller = new RunController();
          const { signal } = controller;

          try {
            const sandboxed = await sandboxEnabled(values.sandbox);
            validateRunPrerequisites(
              tasks,
              values.sandbox,
              sandboxed,
              dryRun,
              signal.aborted
            );

            const timestamp = new Date()
              .toISOString()
              .replaceAll(/[:.]/gu, "-");

            const runId = `${timestamp}-${randomBytes(4).toString("hex")}`;

            const out = nodePath.resolve(
              Option.getOrUndefined(values.out) ??
                nodePath.join("artifacts", timestamp)
            );

            const singleAgentsFile =
              conditions?.length === 1 ? conditions[0]?.agentsFile : undefined;

            const options = buildRunConfig(
              runId,
              sandboxed,
              timeoutScale,
              apiRetries,
              dryRun,
              signal,
              Option.getOrUndefined(values.workspaceRoot),
              values.keepWorkspaces,
              Option.getOrUndefined(values.providersFile),
              singleAgentsFile
            );

            const runStartedAt = performance.now();

            if (!dryRun && !signal.aborted) {
              progress(
                `Starting ${jobs.length} trial(s) (${Math.min(workers, jobs.length)} workers) -> ${out}`
              );
              progress("Refreshing OpenCode models catalog...");
              await refreshOpenCodeModelsCache(signal);
              await preflightCatalogs(jobs, options);
            }

            mkdirSync(out, { recursive: true, mode: 0o700 });
            const resultsPath = nodePath.join(out, "results.json");
            let started = 0;
            let finished = 0;

            const results = await runPool(
              jobs,
              async (job) => {
                if (!dryRun) {
                  started += 1;
                  progress(
                    `[start ${started}/${jobs.length}] ${job.task.id} | ${formatModelPairLabel(job.model, job.reviewerModel)}`
                  );
                }

                const result = await runTrial(job, options);

                if (!dryRun) {
                  finished += 1;

                  const status = formatTrialStatus(result);

                  const pct = `${Math.round(result.score * 100)}%`.padStart(4);

                  progress(
                    `[${finished}/${jobs.length}] ${status} ${pct} | ${result.task_id} | ${formatModelPairLabel(result.model, result.reviewer_model)}` +
                      ` | ${result.wall_s.toFixed(1)}s | $${result.total_cost_usd.toFixed(4)}${failureDetail(result)}`
                  );
                }

                return result;
              },
              {
                signal,
                workers,
                onResult: (completed) => {
                  writeResultsJson(resultsPath, completed);
                },
              }
            );

            const summaryPath = nodePath.join(out, "summary.md");
            writeResultsJson(resultsPath, results);
            atomicWriteFile(summaryPath, renderMarkdownReport(results));

            if (!dryRun) {
              const passed = results.filter((entry) => entry.passed).length;

              const totalCost = results.reduce(
                (sum, entry) => sum + entry.total_cost_usd,
                0
              );

              const elapsed = formatDuration(
                (performance.now() - runStartedAt) / 1000
              );

              progress(
                `Done: ${passed}/${results.length} passed | ${elapsed} | $${totalCost.toFixed(4)} | ${summaryPath}`
              );
            }

            return signal.aborted ? 130 : 0;
          } catch (error) {
            if (!signal.aborted) {
              throw error;
            }

            return 130;
          } finally {
            controller.shutdown();
          }
        },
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
      pruneMinDelta: Flag.String("prune-min-delta").pipe(
        Flag.withDescription(
          "Minimum median LSAS gain required to keep a larger ablation arm (default: 2.0)"
        ),
        Flag.optional
      ),
    },
    (values) =>
      Effect.try({
        try: () => {
          const results = readInputResults(values.input);

          const pruneMinDelta = parsePruneMinDelta(
            Option.getOrUndefined(values.pruneMinDelta)
          );

          const ablation = evaluateAblation(results, pruneMinDelta);

          const ablationSection =
            ablation === null ? "" : `\n${renderAblationMarkdown(ablation)}`;

          const outDirValue = Option.getOrUndefined(values.outDir);

          if (outDirValue === undefined) {
            output(
              `${renderMarkdownReport(results)}${ablationSection}`,
              Option.getOrUndefined(values.out)
            );
          } else {
            const outDir = nodePath.resolve(outDirValue);
            const chartsDir = nodePath.join(outDir, "charts");
            mkdirSync(chartsDir, { recursive: true, mode: 0o700 });

            const summary = summarizeBenchmark(results);
            const charts = renderBenchmarkCharts(summary);

            for (const chart of charts) {
              const svgPath = nodePath.join(chartsDir, chart.filename);
              atomicWriteFile(svgPath, `${chart.svg}\n`);

              if (values.png) {
                exportPng(
                  svgPath,
                  nodePath.join(
                    chartsDir,
                    chart.filename.replace(/\.svg$/u, ".png")
                  )
                );
              }
            }

            atomicWriteFile(
              nodePath.join(outDir, "summary.md"),
              `${renderDetailedReport(summary, charts, "charts")}${ablationSection}`
            );
            atomicWriteFile(
              nodePath.join(outDir, "report.html"),
              renderHtmlReport(summary, charts)
            );
            progress(
              `Wrote ${charts.length} chart(s), summary.md, and report.html -> ${outDir}`
            );
          }

          setExitCode(0);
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
      includeNotes: Flag.Boolean("include-notes").pipe(
        Flag.withDescription(
          "Include coder_final_text in coder diff judge packets"
        ),
        Flag.withDefault(false)
      ),
      run: Flag.Boolean("run").pipe(
        Flag.withDescription(
          "Run automated cross-vendor order-swapped pairwise judging"
        ),
        Flag.withDefault(false)
      ),
      judgeModel: Flag.String("judge-model").pipe(
        Flag.withDescription(
          "Cross-vendor judge model spec (provider/model) for --run"
        ),
        Flag.optional
      ),
    },
    (values) =>
      Effect.tryPromise({
        try: async () => {
          const results = readInputResults(values.input);

          if (values.run) {
            const judgeModel = Option.getOrUndefined(values.judgeModel);

            if (judgeModel === undefined) {
              throw new Error("--judge-model is required with judge --run.");
            }

            const pairs = await buildPairwiseJudgeCases(results, judgeModel, {
              normalize: !values.noNormalize,
            });

            const summary = await runOrderSwappedPairwiseJudge(
              judgeModel,
              pairs,
              async (pair, order) => {
                const prompt = formatPairwiseJudgePrompt(pair, order);

                const { stdout, stderr, exitCode } = await runBufferedProcess(
                  ["opencode", "run", "--model", judgeModel, prompt],
                  { cwd: process.cwd(), env: process.env }
                );

                if (exitCode !== 0) {
                  throw new Error(
                    `Judge model "${judgeModel}" exited with status ${exitCode}: ${stderr.trim()}`
                  );
                }

                return parsePairwiseChoice(stdout);
              }
            );

            output(
              `${JSON.stringify(summary, null, 2)}\n`,
              Option.getOrUndefined(values.out)
            );

            return 0;
          }

          const packet =
            values.target === "coder"
              ? await exportCoderDiffJudgePacket(results, {
                  normalize: !values.noNormalize,
                  includeNotes: values.includeNotes,
                })
              : exportBlindJudgePacket(results);

          const answersPath = Option.getOrUndefined(values.answers);

          const result =
            answersPath === undefined
              ? packet
              : validateBlindJudgeAnswers(
                  packet,
                  parseJsonText(readFileSync(answersPath, "utf-8"))
                );

          output(
            `${JSON.stringify(result, null, 2)}\n`,
            Option.getOrUndefined(values.out)
          );

          return 0;
        },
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
        try: async () => {
          const results = readInputResults(values.input);

          const craftReport = await analyzeTrialsCodeCraft(results, {
            passingOnly: !values.all,
          });

          const outPath = Option.getOrUndefined(values.out);

          const asMarkdown =
            values.markdown || outPath?.toLowerCase().endsWith(".md") === true;

          const rendered = asMarkdown
            ? renderCraftMarkdown(craftReport)
            : `${JSON.stringify(craftReport, null, 2)}\n`;

          output(rendered, outPath);

          return 0;
        },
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
