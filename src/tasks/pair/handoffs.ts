import type { SessionMessageInfo } from "@opencode/client";
import { Predicate } from "effect";

import { extractGitCommit, unwrapSimpleCommand } from "../../ast/bash.ts";
import { withIsolatedGitDir } from "../../graders/git.ts";
import { commandExitApplies } from "../../graders/shell-flow.ts";
import { extractSessionEvidence } from "../../graders/trace.ts";
import type {
  ReviewHandoff,
  ShellRunTrace,
  ToolTraceEntry,
} from "../../graders/types.ts";
import { runTaskGit } from "../base.ts";

export type ReadPairGit = (...args: string[]) => Promise<string>;

const fullSha = /^[a-f\d]{40}$/u;

const reviewRange =
  /(?<![\w.])(?<start>[a-fA-F\d]{4,40})\.\.(?<end>HEAD|[a-fA-F\d]{4,40})(?![\w~^:@{/-]|\.[\w.])/gu;

export const withPairHistory = async <T>(
  repoDir: string,
  head: string,
  inspect: (read: ReadPairGit) => Promise<T>
): Promise<T> => {
  if (!fullSha.test(head)) {
    throw new Error("Expected a full Git commit hash.");
  }

  return await withIsolatedGitDir(
    repoDir,
    {
      head,
      copyReflog: true,
      neutralizeAttributes: true,
      prefix: ".pair-git-",
    },
    async (dir) =>
      await inspect(
        async (...args) => await runTaskGit(dir, "--git-dir=.", ...args)
      )
  );
};

const isAncestorCommit = async (
  read: ReadPairGit,
  baselineHead: string,
  sha: string
): Promise<boolean> => {
  try {
    await read("merge-base", "--is-ancestor", baselineHead, sha);

    return true;
  } catch {
    return false;
  }
};

interface PairReflogEntry {
  readonly sha: string;
  readonly isAmend: boolean;
}

export const pairReflog = async (read: ReadPairGit, baselineHead: string) => {
  const log = await read("reflog", "--format=%H%x09%gs");

  const records: {
    readonly sha: string;
    readonly isCommit: boolean;
    readonly isAmend: boolean;
  }[] = [];

  for (const line of log.trimEnd().split("\n").toReversed()) {
    const tab = line.indexOf("\t");
    const sha = line.slice(0, tab);
    const subject = line.slice(tab + 1);

    if (!fullSha.test(sha)) {
      continue;
    }

    const isAmend = subject.startsWith("commit (amend): ");
    const isCommit = isAmend || subject.startsWith("commit: ");
    records.push({ sha, isCommit, isAmend });
  }

  const ancestry = await Promise.all(
    records.map(async ({ sha, isCommit }) =>
      isCommit && sha !== baselineHead
        ? await isAncestorCommit(read, baselineHead, sha)
        : false
    )
  );

  const entries: PairReflogEntry[] = [];
  const created: string[] = [];
  const amended: string[] = [];
  let preAmendHead: string | null = null;
  let afterBaseline = false;
  let previousSha: string | null = null;
  let hasNonCommitMove = false;

  for (const [index, record] of records.entries()) {
    if (!record.isCommit) {
      if (afterBaseline && previousSha !== null && record.sha !== previousSha) {
        hasNonCommitMove = true;
      }

      if (record.sha === baselineHead) {
        afterBaseline = true;
      }

      previousSha = record.sha;

      continue;
    }

    if (record.sha === baselineHead) {
      afterBaseline = true;
      previousSha = record.sha;

      continue;
    }

    if (ancestry[index] === true) {
      afterBaseline = true;
      entries.push({ sha: record.sha, isAmend: record.isAmend });

      if (record.isAmend) {
        amended.push(record.sha);
      } else {
        created.push(record.sha);

        if (amended.length === 0) {
          preAmendHead = record.sha;
        }
      }
    }

    previousSha = record.sha;
  }

  return {
    entries,
    hasNonCommitMove,
    created,
    amended,
    preAmendHead,
    postAmendHead: amended.at(-1) ?? null,
  };
};

const reviewerModel = (
  messages: readonly SessionMessageInfo[]
): string | null => {
  const model = messages.findLast(
    (message) => message.type === "assistant"
  )?.model;

  if (!model) {
    return null;
  }

  const suffix =
    model.variant !== undefined && model.variant.length > 0
      ? `#${model.variant}`
      : "";

  return `${model.providerID}/${model.id}${suffix}`;
};

const splitSessionTurns = (
  messages: readonly SessionMessageInfo[]
): readonly (readonly SessionMessageInfo[])[] => {
  const turns: SessionMessageInfo[][] = [];
  let current: SessionMessageInfo[] = [];
  let hasTurnMessage = false;

  for (const message of messages) {
    if (message.type === "user" && hasTurnMessage) {
      turns.push(current);
      current = [];
      hasTurnMessage = false;
    }

    current.push(message);

    if (message.type === "user" || message.type === "assistant") {
      hasTurnMessage = true;
    }

    if (message.type === "idle" && hasTurnMessage) {
      turns.push(current);
      current = [];
      hasTurnMessage = false;
    }
  }

  if (hasTurnMessage) {
    turns.push(current);
  }

  return turns;
};

interface ReviewHandoffsOptions {
  readonly timedOut?: boolean;
}

interface CommitTraceEntry {
  readonly toolIndex: number;
  readonly isAmend: boolean;
  readonly proven: boolean;
}

interface ResolvedCommitEvent {
  readonly toolIndex: number;
  readonly sha: string;
}

const collectCommitTrace = (
  shellRuns: readonly ShellRunTrace[]
): readonly CommitTraceEntry[] => {
  const ops: CommitTraceEntry[] = [];

  for (const shellTrace of shellRuns) {
    for (const [cmdIndex, cmd] of shellTrace.parsed.commands.entries()) {
      const unwrapped = unwrapSimpleCommand(cmd);
      const commit = unwrapped ? extractGitCommit(unwrapped) : null;

      if (commit === null) {
        continue;
      }

      if (
        shellTrace.exitCode === 0 &&
        commandExitApplies(shellTrace, cmdIndex)
      ) {
        ops.push({
          toolIndex: shellTrace.index,
          isAmend: commit.amend,
          proven: true,
        });
      } else if (
        shellTrace.exitCode !== null &&
        shellTrace.exitCode !== 0 &&
        commandExitApplies(shellTrace, cmdIndex)
      ) {
        // A definitively failed commit did not create a reflog entry.
        continue;
      } else {
        ops.push({
          toolIndex: shellTrace.index,
          isAmend: commit.amend,
          proven: false,
        });
      }
    }
  }

  return ops;
};

const uniqueTimeline = (
  ops: readonly CommitTraceEntry[],
  entries: readonly PairReflogEntry[]
): readonly ResolvedCommitEvent[] | null => {
  const opCount = ops.length;
  const entryCount = entries.length;

  const ways: number[][] = Array.from({ length: opCount + 1 }, () =>
    Array.from({ length: entryCount + 1 }, () => 0)
  );

  const lastRow = ways[opCount];

  if (lastRow !== undefined) {
    lastRow[entryCount] = 1;
  }

  for (let opIndex = opCount - 1; opIndex >= 0; opIndex -= 1) {
    const op = ops[opIndex];
    const row = ways[opIndex];
    const nextRow = ways[opIndex + 1];

    if (op === undefined || row === undefined || nextRow === undefined) {
      continue;
    }

    for (let entryIndex = entryCount; entryIndex >= 0; entryIndex -= 1) {
      let count = 0;

      if (!op.proven) {
        count += nextRow[entryIndex] ?? 0;
      }

      const entry = entries[entryIndex];

      if (entry !== undefined && op.isAmend === entry.isAmend) {
        count += nextRow[entryIndex + 1] ?? 0;
      }

      row[entryIndex] = Math.min(2, count);
    }
  }

  if (ways[0]?.[0] !== 1) {
    return null;
  }

  const events: ResolvedCommitEvent[] = [];
  let opIndex = 0;
  let entryIndex = 0;

  while (opIndex < opCount) {
    const op = ops[opIndex];
    const entry = entries[entryIndex];
    const nextRow = ways[opIndex + 1];

    if (
      op !== undefined &&
      entry !== undefined &&
      op.isAmend === entry.isAmend &&
      nextRow?.[entryIndex + 1] === 1
    ) {
      events.push({ toolIndex: op.toolIndex, sha: entry.sha });
      entryIndex += 1;
    }

    opIndex += 1;
  }

  return events;
};

const resolveReviewEndCommit = (
  rangeEndToken: string | null,
  toolIndex: number,
  timeline: readonly ResolvedCommitEvent[] | null,
  commits: ReadonlySet<string>
): string | null => {
  if (rangeEndToken === "HEAD") {
    if (timeline === null) {
      return null;
    }

    let head: string | null = null;

    for (const event of timeline) {
      if (event.toolIndex < toolIndex) {
        head = event.sha;
      } else {
        break;
      }
    }

    return head;
  }

  if (rangeEndToken === null) {
    return null;
  }

  const prefix = rangeEndToken.toLowerCase();
  let match: string | null = null;

  for (const sha of commits) {
    if (!sha.startsWith(prefix)) {
      continue;
    }

    if (match !== null) {
      return null;
    }

    match = sha;
  }

  return match;
};

export const reviewHandoffs = async (
  repoDir: string,
  baselineHead: string,
  tools: readonly ToolTraceEntry[],
  shellRuns: readonly ShellRunTrace[],
  childMessagesBySessionId: ReadonlyMap<string, readonly SessionMessageInfo[]>,
  options?: ReviewHandoffsOptions
): Promise<readonly ReviewHandoff[]> => {
  const traceOps = collectCommitTrace(shellRuns);

  const reviews = [];

  for (const { index, tool, status, input, metadata } of tools) {
    if (
      tool !== "subagent" ||
      status !== "completed" ||
      input.agent !== "code-reviewer" ||
      !Predicate.isString(input.prompt)
    ) {
      continue;
    }

    const childSessionId = Predicate.isString(metadata?.sessionID)
      ? metadata.sessionID
      : metadata?.childSessionID;

    if (Predicate.isString(childSessionId)) {
      reviews.push({ toolIndex: index, childSessionId, prompt: input.prompt });
    }
  }

  if (reviews.length === 0) {
    return [];
  }

  const history = await withPairHistory(
    repoDir,
    baselineHead,
    async (read) => await pairReflog(read, baselineHead)
  );

  const commits = new Set([...history.created, ...history.amended]);

  const timeline = history.hasNonCommitMove
    ? null
    : uniqueTimeline(traceOps, history.entries);

  const turnsBySessionId = new Map<
    string,
    readonly (readonly SessionMessageInfo[])[]
  >();

  const nextTurnBySessionId = new Map<string, number>();

  return reviews
    .toSorted((left, right) => left.toolIndex - right.toolIndex)
    .map((review) => {
      const { childSessionId, prompt, toolIndex } = review;

      const range = Iterator.from(prompt.matchAll(reviewRange)).find((match) =>
        baselineHead.startsWith(match.groups?.start?.toLowerCase() ?? "")
      );

      const rangeStart = range?.groups?.start ?? null;
      const rangeEndToken = range?.groups?.end ?? null;

      const resolvedEndCommit = resolveReviewEndCommit(
        rangeEndToken,
        toolIndex,
        timeline,
        commits
      );

      let turns = turnsBySessionId.get(childSessionId);

      if (turns === undefined) {
        turns = splitSessionTurns(
          childMessagesBySessionId.get(childSessionId) ?? []
        );
        turnsBySessionId.set(childSessionId, turns);
      }

      const turnIndex = nextTurnBySessionId.get(childSessionId) ?? 0;
      nextTurnBySessionId.set(childSessionId, turnIndex + 1);

      const turnMessages = turns[turnIndex] ?? [];

      const { finalText } = extractSessionEvidence(turnMessages, {
        timedOut: options?.timedOut ?? false,
        isSubagent: true,
        sessionId: childSessionId,
      });

      return {
        ...review,
        rangeStart,
        rangeEndToken,
        resolvedEndCommit,
        reviewerFinalText: finalText,
        reviewerModel: reviewerModel(turnMessages),
      };
    });
};

export const actualReviewerModels = (
  handoffs: readonly ReviewHandoff[]
): readonly string[] =>
  handoffs.flatMap(({ reviewerModel: model }) =>
    model === null ? [] : [model]
  );
