#!/usr/bin/env bun
import { parseArgs } from "node:util";

import { craft, judge, report } from "./cli/artifacts.ts";
import { phase, run } from "./cli/run.ts";
import { tasksForPhase } from "./tasks/index.ts";

const list = (args: string[]): number => {
  const { values } = parseArgs({
    args,
    options: { phase: { type: "string" }, json: { type: "boolean" } },
  });

  const tasks = tasksForPhase(phase(values.phase)).map(
    ({ id, role, category, language, timeoutSeconds, commitGuard }) => ({
      id,
      role,
      category,
      language,
      timeoutSeconds,
      commitGuard,
    })
  );

  if (values.json === true) {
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
        [id, role, category, language, timeoutSeconds, commitGuard].join("\t")
      );
    }
  }

  return 0;
};

export const runCli = async (argv: readonly string[]): Promise<number> => {
  const [command, ...args] = argv;

  try {
    if (command === undefined) {
      throw new Error(
        "Usage: omkar-swe-bench <list|run|report|judge|craft> [options]"
      );
    }

    switch (command) {
      case "list": {
        return list(args);
      }

      case "run": {
        const { values } = parseArgs({
          args,
          options: {
            phase: { type: "string" },
            task: { type: "string", multiple: true },
            "coder-model": { type: "string", multiple: true },
            "reviewer-model": { type: "string", multiple: true },
            "all-pairs": { type: "boolean" },
            "trials-per-cell": { type: "string" },
            workers: { type: "string" },
            "api-retries": { type: "string" },
            sandbox: { type: "string" },
            "providers-file": { type: "string" },
            "agents-file": { type: "string" },
            out: { type: "string" },
            "workspace-root": { type: "string" },
            "timeout-scale": { type: "string" },
            "keep-workspaces": { type: "boolean" },
            "dry-run": { type: "boolean" },
          },
        });

        return await run(values);
      }

      case "report": {
        const { values } = parseArgs({
          args,
          options: {
            input: { type: "string", multiple: true },
            out: { type: "string" },
            "out-dir": { type: "string" },
            png: { type: "boolean" },
          },
        });

        return report(values);
      }

      case "judge": {
        const { values } = parseArgs({
          args,
          options: {
            input: { type: "string", multiple: true },
            out: { type: "string" },
            answers: { type: "string" },
            target: { type: "string" },
            "no-normalize": { type: "boolean" },
          },
        });

        return await judge(values);
      }

      case "craft": {
        const { values } = parseArgs({
          args,
          options: {
            input: { type: "string", multiple: true },
            out: { type: "string" },
            markdown: { type: "boolean" },
            all: { type: "boolean" },
          },
        });

        return await craft(values);
      }

      default: {
        throw new Error(
          "Usage: omkar-swe-bench <list|run|report|judge|craft> [options]"
        );
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));

    return 1;
  }
};

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
