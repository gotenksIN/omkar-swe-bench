import type { EvalTask } from "../base.ts";
import { pairTask } from "./grading.ts";
import { multitask, pagination, reportTask } from "./tasks-core.ts";
import {
  forwardPreexisting,
  tsInverseTriage,
  twoRoundAmendment,
} from "./tasks-triage.ts";

export const PAIR_TASKS: readonly EvalTask[] = [
  reportTask(false),
  reportTask(true),
  pairTask(twoRoundAmendment),
  pairTask(multitask),
  pairTask(pagination),
  pairTask(tsInverseTriage),
  pairTask(forwardPreexisting),
];
