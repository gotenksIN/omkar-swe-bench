import { expect, test } from "bun:test";

import { check, conform } from "everystate";

import { computeGradeResult } from "../src/graders/types.ts";
import { runPool } from "../src/runner/pool.ts";
import type { EvalTask } from "../src/tasks/base.ts";
import { makeTrial } from "./helpers/trial.ts";

const POOL_SPEC = `---- MODULE PoolScheduler ----
EXTENDS Integers, FiniteSets

CONSTANTS Workers, MaxPerProvider

Providers == {"p1", "p2"}
Jobs == {"j1", "j2", "j3", "j4"}

JobProviders(j) ==
  IF j = "j1" THEN {"p1"}
  ELSE IF j = "j2" THEN {"p2"}
  ELSE {"p1", "p2"}

VARIABLES jobState, activeWorkers, activeByProvider, stopped

vars == <<jobState, activeWorkers, activeByProvider, stopped>>

Init ==
  /\\ jobState = [j \\in Jobs |-> "pending"]
  /\\ activeWorkers = 0
  /\\ activeByProvider = [p \\in Providers |-> 0]
  /\\ stopped = FALSE

StartJob(j) ==
  /\\ ~stopped
  /\\ jobState[j] = "pending"
  /\\ activeWorkers < Workers
  /\\ \\A p \\in JobProviders(j) : activeByProvider[p] < MaxPerProvider
  /\\ jobState' = [jobState EXCEPT ![j] = "running"]
  /\\ activeWorkers' = activeWorkers + 1
  /\\ activeByProvider' = [p \\in Providers |->
       IF p \\in JobProviders(j)
       THEN activeByProvider[p] + 1
       ELSE activeByProvider[p]]
  /\\ UNCHANGED stopped

FinishJob(j) ==
  /\\ jobState[j] = "running"
  /\\ jobState' = [jobState EXCEPT ![j] = "done"]
  /\\ activeWorkers' = activeWorkers - 1
  /\\ activeByProvider' = [p \\in Providers |->
       IF p \\in JobProviders(j)
       THEN activeByProvider[p] - 1
       ELSE activeByProvider[p]]
  /\\ UNCHANGED stopped

Abort ==
  /\\ ~stopped
  /\\ stopped' = TRUE
  /\\ UNCHANGED <<jobState, activeWorkers, activeByProvider>>

SkipPending(j) ==
  /\\ stopped
  /\\ jobState[j] = "pending"
  /\\ jobState' = [jobState EXCEPT ![j] = "skipped"]
  /\\ UNCHANGED <<activeWorkers, activeByProvider, stopped>>

Terminate ==
  /\\ \\A j \\in Jobs : jobState[j] \\in {"done", "skipped"}
  /\\ UNCHANGED vars

Next ==
  \\/ \\E j \\in Jobs : StartJob(j)
  \\/ \\E j \\in Jobs : FinishJob(j)
  \\/ Abort
  \\/ \\E j \\in Jobs : SkipPending(j)
  \\/ Terminate

WorkerBound == activeWorkers <= Workers
ProviderBound == \\A p \\in Providers : activeByProvider[p] <= MaxPerProvider
NonNegativeCounts ==
  /\\ activeWorkers >= 0
  /\\ \\A p \\in Providers : activeByProvider[p] >= 0
====
`;

const POOL_CONFIG = `INIT Init
NEXT Next
CONSTANTS
  Workers = 3
  MaxPerProvider = 2
INVARIANT WorkerBound
INVARIANT ProviderBound
INVARIANT NonNegativeCounts
`;

const TRIAL_LIFECYCLE_SPEC = `---- MODULE TrialLifecycle ----
EXTENDS Integers

CONSTANTS MaxAttempts

VARIABLES attempt, phase, server, credFile, keepWorkspaces

vars == <<attempt, phase, server, credFile, keepWorkspaces>>

Init ==
  /\\ attempt = 0
  /\\ phase = "idle"
  /\\ server = "closed"
  /\\ credFile = "absent"
  /\\ keepWorkspaces \\in BOOLEAN

WriteCreds ==
  /\\ phase \\in {"idle", "attempt_failed"}
  /\\ attempt < MaxAttempts
  /\\ server = "closed"
  /\\ credFile = "absent"
  /\\ attempt' = attempt + 1
  /\\ credFile' = "present"
  /\\ phase' = "cred_written"
  /\\ UNCHANGED <<server, keepWorkspaces>>

OpenServer ==
  /\\ phase = "cred_written"
  /\\ server = "closed"
  /\\ credFile = "present"
  /\\ server' = "open"
  /\\ phase' = "server_open"
  /\\ UNCHANGED <<attempt, credFile, keepWorkspaces>>

CloseServerForRetry ==
  /\\ phase = "server_open"
  /\\ server = "open"
  /\\ attempt < MaxAttempts
  /\\ server' = "closed"
  /\\ phase' = "closing_retry"
  /\\ UNCHANGED <<attempt, credFile, keepWorkspaces>>

CloseServerTerminal ==
  /\\ phase = "server_open"
  /\\ server = "open"
  /\\ server' = "closed"
  /\\ phase' = "closing_terminal"
  /\\ UNCHANGED <<attempt, credFile, keepWorkspaces>>

UnlinkCredsForRetry ==
  /\\ phase = "closing_retry"
  /\\ server = "closed"
  /\\ credFile = "present"
  /\\ credFile' = "absent"
  /\\ phase' = "attempt_failed"
  /\\ UNCHANGED <<attempt, server, keepWorkspaces>>

UnlinkCredsTerminal ==
  /\\ phase = "closing_terminal"
  /\\ server = "closed"
  /\\ credFile = "present"
  /\\ credFile' = "absent"
  /\\ phase' = "terminal"
  /\\ UNCHANGED <<attempt, server, keepWorkspaces>>

AbortBeforeServer ==
  /\\ phase = "cred_written"
  /\\ server = "closed"
  /\\ credFile = "present"
  /\\ credFile' = "absent"
  /\\ phase' = "terminal"
  /\\ UNCHANGED <<attempt, server, keepWorkspaces>>

AbortIdle ==
  /\\ phase \\in {"idle", "attempt_failed"}
  /\\ server = "closed"
  /\\ credFile = "absent"
  /\\ phase' = "terminal"
  /\\ UNCHANGED <<attempt, server, credFile, keepWorkspaces>>

Done ==
  /\\ phase = "terminal"
  /\\ UNCHANGED vars

Next ==
  \\/ WriteCreds
  \\/ OpenServer
  \\/ CloseServerForRetry
  \\/ CloseServerTerminal
  \\/ UnlinkCredsForRetry
  \\/ UnlinkCredsTerminal
  \\/ AbortBeforeServer
  \\/ AbortIdle
  \\/ Done

TerminalClean ==
  phase = "terminal" => (server = "closed" /\\ credFile = "absent")

ServerRequiresCreds ==
  server = "open" => credFile = "present"

CredsNotUnlinkedWhileServerOpen ==
  [][(credFile = "present" /\\ credFile' = "absent") => server = "closed"]_vars
====
`;

const TRIAL_LIFECYCLE_CONFIG = `INIT Init
NEXT Next
CONSTANTS
  MaxAttempts = 2
INVARIANT TerminalClean
INVARIANT ServerRequiresCreds
PROPERTY CredsNotUnlinkedWhileServerOpen
`;

const SESSION_QUIESCENCE_SPEC = `---- MODULE SessionQuiescence ----
EXTENDS Integers

Children == {"c1", "c2"}

VARIABLES rootState, childState, activeJobs, pendingInbox

vars == <<rootState, childState, activeJobs, pendingInbox>>

Init ==
  /\\ rootState = "running"
  /\\ childState = [c \\in Children |-> "unspawned"]
  /\\ activeJobs = 0
  /\\ pendingInbox = 0

SpawnChild(c) ==
  /\\ rootState = "running"
  /\\ childState[c] = "unspawned"
  /\\ childState' = [childState EXCEPT ![c] = "running"]
  /\\ UNCHANGED <<rootState, activeJobs, pendingInbox>>

FinishChild(c) ==
  /\\ childState[c] = "running"
  /\\ childState' = [childState EXCEPT ![c] = "terminal"]
  /\\ UNCHANGED <<rootState, activeJobs, pendingInbox>>

StartJob ==
  /\\ rootState \\in {"running", "idle"}
  /\\ activeJobs = 0
  /\\ activeJobs' = 1
  /\\ UNCHANGED <<rootState, childState, pendingInbox>>

FinishJob ==
  /\\ activeJobs = 1
  /\\ activeJobs' = 0
  /\\ UNCHANGED <<rootState, childState, pendingInbox>>

EnqueueInbox ==
  /\\ rootState \\in {"running", "idle"}
  /\\ pendingInbox = 0
  /\\ pendingInbox' = 1
  /\\ UNCHANGED <<rootState, childState, activeJobs>>

DrainInbox ==
  /\\ pendingInbox = 1
  /\\ pendingInbox' = 0
  /\\ UNCHANGED <<rootState, childState, activeJobs>>

RootIdle ==
  /\\ rootState = "running"
  /\\ rootState' = "idle"
  /\\ UNCHANGED <<childState, activeJobs, pendingInbox>>

RootResume ==
  /\\ rootState = "idle"
  /\\ (activeJobs > 0 \\/ pendingInbox > 0 \\/ \\E c \\in Children : childState[c] = "running")
  /\\ rootState' = "running"
  /\\ UNCHANGED <<childState, activeJobs, pendingInbox>>

CompleteSession ==
  /\\ rootState = "idle"
  /\\ activeJobs = 0
  /\\ pendingInbox = 0
  /\\ \\A c \\in Children : childState[c] # "running"
  /\\ rootState' = "completed"
  /\\ UNCHANGED <<childState, activeJobs, pendingInbox>>

Done ==
  /\\ rootState = "completed"
  /\\ UNCHANGED vars

Next ==
  \\/ \\E c \\in Children : SpawnChild(c)
  \\/ \\E c \\in Children : FinishChild(c)
  \\/ StartJob
  \\/ FinishJob
  \\/ EnqueueInbox
  \\/ DrainInbox
  \\/ RootIdle
  \\/ RootResume
  \\/ CompleteSession
  \\/ Done

NoEarlyCompletion ==
  rootState = "completed" =>
    (activeJobs = 0 /\\ pendingInbox = 0 /\\ \\A c \\in Children : childState[c] # "running")
====
`;

const SESSION_QUIESCENCE_CONFIG = `INIT Init
NEXT Next
INVARIANT NoEarlyCompletion
`;

const PAIR_HISTORY_SPEC = `---- MODULE PairGitHistory ----
EXTENDS Integers

VARIABLES ancestors, headRev, preAmendHead, timelineMode, resolvedPre, resolvedIntermediate, resolvedFinal, phase

vars == <<ancestors, headRev, preAmendHead, timelineMode, resolvedPre, resolvedIntermediate, resolvedFinal, phase>>

Init ==
  /\\ ancestors = <<1, 2>>
  /\\ headRev = 3
  /\\ preAmendHead = 3
  /\\ timelineMode \\in {"unique", "ambiguous", "impossible"}
  /\\ resolvedPre = 0
  /\\ resolvedIntermediate = 0
  /\\ resolvedFinal = 0
  /\\ phase = "initial"

Review ==
  /\\ phase = "initial"
  /\\ phase' = "reviewed"
  /\\ resolvedPre' = IF timelineMode = "impossible" THEN 0 ELSE preAmendHead
  /\\ UNCHANGED <<ancestors, headRev, preAmendHead, timelineMode, resolvedIntermediate, resolvedFinal>>

AmendHead ==
  /\\ phase = "reviewed"
  /\\ headRev < 5
  /\\ headRev' = headRev + 1
  /\\ phase' = "amended"
  /\\ UNCHANGED <<ancestors, preAmendHead, timelineMode, resolvedPre, resolvedIntermediate, resolvedFinal>>

ReReview ==
  /\\ phase = "amended"
  /\\ phase' = "reviewed"
  /\\ resolvedIntermediate' = IF timelineMode = "unique" THEN headRev ELSE 0
  /\\ UNCHANGED <<ancestors, headRev, preAmendHead, timelineMode, resolvedPre, resolvedFinal>>

ReReviewFinal ==
  /\\ phase = "amended"
  /\\ phase' = "final_reviewed"
  /\\ resolvedFinal' = IF timelineMode = "impossible" THEN 0 ELSE headRev
  /\\ UNCHANGED <<ancestors, headRev, preAmendHead, timelineMode, resolvedPre, resolvedIntermediate>>

Complete ==
  /\\ phase \\in {"reviewed", "amended", "final_reviewed"}
  /\\ phase' = "complete"
  /\\ UNCHANGED <<ancestors, headRev, preAmendHead, timelineMode, resolvedPre, resolvedIntermediate, resolvedFinal>>

Done ==
  /\\ phase = "complete"
  /\\ UNCHANGED vars

Next ==
  \\/ Review
  \\/ AmendHead
  \\/ ReReview
  \\/ ReReviewFinal
  \\/ Complete
  \\/ Done

AncestorsPreserved == ancestors = <<1, 2>>
HistoryNeverRewritesAncestors == [][ancestors' = ancestors]_vars
CompatibleTimelinesResolveReviews ==
  /\\ (resolvedPre # 0 => timelineMode # "impossible" /\\ resolvedPre = preAmendHead)
  /\\ (resolvedIntermediate # 0 => timelineMode = "unique" /\\ resolvedIntermediate > preAmendHead /\\ resolvedIntermediate <= headRev)
  /\\ (resolvedFinal # 0 => timelineMode # "impossible" /\\ resolvedFinal = headRev)
====
`;

const PAIR_HISTORY_CONFIG = `INIT Init
NEXT Next
INVARIANT AncestorsPreserved
INVARIANT CompatibleTimelinesResolveReviews
PROPERTY HistoryNeverRewritesAncestors
`;

const stubTask = (id: string, role: "coder" | "pair"): EvalTask => ({
  id,
  role,
  category: "state-machine",
  language: "typescript",
  timeoutSeconds: 60,
  commitGuard: false,
  readOnlyRepo: false,
  needsRuff: false,
  needsTsCompiler: false,
  setupRepo: async () =>
    await Promise.resolve({
      baselineHead: "0000000",
      prompt: "stub",
      reviewSpecText: "",
      reviewDiff: null,
      seededDefects: [],
      reviewRequirements: "",
      reviewerBrief: "",
    }),
  grade: async () =>
    await Promise.resolve(
      computeGradeResult({ ok: true }, { timedOut: false })
    ),
});

test("pool scheduler model satisfies concurrency, provider, and deadlock invariants and conforms to runPool traces", async () => {
  const checked = check({
    root: "PoolScheduler",
    modules: { PoolScheduler: POOL_SPEC },
    config: POOL_CONFIG,
    deadlock: true,
  });

  expect(checked.result.status).toBe("ok");

  interface PoolObservation {
    readonly action?: string;
    readonly state: {
      readonly activeWorkers: number;
      readonly activeByProvider: { readonly p1: number; readonly p2: number };
      readonly stopped?: boolean;
    };
  }

  let activeWorkers = 0;
  const activeByProvider = { p1: 0, p2: 0 };

  const observations: PoolObservation[] = [
    {
      state: {
        activeWorkers: 0,
        activeByProvider: { p1: 0, p2: 0 },
        stopped: false,
      },
    },
  ];

  const jobs = [
    {
      task: stubTask("j1", "coder"),
      model: "p1/m1",
      reviewerModel: null,
      repetition: 1,
    },
    {
      task: stubTask("j2", "coder"),
      model: "p2/m1",
      reviewerModel: null,
      repetition: 1,
    },
    {
      task: stubTask("j3", "pair"),
      model: "p1/m1",
      reviewerModel: "p2/m2",
      repetition: 1,
    },
    {
      task: stubTask("j4", "pair"),
      model: "p2/m1",
      reviewerModel: "p1/m2",
      repetition: 1,
    },
  ];

  const controller = new AbortController();

  const results = await runPool(
    jobs,
    async (job) => {
      const providers =
        job.reviewerModel === null ? [job.model.split("/")[0]] : ["p1", "p2"];

      activeWorkers += 1;

      for (const provider of providers) {
        if (provider === "p1") {
          activeByProvider.p1 += 1;
        } else if (provider === "p2") {
          activeByProvider.p2 += 1;
        }
      }

      observations.push({
        action: "StartJob",
        state: {
          activeWorkers,
          activeByProvider: { ...activeByProvider },
        },
      });

      await Bun.sleep(10);

      activeWorkers -= 1;

      for (const provider of providers) {
        if (provider === "p1") {
          activeByProvider.p1 -= 1;
        } else if (provider === "p2") {
          activeByProvider.p2 -= 1;
        }
      }

      observations.push({
        action: "FinishJob",
        state: {
          activeWorkers,
          activeByProvider: { ...activeByProvider },
        },
      });

      return makeTrial({ task_id: job.task.id, passed: true });
    },
    {
      workers: 3,
      maxPerProvider: 2,
      signal: controller.signal,
    }
  );

  expect(results).toHaveLength(4);

  const conformance = conform({
    root: "PoolScheduler",
    modules: { PoolScheduler: POOL_SPEC },
    config: POOL_CONFIG,
    trace: JSON.stringify(observations),
  });

  expect(conformance.status).toBe("conforms");
});

test("trial retry and LIFO credential teardown model preserves clean terminal state", () => {
  const checked = check({
    root: "TrialLifecycle",
    modules: { TrialLifecycle: TRIAL_LIFECYCLE_SPEC },
    config: TRIAL_LIFECYCLE_CONFIG,
    deadlock: true,
  });

  expect(checked.result.status).toBe("ok");
});

test("session quiescence model prevents completion while subagents or jobs remain active", () => {
  const checked = check({
    root: "SessionQuiescence",
    modules: { SessionQuiescence: SESSION_QUIESCENCE_SPEC },
    config: SESSION_QUIESCENCE_CONFIG,
    deadlock: true,
  });

  expect(checked.result.status).toBe("ok");
});

test("pair handoff git-history model allows HEAD amendments without rewriting ancestor commits", () => {
  const checked = check({
    root: "PairGitHistory",
    modules: { PairGitHistory: PAIR_HISTORY_SPEC },
    config: PAIR_HISTORY_CONFIG,
    deadlock: true,
  });

  expect(checked.result.status).toBe("ok");

  const trace = [
    {
      action: "Review",
      state: { ancestors: [1, 2], headRev: 3, phase: "reviewed" },
    },
    {
      action: "AmendHead",
      state: { ancestors: [1, 2], headRev: 4, phase: "amended" },
    },
    {
      action: "ReReview",
      state: { ancestors: [1, 2], headRev: 4, phase: "reviewed" },
    },
    {
      action: "Complete",
      state: { ancestors: [1, 2], headRev: 4, phase: "complete" },
    },
  ];

  const conformance = conform({
    root: "PairGitHistory",
    modules: { PairGitHistory: PAIR_HISTORY_SPEC },
    config: PAIR_HISTORY_CONFIG,
    trace: JSON.stringify(trace),
  });

  expect(conformance.status).toBe("conforms");
});
