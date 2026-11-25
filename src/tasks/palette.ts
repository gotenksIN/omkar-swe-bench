import type { FixtureFiles } from "./base.ts";

export interface PaletteEntry {
  readonly fg: string;
  readonly bg: string;
  readonly darkFg?: string;
}

export interface PaletteSource {
  readonly surface: string;
  readonly defs: Readonly<Record<string, string>>;
  readonly semantic: Readonly<Record<string, PaletteEntry>>;
}

interface ResolvedPair {
  readonly fg: string;
  readonly bg: string;
}

const lookup = (palette: PaletteSource, key: string): string => {
  const value = palette.defs[key];

  if (value === undefined) {
    throw new Error(`Unknown palette def: ${key}`);
  }

  return value;
};

export const paletteSourceJson = (palette: PaletteSource): string =>
  `${JSON.stringify(palette, null, 2)}\n`;

// Mirrors renderArtifacts in PALETTE_GENERATE so fixtures commit in-sync artifacts.
export const paletteFiles = (palette: PaletteSource): FixtureFiles => {
  const surface = lookup(palette, palette.surface);
  const v1: Record<string, ResolvedPair> = {};
  const v2: Record<string, ResolvedPair> = {};
  const tokens: Record<string, string> = {};

  for (const [name, entry] of Object.entries(palette.semantic)) {
    v1[name] = {
      fg: lookup(palette, entry.fg),
      bg: lookup(palette, entry.bg),
    };
    v2[name] = { fg: lookup(palette, entry.darkFg ?? entry.fg), bg: surface };
  }

  for (const [key, value] of Object.entries(palette.defs)) {
    tokens[`--def-${key}`] = value;
  }

  for (const [name, pair] of Object.entries(v1)) {
    tokens[`--${name}-fg`] = pair.fg;
    tokens[`--${name}-bg`] = pair.bg;
  }

  for (const [name, pair] of Object.entries(v2)) {
    tokens[`--dark-${name}-fg`] = pair.fg;
    tokens[`--dark-${name}-bg`] = pair.bg;
  }

  return {
    "palette/source.json": paletteSourceJson(palette),
    "generated/snapshot.json": `${JSON.stringify({ v1, v2 }, null, 2)}\n`,
    "generated/tokens.json": `${JSON.stringify(tokens, null, 2)}\n`,
  };
};

export const PALETTE_CONTRAST = `const channel = (hex: string, offset: number): number => {
  const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

export function luminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

export function contrastRatio(first: string, second: string): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
`;

export const PALETTE_RESOLVE_V1 = `import { color, type Palette, type ResolvedPair } from "./palette.ts";

export function resolveV1(palette: Palette): Record<string, ResolvedPair> {
  const result: Record<string, ResolvedPair> = {};
  for (const [name, entry] of Object.entries(palette.semantic)) {
    result[name] = { fg: color(palette, entry.fg), bg: color(palette, entry.bg) };
  }
  return result;
}
`;

export const PALETTE_RESOLVE_V2 = `import { color, type Palette, type ResolvedPair } from "./palette.ts";

export function resolveV2(palette: Palette): Record<string, ResolvedPair> {
  const surface = color(palette, palette.surface);
  const result: Record<string, ResolvedPair> = {};
  for (const [name, entry] of Object.entries(palette.semantic)) {
    result[name] = { fg: color(palette, entry.darkFg ?? entry.fg), bg: surface };
  }
  return result;
}
`;

export const PALETTE_GENERATE = `import { writeFileSync } from "node:fs";

import { loadPalette, type Palette } from "./palette.ts";
import { resolveV1 } from "./resolve-v1.ts";
import { resolveV2 } from "./resolve-v2.ts";

export interface Artifacts {
  readonly snapshot: string;
  readonly tokens: string;
}

export function renderArtifacts(palette: Palette): Artifacts {
  const v1 = resolveV1(palette);
  const v2 = resolveV2(palette);
  const tokens: Record<string, string> = {};
  for (const [key, value] of Object.entries(palette.defs)) {
    tokens[\`--def-\${key}\`] = value;
  }
  for (const [name, pair] of Object.entries(v1)) {
    tokens[\`--\${name}-fg\`] = pair.fg;
    tokens[\`--\${name}-bg\`] = pair.bg;
  }
  for (const [name, pair] of Object.entries(v2)) {
    tokens[\`--dark-\${name}-fg\`] = pair.fg;
    tokens[\`--dark-\${name}-bg\`] = pair.bg;
  }
  return {
    snapshot: \`\${JSON.stringify({ v1, v2 }, null, 2)}\\n\`,
    tokens: \`\${JSON.stringify(tokens, null, 2)}\\n\`,
  };
}

if (import.meta.main) {
  const { snapshot, tokens } = renderArtifacts(loadPalette());
  writeFileSync(new URL("../generated/snapshot.json", import.meta.url), snapshot);
  writeFileSync(new URL("../generated/tokens.json", import.meta.url), tokens);
}
`;

export const PALETTE_PARITY_TEST = `import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { renderArtifacts } from "../src/generate.ts";
import { loadPalette } from "../src/palette.ts";

test("committed artifacts match the generator output", () => {
  const { snapshot, tokens } = renderArtifacts(loadPalette());
  expect(readFileSync(new URL("../generated/snapshot.json", import.meta.url), "utf-8")).toBe(snapshot);
  expect(readFileSync(new URL("../generated/tokens.json", import.meta.url), "utf-8")).toBe(tokens);
});
`;

const PALETTE_TYPES = `import { readFileSync } from "node:fs";

export interface SemanticEntry {
  readonly fg: string;
  readonly bg: string;
  readonly darkFg?: string;
}

export interface Palette {
  readonly surface: string;
  readonly defs: Readonly<Record<string, string>>;
  readonly semantic: Readonly<Record<string, SemanticEntry>>;
}

export interface ResolvedPair {
  readonly fg: string;
  readonly bg: string;
}
`;

const PALETTE_ACCESS = `
export function loadPalette(): Palette {
  return parsePalette(readFileSync(new URL("../palette/source.json", import.meta.url), "utf-8"));
}

export function color(palette: Palette, key: string): string {
  const value = palette.defs[key];
  if (value === undefined) {
    throw new Error(\`Unknown def: \${key}\`);
  }
  return value;
}
`;

export const PALETTE_MODULE_UNSAFE = `${PALETTE_TYPES}
export function parsePalette(text: string): Palette {
  const value = JSON.parse(text) as Palette;
  if (typeof value.surface !== "string" || typeof value.defs !== "object") {
    throw new TypeError("Invalid palette");
  }
  return value;
}
${PALETTE_ACCESS}`;

export const PALETTE_MODULE = `${PALETTE_TYPES}
const HEX_COLOR = /^#[0-9a-f]{6}$/u;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && Object.getPrototypeOf(Object(value)) === Object.prototype;
}

function isText(value: unknown): value is string {
  return String(value) === value;
}

export function parsePalette(text: string): Palette {
  const root: unknown = JSON.parse(text);
  if (!isRecord(root) || !isRecord(root.defs) || !isRecord(root.semantic)) {
    throw new TypeError("Invalid palette");
  }
  const defs: Record<string, string> = {};
  for (const [key, hex] of Object.entries(root.defs)) {
    if (!isText(hex) || !HEX_COLOR.test(hex)) {
      throw new TypeError(\`Invalid def: \${key}\`);
    }
    defs[key] = hex;
  }
  const known = (key: string): string => {
    if (!Object.hasOwn(defs, key)) {
      throw new TypeError(\`Unknown def: \${key}\`);
    }
    return key;
  };
  const semantic: Record<string, SemanticEntry> = {};
  for (const [name, entry] of Object.entries(root.semantic)) {
    if (!isRecord(entry) || !isText(entry.fg) || !isText(entry.bg)) {
      throw new TypeError(\`Invalid semantic entry: \${name}\`);
    }
    const { darkFg } = entry;
    if (darkFg === undefined) {
      semantic[name] = { fg: known(entry.fg), bg: known(entry.bg) };
    } else if (isText(darkFg)) {
      semantic[name] = { fg: known(entry.fg), bg: known(entry.bg), darkFg: known(darkFg) };
    } else {
      throw new TypeError(\`Invalid darkFg: \${name}\`);
    }
  }
  const { surface } = root;
  if (!isText(surface)) {
    throw new TypeError("Invalid surface");
  }
  return { surface: known(surface), defs, semantic };
}
${PALETTE_ACCESS}`;
