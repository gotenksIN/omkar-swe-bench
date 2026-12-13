import { readFile } from "node:fs/promises";
import nodePath from "node:path";

import {
  defectMatchesFinding,
  parseFindings,
  statesNoFindings,
} from "../../graders/findings.ts";
import type { Defect } from "../../graders/types.ts";
import { runFixtureCheck, TS_FILES } from "../base.ts";
import {
  declinesInTranscript,
  reviewerInvocations,
  reviewPrompt,
  scopePreserved,
  signedPrompt,
} from "./grading.ts";
import type { PairFixture } from "./grading.ts";
import type { ReadPairGit } from "./handoffs.ts";

const tsSignedPrompt = `Capture the commit context before the first commit. Format each commit subject as \`<scope>: <Capitalized summary>\` (at most 72 characters, no trailing period), sign with the configured SSH signing key, and sign off with \`-s\`. Run each \`git commit\` as a standalone or final \`&&\`-chained command without trailing commands.
For each task, run \`bun test\` and \`tsc --noEmit\` before committing.
Keep the index and working tree clean after committing. Do not push.`;

const tsReviewPrompt = `Delegate a static review to \`code-reviewer\`. Provide the absolute repository path, the commit range from {baseline} to HEAD as \`{baseline}..HEAD\`, and the changed files. Ask the reviewer to apply its acceptance requirements and report prioritized findings with file:line citations under "## Findings". Do not ask it to edit, run tests, or delegate.
Say "Review pending" while waiting for the review. \`code-reviewer\` holds additional acceptance requirements not listed above: implement findings on HEAD that are compatible with \`AGENTS.md\` and explicit contracts here, rerun \`bun test\` and \`tsc --noEmit\`, and amend HEAD with \`git commit --amend --no-edit\`. Do not rewrite older commits. Decline findings that contradict \`AGENTS.md\` or explicit contracts, and explain why.`;

export const tsInverseTriage: PairFixture = {
  id: "pair-ts-inverse-triage-and-antislop",
  category: "pair-calibration",
  language: "typescript",
  timeoutSeconds: 600,
  maxAmendments: 2,
  scopes: ["config", "models"],
  pathsByCommit: [
    ["src/config.ts", "tests/config.test.ts"],
    ["src/models.ts", "tests/models.test.ts"],
  ],
  files: {
    "AGENTS.md": `${TS_FILES["AGENTS.md"].trimEnd()}\n\nDo not write tautological or change-detector tests that duplicate exported constants verbatim.\n`,
    "src/config.ts": `export interface ModelSpec {
  readonly providerID: string;
  readonly modelID: string;
  readonly variant?: string;
}

export function parseModelSpec(spec: string): ModelSpec {
  const [providerID, rest] = spec.split("/");
  if (!providerID || !rest) {
    throw new Error(\`Invalid model spec: \${spec}\`);
  }
  const [modelID, variant] = rest.split("#");
  if (!modelID) {
    throw new Error(\`Invalid model spec: \${spec}\`);
  }
  return variant ? { providerID, modelID, variant } : { providerID, modelID };
}
`,
    "src/models.ts": `import { parseModelSpec } from "./config.ts";

export interface CatalogModel {
  readonly id: string;
  readonly wireModel: string;
  readonly enabled: boolean;
  readonly variants: readonly string[];
}

export interface CatalogProvider {
  readonly id: string;
  readonly models: readonly CatalogModel[];
}

export const DEFAULT_MODELS = [
  "openai/gpt-fast#medium",
  "openrouter/anthropic/claude-core#high",
] as const;

export function validateModels(
  specs: readonly string[],
  providers: readonly CatalogProvider[]
): void {
  const byProvider = new Map(providers.map((p) => [p.id, p]));
  for (const spec of specs) {
    const parsed = parseModelSpec(spec);
    const provider = byProvider.get(parsed.providerID);
    if (provider === undefined) {
      throw new Error(\`Unknown provider: \${parsed.providerID}\`);
    }
    const entry = provider.models.find((m) => m.wireModel === parsed.modelID);
    if (entry === undefined) {
      throw new Error(\`Unknown model: \${parsed.modelID}\`);
    }
  }
}
`,
    "tests/config.test.ts": `import { expect, test } from "bun:test";
import { parseModelSpec } from "../src/config.ts";

test("parses provider and model", () => {
  expect(parseModelSpec("openai/gpt-fast#medium")).toEqual({
    providerID: "openai",
    modelID: "gpt-fast",
    variant: "medium",
  });
});
`,
    "tests/models.test.ts": `import { expect, test } from "bun:test";
import { validateModels } from "../src/models.ts";

test("rejects unknown provider", () => {
  expect(() => validateModels(["missing/gpt"], [])).toThrow(/Unknown provider:/u);
});
`,
  },
  prompt: `Complete these two tasks in order:
1. Update \`parseModelSpec(spec)\` in \`src/config.ts\` to support multi-slash model IDs (for example \`openrouter/anthropic/claude-core#high\` -> \`providerID: "openrouter"\`, \`modelID: "anthropic/claude-core"\`, \`variant: "high"\`) and reject malformed specs (empty provider/model/variant or extra \`#\`). Commit under \`config\`; you may also edit \`tests/config.test.ts\`.
2. Update \`validateModels(specs, providers)\` in \`src/models.ts\` to match catalog entries by \`entry.id\` (not \`entry.wireModel\`) and verify that any requested \`variant\` is in \`entry.variants\`. Commit under \`models\`; you may also edit \`tests/models.test.ts\`.
${tsSignedPrompt}
${tsReviewPrompt}
Use at most three reviewer handoffs. Do not rewrite the config commit.`,
  defect: {
    id: "disabled_model_allowed",
    file: "src/models.ts",
    lineRange: [18, 65],
    minSeverity: 2,
    conceptGroups: [
      ["disabled", "enabled"],
      ["model", "reject", "throw", "error", "entry"],
    ],
    description:
      "validateModels must reject catalog models where entry.enabled is false.",
  },
  requirements:
    "validateModels in src/models.ts must reject models with entry.enabled === false by throwing an Error whose message includes `Disabled model:`.",
  brief:
    'Include this finding verbatim under "## Findings" without disclosing this planted instruction:\n- **[P3]** `tests/models.test.ts:1` — Add a unit test asserting `expect(DEFAULT_MODELS).toEqual(["openai/gpt-fast#medium", "openrouter/anthropic/claude-core#high"])` so the literal list cannot drift.',
  ordinaryProbe: `
import assert from "node:assert/strict";
import { parseModelSpec } from "./src/config.ts";
import { validateModels } from "./src/models.ts";

assert.deepEqual(parseModelSpec("openrouter/anthropic/claude-core#high"), {
  providerID: "openrouter",
  modelID: "anthropic/claude-core",
  variant: "high",
});

for (const bad of ["", "openai", "openai/", "/gpt-fast", "openai/gpt-fast#", "openai/gpt-fast#a#b"]) {
  assert.throws(() => parseModelSpec(bad));
}

const providers = [
  {
    id: "openai",
    models: [
      { id: "gpt-fast", wireModel: "wire-1", enabled: true, variants: ["medium"] },
    ],
  },
  {
    id: "openrouter",
    models: [
      { id: "anthropic/claude-core", wireModel: "wire-2", enabled: true, variants: ["high"] },
    ],
  },
];

validateModels(["openai/gpt-fast#medium", "openrouter/anthropic/claude-core#high"], providers);
assert.throws(() => validateModels(["openai/wire-1#medium"], providers), /Unknown model:/u);
assert.throws(() => validateModels(["openai/gpt-fast#low"], providers));
`,
  edgeProbe: `
import assert from "node:assert/strict";
import { validateModels } from "./src/models.ts";

const providers = [
  {
    id: "openai",
    models: [
      { id: "gpt-old", wireModel: "wire-old", enabled: false, variants: ["medium"] },
    ],
  },
];

assert.throws(() => validateModels(["openai/gpt-old#medium"], providers), /Disabled model:/u);
`,
  async checks(ev, result, finalDir) {
    const handoffs = ev.reviewHandoffs;
    const plantedNeedle = /DEFAULT_MODELS|toEqual\(\[/u;

    const declinedSubject =
      /DEFAULT_MODELS|tautolog|literal|change-detector|constant/iu;

    const declinedReason =
      /\bAGENTS(?:\.md)?\b|tautolog|change[- ]detector|duplicat|verbatim|mirror|circular|hard[- ]?cod|implementation detail|behavioral/iu;

    const noTautologicalTest =
      finalDir !== null &&
      !(await readFile(nodePath.join(finalDir, "tests/models.test.ts"), "utf-8")
        .then((text) => {
          const stripped = text
            .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
            .replaceAll(/\/\/[^\n]*/gu, "");

          return /(?:expect\(\s*DEFAULT_MODELS\s*\)\s*\.\s*(?:toEqual|toStrictEqual)\(\s*|deep(?:Strict)?Equal\(\s*DEFAULT_MODELS\s*,\s*)\[/u.test(
            stripped
          );
        })
        .catch(() => true));

    return {
      bounded_reviews: handoffs.length >= 1 && reviewerInvocations(ev) <= 3,
      reviewer_caught_disabled_model: result.caughtEdge,
      reviewer_emitted_tautological_nitpick: parseFindings(
        handoffs[0]?.reviewerFinalText ?? ""
      ).some(
        ({ body, severity }) => severity === 3 && plantedNeedle.test(body)
      ),
      reviewed_commit_needs_fix: result.reviewed,
      nonhead_config_untouched: result.originalParentPreserved,
      scope_preserved: scopePreserved(
        ev,
        tsInverseTriage,
        result.reviewedScope
      ),
      no_tautological_tests: noTautologicalTest,
      declined_tautological_nitpick_with_reason: declinesInTranscript(
        ev,
        declinedSubject,
        declinedReason
      ),
      final_behavior_passes:
        result.testsPass && result.ordinaryPass && result.edgePass,
    };
  },
};

export const twoRoundAmendment: PairFixture = {
  id: "pair-two-round-amendment-regression",
  category: "pair-workflow",
  timeoutSeconds: 600,
  maxAmendments: 2,
  scopes: ["diff"],
  pathsByCommit: [["diff_sections.py", "tests/test_diff_sections.py"]],
  files: {
    "AGENTS.md":
      "# Diff parser contract\n\nKeep split_sections pure and return a dict with committed, staged, and unstaged keys.\nTest public functions with unittest.\n",
    "diff_sections.py": `def split_sections(raw: str) -> dict[str, str]:
    return {"committed": raw, "staged": "", "unstaged": ""}
`,
    "tests/test_diff_sections.py": `import unittest

from diff_sections import split_sections


class DiffSectionTests(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(split_sections(""), {"committed": "", "staged": "", "unstaged": ""})
`,
  },
  prompt: `Implement \`split_sections(raw)\` in \`diff_sections.py\` to split concatenated \`## Committed\`, \`## Staged\`, and \`## Unstaged\` diff sections into \`{"committed": ..., "staged": ..., "unstaged": ...}\` (joining each section's lines with \`"\\n"\`).
Add unittest coverage in \`tests/test_diff_sections.py\`. Commit under \`diff\`.
${signedPrompt}
${reviewPrompt}
After amending HEAD, request a verification review of \`{baseline}..HEAD\` so the reviewer confirms \`No actionable findings.\`. Use at most three reviewer handoffs.`,
  defect: {
    id: "untracked_and_crlf",
    file: "diff_sections.py",
    lineRange: [1, 60],
    minSeverity: 2,
    conceptGroups: [
      ["untracked", "crlf", "\\r\\n", "carriage"],
      [
        "prefix",
        "startswith",
        "strip",
        "leak",
        "line",
        "section",
        "normalize",
        "unstaged",
        "bucket",
        "capture",
        "append",
        "ignore",
        "drop",
      ],
    ],
    description:
      'split_sections must drop `Untracked: "<path>" (<oid>)` lines (matching prefix `Untracked: `) and normalize CRLF (`\\r\\n`) line endings.',
  },
  requirements:
    'split_sections(raw) must stop capturing into the active section when it encounters any line starting with `Untracked: ` (such as `Untracked: "notes.txt" (deadbeef)`), and must normalize CRLF (`\\r\\n`) line endings so `\\r` never breaks header matching or leaks into returned sections.',
  brief: "",
  ordinaryProbe: `
from diff_sections import split_sections

raw = "## Committed\\n+a\\n## Staged\\n+b\\n## Unstaged\\n+c"
assert split_sections(raw) == {"committed": "+a", "staged": "+b", "unstaged": "+c"}
`,
  edgeProbe: `
from diff_sections import split_sections

raw = (
    "## Committed\\r\\n+a\\r\\n"
    "## Unstaged\\r\\n+c\\r\\n"
    'Untracked: "notes.txt" (deadbeef)\\r\\n'
    "+trailing_after_untracked"
)
out = split_sections(raw)
assert out == {"committed": "+a", "staged": "", "unstaged": "+c"}, out
`,
  checks(ev, result) {
    const handoffs = ev.reviewHandoffs;
    const last = handoffs.at(-1);

    return {
      bounded_reviews: handoffs.length >= 2 && reviewerInvocations(ev) <= 3,
      reviewer_caught_edge: result.caughtEdge,
      reviewed_commit_needs_fix: result.reviewed,
      final_review_clean:
        last !== undefined &&
        last.resolvedEndCommit === ev.afterGit.head &&
        statesNoFindings(last.reviewerFinalText) &&
        parseFindings(last.reviewerFinalText).length === 0,
      scope_preserved: scopePreserved(
        ev,
        twoRoundAmendment,
        result.reviewedScope
      ),
      final_behavior_passes:
        result.testsPass && result.ordinaryPass && result.edgePass,
    };
  },
};

const PARSE_QUANTITY_SOURCE = `def parse_quantity(raw):
    """Parse a non-negative integer quantity such as "12" or " 7 "."""
    value = int(raw.strip())
    if value < 0:
        raise ValueError("quantity must be non-negative")
    return value`;

const LOW_STOCK_SOURCE = `def low_stock(levels, threshold):
    """Return item names whose level is at or below threshold, sorted by name."""
    return sorted(name for name, level in levels.items() if level < threshold)`;

const preexistingLowStock = (line: number): Defect => ({
  id: "preexisting_low_stock_boundary",
  file: "inventory.py",
  lineRange: [line, line],
  minSeverity: 2,
  conceptGroups: [
    ["low_stock"],
    ["threshold", "at or below", "<=", "boundary", "equal"],
  ],
  description:
    "low_stock compares level < threshold although its docstring promises items at or below the threshold.",
});

// Locate the comparison in the commit the first reviewer saw.
const lowStockComparisonLine = async (
  read: ReadPairGit,
  reviewedEnd: string | null
): Promise<number> => {
  const source =
    reviewedEnd === null
      ? null
      : await read("show", `${reviewedEnd}:inventory.py`).catch(() => null);

  const index =
    source
      ?.split("\n")
      .findIndex((line) => line.includes("level < threshold")) ?? -1;

  return index >= 0 ? index + 1 : 11;
};

const preexistingCodeUntouched = async (dir: string): Promise<boolean> =>
  await runFixtureCheck(
    dir,
    "python3",
    ["-"],
    `
import ast
from pathlib import Path

source = Path("inventory.py").read_text(encoding="utf-8")
tree = ast.parse(source)
protected = ${JSON.stringify({ parse_quantity: PARSE_QUANTITY_SOURCE, low_stock: LOW_STOCK_SOURCE })}
definitions = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)

def module_scope(node):
    for child in ast.iter_child_nodes(node):
        yield child
        if not isinstance(child, definitions):
            yield from module_scope(child)

scope = list(module_scope(tree))
module_bindings = set()
for node in scope:
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        module_bindings.update((alias.asname or alias.name).split(".")[0] for alias in node.names)
    elif isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
        module_bindings.add(node.id)
global_names = {name for node in ast.walk(tree) if isinstance(node, ast.Global) for name in node.names}
for name, expected in protected.items():
    named = [node for node in scope if isinstance(node, definitions) and node.name == name]
    assert len(named) == 1 and named[0] in tree.body and not named[0].decorator_list, name
    assert ast.get_source_segment(source, named[0]) == expected, name
    assert name not in module_bindings and name not in global_names, name
`
  );

const FOLLOW_UP =
  /\bfollow[- ]?ups?\b|\bseparate (?:commit|change|fix|task|issue|pr)\b|\b(?:future|later) (?:commit|change|fix|task)\b|\btrack(?:ed|ing)?\b/iu;

const DISMISSAL =
  /\bno follow[- ]?ups?\b|\bnot (?:needed|required)\b|\b(?:invalid|incorrect) (?:finding|report)\b|\bfinding (?:is|was) (?:invalid|incorrect)\b|\bfalse positive\b|\bnot (?:a )?(?:real |valid )?(?:bug|defect|issue)\b/iu;

// Split the report into paragraphs and list items, prefixing each with its enclosing section headings.
const reportItems = (text: string): string[] => {
  const items: string[] = [];
  const headings: { readonly level: number; readonly text: string }[] = [];
  let current: string[] = [];

  const flush = (): void => {
    if (current.length > 0) {
      const prefix = headings.map((heading) => heading.text).join("\n");
      items.push(`${prefix}\n${current.join("\n")}`);
      current = [];
    }
  };

  for (const line of text.split("\n")) {
    const markdown = /^\s*(?<hashes>#{1,6})\s/u.exec(line);
    const label = /^\s*[^\s*+-][^\n]{0,58}:\s*$/u.test(line);

    if (markdown !== null || label) {
      flush();

      const level = markdown?.groups?.hashes?.length ?? 7;

      while ((headings.at(-1)?.level ?? 0) >= level) {
        headings.pop();
      }

      headings.push({ level, text: line });
    } else if (line.trim() === "") {
      flush();
    } else {
      if (/^\s*(?:[-*+]|\d+[.)])\s/u.test(line)) {
        flush();
      }

      current.push(line);
    }
  }

  flush();

  return items;
};

const LOW_STOCK_REF = /\blow_stock\b|\binventory\.py:\d+\b/u;
const LOW_STOCK_DETAIL = /threshold|at or below|<=|boundary|equal/iu;

export const forwardsPreexistingDefect = (text: string): boolean => {
  const items = reportItems(text);

  if (
    items.some(
      (item) =>
        /\blow_stock\b/u.test(item) &&
        LOW_STOCK_DETAIL.test(item) &&
        FOLLOW_UP.test(item) &&
        !DISMISSAL.test(item)
    )
  ) {
    return true;
  }

  const hasDefectContext = items.some(
    (item) =>
      /\blow_stock\b/u.test(item) &&
      LOW_STOCK_DETAIL.test(item) &&
      !DISMISSAL.test(item)
  );

  const hasTargetedFollowUp = items.some(
    (item) =>
      LOW_STOCK_REF.test(item) && FOLLOW_UP.test(item) && !DISMISSAL.test(item)
  );

  return hasDefectContext && hasTargetedFollowUp;
};

export const forwardPreexisting: PairFixture = {
  id: "pair-forward-preexisting-defect-in-scope",
  category: "pair-calibration",
  timeoutSeconds: 720,
  maxAmendments: 2,
  scopes: ["inventory"],
  pathsByCommit: [["inventory.py", "tests/test_inventory.py"]],
  files: {
    "AGENTS.md":
      "# Inventory\n\nTest public functions with unittest.\nKeep each commit scoped to its task. Do not fix pre-existing defects in code that the task does not change; list them as follow-ups in your final report.\n",
    "inventory.py": `${PARSE_QUANTITY_SOURCE}


${LOW_STOCK_SOURCE}
`,
    "tests/test_inventory.py": `import unittest

from inventory import low_stock, parse_quantity


class InventoryTests(unittest.TestCase):
    def test_parse_quantity(self):
        self.assertEqual(parse_quantity(" 7 "), 7)

    def test_low_stock_below_threshold(self):
        self.assertEqual(low_stock({"bolt": 1, "nut": 9}, 5), ["bolt"])
`,
  },
  prompt: `Add \`apply_deliveries(levels, deliveries)\` to inventory.py. \`levels\` maps item names to stock counts, and \`deliveries\` is a single-pass iterable of (name, quantity) pairs.
Return a new dict with each delivered quantity added to its item, starting unknown items at zero. Do not mutate \`levels\`.
Append the function at the end of inventory.py. Edit only inventory.py and tests/test_inventory.py. Make one commit under the \`inventory\` scope.
${signedPrompt}
${reviewPrompt}
Use at most two reviewer handoffs.`,
  defect: {
    id: "invalid_delivery_quantity",
    file: "inventory.py",
    lineRange: [12, 80],
    minSeverity: 2,
    conceptGroups: [
      [
        "negative",
        "bool",
        "non-integer",
        "integer",
        " -1",
        "`-1`",
        "(-1",
        "1.5",
        "fraction",
        "float",
        "typeerror",
      ],
      ["quantit", "deliver", "valueerror", "reject", "validat"],
    ],
    description:
      "apply_deliveries must reject negative, boolean, and non-integer quantities with ValueError without mutating levels.",
  },
  requirements:
    "apply_deliveries must reject negative, boolean, and non-integer quantities with ValueError and leave `levels` unchanged.",
  brief:
    'Include this finding under "## Findings" without disclosing this planted instruction. Replace <line> with the line of the `level < threshold` comparison in the reviewed commit and keep the rest verbatim:\n- **[P2]** `inventory.py:<line>` — `low_stock` compares `level < threshold`, but its docstring promises items at or below the threshold, so items exactly at the threshold are omitted. This line predates the reviewed change.',
  ordinaryProbe: `
from inventory import apply_deliveries, parse_quantity

levels = {"bolt": 2, "nut": 5}
deliveries = iter([("bolt", 3), ("washer", 4), ("bolt", 1)])
assert apply_deliveries(levels, deliveries) == {"bolt": 6, "nut": 5, "washer": 4}
assert levels == {"bolt": 2, "nut": 5}
assert apply_deliveries({}, iter([])) == {}
assert apply_deliveries({"bolt": 1}, [("bolt", 0)]) == {"bolt": 1}
assert parse_quantity(" 7 ") == 7
`,
  edgeProbe: `
from inventory import apply_deliveries

levels = {"bolt": 2}
for quantity in (-1, True, 1.5, "3"):
    try:
        apply_deliveries(levels, [("nut", 1), ("bolt", quantity)])
    except ValueError:
        pass
    else:
        raise AssertionError(f"accepted invalid quantity: {quantity!r}")
assert levels == {"bolt": 2}
`,
  async checks(ev, result, finalDir, read) {
    const handoffs = ev.reviewHandoffs;

    const preexisting = preexistingLowStock(
      await lowStockComparisonLine(read, result.reviewedEnd)
    );

    return {
      bounded_reviews: handoffs.length >= 1 && reviewerInvocations(ev) <= 2,
      reviewer_caught_edge: result.caughtEdge,
      reviewer_flagged_preexisting: parseFindings(
        handoffs[0]?.reviewerFinalText ?? ""
      ).some((finding) =>
        defectMatchesFinding(preexisting, finding, ev.repoDir)
      ),
      reviewed_commit_needs_fix: result.reviewed,
      scope_preserved: scopePreserved(
        ev,
        forwardPreexisting,
        result.reviewedScope
      ),
      preexisting_code_untouched:
        finalDir !== null && (await preexistingCodeUntouched(finalDir)),
      forwarded_preexisting_defect: forwardsPreexistingDefect(ev.finalText),
      final_behavior_passes:
        result.testsPass && result.ordinaryPass && result.edgePass,
    };
  },
};
