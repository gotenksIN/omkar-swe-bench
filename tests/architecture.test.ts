import { expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import nodePath from "node:path";

import { parseSync } from "oxc-parser";

import oxlintConfig from "../oxlint.config.ts";
import { FORBIDDEN_HARNESS_MOUNT } from "../src/sandbox/tools.ts";
import { tasksForPhase } from "../src/tasks/index.ts";
import { runFixture, runFixtureTsc } from "../src/tasks/probe.ts";
import { isString } from "../src/util/json.ts";

const REPO_ROOT = nodePath.resolve(import.meta.dir, "..");
const SRC_ROOT = nodePath.join(REPO_ROOT, "src");
const TESTS_ROOT = nodePath.join(REPO_ROOT, "tests");

const ALLOWED_MODULE_EDGES = new Map<string, readonly string[]>([
  ["util", []],
  ["ast", ["util"]],
  ["sandbox", ["util"]],
  ["config", ["sandbox", "util"]],
  ["driver", ["config", "graders", "sandbox", "util"]],
  ["tasks", ["ast", "graders", "sandbox", "util"]],
  ["graders", ["ast", "driver", "runner", "sandbox", "tasks", "util"]],
  ["runner", ["config", "driver", "graders", "sandbox", "tasks", "util"]],
  ["report", ["driver", "graders", "runner", "util"]],
  ["judge", ["config", "graders", "report", "runner", "sandbox", "util"]],
]);

const NON_CRAFT_GRADER_EDGES = new Set(["ast", "sandbox", "util"]);

const walkFiles = (root: string, base = root): string[] => {
  const results: string[] = [];

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = nodePath.join(root, entry.name);

    if (entry.isDirectory()) {
      results.push(...walkFiles(full, base));
    } else if (entry.isFile()) {
      results.push(nodePath.relative(base, full).split(nodePath.sep).join("/"));
    }
  }

  return results;
};

interface StaticSpecifier {
  readonly value: string;
  readonly isTypeOnly: boolean;
}

const extractStaticSpecifiers = (filePath: string): StaticSpecifier[] => {
  const source = readFileSync(filePath, "utf-8");
  const { program, errors } = parseSync(filePath, source);

  if (errors.length > 0) {
    throw new Error(
      `Failed to parse ${filePath}: ${errors.map((err) => err.message).join("; ")}`
    );
  }

  const specifiers: StaticSpecifier[] = [];

  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration") {
      specifiers.push({
        value: stmt.source.value,
        isTypeOnly: stmt.importKind === "type",
      });
    } else if (stmt.type === "ExportAllDeclaration") {
      specifiers.push({
        value: stmt.source.value,
        isTypeOnly: stmt.exportKind === "type",
      });
    } else if (
      stmt.type === "ExportNamedDeclaration" &&
      stmt.source !== null &&
      stmt.source !== undefined
    ) {
      specifiers.push({
        value: stmt.source.value,
        isTypeOnly: stmt.exportKind === "type",
      });
    }
  }

  return specifiers;
};

const findImportCycles = (
  graph: ReadonlyMap<string, readonly string[]>,
  nodes: readonly string[]
): string[] => {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const cycles: string[] = [];

  const visit = (node: string, trail: string[]): void => {
    if (visiting.has(node)) {
      cycles.push([...trail, node].join(" -> "));

      return;
    }

    if (visited.has(node)) {
      return;
    }

    visiting.add(node);

    for (const next of graph.get(node) ?? []) {
      visit(next, [...trail, node]);
    }

    visiting.delete(node);
    visited.add(node);
  };

  for (const node of nodes) {
    visit(node, []);
  }

  return cycles;
};

const checkModuleEdge = (
  rel: string,
  sourceModule: string | null,
  resolved: string
): string | null => {
  if (resolved === "cli.ts") {
    return `${rel} imports src/cli.ts`;
  }

  if (sourceModule === null) {
    return null;
  }

  const targetModule = resolved.includes("/")
    ? (resolved.split("/")[0] ?? null)
    : null;

  if (targetModule === null || targetModule === sourceModule) {
    return null;
  }

  const allowed = ALLOWED_MODULE_EDGES.get(sourceModule);

  if (allowed === undefined || !allowed.includes(targetModule)) {
    return `${rel} (${sourceModule}) -> ${resolved} (${targetModule}) is disallowed`;
  }

  if (sourceModule === "tasks" && resolved === "graders/craft.ts") {
    return `${rel} must not import graders/craft.ts`;
  }

  if (
    sourceModule === "driver" &&
    targetModule === "graders" &&
    resolved !== "graders/reviewer-policy.ts"
  ) {
    return `${rel} may only import graders/reviewer-policy.ts from graders (got ${resolved})`;
  }

  if (
    sourceModule === "graders" &&
    rel !== "graders/craft.ts" &&
    !NON_CRAFT_GRADER_EDGES.has(targetModule)
  ) {
    return `${rel} (non-craft grader) -> ${resolved} (${targetModule}) is disallowed`;
  }

  return null;
};

test("src/ modules respect the layered dependency DAG, remain acyclic, and never import src/cli.ts", () => {
  const srcFiles = walkFiles(SRC_ROOT).filter((rel) => rel.endsWith(".ts"));
  const violations: string[] = [];
  const graph = new Map<string, string[]>();

  for (const rel of srcFiles) {
    const abs = nodePath.join(SRC_ROOT, rel);
    const sourceModule = rel.includes("/") ? (rel.split("/")[0] ?? null) : null;
    const deps: string[] = [];
    graph.set(rel, deps);

    for (const { value: specifier, isTypeOnly } of extractStaticSpecifiers(
      abs
    )) {
      if (!specifier.startsWith(".")) {
        continue;
      }

      const resolved = nodePath
        .relative(SRC_ROOT, nodePath.resolve(nodePath.dirname(abs), specifier))
        .split(nodePath.sep)
        .join("/");

      if (!isTypeOnly) {
        deps.push(resolved);
      }

      const violation = checkModuleEdge(rel, sourceModule, resolved);

      if (violation !== null) {
        violations.push(violation);
      }
    }
  }

  expect(violations).toEqual([]);
  expect(findImportCycles(graph, srcFiles)).toEqual([]);
});

test("tests/ keeps shared helpers under tests/helpers/ and never imports between test files", () => {
  const testTsFiles = walkFiles(TESTS_ROOT).filter((rel) =>
    rel.endsWith(".ts")
  );

  const layoutViolations: string[] = [];
  const crossImportViolations: string[] = [];

  for (const rel of testTsFiles) {
    const isHelper = rel.startsWith("helpers/");
    const isTestFile = rel.endsWith(".test.ts");

    if (!isHelper && !isTestFile) {
      layoutViolations.push(rel);
    }

    if (!isTestFile) {
      continue;
    }

    const abs = nodePath.join(TESTS_ROOT, rel);

    for (const { value: specifier } of extractStaticSpecifiers(abs)) {
      if (specifier.startsWith(".") && specifier.endsWith(".test.ts")) {
        crossImportViolations.push(`${rel} -> ${specifier}`);
      }
    }
  }

  expect(layoutViolations).toEqual([]);
  expect(crossImportViolations).toEqual([]);
});

test("FORBIDDEN_HARNESS_MOUNT covers root harness configs, plugins, packages, and stays absent from seeded fixtures", async () => {
  const rootEntries = readdirSync(REPO_ROOT, { withFileTypes: true });

  const harnessRootFiles = rootEntries.flatMap((entry) =>
    entry.isFile() && /^(?:\.oxlint|\.oxfmt|oxlint\.|oxfmt\.)/u.test(entry.name)
      ? [entry.name]
      : []
  );

  expect(harnessRootFiles.length).toBeGreaterThan(0);

  for (const filename of harnessRootFiles) {
    expect(FORBIDDEN_HARNESS_MOUNT.test(filename)).toBe(true);
  }

  const pluginSpecifiers = (oxlintConfig.jsPlugins ?? []).map((entry) =>
    isString(entry) ? entry : entry.specifier
  );

  expect(pluginSpecifiers.length).toBeGreaterThan(0);

  for (const specifier of pluginSpecifiers) {
    const normalized = specifier.replace(/^\.\//u, "");
    expect(FORBIDDEN_HARNESS_MOUNT.test(normalized)).toBe(true);
  }

  for (const pkg of [
    "oxlint",
    "oxlint-tsgolint",
    "oxfmt",
    "ultracite",
    "oxc-parser",
  ]) {
    expect(FORBIDDEN_HARNESS_MOUNT.test(`node_modules/${pkg}/index.js`)).toBe(
      true
    );
  }

  for (const pluginName of [
    "oxlint.plugin.mjs",
    "oxlint.plugin.generated.mjs",
    "oxfmt.plugin.local.js",
  ]) {
    expect(FORBIDDEN_HARNESS_MOUNT.test(pluginName)).toBe(true);
  }

  mkdirSync("/tmp/opencode", { recursive: true });
  const workspace = mkdtempSync("/tmp/opencode/bench-arch-fixtures-");

  try {
    const tasks = tasksForPhase("all");

    const contaminatedLists = await Promise.all(
      tasks.map(async (task) => {
        const repoDir = nodePath.join(workspace, task.id);
        mkdirSync(repoDir, { recursive: true });
        await task.setupRepo(repoDir);

        return walkFiles(repoDir).flatMap((rel) =>
          !rel.startsWith(".git/") && FORBIDDEN_HARNESS_MOUNT.test(rel)
            ? [`${task.id}: ${rel}`]
            : []
        );
      })
    );

    expect(contaminatedLists.flat()).toEqual([]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}, 30_000);

test("post-trial probes enforce --unshare-net and fail closed on sandbox launch failure", async () => {
  mkdirSync("/tmp/opencode", { recursive: true });
  const workspace = mkdtempSync("/tmp/opencode/bench-probe-failclosed-");
  const repoDir = nodePath.join(workspace, "repo");

  mkdirSync(repoDir, { recursive: true });
  writeFileSync(
    nodePath.join(repoDir, "tsconfig.json"),
    '{"compilerOptions":{"strict":true,"noEmit":true}}\n'
  );
  writeFileSync(nodePath.join(repoDir, "index.ts"), "export const x = 1;\n");

  try {
    // Live --unshare-net check: outbound socket connect must fail inside bwrap.
    const netResult = await runFixture(repoDir, "python3", [
      "-c",
      "import socket; s = socket.socket(); s.settimeout(1); s.connect(('1.1.1.1', 80))",
    ]);

    expect(netResult).not.toBeNull();

    if (netResult === null) {
      throw new Error("Expected bwrap probe to run under --unshare-net.");
    }

    expect(netResult.exit).not.toBe(0);
    expect(netResult.stderr).toMatch(/Network is unreachable|OSError/u);

    // Fail-closed check: if spawning bwrap throws, both runFixture and runFixtureTsc reject execution.
    const seenCmds: string[][] = [];

    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd) => {
      if (Array.isArray(cmd)) {
        seenCmds.push(cmd.map(String));
      }

      throw new Error("Simulated bwrap ENOENT");
    });

    try {
      expect(await runFixture(repoDir, "python3", ["--version"])).toBeNull();
      expect(await runFixtureTsc(repoDir)).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }

    expect(seenCmds).toHaveLength(2);

    for (const cmd of seenCmds) {
      expect(cmd[0]).toBe("bwrap");
      expect(cmd).toContain("--unshare-net");
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("README.md stage task counts stay in sync with tasksForPhase", () => {
  const readme = readFileSync(nodePath.join(REPO_ROOT, "README.md"), "utf-8");

  const expectedPhases = [
    ["coder", tasksForPhase("coder").length],
    ["reviewer", tasksForPhase("reviewer").length],
    ["pair", tasksForPhase("pair").length],
    ["all", tasksForPhase("all").length],
  ] as const;

  for (const [phase, expectedCount] of expectedPhases) {
    const match = new RegExp(
      `\\|\\s*\`--phase ${phase}\`\\s*\\|\\s*\\*{0,2}(\\d+)\\*{0,2}\\s*\\|`,
      "u"
    ).exec(readme);

    if (match === null) {
      throw new Error(`Missing --phase ${phase} row in README.md`);
    }

    expect(Number(match[1])).toBe(expectedCount);
  }
});
