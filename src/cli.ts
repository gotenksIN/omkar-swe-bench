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
  Schema,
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
import { withIsolatedJudgeGenerator } from "./driver/judge.ts";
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
import {
  formatModelPairLabel,
  scoreTrial,
  summarizeBenchmark,
} from "./report/scoring.ts";
import { runPool, scheduleTrials } from "./runner/pool.ts";
import type { TrialCondition } from "./runner/pool.ts";
import { runTrial, validateTrialCatalog } from "./runner/run-trial.ts";
import { jobModelSpecs, jobProviderIds } from "./runner/types.ts";
import type { RunConfig, TrialJob, TrialResult } from "./runner/types.ts";
import { probeSandbox, RunController } from "./sandbox/process.ts";
import {
  assertTaskToolPrerequisites,
  refreshOpenCodeModelsCache,
} from "./sandbox/tools.ts";
import type { EvalTask } from "./tasks/base.ts";
import { TASKS_BY_ID, tasksForPhase } from "./tasks/index.ts";
import { atomicWriteFile } from "./util/fs.ts";

/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError is a class factory, not an error constructor. */
class CliAbortExit extends Schema.TaggedError<CliAbortExit>()(
  "CliAbortExit",
  {}
) {}
/* oxlint-enable unicorn/throw-new-error */

const decodeJsonValue = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Json)
);

type SandboxMode = "require" | "auto" | "off";

const usageMessage =
  "Usage: omkar-swe-bench <list|run|report|judge|craft> [options]";

const scalarFlag = <A>(flag: Flag.Flag<A>, fallback: A) =>
  flag.pipe(
    Flag.atLeast(0),
    Flag.map((values) => values.at(-1) ?? fallback)
  );

const optionalScalarFlag = <A>(flag: Flag.Flag<A>) =>
  flag.pipe(
    Flag.atLeast(0),
    Flag.map((values) => Option.fromUndefinedOr(values.at(-1)))
  );

const phaseFlag = scalarFlag(
  Flag.Literals("phase", ["all", "coder", "reviewer", "pair"]).pipe(
    Flag.withDescription("Filter tasks by phase")
  ),
  "all"
);

const inputFlag = Flag.String("input").pipe(
  Flag.withDescription("Path to a results.json file (repeatable)"),
  Flag.atLeast(1)
);

const outFlag = optionalScalarFlag(
  Flag.String("out").pipe(Flag.withDescription("Output file path"))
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

  assertTaskToolPrerequisites({
    needsRuff: tasks.some((task) => task.needsRuff),
    needsCommitGuard: tasks.some((task) => task.commitGuard),
  });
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

const assertTimeoutScaleWithinTimerLimits = (
  timeoutScale: number,
  tasks: readonly EvalTask[]
): void => {
  if (
    tasks.some((task) => {
      const ms = Math.round(task.timeoutSeconds * timeoutScale * 1000);

      return ms < 1 || ms > 2_147_483_647;
    })
  ) {
    throw new Error(
      "Set --timeout-scale to a positive factor within timer limits."
    );
  }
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

const listCommand = Command.make(
  "list",
  {
    phase: phaseFlag,
    json: scalarFlag(
      Flag.Boolean("json").pipe(
        Flag.withDescription("Print task metadata as JSON")
      ),
      false
    ),
  },
  Effect.fnUntraced(function* handleList({ phase, json }) {
    yield* Effect.sync(() => {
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
        console.log("ID\tRole\tCategory\tLanguage\tTimeout (s)\tCommit guard");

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
    });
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
    allPairs: scalarFlag(
      Flag.Boolean("all-pairs").pipe(
        Flag.withDescription("Pair every coder model with every reviewer")
      ),
      false
    ),
    trialsPerCell: scalarFlag(
      Flag.Int("trials-per-cell").pipe(
        Flag.withDescription("Repetitions per task/model cell")
      ),
      1
    ).pipe(Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))),
    workers: scalarFlag(
      Flag.Int("workers").pipe(
        Flag.withDescription("Maximum concurrent workers")
      ),
      4
    ).pipe(Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))),
    apiRetries: scalarFlag(
      Flag.Int("api-retries").pipe(
        Flag.withDescription("Outer retries for transient API failures")
      ),
      3
    ).pipe(Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
    sandbox: scalarFlag(
      Flag.Literals("sandbox", ["require", "auto", "off"]).pipe(
        Flag.withDescription("Sandbox isolation mode")
      ),
      "require"
    ),
    providersFile: optionalScalarFlag(
      Flag.String("providers-file").pipe(
        Flag.withDescription("Path to provider credentials JSON/JSONC")
      )
    ),
    agentsFile: Flag.String("agents-file").pipe(
      Flag.withDescription(
        "Custom agent prompts JSON/JSONC (repeatable; optional label=path or neutral)"
      ),
      Flag.atLeast(0)
    ),
    out: outFlag,
    workspaceRoot: optionalScalarFlag(
      Flag.String("workspace-root").pipe(
        Flag.withDescription("Root directory for trial workspaces")
      )
    ),
    timeoutScale: scalarFlag(
      Flag.Finite("timeout-scale").pipe(
        Flag.withDescription("Multiplier applied to task timeouts")
      ),
      1
    ).pipe(Flag.withSchema(Schema.Finite.check(Schema.isGreaterThan(0)))),
    keepWorkspaces: scalarFlag(
      Flag.Boolean("keep-workspaces").pipe(
        Flag.withDescription("Retain trial workspaces after completion")
      ),
      false
    ),
    dryRun: scalarFlag(
      Flag.Boolean("dry-run").pipe(
        Flag.withDescription("Prepare fixtures without launching OpenCode")
      ),
      false
    ),
  },
  Effect.fnUntraced(function* handleRun(values) {
    yield* Effect.tryPromise({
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

        const { trialsPerCell, workers, apiRetries, dryRun, timeoutScale } =
          values;

        assertTimeoutScaleWithinTimerLimits(timeoutScale, tasks);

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

          const timestamp = new Date().toISOString().replaceAll(/[:.]/gu, "-");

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
                const quality = `Q=${scoreTrial(result).quality.toFixed(1)}`;

                progress(
                  `[${finished}/${jobs.length}] ${status} ${quality} | ${result.task_id} | ${formatModelPairLabel(result.model, result.reviewer_model)}` +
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

          if (signal.aborted) {
            throw new CliAbortExit();
          }
        } catch (error) {
          if (signal.aborted) {
            throw new CliAbortExit();
          }

          throw error;
        } finally {
          controller.shutdown();
        }
      },
      catch: (cause) => cause,
    });
  })
).pipe(Command.withDescription("Execute benchmark trials"));

const reportCommand = Command.make(
  "report",
  {
    input: inputFlag,
    out: outFlag,
    outDir: optionalScalarFlag(
      Flag.String("out-dir").pipe(
        Flag.withDescription("Output directory for HTML, Markdown, and charts")
      )
    ),
    png: scalarFlag(
      Flag.Boolean("png").pipe(
        Flag.withDescription("Also export PNG charts alongside SVGs")
      ),
      false
    ),
    pruneMinDelta: scalarFlag(
      Flag.Finite("prune-min-delta").pipe(
        Flag.withDescription(
          "Minimum paired mean ΔQ gain required to keep a larger ablation arm (default: 2.0)"
        )
      ),
      2
    ).pipe(
      Flag.withSchema(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
    ),
  },
  Effect.fnUntraced(function* handleReport(values) {
    yield* Effect.try({
      try: () => {
        const results = readInputResults(values.input);
        const summary = summarizeBenchmark(results);
        const ablation = evaluateAblation(results, values.pruneMinDelta);

        if (summary.graderErrorCount > 0) {
          progress(
            `WARNING: ${summary.graderErrorCount} grader_error trial(s) (${summary.infraErrorCount} total infra_error) excluded from capability means (${summary.evaluatedTrials}/${summary.scheduledTrials} evaluated).`
          );
        }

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
      },
      catch: (cause) => cause,
    });
  })
).pipe(Command.withDescription("Render benchmark reports from results.json"));

const judgeCommand = Command.make(
  "judge",
  {
    input: inputFlag,
    out: outFlag,
    answers: optionalScalarFlag(
      Flag.String("answers").pipe(
        Flag.withDescription("Path to blind-judge answers JSON to validate")
      )
    ),
    target: scalarFlag(
      Flag.Literals("target", ["reviewer", "coder"]).pipe(
        Flag.withDescription("Packet target role")
      ),
      "reviewer"
    ),
    noNormalize: scalarFlag(
      Flag.Boolean("no-normalize").pipe(
        Flag.withDescription("Skip diff normalization for coder packets")
      ),
      false
    ),
    includeNotes: scalarFlag(
      Flag.Boolean("include-notes").pipe(
        Flag.withDescription(
          "Include coder_final_text in coder diff judge packets"
        )
      ),
      false
    ),
    run: scalarFlag(
      Flag.Boolean("run").pipe(
        Flag.withDescription(
          "Run automated cross-vendor order-swapped pairwise judging"
        )
      ),
      false
    ),
    judgeModel: optionalScalarFlag(
      Flag.String("judge-model").pipe(
        Flag.withDescription(
          "Cross-vendor judge model spec (provider/model) for --run"
        )
      )
    ),
  },
  Effect.fnUntraced(function* handleJudge(values) {
    yield* Effect.tryPromise({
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

          const controller = new RunController();
          const { signal } = controller;

          try {
            const summary =
              pairs.length === 0
                ? await runOrderSwappedPairwiseJudge(
                    judgeModel,
                    pairs,
                    () => "tie"
                  )
                : await withIsolatedJudgeGenerator(
                    { judgeModel, signal },
                    async (generateText) =>
                      await runOrderSwappedPairwiseJudge(
                        judgeModel,
                        pairs,
                        async (pair, order) =>
                          parsePairwiseChoice(
                            await generateText(
                              formatPairwiseJudgePrompt(pair, order)
                            )
                          )
                      )
                  );

            if (signal.aborted) {
              throw new CliAbortExit();
            }

            output(
              `${JSON.stringify(summary, null, 2)}\n`,
              Option.getOrUndefined(values.out)
            );
          } catch (error) {
            if (signal.aborted) {
              throw new CliAbortExit();
            }

            throw error;
          } finally {
            controller.shutdown();
          }

          return;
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
                decodeJsonValue(readFileSync(answersPath, "utf-8"))
              );

        output(
          `${JSON.stringify(result, null, 2)}\n`,
          Option.getOrUndefined(values.out)
        );
      },
      catch: (cause) => cause,
    });
  })
).pipe(Command.withDescription("Export or validate blind-judging packets"));

const craftCommand = Command.make(
  "craft",
  {
    input: inputFlag,
    out: outFlag,
    markdown: scalarFlag(
      Flag.Boolean("markdown").pipe(
        Flag.withDescription("Render craft report as Markdown")
      ),
      false
    ),
    all: scalarFlag(
      Flag.Boolean("all").pipe(
        Flag.withDescription("Include failing trials in craft analysis")
      ),
      false
    ),
  },
  Effect.fnUntraced(function* handleCraft(values) {
    yield* Effect.tryPromise({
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
      },
      catch: (cause) => cause,
    });
  })
).pipe(Command.withDescription("Analyze code craft metrics on trial diffs"));

const rootCommand = Command.make("omkar-swe-bench").pipe(
  Command.withDescription("OmkarSWE benchmark harness"),
  Command.withSubcommands([
    listCommand,
    runCommand,
    reportCommand,
    judgeCommand,
    craftCommand,
  ])
);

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
  const exit = await Effect.runPromiseExit(
    Command.runWith(rootCommand, { version: "0.1.0", renderErrors: false })(
      argv
    ).pipe(Effect.provide(cliLayer))
  );

  if (Exit.isSuccess(exit)) {
    return 0;
  }

  const failure = Cause.squash(exit.cause);

  if (failure instanceof CliAbortExit) {
    return 130;
  }

  console.error(formatCliFailure(failure));

  return 1;
};

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
