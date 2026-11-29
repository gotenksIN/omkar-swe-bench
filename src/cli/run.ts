import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import nodePath from "node:path";

import {
  CODER_MODELS,
  PAIR_REVIEWER_MODELS,
  REVIEWER_MODELS,
  validateModels,
} from "../config/models.ts";
import { renderMarkdownReport } from "../report/markdown.ts";
import { writeResultsJson } from "../report/results-io.ts";
import { formatModelPairLabel } from "../report/scoring.ts";
import { runPool, scheduleTrials } from "../runner/pool.ts";
import { runTrial, validateTrialCatalog } from "../runner/run-trial.ts";
import { jobModelSpecs, jobProviderIds } from "../runner/types.ts";
import type { RunConfig, TrialJob, TrialResult } from "../runner/types.ts";
import { probeSandbox, RunController } from "../sandbox/process.ts";
import {
  COMMIT_GUARD_PACKAGE,
  discoverOpenCodeCaches,
  refreshOpenCodeModelsCache,
  requireGlobalRuff,
} from "../sandbox/tools.ts";
import type { EvalTask } from "../tasks/base.ts";
import { TASKS_BY_ID, tasksForPhase } from "../tasks/index.ts";
import { atomicWriteFile } from "../util/fs.ts";

export const phase = (value = "all") => {
  if (
    value === "all" ||
    value === "coder" ||
    value === "reviewer" ||
    value === "pair"
  ) {
    return value;
  }

  throw new Error("Set --phase to all, coder, reviewer, or pair.");
};

const integerFlag = (
  value: string | undefined,
  fallback: number,
  minimum: number,
  name: string
): number => {
  if (value === undefined) {
    return fallback;
  }

  const number = Number(value);

  if (
    !/^\d+$/u.test(value) ||
    !Number.isSafeInteger(number) ||
    number < minimum
  ) {
    throw new Error(`Set --${name} to an integer of at least ${minimum}.`);
  }

  return number;
};

const sandboxEnabled = async (mode = "require"): Promise<boolean> => {
  if (mode === "off") {
    return false;
  }

  if (mode !== "require" && mode !== "auto") {
    throw new Error("Set --sandbox to require, auto, or off.");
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

export const progress = (line: string): void => {
  process.stderr.write(`${line}\n`);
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
  sandboxMode: string | undefined,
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

const buildRunConfig = (
  runId: string,
  sandboxed: boolean,
  timeoutScale: number,
  apiRetries: number,
  dryRun: boolean,
  signal: AbortSignal,
  values: Pick<
    RunOptions,
    "workspace-root" | "keep-workspaces" | "providers-file" | "agents-file"
  >
): RunConfig => {
  let options: RunConfig = {
    runId,
    workspaceRoot: nodePath.resolve(
      values["workspace-root"] ?? "/tmp/opencode/omkar-swe-bench"
    ),
    sandboxed,
    timeoutScale,
    apiRetries,
    keepWorkspaces: values["keep-workspaces"] ?? false,
    dryRun,
    signal,
  };

  if (values["providers-file"] !== undefined) {
    options = { ...options, providersFile: values["providers-file"] };
  }

  if (values["agents-file"] !== undefined) {
    options = { ...options, agentsFile: values["agents-file"] };
  }

  return options;
};

const collectModelSpecs = (
  jobs: readonly TrialJob[],
  explicitCoders: readonly string[] | undefined,
  explicitReviewers: readonly string[] | undefined
): string[] => {
  const modelSpecs = new Set([
    ...(explicitCoders ?? []),
    ...(explicitReviewers ?? []),
  ]);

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

export interface RunOptions {
  readonly phase?: string | undefined;
  readonly task?: readonly string[] | undefined;
  readonly "coder-model"?: readonly string[] | undefined;
  readonly "reviewer-model"?: readonly string[] | undefined;
  readonly "all-pairs"?: boolean | undefined;
  readonly "trials-per-cell"?: string | undefined;
  readonly workers?: string | undefined;
  readonly "api-retries"?: string | undefined;
  readonly sandbox?: string | undefined;
  readonly "providers-file"?: string | undefined;
  readonly "agents-file"?: string | undefined;
  readonly out?: string | undefined;
  readonly "workspace-root"?: string | undefined;
  readonly "timeout-scale"?: string | undefined;
  readonly "keep-workspaces"?: boolean | undefined;
  readonly "dry-run"?: boolean | undefined;
}

export const run = async (values: RunOptions): Promise<number> => {
  const phaseTasks = tasksForPhase(phase(values.phase));

  for (const id of values.task ?? []) {
    if (!TASKS_BY_ID.has(id)) {
      throw new Error(`Unknown task ID: ${id}`);
    }

    if (!phaseTasks.some((task) => task.id === id)) {
      throw new Error(`Task ${id} does not match --phase.`);
    }
  }

  const requested = new Set(values.task);

  const tasks =
    requested.size === 0
      ? phaseTasks
      : phaseTasks.filter((task) => requested.has(task.id));

  const coderModels = values["coder-model"] ?? CODER_MODELS;
  const reviewerModels = values["reviewer-model"] ?? REVIEWER_MODELS;

  const pairReviewerModels =
    values["reviewer-model"] ??
    (values["all-pairs"] === true ? reviewerModels : PAIR_REVIEWER_MODELS);

  const trialsPerCell = integerFlag(
    values["trials-per-cell"],
    1,
    1,
    "trials-per-cell"
  );

  const workers = integerFlag(values.workers, 4, 1, "workers");
  const apiRetries = integerFlag(values["api-retries"], 3, 0, "api-retries");
  const timeoutScale = validateTimeoutScale(values["timeout-scale"], tasks);
  const dryRun = values["dry-run"] ?? false;

  const jobs = scheduleTrials({
    tasks,
    coderModels,
    reviewerModels,
    pairReviewerModels,
    trialsPerCell,
  });

  const modelSpecs = collectModelSpecs(
    jobs,
    values["coder-model"],
    values["reviewer-model"]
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
      values.out ?? nodePath.join("artifacts", timestamp)
    );

    const options = buildRunConfig(
      runId,
      sandboxed,
      timeoutScale,
      apiRetries,
      dryRun,
      signal,
      values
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

      const elapsed = formatDuration((performance.now() - runStartedAt) / 1000);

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
};
