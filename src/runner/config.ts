import nodePath from "node:path";

import { probeSandbox } from "../sandbox/process.ts";
import { assertTaskToolPrerequisites } from "../sandbox/tools.ts";
import type { EvalTask } from "../tasks/base.ts";
import { TASKS_BY_ID, tasksForPhase } from "../tasks/index.ts";
import type { TrialCondition } from "./pool.ts";
import { validateTrialCatalog } from "./run-trial.ts";
import { jobModelSpecs, jobProviderIds } from "./types.ts";
import type { RunConfig, TrialJob } from "./types.ts";

export type SandboxMode = "require" | "auto" | "off";

export const sandboxEnabled = async (mode: SandboxMode): Promise<boolean> => {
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

export const preflightCatalogs = async (
  jobs: readonly TrialJob[],
  options: RunConfig,
  onProgress: (line: string) => void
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

    onProgress(
      `Preflighting catalog ${index + 1}/${groups.length} (${providers.join(", ")})...`
    );
    // oxlint-disable-next-line no-await-in-loop -- Preflight provider catalogs sequentially so early failures do not leak concurrent detached servers.
    await validateTrialCatalog(job, options, [...specs]);
  }
};

export const validateRunPrerequisites = (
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

export const parseAgentConditions = (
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

export const selectPhaseTasks = (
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

export const buildRunConfig = (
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
): RunConfig => ({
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
  ...(providersFile === undefined ? null : { providersFile }),
  ...(agentsFile === undefined ? null : { agentsFile }),
});

export const collectModelSpecs = (
  jobs: readonly TrialJob[],
  explicitCoders: readonly string[],
  explicitReviewers: readonly string[]
): string[] => [
  ...new Set([
    ...explicitCoders,
    ...explicitReviewers,
    ...jobs.flatMap(jobModelSpecs),
  ]),
];

export const assertTimeoutScaleWithinTimerLimits = (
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
