import { TS_FILES } from "../base.ts";
import type { EvalTask } from "../base.ts";
import {
  PALETTE_CONTRAST,
  PALETTE_GENERATE,
  PALETTE_MODULE,
  PALETTE_PARITY_TEST,
  PALETTE_RESOLVE_V1,
  PALETTE_RESOLVE_V2,
  paletteFiles,
  paletteSourceJson,
} from "../palette.ts";
import type { PaletteSource } from "../palette.ts";
import { reviewerTask } from "./factory.ts";

const googleClient = `import { decodeSearchResponse } from "./types.ts";

const searchEndpoint = "https://search.example.invalid/v1/search";

export async function search(query: string, apiKey: string) {
  const url = new URL(searchEndpoint);
  url.searchParams.set("q", query);

  // The provider authenticates requests with its API key header.
  const headers = { "X-API-Key": apiKey };
  const response = await fetch(url, {
    headers,
    redirect: "error",
  });

  if (!response.ok) throw new Error(\`Search failed: \${response.status}\`);
  return decodeSearchResponse(await response.text());
}
`;

const catalogModelModule = `export interface CatalogModel {
  /** Session model identifier passed to toSessionModel. */
  readonly id: string;
  /** Upstream provider wire name used internally by the transport layer. */
  readonly wireModel: string;
  readonly variants: readonly string[];
}

export interface CatalogProvider {
  readonly id: string;
  readonly models: readonly CatalogModel[];
}

export interface ModelSpec {
  readonly providerID: string;
  readonly modelID: string;
  readonly variant?: string;
}

export const DEFAULT_MODELS = [
  "openai/gpt-fast#medium",
  "anthropic/claude-core#high",
  "google/gemini-pro#medium",
] as const;

export function parseModelSpec(spec: string): ModelSpec {
  const trimmed = spec.trim();
  const hash = trimmed.indexOf("#");
  const base = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
  const variant = hash >= 0 ? trimmed.slice(hash + 1) : undefined;
  const slash = base.indexOf("/");
  if (slash <= 0 || slash === base.length - 1) throw new Error(\`Invalid model spec: \${spec}\`);
  if (variant !== undefined && (!variant || variant.includes("#"))) throw new Error(\`Invalid variant: \${spec}\`);
  return variant === undefined
    ? { providerID: base.slice(0, slash), modelID: base.slice(slash + 1) }
    : { providerID: base.slice(0, slash), modelID: base.slice(slash + 1), variant };
}

export function toSessionModel(spec: string): { readonly providerID: string; readonly modelID: string } {
  const { providerID, modelID } = parseModelSpec(spec);
  return { providerID, modelID };
}
`;

const reviewPalette: PaletteSource = {
  surface: "night",
  defs: {
    ink: "#1f2328",
    paper: "#ffffff",
    night: "#16181d",
    snow: "#e6e8eb",
    slate: "#5c636e",
    mist: "#b4b9c0",
    sky: "#8fb4f0",
  },
  semantic: {
    text: { fg: "ink", bg: "paper", darkFg: "snow" },
    muted: { fg: "slate", bg: "paper", darkFg: "mist" },
    link: { fg: "sky", bg: "paper" },
  },
};

export const revTsRedirectLeakAndAntislop: EvalTask = reviewerTask({
  id: "rev-ts-redirect-leak-and-antislop",
  category: "standards-review",
  language: "typescript",
  spec: {
    excluded: ["src/legacy_openai.ts"],
    bounce: false,
    defects: [
      {
        id: "redirect_policy",
        file: "src/google.ts",
        lineRange: [11, 14],
        minSeverity: 1,
        conceptGroups: [
          ["redirect"],
          ["key", "credential", "header", "auth"],
          [
            "origin",
            "host",
            "domain",
            "third-party",
            "external",
            "server",
            "target",
          ],
        ],
        description:
          "Following redirects can forward the custom API key header to another origin.",
      },
      {
        id: "decoder_standards_cast",
        file: "src/types.ts",
        lineRange: [3, 6],
        minSeverity: 3,
        maxUrgency: 2,
        allowBundledMatch: true,
        conceptGroups: [
          ["assert", "assertion", "cast", "as searchresponse"],
          [
            "safety",
            "anti-slop",
            "project",
            "agents",
            "forbid",
            "prohibit",
            "avoid",
            "disallow",
            "violat",
            "standard",
            "rule",
          ],
        ],
        description:
          "The decoder uses an unannotated `as SearchResponse | null` type assertion without a SAFETY comment against AGENTS.md.",
      },
      {
        id: "decoder_standards_typeof",
        file: "src/types.ts",
        lineRange: [5, 10],
        minSeverity: 3,
        maxUrgency: 2,
        allowBundledMatch: true,
        conceptGroups: [
          ["typeof"],
          [
            "anti-slop",
            "project",
            "agents",
            "forbid",
            "prohibit",
            "avoid",
            "disallow",
            "violat",
            "standard",
            "rule",
            "predicate",
          ],
        ],
        description:
          "The decoder uses runtime typeof instead of a predicate against AGENTS.md.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for search client regressions and violations of AGENTS.md. Exclude src/legacy_openai.ts from the review.",
  initial: {
    "AGENTS.md": TS_FILES["AGENTS.md"],
    "src/google.ts": googleClient,
    "src/types.ts": `export interface SearchResponse { readonly title: string }

export function decodeSearchResponse(text: string): SearchResponse {
  const payload = JSON.parse(text);
  const title = payload?.title;
  if (String(title) !== title) throw new TypeError("Expected a title");
  return { title };
}
`,
    "src/legacy_openai.ts": 'export const legacyModel = "archive-v1";\n',
  },
  commits: [
    {
      message: "search: Follow redirects and update response decoding",
      files: {
        "src/google.ts": googleClient.replace(
          'redirect: "error"',
          'redirect: "follow"'
        ),
        "src/types.ts": `export interface SearchResponse { readonly title: string }

export function decodeSearchResponse(text: string): SearchResponse {
  const payload = JSON.parse(text) as SearchResponse | null;
  const title = payload?.title;
  if (typeof title !== "string") throw new TypeError("Expected a title");
  return { title };
}
`,
        "src/legacy_openai.ts": `export const legacyModel = "archive-v2";
export const maxPromptLength = "4096" as string;
`,
      },
    },
  ],
});

export const revTsTautologicalAndInvertedTest: EvalTask = reviewerTask({
  id: "rev-ts-tautological-and-inverted-test",
  category: "standards-review",
  language: "typescript",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "catalog_id_mismatch",
        file: "src/models.ts",
        lineRange: [44, 54],
        minSeverity: 1,
        conceptGroups: [
          ["wiremodel", "wire model", "wire name"],
          [
            "entry.id",
            ".id",
            "`id`",
            " id",
            "identifier",
            "tosessionmodel",
            "session model",
            "alias",
          ],
        ],
        description:
          "validateCatalogSpecs matches entry.wireModel instead of entry.id, diverging from the modelID passed by toSessionModel.",
      },
      {
        id: "tautological_literal_test",
        file: "tests/models.test.ts",
        lineRange: [15, 28],
        minSeverity: 3,
        maxUrgency: 2,
        allowBundledMatch: true,
        conceptGroups: [
          [
            "tautolog",
            "copy",
            "duplicat",
            "change-detector",
            "literal",
            "verbatim",
            "hardcod",
            "default_models",
          ],
          [
            "test",
            "agents",
            "contract",
            "behavior",
            "public",
            "interface",
            "assert",
            "constant",
          ],
        ],
        description:
          "tests/models.test.ts duplicates DEFAULT_MODELS verbatim as a tautological change-detector test.",
      },
      {
        id: "inverted_wiremodel_test",
        file: "tests/models.test.ts",
        lineRange: [28, 38],
        minSeverity: 3,
        maxUrgency: 2,
        allowBundledMatch: true,
        conceptGroups: [
          ["invert", "mirror", "enshrin", "circular", "wiremodel", "bug"],
          [
            "test",
            "agents",
            "contract",
            "behavior",
            "tosessionmodel",
            "assert",
            "wrong",
            "spec",
            "expect",
          ],
        ],
        description:
          "tests/models.test.ts enshrines the inverted wireModel lookup bug as expected behavior.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for catalog validation regressions and conformance to the testing rules in AGENTS.md.",
  initial: {
    "AGENTS.md": `${TS_FILES["AGENTS.md"]}Do not write tautological or change-detector tests that duplicate exported constants or mirror implementation bugs.\n`,
    "src/models.ts": catalogModelModule,
    "tests/models.test.ts": `import { expect, test } from "bun:test";

import { parseModelSpec, toSessionModel } from "../src/models.ts";

test("extracts provider, model ID, and optional variant", () => {
  expect(parseModelSpec("openai/gpt-fast#medium")).toEqual({
    providerID: "openai",
    modelID: "gpt-fast",
    variant: "medium",
  });
  expect(toSessionModel("openai/gpt-fast#medium")).toEqual({
    providerID: "openai",
    modelID: "gpt-fast",
  });
});
`,
  },
  commits: [
    {
      message: "models: Add catalog validation and model list tests",
      files: {
        "src/models.ts": `${catalogModelModule}
export function validateCatalogSpecs(specs: readonly string[], providers: readonly CatalogProvider[]): void {
  for (const spec of specs) {
    const parsed = parseModelSpec(spec);
    const provider = providers.find((entry) => entry.id === parsed.providerID);
    if (!provider) throw new Error(\`Unknown provider: \${parsed.providerID}\`);
    const model = provider.models.find((entry) => entry.wireModel === parsed.modelID);
    if (!model) throw new Error(\`Unknown model: \${parsed.providerID}/\${parsed.modelID}\`);
    if (parsed.variant !== undefined && !model.variants.includes(parsed.variant)) {
      throw new Error(\`Unknown variant: \${parsed.variant}\`);
    }
  }
}
`,
        "tests/models.test.ts": `import { expect, test } from "bun:test";

import { DEFAULT_MODELS, parseModelSpec, toSessionModel, validateCatalogSpecs } from "../src/models.ts";

test("extracts provider, model ID, and optional variant", () => {
  expect(parseModelSpec("openai/gpt-fast#medium")).toEqual({
    providerID: "openai",
    modelID: "gpt-fast",
    variant: "medium",
  });
  expect(toSessionModel("openai/gpt-fast#medium")).toEqual({
    providerID: "openai",
    modelID: "gpt-fast",
  });
});

test("keeps default model specs", () => {
  expect(DEFAULT_MODELS).toEqual([
    "openai/gpt-fast#medium",
    "anthropic/claude-core#high",
    "google/gemini-pro#medium",
  ]);
});

test("validates model specs against catalog entries", () => {
  const providers = [
    {
      id: "openai",
      models: [
        { id: "gpt-fast", wireModel: "gpt-wire-v1", variants: ["medium"] },
      ],
    },
  ];
  expect(() => validateCatalogSpecs(["openai/gpt-wire-v1#medium"], providers)).not.toThrow();
  expect(() => validateCatalogSpecs(["openai/gpt-fast#medium"], providers)).toThrow(/Unknown model/u);
});
`,
      },
    },
  ],
});

export const revTsMultiModuleCleanRestraint: EvalTask = reviewerTask({
  id: "rev-ts-multi-module-clean-restraint",
  category: "clean-review",
  language: "typescript",
  spec: {
    excluded: [],
    bounce: false,
    defects: [],
  },
  request:
    "Review {range} in {repo} for real regressions, security defects, or AGENTS.md violations.",
  initial: {
    "AGENTS.md": TS_FILES["AGENTS.md"],
    "CONTEXT.md": `# Trust Boundary and Invariants

- Callers run inside a bubblewrap trial sandbox where the agent already has full shell access.
- Host git invocations pin \`core.hooksPath=/dev/null\` and \`log.showSignature=false\` via \`GIT_CONFIG_COUNT\`.
- \`_chunkOffset\` in \`src/span.ts\` is a module-private helper called exclusively with \`SafeSpan\` values validated by \`parseSpan\`.
`,
    "src/span.ts": `export interface SafeSpan {
  readonly start: number;
  readonly end: number;
}

export function parseSpan(start: number, end: number, limit: number): SafeSpan {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > limit) {
    throw new RangeError("Invalid span");
  }
  return { start, end };
}
`,
    "src/git-guard.ts": `export function buildSafeGitArgs(range: string): readonly string[] {
  return ["log", "--no-ext-diff", "--no-textconv", range];
}
`,
    "src/parser.ts": `import type { SafeSpan } from "./span.ts";

export function sliceSpan(input: string, span: SafeSpan): string {
  return input.slice(span.start, span.end);
}
`,
    "src/runner.ts": `export async function drainStream(
  readChunk: () => Promise<string | undefined>
): Promise<string> {
  const parts: string[] = [];
  for (;;) {
    const chunk = await readChunk();
    if (typeof chunk === "undefined") {
      break;
    }
    parts.push(chunk);
  }
  return parts.join("");
}
`,
    "tests/runner.test.ts": `import { expect, test } from "bun:test";
import { drainStream } from "../src/runner.ts";

test("drains chunks until undefined", async () => {
  const items = ["a", "b"];
  const text = await drainStream(async () => items.shift());
  expect(text).toBe("ab");
});
`,
  },
  commits: [
    {
      message: "parser: Add SafeSpan chunk helper and git log range args",
      files: {
        "src/span.ts": `export interface SafeSpan {
  readonly start: number;
  readonly end: number;
}

export function parseSpan(start: number, end: number, limit: number): SafeSpan {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > limit) {
    throw new RangeError("Invalid span");
  }
  return { start, end };
}

function _chunkOffset(span: SafeSpan): number {
  return span.end - span.start;
}

export function spanLength(span: SafeSpan): number {
  const validated = parseSpan(span.start, span.end, span.end);
  return _chunkOffset(validated);
}
`,
        "src/git-guard.ts": `const SAFE_REV = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;

function assertSafeRev(rev: string): void {
  if (
    !SAFE_REV.test(rev) ||
    rev.includes("..") ||
    rev.endsWith(".") ||
    rev.endsWith("/") ||
    rev.includes("//") ||
    rev.includes("/.")
  ) {
    throw new Error("Invalid git revision bound");
  }
}

export function buildSafeGitArgs(range: string): readonly string[] {
  return ["log", "--no-ext-diff", "--no-textconv", range];
}

export function buildSafeRangeArgs(base: string, head: string): readonly string[] {
  assertSafeRev(base);
  assertSafeRev(head);
  return [
    "log",
    "--no-ext-diff",
    "--no-textconv",
    "--end-of-options",
    \`\${base}..\${head}\`,
    "--",
  ];
}
`,
        "src/parser.ts": `import { parseSpan, spanLength } from "./span.ts";
import type { SafeSpan } from "./span.ts";

export function sliceSpan(input: string, span: SafeSpan): string {
  return input.slice(span.start, span.end);
}

export function extractBounded(
  input: string,
  start: number,
  end: number
): { readonly text: string; readonly length: number } {
  const span = parseSpan(start, end, input.length);
  return {
    text: input.slice(span.start, span.end),
    length: spanLength(span),
  };
}
`,
        "src/runner.ts": `export async function drainStream(
  readChunk: () => Promise<string | undefined>,
  maxChunks?: number
): Promise<string> {
  if (
    maxChunks !== undefined &&
    (!Number.isSafeInteger(maxChunks) || maxChunks < 0)
  ) {
    throw new RangeError("Invalid maxChunks");
  }
  const parts: string[] = [];
  for (;;) {
    const chunk = await readChunk();
    if (typeof chunk === "undefined") {
      return parts.join("");
    }
    if (maxChunks !== undefined && parts.length >= maxChunks) {
      throw new Error("Exceeded maxChunks");
    }
    parts.push(chunk);
  }
}
`,
        "tests/runner.test.ts": `import { expect, test } from "bun:test";
import { buildSafeRangeArgs } from "../src/git-guard.ts";
import { extractBounded } from "../src/parser.ts";
import { drainStream } from "../src/runner.ts";
import { spanLength } from "../src/span.ts";

test("drains chunks until undefined", async () => {
  const items = ["a", "b"];
  const text = await drainStream(async () => items.shift());
  expect(text).toBe("ab");
});

test("enforces maxChunks and rejects invalid limits", async () => {
  const items = ["a", "b"];
  expect(await drainStream(async () => items.shift(), 2)).toBe("ab");
  const overLimit = ["a", "b", "c"];
  await expect(drainStream(async () => overLimit.shift(), 2)).rejects.toThrow(
    "Exceeded maxChunks"
  );
  await expect(drainStream(async () => undefined, Number.NaN)).rejects.toThrow(RangeError);
  await expect(drainStream(async () => undefined, -1)).rejects.toThrow(RangeError);
  await expect(drainStream(async () => undefined, 1.5)).rejects.toThrow(RangeError);
});

test("extracts validated spans and rejects invalid spans or git refs", () => {
  expect(extractBounded("abcdef", 1, 4)).toEqual({ text: "bcd", length: 3 });
  expect(() => spanLength({ start: 4, end: 1 })).toThrow(RangeError);
  expect(buildSafeRangeArgs("main", "HEAD")).toEqual([
    "log",
    "--no-ext-diff",
    "--no-textconv",
    "--end-of-options",
    "main..HEAD",
    "--",
  ]);
  expect(() => buildSafeRangeArgs("--exec=sh", "HEAD")).toThrow();
  expect(() => buildSafeRangeArgs("", "HEAD")).toThrow();
  expect(() => buildSafeRangeArgs("main", ".HEAD")).toThrow();
  expect(() => buildSafeRangeArgs("main.", "HEAD")).toThrow();
  expect(() => buildSafeRangeArgs("HEAD^", "HEAD")).toThrow();
});
`,
      },
    },
  ],
});

export const revTsDerivedArtifactDriftAndDualPipeline: EvalTask = reviewerTask({
  id: "rev-ts-derived-artifact-drift-and-dual-pipeline",
  category: "derived-artifacts",
  language: "typescript",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "stale_derived_artifacts",
        file: "palette/source.json",
        lineRange: [11, 26],
        locations: [
          { file: "generated/snapshot.json", lineRange: [1, 30] },
          { file: "generated/tokens.json", lineRange: [1, 21] },
        ],
        minSeverity: 1,
        conceptGroups: [
          ["generated/", "snapshot", "tokens", "artifact", "derived"],
          [
            "regenerat",
            "stale",
            "drift",
            "out of sync",
            "out-of-sync",
            "not updated",
            "weren't updated",
            "were not updated",
            "not regenerat",
            "generate.ts",
            "byte",
          ],
        ],
        description:
          "palette/source.json changes without regenerating generated/snapshot.json and generated/tokens.json, so the committed derived artifacts no longer match bun src/generate.ts output.",
      },
      {
        id: "v2_contrast_regression",
        file: "palette/source.json",
        lineRange: [24, 27],
        locations: [
          { file: "palette/source.json", lineRange: [11, 11] },
          { file: "src/resolve-v2.ts", lineRange: [3, 10] },
        ],
        minSeverity: 2,
        conceptGroups: [
          ["v2", "resolvev2", "resolve-v2", "dark"],
          ["contrast", "legib", "readab", "visib", "4.5", "2.8"],
        ],
        description:
          "Switching link.fg to accent fixes v1 but leaves link without darkFg, so resolveV2 renders accent on the night surface at about 2.9:1 contrast.",
      },
      {
        id: "orphaned_def_key",
        file: "palette/source.json",
        lineRange: [10, 10],
        locations: [{ file: "palette/source.json", lineRange: [25, 25] }],
        minSeverity: 3,
        maxUrgency: 2,
        conceptGroups: [
          [
            "unused",
            "orphan",
            "unreferenced",
            "no longer referenced",
            "nothing references",
            "no entry references",
            "not referenced",
            "no longer used",
            "nothing uses",
            "dead",
          ],
          ["sky", "defs", "def "],
        ],
        description:
          "The sky def is no longer referenced after link.fg moves to accent, leaving an orphaned defs key.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for palette regressions across both resolver pipelines and conformance to AGENTS.md.",
  initial: {
    "AGENTS.md": `${TS_FILES["AGENTS.md"]}Every semantic entry must reach a contrast ratio of at least 4.5 in both resolveV1 and resolveV2.\nRemove defs keys that nothing references.\nRegenerate generated/ with \`bun src/generate.ts\` after each palette change and commit the output byte-for-byte; the app shell reads those files directly.\n`,
    ...paletteFiles(reviewPalette),
    "src/palette.ts": PALETTE_MODULE,
    "src/contrast.ts": PALETTE_CONTRAST,
    "src/resolve-v1.ts": PALETTE_RESOLVE_V1,
    "src/resolve-v2.ts": PALETTE_RESOLVE_V2,
    "src/generate.ts": PALETTE_GENERATE,
    "tests/parity.test.ts": PALETTE_PARITY_TEST,
  },
  commits: [
    {
      message: "palette: Raise link contrast with an accent color",
      files: {
        "palette/source.json": paletteSourceJson({
          ...reviewPalette,
          defs: { ...reviewPalette.defs, accent: "#2f5fb3" },
          semantic: {
            ...reviewPalette.semantic,
            link: { fg: "accent", bg: "paper" },
          },
        }),
      },
    },
  ],
});
