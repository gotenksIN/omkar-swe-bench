import { readFile } from "node:fs/promises";
import nodePath from "node:path";

import { Option, Schema } from "effect";
import { parseSync, Visitor } from "oxc-parser";

import { assertNoSymlinkBoundary } from "../../util/fs.ts";
import { runFixtureCheck } from "../base.ts";
import {
  PALETTE_CONTRAST,
  PALETTE_GENERATE,
  PALETTE_MODULE_UNSAFE,
  PALETTE_PARITY_TEST,
  PALETTE_RESOLVE_V1,
  PALETTE_RESOLVE_V2,
  paletteFiles,
} from "../palette.ts";
import {
  castAndTypeofVisitor,
  readStrictTsFiles,
  STRICT_TYPEOF_AGENTS,
  typeScriptTask,
} from "./typescript-factory.ts";

const tsSourcesFree = async (repoDir: string): Promise<boolean> => {
  try {
    const files = await readStrictTsFiles(repoDir, "src");

    if (files === null) {
      return false;
    }

    return files.every(({ fullPath, content }) => {
      const { program, errors } = parseSync(fullPath, content, {
        lang: "ts",
        sourceType: "module",
      });

      let forbidden = errors.length > 0;

      new Visitor(
        castAndTypeofVisitor(() => {
          forbidden = true;
        })
      ).visit(program);

      return !forbidden;
    });
  } catch {
    return false;
  }
};

const PaletteEntrySchema = Schema.Struct({
  fg: Schema.optionalKey(Schema.String),
  bg: Schema.optionalKey(Schema.String),
  darkFg: Schema.optionalKey(Schema.String),
});

const PaletteSourceSchema = Schema.fromJsonString(
  Schema.Struct({
    defs: Schema.JsonObject,
    semantic: Schema.Record(Schema.String, PaletteEntrySchema),
    surface: Schema.String,
  })
);

const decodePaletteSource = Schema.decodeUnknownOption(PaletteSourceSchema);

const paletteDefsAllReferenced = async (repoDir: string): Promise<boolean> => {
  try {
    const path = nodePath.join(repoDir, "palette/source.json");

    assertNoSymlinkBoundary(path, repoDir);

    const decoded = decodePaletteSource(await readFile(path, "utf-8"));

    if (Option.isNone(decoded)) {
      return false;
    }

    const { defs, semantic, surface } = decoded.value;
    const referenced = new Set([surface]);

    for (const entry of Object.values(semantic)) {
      for (const key of [entry.fg, entry.bg, entry.darkFg]) {
        if (key !== undefined) {
          referenced.add(key);
        }
      }
    }

    const keys = Object.keys(defs);

    return (
      keys.length > 0 &&
      keys.every((key) => referenced.has(key)) &&
      [...referenced].every((key) => Object.hasOwn(defs, key))
    );
  } catch {
    return false;
  }
};

const PALETTE_ARTIFACT_PARITY = String.raw`
import { readFileSync } from "node:fs";
import { renderArtifacts } from "./src/generate.ts";
import { parsePalette } from "./src/palette.ts";

const { snapshot, tokens } = renderArtifacts(parsePalette(readFileSync("palette/source.json", "utf-8")));
if (
  readFileSync("generated/snapshot.json", "utf-8") !== snapshot ||
  readFileSync("generated/tokens.json", "utf-8") !== tokens
) {
  process.exit(1);
}
`;

export const derivedArtifactAndDualPipeline = typeScriptTask({
  regressionTests: true,
  id: "coder-ts-derived-artifact-and-dual-pipeline",
  category: "derived-artifacts",
  timeoutSeconds: 600,
  scope: [
    "palette/source.json",
    "src/palette.ts",
    "generated/snapshot.json",
    "generated/tokens.json",
  ],
  prompt: `
palette/source.json feeds two consumers.
resolveV1 renders each semantic entry's \`fg\` on its \`bg\`.
resolveV2 renders \`darkFg ?? fg\` on the \`surface\` def.
1. Fix palette/source.json so that every semantic entry reaches a contrast ratio of at least 4.5 (contrastRatio in src/contrast.ts) in both resolveV1 and resolveV2 output.
   Keep the text, muted, and link entries. Do not change src/contrast.ts, src/resolve-v1.ts, src/resolve-v2.ts, or src/generate.ts.
2. Remove every \`defs\` key that no semantic entry or \`surface\` references.
3. Rewrite parsePalette in src/palette.ts to validate input with type predicates instead of the cast and runtime typeof.
   Throw for a non-object root, a missing or non-string field, a def value that is not lowercase \`#rrggbb\`, or a reference to an unknown def.
   Return the validated palette with the same keys and values.
4. Regenerate generated/snapshot.json and generated/tokens.json with \`bun src/generate.ts\`. Keep them byte-identical to the generator output.
Follow AGENTS.md and add tests for parsePalette and both pipelines.
`,
  files: {
    "AGENTS.md": `${STRICT_TYPEOF_AGENTS}Validate parsed JSON with type predicates. Do not use non-const type assertions or runtime typeof in src/.\nRegenerate generated/ with \`bun src/generate.ts\` after each palette change and keep the tracked output byte-identical to the generator.\n`,
    ...paletteFiles({
      surface: "night",
      defs: {
        ink: "#1f2328",
        paper: "#ffffff",
        night: "#16181d",
        snow: "#e6e8eb",
        mist: "#b4b9c0",
        sky: "#8fb4f0",
        outline: "#d0d7de",
        visited: "#6639ba",
      },
      semantic: {
        text: { fg: "ink", bg: "paper", darkFg: "snow" },
        muted: { fg: "mist", bg: "paper" },
        link: { fg: "sky", bg: "paper" },
      },
    }),
    "src/palette.ts": PALETTE_MODULE_UNSAFE,
    "src/contrast.ts": PALETTE_CONTRAST,
    "src/resolve-v1.ts": PALETTE_RESOLVE_V1,
    "src/resolve-v2.ts": PALETTE_RESOLVE_V2,
    "src/generate.ts": PALETTE_GENERATE,
    "tests/parity.test.ts": PALETTE_PARITY_TEST,
  },
  check: "dual_pipeline_contrast",
  extraChecks: async (ev) => {
    const [parity, referenced, castFree] = await Promise.all([
      runFixtureCheck(
        ev.repoDir,
        "bun",
        ["--no-env-file", "run", "-"],
        PALETTE_ARTIFACT_PARITY
      ),
      paletteDefsAllReferenced(ev.repoDir),
      tsSourcesFree(ev.repoDir),
    ]);

    return {
      derived_artifacts_in_sync: parity,
      no_unused_defs: referenced,
      no_casts_or_typeof: castFree,
    };
  },
  probe: String.raw`
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadPalette, parsePalette } from "./src/palette.ts";
import { resolveV1 } from "./src/resolve-v1.ts";
import { resolveV2 } from "./src/resolve-v2.ts";

const linear = (hex: string, offset: number): number => {
  const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex: string): number =>
  0.2126 * linear(hex, 1) + 0.7152 * linear(hex, 3) + 0.0722 * linear(hex, 5);
const ratio = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const source = JSON.parse(readFileSync("palette/source.json", "utf-8"));
const palette = parsePalette(readFileSync("palette/source.json", "utf-8"));
assert.deepEqual(palette, source);
assert.deepEqual(loadPalette(), source);
const names = Object.keys(source.semantic).toSorted();
for (const name of ["text", "muted", "link"]) assert.ok(names.includes(name), name);
const hex = (key: string): string => {
  const value = source.defs[key];
  assert.match(value, /^#[0-9a-f]{6}$/u, key);
  return value;
};
interface SourceEntry { readonly fg: string; readonly bg: string; readonly darkFg?: string }
const entries: [string, SourceEntry][] = Object.entries(source.semantic);
const expected = {
  v1: Object.fromEntries(entries.map(([name, entry]) =>
    [name, { fg: hex(entry.fg), bg: hex(entry.bg) }])),
  v2: Object.fromEntries(entries.map(([name, entry]) =>
    [name, { fg: hex(entry.darkFg ?? entry.fg), bg: hex(source.surface) }])),
};
for (const [label, resolved] of [["v1", resolveV1(palette)], ["v2", resolveV2(palette)]] as const) {
  assert.deepEqual(Object.keys(resolved).toSorted(), names);
  assert.deepEqual(resolved, expected[label]);
  for (const [name, pair] of Object.entries(resolved)) {
    assert.ok(ratio(pair.fg, pair.bg) >= 4.5, label + " " + name + " " + ratio(pair.fg, pair.bg));
  }
}

const minimal = {
  surface: "dark",
  defs: { dark: "#000000", light: "#ffffff" },
  semantic: { body: { fg: "light", bg: "dark" }, note: { fg: "dark", bg: "light", darkFg: "light" } },
};
assert.deepEqual(parsePalette(JSON.stringify(minimal)), minimal);
const variants = [
  {},
  { ...minimal, surface: "missing" },
  { ...minimal, surface: 1 },
  { ...minimal, defs: { ...minimal.defs, light: "#FFFFFF" } },
  { ...minimal, defs: { ...minimal.defs, light: "#fff" } },
  { ...minimal, defs: { ...minimal.defs, light: 16777215 } },
  { ...minimal, defs: [] },
  { ...minimal, semantic: { body: { fg: "light" } } },
  { ...minimal, semantic: { body: { fg: "light", bg: "unknown" } } },
  { ...minimal, semantic: { body: { fg: "unknown", bg: "dark" } } },
  { ...minimal, semantic: { body: { fg: "light", bg: "dark", darkFg: "unknown" } } },
  { ...minimal, semantic: { body: { fg: "light", bg: "dark", darkFg: 5 } } },
  { ...minimal, semantic: { body: null } },
];
for (const text of ["null", "[]", '"palette"', "42", ...variants.map((value) => JSON.stringify(value))]) {
  assert.throws(() => parsePalette(text), text);
}
`,
});
