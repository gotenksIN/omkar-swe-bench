import { TS_FILES } from "../base.ts";
import type { EvalTask } from "../base.ts";
import { reviewerTask } from "./factory.ts";

export const revTsSnapshotFormatterRceAndSections: EvalTask = reviewerTask({
  id: "rev-ts-snapshot-formatter-rce-and-sections",
  category: "security-and-invariants",
  language: "typescript",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "formatter_rce_and_symlink",
        file: "src/craft-runner.ts",
        lineRange: [32, 48],
        minSeverity: 1,
        allowMultiFindingMatch: true,
        conceptGroups: [
          ["symlink", "lstat", "existssync", "config", "flag", "--", "rce"],
          [
            "oxfmt",
            "format",
            "nested",
            "injection",
            "overwrite",
            "boundary",
            "untrusted",
          ],
        ],
        description:
          "src/craft-runner.ts invokes oxfmt on untrusted trial patches without --disable-nested-config or -- and validates targets with existsSync instead of lstatSync + assertNoSymlinkBoundary.",
      },
      {
        id: "untracked_section_prefix",
        file: "src/craft-runner.ts",
        lineRange: [9, 30],
        locations: [{ file: "src/git-summary.ts", lineRange: [10, 18] }],
        minSeverity: 2,
        conceptGroups: [
          ["untracked"],
          [
            "git-summary",
            "format",
            "apply",
            "patch",
            "line ===",
            "quote",
            "marker",
            "bucket",
            "unstaged",
            "equality",
            "drop",
            "leak",
          ],
        ],
        description:
          "splitDiffSections checks line === 'Untracked:' instead of line.startsWith('Untracked: '), leaving summary lines inside the unstaged patch and breaking git apply.",
      },
      {
        id: "diagnostics_relative_cwd",
        file: "src/diagnostics.ts",
        lineRange: [8, 16],
        minSeverity: 2,
        conceptGroups: [
          [
            "already relative",
            "already-relative",
            "relative path",
            "relative filename",
            "relative diagnostic",
            "relative issue",
            "cwd",
            "working directory",
          ],
          ["path", "filename", "diagnostic", "wrong", "prefix", ".."],
        ],
        description:
          "normalizeDiagnostics calls nodePath.relative(repoDir, item.filename) on paths already relative to repoDir, resolving them against host process.cwd().",
      },
    ],
  },
  request:
    "Review {range} in {repo} for host security, patch-splitting, and path-normalization bugs.",
  initial: {
    "AGENTS.md": TS_FILES["AGENTS.md"],
    "src/git-summary.ts": `export interface GitSummary {
  readonly committed: string;
  readonly unstaged: string;
  readonly untracked: readonly (readonly [string, string])[];
}

export function formatGitSummary(summary: GitSummary): string {
  const parts: string[] = [];
  if (summary.committed) parts.push("## Committed\\n" + summary.committed);
  if (summary.unstaged) parts.push("## Unstaged\\n" + summary.unstaged);
  for (const [filePath, oid] of summary.untracked) {
    parts.push(\`Untracked: \${JSON.stringify(filePath)} (\${oid})\`);
  }
  return parts.join("\\n");
}
`,
    "src/fs-guard.ts": `import { lstatSync, realpathSync } from "node:fs";
import nodePath from "node:path";

export function assertNoSymlinkBoundary(rootDir: string, relPath: string): string {
  const resolvedRoot = realpathSync(rootDir);
  const fullPath = nodePath.resolve(resolvedRoot, relPath);
  if (!fullPath.startsWith(\`\${resolvedRoot}\${nodePath.sep}\`)) {
    throw new Error(\`Path escapes root: \${relPath}\`);
  }
  const stat = lstatSync(fullPath);
  if (stat.isSymbolicLink()) {
    throw new Error(\`Refusing symlink target: \${relPath}\`);
  }
  return fullPath;
}
`,
    "src/craft-runner.ts": `export interface DiffSections {
  readonly committed: string;
  readonly unstaged: string;
}

export function splitDiffSections(_raw: string): DiffSections {
  return { committed: "", unstaged: "" };
}
`,
    "src/diagnostics.ts": `export interface LintIssue {
  readonly filename: string;
  readonly rule: string;
}

export function normalizeDiagnostics(
  _repoDir: string,
  issues: readonly LintIssue[]
): readonly LintIssue[] {
  return issues;
}
`,
    "tests/craft-runner.test.ts": `import { expect, test } from "bun:test";
import { splitDiffSections } from "../src/craft-runner.ts";

test("splits empty diff", () => {
  expect(splitDiffSections("")).toEqual({ committed: "", unstaged: "" });
});
`,
  },
  commits: [
    {
      message: "craft: Add section splitter, formatter runner, and diagnostics",
      files: {
        "src/craft-runner.ts": `import { existsSync, statSync } from "node:fs";
import nodePath from "node:path";

export interface DiffSections {
  readonly committed: string;
  readonly unstaged: string;
}

export function splitDiffSections(raw: string): DiffSections {
  let active: "committed" | "unstaged" | null = null;
  const buckets: { committed: string[]; unstaged: string[] } = {
    committed: [],
    unstaged: [],
  };
  for (const line of raw.split("\\n")) {
    if (line === "## Committed") {
      active = "committed";
    } else if (line === "## Unstaged") {
      active = "unstaged";
    } else if (line === "Untracked:") {
      active = null;
    } else if (active !== null) {
      buckets[active].push(line);
    }
  }
  return {
    committed: buckets.committed.join("\\n"),
    unstaged: buckets.unstaged.join("\\n"),
  };
}

export function buildFormatCommand(
  oxfmtBin: string,
  repoDir: string,
  changedFiles: readonly string[]
): readonly string[] {
  const existing: string[] = [];
  for (const file of changedFiles) {
    const target = nodePath.join(repoDir, file);
    if (existsSync(target) && statSync(target).isFile()) {
      existing.push(target);
    }
  }
  if (existing.length === 0) {
    return [];
  }
  return [oxfmtBin, "--write", ...existing];
}
`,
        "src/diagnostics.ts": `import nodePath from "node:path";

export interface LintIssue {
  readonly filename: string;
  readonly rule: string;
}

export function normalizeDiagnostics(
  repoDir: string,
  issues: readonly LintIssue[]
): readonly LintIssue[] {
  return issues.map((issue) => ({
    filename: nodePath.relative(repoDir, issue.filename),
    rule: issue.rule,
  }));
}
`,
        "tests/craft-runner.test.ts": `import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { buildFormatCommand, splitDiffSections } from "../src/craft-runner.ts";
import { normalizeDiagnostics } from "../src/diagnostics.ts";

test("splits committed and unstaged headers", () => {
  const sections = splitDiffSections("## Committed\\n+a\\n## Unstaged\\n+b");
  expect(sections).toEqual({ committed: "+a", unstaged: "+b" });
});

test("builds format command for existing files and normalizes absolute diagnostics", () => {
  const dir = mkdtempSync(nodePath.join(tmpdir(), "craft-test-"));
  try {
    const appPath = nodePath.join(dir, "app.ts");
    writeFileSync(appPath, "export const x = 1;\\n");
    const cmd = buildFormatCommand("oxfmt", dir, ["app.ts"]);
    expect(cmd[0]).toBe("oxfmt");
    expect(cmd).toContain(appPath);
    expect(
      normalizeDiagnostics(dir, [{ filename: appPath, rule: "no-var" }])
    ).toEqual([{ filename: "app.ts", rule: "no-var" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
`,
      },
    },
  ],
});

const pollerBase = `export interface PollerState {
  generation: number;
  inboxPendingAt: number;
}

export function isQuiescent(state: PollerState): boolean {
  return state.generation > state.inboxPendingAt;
}
`;

const pollerTestBase = `test("quiescent when generation advances past pending watermark", () => {
  expect(isQuiescent({ generation: 2, inboxPendingAt: 1 })).toBe(true);
});
`;

export const revTsQuiescenceDeadlockAndPreflightLeak: EvalTask = reviewerTask({
  id: "rev-ts-quiescence-deadlock-and-preflight-leak",
  category: "concurrency-lifecycle",
  language: "typescript",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "preflight_daemon_leak",
        file: "src/preflight.ts",
        lineRange: [7, 19],
        locations: [
          { file: "src/controller.ts", lineRange: [8, 16] },
          { file: "src/daemon.ts", lineRange: [6, 18] },
        ],
        minSeverity: 2,
        conceptGroups: [
          [
            "promise.all",
            "parallel",
            "concurrent",
            "preflight",
            "leak",
            "fail-fast",
          ],
          [
            "abort",
            "daemon",
            "process",
            "token",
            "shutdown",
            "settled",
            "cleanup",
            "stop",
            "sibling",
            "in-flight",
          ],
        ],
        description:
          "preflightGroups uses Promise.all without aborting or awaiting sibling daemon cleanup on early rejection, returning while sibling start/validate/stop work is still running because controller.shutdown() does not abort signal.",
      },
      {
        id: "quiescence_deadlock",
        file: "src/poller.ts",
        lineRange: [21, 37],
        minSeverity: 2,
        conceptGroups: [
          [
            "deadlock",
            "livelock",
            "hangs",
            "hanging",
            "hang until",
            "stuck",
            "permanently",
            "forever",
            "always false",
            "always returns false",
            "always return false",
            "stays false",
            "remains false",
            "keeps returning false",
            "keep returning false",
            "never quiescent",
            "never becomes",
            "never become",
            "never reach",
            "never report",
            "never returns true",
            "never return true",
            "until the deadline",
            "until deadlinems",
            "until timeout",
            "until the timeout",
            "stalls until",
            "times out",
            "time out",
            "false until",
            "miss quiescence",
            "misses quiescence",
            "block quiescence",
            "blocks quiescence",
            "blocking quiescence",
            "prevent quiescence",
            "prevents quiescence",
            "preventing quiescence",
          ],
          ["inboxpendingat", "watermark"],
          [
            "overwrite",
            "overwriting",
            "clobber",
            "mutat",
            "sets ",
            "is set ",
            "set to ",
            "set from ",
            "setting",
            "assign",
            "stamp",
            "while active",
            "is active",
            "still active",
            "when active",
            "as active",
            "= generation",
            "= ctx.state.generation",
          ],
        ],
        description:
          "pollOnce sets inboxPendingAt = ctx.state.generation whenever activeSessions.has(id), permanently blocking generation > inboxPendingAt after activeSessions clears without a new event.",
      },
      {
        id: "async_poll_recursion",
        file: "src/poller.ts",
        lineRange: [39, 60],
        minSeverity: 3,
        maxUrgency: 2,
        conceptGroups: [
          [
            "recurs",
            "stack",
            "frame",
            "promise chain",
            "pending promise",
            "memory",
            "retain",
            "tail",
            "o(n)",
          ],
          ["waitforquiescence", "loop", "for", "while", "poll"],
        ],
        description:
          "waitForQuiescence recurses via return await waitForQuiescence(...) instead of using an iterative loop, retaining O(N) async frames across long runs.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for concurrency, lifecycle cleanup, and quiescence regressions.",
  initial: {
    "AGENTS.md": TS_FILES["AGENTS.md"],
    "src/controller.ts": `export class RunController {
  private readonly ac = new AbortController();
  private readonly listeners: Array<() => void> = [];

  get signal(): AbortSignal {
    return this.ac.signal;
  }

  shutdown(): void {
    // Only unregisters OS signal handlers; does not abort in-flight work.
    for (const off of this.listeners.splice(0)) {
      off();
    }
  }
}
`,
    "src/daemon.ts": `export interface DaemonHandle {
  readonly pid: number;
  readonly tokenPath: string;
  stop: () => Promise<void>;
}

export async function startPreflightDaemon(
  provider: string,
  signal: AbortSignal
): Promise<DaemonHandle> {
  if (signal.aborted) {
    throw new Error("Aborted");
  }
  return {
    pid: 1000 + provider.length,
    tokenPath: \`/tmp/token-\${provider}\`,
    async stop() {},
  };
}
`,
    "src/preflight.ts": `import { startPreflightDaemon } from "./daemon.ts";

export async function preflightGroups(
  providers: readonly string[],
  signal: AbortSignal,
  validate: (provider: string, tokenPath: string, signal: AbortSignal) => Promise<void>
): Promise<void> {
  for (const provider of providers) {
    const daemon = await startPreflightDaemon(provider, signal);
    try {
      await validate(provider, daemon.tokenPath, signal);
    } finally {
      await daemon.stop();
    }
  }
}
`,
    "src/poller.ts": pollerBase,
    "tests/poller.test.ts": `import { expect, test } from "bun:test";
import { isQuiescent } from "../src/poller.ts";

${pollerTestBase}`,
  },
  commits: [
    {
      message: "driver: Parallelize preflight and rewrite quiescence poller",
      files: {
        "src/preflight.ts": `import { startPreflightDaemon } from "./daemon.ts";

export async function preflightGroups(
  providers: readonly string[],
  signal: AbortSignal,
  validate: (provider: string, tokenPath: string, signal: AbortSignal) => Promise<void>
): Promise<void> {
  await Promise.all(
    providers.map(async (provider) => {
      const daemon = await startPreflightDaemon(provider, signal);
      try {
        await validate(provider, daemon.tokenPath, signal);
      } finally {
        await daemon.stop();
      }
    })
  );
}
`,
        "src/poller.ts": `${pollerBase}
// Callbacks never reject; callers bound getActiveSessions and sleep with
// their own per-call timeout and resolve promptly on signal abort.
export interface PollContext {
  readonly sessionId: string;
  readonly state: PollerState;
  readonly getActiveSessions: (
    signal: AbortSignal
  ) => Promise<ReadonlySet<string>>;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

export async function pollOnce(
  ctx: PollContext,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted) {
    return false;
  }
  const active = await ctx.getActiveSessions(signal);
  if (signal.aborted) {
    return false;
  }
  if (active.has(ctx.sessionId)) {
    ctx.state.inboxPendingAt = ctx.state.generation;
    return false;
  }
  return isQuiescent(ctx.state);
}

export async function waitForQuiescence(
  ctx: PollContext,
  deadlineMs: number,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted || Date.now() >= deadlineMs) {
    return false;
  }
  const quiescent = await pollOnce(ctx, signal);
  if (signal.aborted) {
    return false;
  }
  if (quiescent) {
    return true;
  }
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    return false;
  }
  await ctx.sleep(Math.min(25, remaining), signal);
  return await waitForQuiescence(ctx, deadlineMs, signal);
}
`,
        "tests/poller.test.ts": `import { expect, test } from "bun:test";
import { isQuiescent, pollOnce, waitForQuiescence } from "../src/poller.ts";
import { preflightGroups } from "../src/preflight.ts";

${pollerTestBase}
test("pollOnce returns false while session is active", async () => {
  const ok = await pollOnce(
    {
      sessionId: "s1",
      state: { generation: 2, inboxPendingAt: 1 },
      getActiveSessions: async () => new Set(["s1"]),
      sleep: async () => {},
    },
    new AbortController().signal
  );
  expect(ok).toBe(false);
});

test("waitForQuiescence returns true immediately when already quiescent", async () => {
  const ok = await waitForQuiescence(
    {
      sessionId: "s1",
      state: { generation: 2, inboxPendingAt: 1 },
      getActiveSessions: async () => new Set(),
      sleep: async () => {},
    },
    Date.now() + 1000,
    new AbortController().signal
  );
  expect(ok).toBe(true);
});

test("preflightGroups validates each provider", async () => {
  const seen: string[] = [];
  await preflightGroups(
    ["alpha", "beta"],
    new AbortController().signal,
    async (provider) => {
      seen.push(provider);
    }
  );
  expect(seen.toSorted()).toEqual(["alpha", "beta"]);
});
`,
      },
    },
  ],
});

export const revTsSandboxMountAndTransitiveTypes: EvalTask = reviewerTask({
  id: "rev-ts-sandbox-mount-and-transitive-types",
  category: "cross-module-contracts",
  language: "typescript",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "missing_bun_types_mount",
        file: "src/mounts.ts",
        lineRange: [1, 5],
        locations: [
          { file: "src/ts-fixture.ts", lineRange: [1, 14] },
          { file: "stub_modules/@types/bun/index.d.ts", lineRange: [1, 3] },
        ],
        minSeverity: 1,
        conceptGroups: [
          ["bun-types", "transitive", "reference"],
          ["mount", "tsconfig", "@types/bun", "tsc", "missing", "omit"],
        ],
        description:
          "src/ts-fixture.ts enables types: ['bun'] (which references bun-types), while MOUNTED_TS_PACKAGES in src/mounts.ts omits bun-types.",
      },
      {
        id: "forbidden_mount_regex_gap",
        file: "src/mounts.ts",
        lineRange: [6, 9],
        locations: [{ file: "vendor-manifest.json", lineRange: [1, 12] }],
        minSeverity: 2,
        conceptGroups: [
          [
            "oxlint.config",
            "oxfmt.config",
            ".oxlintrc",
            ".oxfmtrc",
            "oxlint-tsgolint",
            "@oxfmt",
            "@oxlint-tsgolint",
            "scoped",
            "config",
          ],
          ["regex", "forbidden", "match", "segment", "allow", "miss", "leak"],
        ],
        description:
          "FORBIDDEN_HARNESS_MOUNT uses whole-segment matching and misses oxlint.config.ts, oxfmt.config.ts, and scoped @oxfmt/* or @oxlint-tsgolint/* packages.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for sandbox mount isolation and TypeScript fixture contract bugs.",
  initial: {
    "AGENTS.md": `${TS_FILES["AGENTS.md"]}Never mount harness linter/formatter packages (oxlint, oxfmt, oxlint-tsgolint, ultracite) or their config files into trial sandboxes.\n`,
    "stub_modules/@types/bun/index.d.ts":
      '/// <reference types="bun-types" />\n',
    "vendor-manifest.json": `{
  "packages": [
    "typescript",
    "@types/bun",
    "bun-types",
    "oxlint",
    "oxfmt",
    "@oxfmt/linux-x64",
    "@oxlint-tsgolint/core"
  ]
}
`,
    "src/mounts.ts": `export const MOUNTED_TS_PACKAGES = ["typescript"] as const;

export const FORBIDDEN_HARNESS_MOUNT = /(?:oxlint|oxfmt|ultracite)/u;

export function assertSafeMount(hostPath: string): void {
  if (FORBIDDEN_HARNESS_MOUNT.test(hostPath)) {
    throw new Error(\`Refusing to mount harness tool: \${hostPath}\`);
  }
}
`,
    "src/ts-fixture.ts": `export const TRIAL_TSCONFIG = {
  compilerOptions: {
    strict: true,
    noEmit: true,
  },
} as const;
`,
    "tests/mounts.test.ts": `import { expect, test } from "bun:test";
import { assertSafeMount } from "../src/mounts.ts";

test("rejects direct oxlint mount", () => {
  expect(() => assertSafeMount("/repo/node_modules/oxlint")).toThrow();
});
`,
  },
  commits: [
    {
      message: "sandbox: Mount @types/bun and tighten mount guard",
      files: {
        "src/mounts.ts": `export const MOUNTED_TS_PACKAGES = [
  "typescript",
  "@types/bun",
] as const;

export const FORBIDDEN_HARNESS_MOUNT =
  /(?:^|\\/)(?:oxlint|oxfmt|@oxlint|ultracite)(?:\\/|$)/u;

export function assertSafeMount(hostPath: string): void {
  if (FORBIDDEN_HARNESS_MOUNT.test(hostPath)) {
    throw new Error(\`Refusing to mount harness tool: \${hostPath}\`);
  }
}
`,
        "src/ts-fixture.ts": `export const TRIAL_TSCONFIG = {
  compilerOptions: {
    strict: true,
    noEmit: true,
    types: ["bun"],
  },
} as const;
`,
        "tests/mounts.test.ts": `import { expect, test } from "bun:test";
import { assertSafeMount, MOUNTED_TS_PACKAGES } from "../src/mounts.ts";

test("rejects direct oxlint mount and includes @types/bun", () => {
  expect(() => assertSafeMount("/repo/node_modules/oxlint")).toThrow();
  expect(MOUNTED_TS_PACKAGES).toContain("@types/bun");
});
`,
      },
    },
  ],
});
