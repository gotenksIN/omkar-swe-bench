import { Deferred, Effect, Exit, Result, TxRef, TxSemaphore } from "effect";

import type { EvalTask } from "../tasks/base.ts";
import { jobProviderIds } from "./types.ts";
import type { TrialJob, TrialResult } from "./types.ts";

export interface TrialCondition {
  readonly label: string;
  readonly agentsFile?: string;
}

interface TrialMatrix {
  readonly tasks: readonly EvalTask[];
  readonly coderModels: readonly string[];
  readonly reviewerModels: readonly string[];
  readonly pairReviewerModels: readonly string[];
  readonly trialsPerCell: number;
  readonly conditions?: readonly TrialCondition[];
}

export const scheduleTrials = (matrix: TrialMatrix): readonly TrialJob[] => {
  const {
    tasks,
    coderModels,
    reviewerModels,
    pairReviewerModels,
    trialsPerCell,
    conditions,
  } = matrix;

  const arms: readonly (TrialCondition | null)[] =
    conditions !== undefined && conditions.length > 0 ? conditions : [null];

  const jobs: TrialJob[] = [];

  for (const task of tasks.toReversed()) {
    const models = task.role === "code-reviewer" ? reviewerModels : coderModels;
    const reviewers = task.role === "pair" ? pairReviewerModels : [null];

    for (const model of models) {
      for (const reviewerModel of reviewers) {
        for (let repetition = 1; repetition <= trialsPerCell; repetition += 1) {
          for (const arm of arms) {
            if (arm === null) {
              jobs.push({ task, model, reviewerModel, repetition });
            } else {
              const job: TrialJob = {
                task,
                model,
                reviewerModel,
                repetition,
                agentProfile: arm.label,
              };

              jobs.push(
                arm.agentsFile === undefined
                  ? job
                  : { ...job, agentsFile: arm.agentsFile }
              );
            }
          }
        }
      }
    }
  }

  return jobs;
};

interface PoolOptions {
  readonly workers?: number;
  readonly maxPerProvider?: number;
  readonly signal: AbortSignal;
  readonly onResult?: (completed: readonly TrialResult[]) => void;
}

const registerSignalStop = (
  signal: AbortSignal,
  stopRef: TxRef.TxRef<boolean>
) =>
  Effect.gen(function* wireAbortSignal() {
    const abortDeferred = yield* Deferred.make<boolean>();

    const onAbort = (): void => {
      Deferred.doneUnsafe(abortDeferred, Exit.succeed(true));
    };

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
      () =>
        Effect.sync(() => {
          signal.removeEventListener("abort", onAbort);
        })
    );

    yield* Effect.forkScoped(
      Deferred.await(abortDeferred).pipe(
        Effect.andThen(Effect.tx(TxRef.set(stopRef, true)))
      )
    );
  });

export const runPool = async (
  jobs: readonly TrialJob[],
  execute: (job: TrialJob, signal: AbortSignal) => Promise<TrialResult>,
  { workers = 4, maxPerProvider = 2, signal, onResult }: PoolOptions
): Promise<readonly TrialResult[]> => {
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new RangeError("Set workers to a positive integer.");
  }

  if (!Number.isSafeInteger(maxPerProvider) || maxPerProvider < 1) {
    throw new RangeError("Set maxPerProvider to a positive integer.");
  }

  // Validate all job model specs up front before launching any worker fiber.
  const planned = jobs.map((job, index) => ({
    index,
    job,
    providers: jobProviderIds(job).toSorted(),
  }));

  return await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* runPoolBody() {
        const results: (TrialResult | undefined)[] = Array.from({
          length: planned.length,
        });

        const workerSemaphore = yield* TxSemaphore.make(workers);
        const providerSemaphores = new Map<string, TxSemaphore.TxSemaphore>();
        const stopRef = yield* TxRef.make(signal.aborted);
        let hasError = false;
        let firstError: unknown;

        for (const { providers } of planned) {
          for (const provider of providers) {
            if (!providerSemaphores.has(provider)) {
              providerSemaphores.set(
                provider,
                yield* TxSemaphore.make(maxPerProvider)
              );
            }
          }
        }

        const completedResults = (): TrialResult[] =>
          results.flatMap((entry) => (entry === undefined ? [] : [entry]));

        const recordFailure = (cause: unknown): Effect.Effect<void> => {
          if (hasError) {
            return Effect.void;
          }

          hasError = true;
          firstError = cause;

          return Effect.tx(TxRef.set(stopRef, true));
        };

        yield* registerSignalStop(signal, stopRef);

        const runJob = ({ index, job, providers }: (typeof planned)[number]) =>
          Effect.scoped(
            Effect.gen(function* runPooledJob() {
              if (hasError || signal.aborted) {
                return;
              }

              const jobProviderSems = providers.flatMap((provider) => {
                const sem = providerSemaphores.get(provider);

                return sem === undefined ? [] : [sem];
              });

              // Reserve the complete sorted provider set and global worker slot
              // atomically so a blocked multi-provider job never holds a partial
              // provider permit or starves an idle worker for another provider.
              const acquired = yield* Effect.acquireRelease(
                Effect.tx(
                  Effect.gen(function* reserveJobPermits() {
                    if (yield* TxRef.get(stopRef)) {
                      return false;
                    }

                    for (const sem of jobProviderSems) {
                      yield* TxSemaphore.acquire(sem);
                    }

                    yield* TxSemaphore.acquire(workerSemaphore);

                    return true;
                  })
                ),
                (didAcquire) =>
                  didAcquire
                    ? Effect.tx(
                        Effect.gen(function* releaseJobPermits() {
                          yield* TxSemaphore.release(workerSemaphore);

                          for (const sem of jobProviderSems) {
                            yield* TxSemaphore.release(sem);
                          }
                        })
                      )
                    : Effect.void
              );

              if (!acquired || hasError || signal.aborted) {
                return;
              }

              let work: Promise<TrialResult>;

              try {
                work = execute(job, signal);
              } catch (error) {
                yield* recordFailure(error);

                return;
              }

              const outcome = yield* Effect.result(
                Effect.tryPromise({
                  try: async () => await work,
                  catch: (cause) => cause,
                })
              );

              if (Result.isFailure(outcome)) {
                yield* recordFailure(outcome.failure);

                return;
              }

              const result = outcome.success;
              results[index] =
                signal.aborted && !result.partial
                  ? { ...result, partial: true, passed: false, exit_code: 130 }
                  : result;

              try {
                onResult?.(completedResults());
              } catch (error) {
                yield* recordFailure(error);
              }
            })
          );

        yield* Effect.forEach(planned, runJob, {
          concurrency: "unbounded",
          discard: true,
        });

        if (hasError) {
          return yield* Effect.fail(firstError);
        }

        return completedResults();
      })
    )
  );
};
