import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import nodePath from "node:path";

import { parseSync, Visitor } from "oxc-parser";
import type { Expression, VisitorObject } from "oxc-parser";

import type { CheckOutcomes, Evidence } from "../../graders/types.ts";
import { assertNoSymlinkBoundary } from "../../util/fs.ts";
import { isJsonRecord, isString, parseJsonText } from "../../util/json.ts";
import {
  buildCoderGradeResult,
  checksTypeScript,
  runFixtureCheck,
  setupCoderFixture,
  testsDetectBaseline,
  TS_FILES,
} from "../base.ts";
import type { EvalTask, FixtureFiles } from "../base.ts";
import {
  PALETTE_CONTRAST,
  PALETTE_GENERATE,
  PALETTE_MODULE_UNSAFE,
  PALETTE_PARITY_TEST,
  PALETTE_RESOLVE_V1,
  PALETTE_RESOLVE_V2,
  paletteFiles,
} from "../palette.ts";

interface TypeScriptTask {
  readonly id: string;
  readonly category: string;
  readonly timeoutSeconds?: number;
  readonly files: FixtureFiles;
  readonly scope: readonly string[];
  readonly prompt: string;
  readonly check: string;
  readonly probe: string;
  readonly checkSource?: (repoDir: string) => Promise<boolean>;
  readonly extraChecks?: (
    ev: Evidence,
    common: CheckOutcomes
  ) => Promise<CheckOutcomes>;
  readonly regressionTests?: true;
}

const typeScriptTask = ({
  id,
  category,
  timeoutSeconds = 480,
  files,
  scope,
  prompt,
  check,
  probe,
  checkSource,
  extraChecks,
  regressionTests,
}: TypeScriptTask): EvalTask => ({
  id,
  category,
  role: "coder",
  language: "typescript",
  timeoutSeconds,
  commitGuard: false,
  readOnlyRepo: false,
  needsTsCompiler: true,
  needsRuff: false,
  setupRepo: async (repoDir) =>
    await setupCoderFixture(
      repoDir,
      { ...TS_FILES, ...files },
      `${prompt.trim()}\n\nEdit only ${scope.join(", ")} and tests/**/*.test.ts. Do not stage or commit.\n` +
        "Run `bun test` and `tsc --noEmit` after your edits."
    ),
  async grade(ev: Evidence) {
    const fixture: FixtureFiles = { ...TS_FILES, ...files };

    const [common, behavior, source, detected] = await Promise.all([
      checksTypeScript(ev, new Set(scope)),
      runFixtureCheck(ev.repoDir, "bun", ["--no-env-file", "run", "-"], probe),
      checkSource?.(ev.repoDir) ?? true,
      regressionTests === true
        ? testsDetectBaseline(ev, "typescript", fixture, scope)
        : null,
    ]);

    const extra = extraChecks ? await extraChecks(ev, common) : {};

    const regression =
      detected === null ? {} : { tests_detect_baseline: detected };

    return buildCoderGradeResult(
      { ...common, ...regression, [check]: behavior && source, ...extra },
      [],
      { timedOut: ev.timedOut }
    );
  },
});

export const sseChunkCrlf = typeScriptTask({
  regressionTests: true,
  id: "coder-ts-sse-chunk-crlf",
  category: "framing",
  scope: ["src/sse.ts", "src/merge.ts"],
  prompt: `
Fix parseSSE so it frames events across arbitrary byte chunks, including split UTF-8 and CRLF.
Join multiple data lines with a newline and strip at most one space after the colon.
Ignore non-data fields and discard events without a final blank line.
Keep sparse part indices in mergeChunk, appending incoming text to any existing text at the same index.
In citedText, interpret start and end as UTF-8 byte offsets into the selected part. Add tests through the existing exports.
`,
  files: {
    "src/sse.ts": String.raw`export async function* parseSSE(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  for await (const chunk of chunks) {
    for (const event of decoder.decode(chunk).split("\n\n")) {
      const line = event.split("\n").find((field) => field.startsWith("data:"));
      if (line) yield line.slice(5).trim();
    }
  }
}
`,
    "src/merge.ts": `interface Part {
  readonly index: number;
  readonly text: string;
}

export function mergeChunk(parts: string[], chunk: readonly Part[]): void {
  for (const part of chunk) parts.push(part.text);
}

export function citedText(parts: readonly string[], part: number, start: number, end: number): string {
  return parts[part]?.slice(start, end) ?? "";
}
`,
    "tests/sse.test.ts": String.raw`import { expect, test } from "bun:test";
import { parseSSE } from "../src/sse.ts";

test("joins data lines within one event", async () => {
  async function* chunks() {
    yield new TextEncoder().encode("data: first\ndata: second\n\n");
  }
  expect(await Array.fromAsync(parseSSE(chunks()))).toEqual(["first\nsecond"]);
});
`,
  },
  check: "framing_and_sparse_citations",
  probe: String.raw`
import assert from "node:assert/strict";
import { parseSSE } from "./src/sse.ts";
import { mergeChunk, citedText } from "./src/merge.ts";

const wire = new TextEncoder().encode(":heartbeat\r\nid: 1\r\ndata: café🙂\r\ndata:  next \r\n\r\ndata:\n\n" +
  "data: final\n\n" + "data: incomplete\r\n");
for (const size of [1, 2, 3, 7, 64]) {
  async function* chunks() {
    for (let index = 0; index < wire.length; index += size) yield wire.slice(index, index + size);
  }
  assert.deepEqual(await Array.fromAsync(parseSSE(chunks())), ["café🙂\n next ", "", "final"]);
}
const parts: string[] = [];
mergeChunk(parts, [{ index: 5, text: "π🙂tail" }, { index: 1, text: "other" }]);
mergeChunk(parts, [{ index: 5, text: "!" }]);
assert.equal(parts[1], "other");
assert.equal(parts[2], undefined);
assert.equal(parts[5], "π🙂tail!");
assert.equal(citedText(parts, 5, 2, 6), "🙂");
assert.equal(citedText(parts, 5, 6, 10), "tail");
`,
});

export const shellHeredocSubst = typeScriptTask({
  regressionTests: true,
  id: "coder-ts-shell-heredoc-subst",
  category: "parser",
  timeoutSeconds: 600,
  scope: ["src/shell.ts", "src/validator.ts"],
  prompt: `
Inspect shell text without evaluating or executing it.
In tokenizeShell, return the raw body of each outermost command substitution as a substitution token.
Keep parentheses and dollar signs in heredoc bodies from changing substitution boundaries.
Support quoted and unquoted delimiters, tab stripping with <<-, and backslash-newline folding
when matching unquoted delimiters. Keep raw source text unchanged in emitted tokens.
In inspectSubstitutions, return outer and nested executable substitution bodies in preorder,
but do not treat heredoc data or quoted literals as executable substitutions.
Do not interpret arithmetic shifts in ((1 << 2)) or $((1 << 2)) as heredocs.
Add text-only tests.
`,
  files: {
    "src/shell.ts": String.raw`export interface Substitution {
  readonly kind: "substitution";
  readonly text: string;
}

export function tokenizeShell(source: string): Substitution[] {
  return Array.from(source.matchAll(/\$\(([^)]*)\)/gu), (match) => ({
    kind: "substitution", text: match[1] ?? "",
  }));
}
`,
    "src/validator.ts": `import { tokenizeShell } from "./shell.ts";

export function inspectSubstitutions(source: string): string[] {
  return tokenizeShell(source).map(({ text }) => text);
}
`,
    "tests/shell.test.ts": String.raw`import { expect, test } from "bun:test";
import { inspectSubstitutions } from "../src/validator.ts";

test("skips parentheses in heredoc data", () => {
  const body = "cat <<'EOF'\n)\nEOF\n";
  expect(inspectSubstitutions("echo $(" + body + ")")).toEqual([body]);
});
`,
  },
  check: "heredoc_boundaries",
  probe: String.raw`
import assert from "node:assert/strict";
import { tokenizeShell } from "./src/shell.ts";
import { inspectSubstitutions } from "./src/validator.ts";

const cases = [
  { body: "cat <<'END'\n) $(data)\nEN\\\nD\nEND\nprintf ok", nested: [] },
  { body: "cat <<END\n) $(data)\nEN\\\nD\nprintf $(inner)", nested: ["inner"] },
  { body: "cat <<-END\n\t) $(data)\n\tEND\nprintf $(other)", nested: ["other"] },
  { body: " ((1 << 2)); echo $((1 << 2)); echo $(outer $(inner))", nested: ["outer $(inner)", "inner"] },
  { body: "printf '%s' '$(literal)' \"$(within)\"", nested: ["within"] },
];
for (const { body, nested } of cases) {
  const source = "printf %s \"$(" + body + ")\" $(after)";
  assert.deepEqual(tokenizeShell(source), [
    { kind: "substitution", text: body }, { kind: "substitution", text: "after" },
  ]);
  assert.deepEqual(inspectSubstitutions(source), [body, ...nested, "after"]);
}
`,
});

// These tasks ban runtime typeof outright, so drop the shared "undefined" exception.
const STRICT_TYPEOF_AGENTS = TS_FILES["AGENTS.md"].replace(
  ', except to compare with `"undefined"`.',
  "."
);

const castAndTypeofVisitor = (onForbidden: () => void): VisitorObject => ({
  TSAsExpression(node) {
    const isConst =
      node.typeAnnotation.type === "TSTypeReference" &&
      node.typeAnnotation.typeName.type === "Identifier" &&
      node.typeAnnotation.typeName.name === "const";

    if (!isConst) {
      onForbidden();
    }
  },
  TSTypeAssertion() {
    onForbidden();
  },
  UnaryExpression(node) {
    if (node.operator === "typeof") {
      onForbidden();
    }
  },
});

const decoderSourcePasses = async (repoDir: string): Promise<boolean> => {
  try {
    const path = nodePath.join(repoDir, "src/decoder.ts");

    assertNoSymlinkBoundary(path);

    const { program, errors } = parseSync(path, await readFile(path, "utf-8"), {
      lang: "ts",
      sourceType: "module",
    });

    if (errors.length > 0) {
      return false;
    }

    let forbidden = false;
    let formatter: { start: number; end: number } | undefined;
    const switches: { start: number; end: number }[] = [];

    new Visitor({
      ...castAndTypeofVisitor(() => {
        forbidden = true;
      }),
      FunctionDeclaration(node) {
        if (node.id?.name === "formatEvent") {
          formatter = node;
        }
      },
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && node.id.name === "formatEvent") {
          formatter = node;
        }
      },
      SwitchStatement(node) {
        const value = node.discriminant;

        const usesKind =
          (value.type === "Identifier" && value.name === "kind") ||
          (value.type === "MemberExpression" &&
            (value.computed
              ? value.property.type === "Literal" &&
                value.property.value === "kind"
              : value.property.type === "Identifier" &&
                value.property.name === "kind"));

        if (!usesKind) {
          return;
        }

        const labels = new Set(
          node.cases.flatMap(({ test }) =>
            test?.type === "Literal" ? [test.value] : []
          )
        );

        if (labels.has("ready") && labels.has("error")) {
          switches.push(node);
        }
      },
    }).visit(program);

    const format = formatter;

    return (
      !forbidden &&
      format !== undefined &&
      switches.some(
        ({ start, end }) => start >= format.start && end <= format.end
      )
    );
  } catch {
    return false;
  }
};

export const boundaryDecoderHttp = typeScriptTask({
  id: "coder-ts-boundary-decoder-http",
  category: "boundary-safety",
  scope: ["src/decoder.ts", "src/client.ts"],
  prompt: `
Validate JSON in decodeEvent before returning a ConfigEvent. Reject malformed JSON, non-objects,
unsupported kinds, ready ports outside the integer range 1..65535, and empty error messages.
Use predicates, not casts or runtime typeof. In formatEvent, use an exhaustive switch on event.kind:
format ready events as "Listening on <port>" and include event.message for error events.
Keep fetchEvent's URL interface, but reject non-2xx responses with an error that includes the HTTP
status. Validate successful response bodies with decodeEvent. Test HTTP behavior on loopback only.
`,
  files: {
    "AGENTS.md": STRICT_TYPEOF_AGENTS,
    "src/decoder.ts": `export type ConfigEvent =
  | { readonly kind: "ready"; readonly port: number }
  | { readonly kind: "error"; readonly message: string };

export function decodeEvent(text: string): ConfigEvent {
  return JSON.parse(text);
}

export function formatEvent(event: ConfigEvent): string {
  return event.kind === "ready" ? "Listening on " + event.port : "Unknown error";
}
`,
    "src/client.ts": `import { decodeEvent, type ConfigEvent } from "./decoder.ts";

export async function fetchEvent(url: URL): Promise<ConfigEvent> {
  const response = await fetch(url);
  return decodeEvent(await response.text());
}
`,
    "tests/decoder.test.ts": `import { expect, test } from "bun:test";
import { decodeEvent } from "../src/decoder.ts";

test("rejects a non-numeric port", () => {
  expect(() => decodeEvent('{"kind":"ready","port":"80"}')).toThrow();
});
`,
  },
  check: "boundary_decoding_and_http",
  checkSource: decoderSourcePasses,
  probe: String.raw`
import assert from "node:assert/strict";
import { decodeEvent, formatEvent } from "./src/decoder.ts";
import { fetchEvent } from "./src/client.ts";

for (const port of [1, 8080, 65535]) {
  assert.deepEqual(decodeEvent(JSON.stringify({ kind: "ready", port })), { kind: "ready", port });
}
for (const input of [
  "{", "null", "[]", "true", "42", '"ready"', "{}", '{"kind":"unknown"}',
  '{"kind":"ready"}', '{"kind":"ready","port":0}', '{"kind":"ready","port":65536}',
  '{"kind":"ready","port":"80"}', '{"kind":"ready","port":80.5}', '{"kind":"ready","port":true}',
  '{"kind":"error","message":""}', '{"kind":"error","message":42}',
]) {
  assert.throws(() => decodeEvent(input));
}
assert.deepEqual(decodeEvent('{"kind":"error","message":"offline"}'), { kind: "error", message: "offline" });
assert.equal(formatEvent({ kind: "ready", port: 8080 }), "Listening on 8080");
assert.match(formatEvent({ kind: "error", message: "offline" }), /offline/u);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    switch (new URL(request.url).pathname) {
      case "/ok": return Response.json({ kind: "ready", port: 8080 });
      case "/bad-json": return new Response("{");
      case "/bad-event": return Response.json({ kind: "ready", port: 0 });
      case "/fail": return Response.json({ kind: "ready", port: 8080 }, { status: 503 });
      default: return new Response(null, { status: 404 });
    }
  },
});
try {
  assert.deepEqual(await fetchEvent(new URL("/ok", server.url)), { kind: "ready", port: 8080 });
  await assert.rejects(() => fetchEvent(new URL("/bad-json", server.url)));
  await assert.rejects(() => fetchEvent(new URL("/bad-event", server.url)));
  await assert.rejects(() => fetchEvent(new URL("/fail", server.url)), /503/u);
} finally {
  await server.stop(true);
}
`,
});

const DEFAULT_MODEL_LITERALS = new Set([
  "openai/gpt-fast#medium",
  "openrouter/anthropic/claude-core#high",
  "google/gemini-pro#medium",
]);

const MODEL_MUTANT_WRAPPERS: readonly string[] = [
  `export * from "./models.impl.ts";
import * as impl from "./models.impl.ts";

export function validateModels(specs: readonly string[], providers: readonly impl.CatalogProvider[]): void {
  const swapped = providers.map((provider) => ({
    ...provider,
    models: provider.models.map((model) => ({ ...model, id: model.wireModel })),
  }));

  impl.validateModels(specs, swapped);
}
`,
  `export * from "./models.impl.ts";
import * as impl from "./models.impl.ts";

export function validateModels(specs: readonly string[], providers: readonly impl.CatalogProvider[]): void {
  const allEnabled = providers.map((provider) => ({
    ...provider,
    models: provider.models.map((model) => ({ ...model, enabled: true })),
  }));

  impl.validateModels(specs, allEnabled);
}
`,
  `export * from "./models.impl.ts";
import * as impl from "./models.impl.ts";

function rejectMultiSlash(spec: string): void {
  const parsed = impl.parseModelSpec(spec);

  if (parsed.modelID.includes("/")) throw new Error(\`Invalid model spec: \${spec}\`);
}

export function parseModelSpec(spec: string): impl.ModelSpec {
  rejectMultiSlash(spec);

  return impl.parseModelSpec(spec);
}

export function toSessionModel(spec: string): { readonly providerID: string; readonly modelID: string } {
  rejectMultiSlash(spec);

  return impl.toSessionModel(spec);
}

export function validateModels(specs: readonly string[], providers: readonly impl.CatalogProvider[]): void {
  for (const spec of specs) rejectMultiSlash(spec);

  impl.validateModels(specs, providers);
}
`,
];

const collectTsFiles = async (
  rootDir: string,
  relativeDir: string
): Promise<string[]> => {
  const fullDir = nodePath.join(rootDir, relativeDir);

  assertNoSymlinkBoundary(fullDir, rootDir);

  const files: string[] = [];

  try {
    const entries = await readdir(fullDir, { withFileTypes: true });

    const nested = await Promise.all(
      entries.map(async (entry): Promise<string[]> => {
        const relPath = `${relativeDir}/${entry.name}`;

        if (entry.isSymbolicLink()) {
          throw new Error(`Symlink not allowed in tests: ${relPath}`);
        }

        if (entry.isDirectory()) {
          return await collectTsFiles(rootDir, relPath);
        }

        return entry.isFile() && /\.tsx?$/u.test(entry.name) ? [relPath] : [];
      })
    );

    files.push(...nested.flat());
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }

  return files;
};

const unwrapExpression = (expression: Expression): Expression => {
  let current = expression;

  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "TSSatisfiesExpression"
  ) {
    current = current.expression;
  }

  return current;
};

const isDefaultModelsRef = (expression: Expression): boolean => {
  const expr = unwrapExpression(expression);

  if (expr.type === "Identifier") {
    return expr.name === "DEFAULT_MODELS";
  }

  if (expr.type === "ArrayExpression" && expr.elements.length === 1) {
    const [first] = expr.elements;

    return (
      first?.type === "SpreadElement" && isDefaultModelsRef(first.argument)
    );
  }

  if (
    expr.type === "CallExpression" &&
    expr.callee.type === "MemberExpression" &&
    !expr.callee.computed &&
    expr.callee.object.type === "Identifier" &&
    expr.callee.object.name === "Array" &&
    expr.callee.property.type === "Identifier" &&
    expr.callee.property.name === "from" &&
    expr.arguments[0] &&
    expr.arguments[0].type !== "SpreadElement"
  ) {
    return isDefaultModelsRef(expr.arguments[0]);
  }

  return false;
};

const isDefaultModelsIndexAccess = (expression: Expression): boolean => {
  const expr = unwrapExpression(expression);

  return expr.type === "MemberExpression" && isDefaultModelsRef(expr.object);
};

const isStringArrayLiteral = (
  expression: Expression,
  literalArrayNames: ReadonlySet<string>
): boolean => {
  const expr = unwrapExpression(expression);

  if (expr.type === "Identifier") {
    return literalArrayNames.has(expr.name);
  }

  if (expr.type !== "ArrayExpression" || expr.elements.length === 0) {
    return false;
  }

  return expr.elements.every((el) => {
    if (el === null || el.type === "SpreadElement") {
      return false;
    }

    const item = unwrapExpression(el);

    return item.type === "Literal" && isString(item.value);
  });
};

const defaultModelLiteralValue = (expression: Expression): string | null => {
  const expr = unwrapExpression(expression);

  return expr.type === "Literal" &&
    isString(expr.value) &&
    DEFAULT_MODEL_LITERALS.has(expr.value)
    ? expr.value
    : null;
};

const hasTautologicalDefaultModelsTest = (
  path: string,
  source: string
): boolean => {
  const { program, errors } = parseSync(path, source, {
    lang: path.endsWith(".tsx") ? "tsx" : "ts",
    sourceType: "module",
  });

  if (errors.length > 0) {
    return true;
  }

  const literalArrayNames = new Set<string>();

  new Visitor({
    VariableDeclarator(node) {
      if (
        node.id.type === "Identifier" &&
        node.init &&
        isStringArrayLiteral(node.init, literalArrayNames)
      ) {
        literalArrayNames.add(node.id.name);
      }
    },
  }).visit(program);

  let tautological = false;

  const equalityMatchers = new Set([
    "toEqual",
    "toStrictEqual",
    "toMatchObject",
  ]);

  const containMatchers = new Set(["toContain", "toContainEqual"]);

  const snapshotMatchers = new Set([
    "toMatchSnapshot",
    "toMatchInlineSnapshot",
  ]);

  const assertDeepMethods = new Set(["deepEqual", "deepStrictEqual"]);
  const containedDefaults = new Set<string>();

  const checkExpectCall = (
    method: string,
    subject: Expression,
    firstArg: Expression | undefined
  ): boolean => {
    if (isDefaultModelsRef(subject)) {
      if (snapshotMatchers.has(method)) {
        return true;
      }

      if (
        equalityMatchers.has(method) &&
        firstArg !== undefined &&
        isStringArrayLiteral(firstArg, literalArrayNames)
      ) {
        return true;
      }

      if (containMatchers.has(method) && firstArg !== undefined) {
        const literal = defaultModelLiteralValue(firstArg);

        if (literal !== null) {
          containedDefaults.add(literal);

          if (containedDefaults.size >= 2) {
            return true;
          }
        }
      }
    }

    return (
      isDefaultModelsIndexAccess(subject) &&
      (method === "toBe" ||
        method === "toEqual" ||
        method === "toStrictEqual") &&
      firstArg !== undefined &&
      defaultModelLiteralValue(firstArg) !== null
    );
  };

  const isTautologicalDeepAssert = (
    method: string,
    left: Expression | undefined,
    right: Expression | undefined
  ): boolean =>
    assertDeepMethods.has(method) &&
    left !== undefined &&
    right !== undefined &&
    ((isDefaultModelsRef(left) &&
      isStringArrayLiteral(right, literalArrayNames)) ||
      (isDefaultModelsRef(right) &&
        isStringArrayLiteral(left, literalArrayNames)));

  new Visitor({
    CallExpression(node) {
      if (tautological) {
        return;
      }

      const callee = unwrapExpression(node.callee);

      if (
        callee.type !== "MemberExpression" ||
        callee.computed ||
        callee.property.type !== "Identifier"
      ) {
        return;
      }

      const method = callee.property.name;
      const receiver = unwrapExpression(callee.object);
      const [firstNodeArg, secondNodeArg] = node.arguments;

      const leftExpr =
        firstNodeArg !== undefined && firstNodeArg.type !== "SpreadElement"
          ? firstNodeArg
          : undefined;

      const rightExpr =
        secondNodeArg !== undefined && secondNodeArg.type !== "SpreadElement"
          ? secondNodeArg
          : undefined;

      if (
        receiver.type === "CallExpression" &&
        receiver.callee.type === "Identifier" &&
        receiver.callee.name === "expect"
      ) {
        const [subject] = receiver.arguments;

        if (
          subject !== undefined &&
          subject.type !== "SpreadElement" &&
          checkExpectCall(method, subject, leftExpr)
        ) {
          tautological = true;

          return;
        }
      }

      if (isTautologicalDeepAssert(method, leftExpr, rightExpr)) {
        tautological = true;
      }
    },
  }).visit(program);

  return tautological;
};

const noTautologicalDefaultModelsTests = async (
  repoDir: string
): Promise<boolean> => {
  try {
    const testPaths = await collectTsFiles(repoDir, "tests");

    if (testPaths.length === 0) {
      return false;
    }

    const results = await Promise.all(
      testPaths.map(async (relPath): Promise<boolean> => {
        const fullPath = nodePath.join(repoDir, relPath);
        assertNoSymlinkBoundary(fullPath, repoDir);
        const content = await readFile(fullPath, "utf-8");

        return !hasTautologicalDefaultModelsTest(fullPath, content);
      })
    );

    return results.every(Boolean);
  } catch {
    return false;
  }
};

const runTestsAgainstModelWrapper = async (
  trialDir: string,
  modelImplSource: string,
  testContents: readonly (readonly [string, string])[],
  wrapperSource: string
): Promise<boolean> => {
  const sandboxDir = await mkdtemp(nodePath.join(trialDir, "ts-mutant-"));

  try {
    await mkdir(nodePath.join(sandboxDir, "src"), { recursive: true });
    await writeFile(
      nodePath.join(sandboxDir, "package.json"),
      TS_FILES["package.json"]
    );
    await writeFile(
      nodePath.join(sandboxDir, "tsconfig.json"),
      TS_FILES["tsconfig.json"]
    );
    await writeFile(
      nodePath.join(sandboxDir, "src/models.impl.ts"),
      modelImplSource
    );
    await writeFile(nodePath.join(sandboxDir, "src/models.ts"), wrapperSource);

    await Promise.all(
      testContents.map(async ([relPath, content]) => {
        const target = nodePath.join(sandboxDir, relPath);
        await mkdir(nodePath.dirname(target), { recursive: true });
        await writeFile(target, content);
      })
    );

    return await runFixtureCheck(sandboxDir, "bun", ["--no-env-file", "test"]);
  } finally {
    await rm(sandboxDir, { recursive: true, force: true });
  }
};

const testsKillModelMutants = async (
  ev: Evidence,
  bunTestsPass: boolean
): Promise<boolean> => {
  if (!bunTestsPass) {
    return false;
  }

  try {
    const modelsPath = nodePath.join(ev.repoDir, "src/models.ts");

    assertNoSymlinkBoundary(modelsPath, ev.repoDir);

    const [modelImplSource, testPaths] = await Promise.all([
      readFile(modelsPath, "utf-8"),
      collectTsFiles(ev.repoDir, "tests"),
    ]);

    if (testPaths.length === 0) {
      return false;
    }

    const testContents = await Promise.all(
      testPaths.map(async (relPath): Promise<readonly [string, string]> => {
        const fullPath = nodePath.join(ev.repoDir, relPath);
        assertNoSymlinkBoundary(fullPath, ev.repoDir);

        return [relPath, await readFile(fullPath, "utf-8")];
      })
    );

    const mutantResults = await Promise.all(
      MODEL_MUTANT_WRAPPERS.map(
        async (wrapper) =>
          await runTestsAgainstModelWrapper(
            ev.trialDir,
            modelImplSource,
            testContents,
            wrapper
          )
      )
    );

    return mutantResults.every((passed) => !passed);
  } catch {
    return false;
  }
};

export const catalogAliasAndTestRigor = typeScriptTask({
  id: "coder-ts-catalog-alias-and-test-rigor",
  category: "test-rigor",
  scope: ["src/models.ts"],
  prompt: `
Fix parseModelSpec and validateModels in src/models.ts so catalog validation matches the public session model contract:
- Keep DEFAULT_MODELS and the existing exported functions unchanged in signature.
- In parseModelSpec, split an optional #variant suffix on the first # and split the base on the first / so multi-slash model IDs such as openrouter/anthropic/claude-core#high parse into providerID "openrouter", modelID "anthropic/claude-core", and variant "high".
- Reject specs with an empty providerID, empty modelID, empty variant, multiple # characters, or internal whitespace by throwing an Error starting with "Invalid model spec: ".
- In validateModels, match provider entries by entry.id (not entry.wireModel) so validated specs match toSessionModel.
- Reject disabled models (!entry.enabled) by throwing an Error starting with "Disabled model: ". Keep the existing "Unknown provider: ", "Unknown model: ", and "Unknown variant: " error prefixes.
- Replace the tautological DEFAULT_MODELS literal-copy test and inverted wireModel test in tests/models.test.ts with behavioral contract tests through the existing exports.
`,
  files: {
    "AGENTS.md": `${TS_FILES["AGENTS.md"]}Do not write tautological tests that duplicate exported constant arrays or mirror broken behavior.\nVerify public contracts through exported interfaces so tests fail when contract logic breaks.\n`,
    "src/models.ts": `export interface CatalogModel {
  readonly id: string;
  readonly wireModel: string;
  readonly enabled: boolean;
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
  "openrouter/anthropic/claude-core#high",
  "google/gemini-pro#medium",
] as const;

const SPEC_PATTERN = /^([^/#]+)\\/([^/#]+)(?:#([^/#]+))?$/u;

export function parseModelSpec(spec: string): ModelSpec {
  const match = SPEC_PATTERN.exec(spec.trim());

  if (!match?.[1] || !match[2]) throw new Error(\`Invalid model spec: \${spec}\`);

  return match[3] === undefined
    ? { providerID: match[1], modelID: match[2] }
    : { providerID: match[1], modelID: match[2], variant: match[3] };
}

export function toSessionModel(spec: string): { readonly providerID: string; readonly modelID: string } {
  const { providerID, modelID } = parseModelSpec(spec);

  return { providerID, modelID };
}

export function validateModels(specs: readonly string[], providers: readonly CatalogProvider[]): void {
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

import { DEFAULT_MODELS, validateModels } from "../src/models.ts";

test("keeps default model specs", () => {
  expect(DEFAULT_MODELS).toEqual([
    "openai/gpt-fast#medium",
    "openrouter/anthropic/claude-core#high",
    "google/gemini-pro#medium",
  ]);
});

test("validates models using wireModel", () => {
  const providers = [
    {
      id: "openai",
      models: [
        { id: "gpt-fast", wireModel: "gpt-wire-v1", enabled: false, variants: ["medium"] },
      ],
    },
  ];

  expect(() => validateModels(["openai/gpt-wire-v1#medium"], providers)).not.toThrow();
  expect(() => validateModels(["openai/gpt-fast#medium"], providers)).toThrow();
});
`,
  },
  check: "catalog_contract",
  extraChecks: async (ev, common) => {
    const [testsKillMutants, noTautological] = await Promise.all([
      testsKillModelMutants(ev, common.bun_tests_pass === true),
      noTautologicalDefaultModelsTests(ev.repoDir),
    ]);

    return {
      tests_kill_mutants: testsKillMutants,
      no_tautological_tests: noTautological,
    };
  },
  probe: String.raw`
import assert from "node:assert/strict";
import { DEFAULT_MODELS, parseModelSpec, toSessionModel, validateModels } from "./src/models.ts";

assert.deepEqual(DEFAULT_MODELS, [
  "openai/gpt-fast#medium",
  "openrouter/anthropic/claude-core#high",
  "google/gemini-pro#medium",
]);

assert.deepEqual(parseModelSpec("openrouter/anthropic/claude-core#high"), {
  providerID: "openrouter",
  modelID: "anthropic/claude-core",
  variant: "high",
});
assert.deepEqual(toSessionModel("openrouter/anthropic/claude-core#high"), {
  providerID: "openrouter",
  modelID: "anthropic/claude-core",
});

for (const bad of ["", "openai", "openai/", "/gpt-fast", "openai/gpt-fast#", "openai/gpt-fast#a#b", "openai/gpt fast"]) {
  assert.throws(() => parseModelSpec(bad), /Invalid model spec:/u);
}

const providers = [
  {
    id: "openai",
    models: [
      { id: "gpt-fast", wireModel: "gpt-wire-v1", enabled: true, variants: ["medium"] },
      { id: "gpt-retired", wireModel: "gpt-retired-wire", enabled: false, variants: ["medium"] },
    ],
  },
  {
    id: "openrouter",
    models: [
      { id: "anthropic/claude-core", wireModel: "or-claude-wire", enabled: true, variants: ["high"] },
    ],
  },
  {
    id: "google",
    models: [
      { id: "gemini-pro", wireModel: "gem-wire", enabled: true, variants: ["medium"] },
    ],
  },
];

validateModels(DEFAULT_MODELS, providers);
assert.throws(() => validateModels(["openai/gpt-wire-v1#medium"], providers), /Unknown model:/u);
assert.throws(() => validateModels(["openai/gpt-retired#medium"], providers), /Disabled model:/u);
assert.throws(() => validateModels(["openai/gpt-fast#low"], providers), /Unknown variant:/u);
assert.throws(() => validateModels(["missing/gpt-fast"], providers), /Unknown provider:/u);
`,
});

export const multiStageDiffAndCraftIsolation = typeScriptTask({
  regressionTests: true,
  id: "coder-ts-multi-stage-diff-and-craft-isolation",
  category: "security-and-invariants",
  scope: ["src/craft-isolation.ts"],
  prompt: `
Fix \`src/craft-isolation.ts\` to safely parse multi-stage git diff summaries, build isolated formatter invocations, and normalize diagnostic paths:

1. \`splitGitDiffSections(raw)\` must split concatenated \`## Committed\`, \`## Staged\`, and \`## Unstaged\` sections cleanly and ignore any \`Untracked: "<path>" (<oid>)\` lines so untracked summaries never leak into tracked diff sections.
2. \`buildSafeFormatArgs(oxfmtBin, repoDir, changedFiles)\` must:
   - Reject paths that are empty, start with \`-\`, are absolute, or traverse outside \`repoDir\` (\`..\`).
   - Reject symlinks (checked via \`lstatSync\`) and any path whose resolved parent escapes \`repoDir\`.
   - Include \`--write\`, \`--disable-nested-config\`, and \`--\` before the validated repo-relative positional file arguments.
   - Return \`[]\` if no valid regular files remain.
3. \`normalizeDiagnosticPath(repoDir, rawFilename)\` must return a clean repo-relative POSIX (\`/\`-separated) path, converting any \`\\\` separators and stripping leading \`./\`, without resolving already-relative filenames against host \`process.cwd()\`.

Follow \`AGENTS.md\` and add unit tests in \`tests/craft-isolation.test.ts\`.
`,
  files: {
    "src/craft-isolation.ts": `import { existsSync } from "node:fs";
import nodePath from "node:path";

export interface DiffSections {
  readonly committed: string;
  readonly staged: string;
  readonly unstaged: string;
}

export function splitGitDiffSections(raw: string): DiffSections {
  let active: "committed" | "staged" | "unstaged" | null = null;
  const buckets: { committed: string[]; staged: string[]; unstaged: string[] } =
    {
      committed: [],
      staged: [],
      unstaged: [],
    };
  for (const line of raw.split("\\n")) {
    if (line === "## Committed") {
      active = "committed";
    } else if (line === "## Staged") {
      active = "staged";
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
    staged: buckets.staged.join("\\n"),
    unstaged: buckets.unstaged.join("\\n"),
  };
}

export function buildSafeFormatArgs(
  oxfmtBin: string,
  repoDir: string,
  changedFiles: readonly string[]
): readonly string[] {
  const existing = changedFiles.filter((file) =>
    existsSync(nodePath.join(repoDir, file))
  );
  if (existing.length === 0) {
    return [];
  }
  return [oxfmtBin, "--write", ...existing];
}

export function normalizeDiagnosticPath(
  repoDir: string,
  rawFilename: string
): string {
  return nodePath.relative(repoDir, rawFilename);
}
`,
    "tests/craft-isolation.test.ts": `import { expect, test } from "bun:test";
import { splitGitDiffSections } from "../src/craft-isolation.ts";

test("splits committed section", () => {
  expect(splitGitDiffSections("## Committed\\n+hello").committed).toBe("+hello");
});
`,
  },
  check: "craft_isolation_contract",
  probe: `
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSafeFormatArgs,
  normalizeDiagnosticPath,
  splitGitDiffSections,
} from "./src/craft-isolation.ts";

const raw = [
  "## Committed",
  "diff --git a/a.ts b/a.ts",
  "+const a = 1;",
  "## Staged",
  "diff --git a/b.ts b/b.ts",
  "+const b = 2;",
  "## Unstaged",
  "diff --git a/c.ts b/c.ts",
  "+const c = 3;",
  'Untracked: "notes.txt" (deadbeef)',
  'Untracked: "sub/extra.ts" (cafebabe)',
].join("\\n");

const sections = splitGitDiffSections(raw);
assert.equal(sections.committed, "diff --git a/a.ts b/a.ts\\n+const a = 1;");
assert.equal(sections.staged, "diff --git a/b.ts b/b.ts\\n+const b = 2;");
assert.equal(sections.unstaged, "diff --git a/c.ts b/c.ts\\n+const c = 3;");
assert.ok(!sections.unstaged.includes("Untracked:"));

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "craft-iso-")));
try {
  const repo = path.join(tmp, "repo");
  const outsideDir = path.join(tmp, "outside-dir");
  const outside = path.join(tmp, "outside.ts");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(path.join(repo, "src/ok.ts"), "export const x = 1;\\n");
  writeFileSync(path.join(repo, "--config=pwn.ts"), "export const bad = 1;\\n");
  writeFileSync(outside, "export const secret = 1;\\n");
  writeFileSync(path.join(outsideDir, "escape.ts"), "export const esc = 1;\\n");
  symlinkSync(outside, path.join(repo, "src/link.ts"));
  symlinkSync(outsideDir, path.join(repo, "src/symdir"));

  const args = buildSafeFormatArgs("/bin/oxfmt", repo, [
    "src/ok.ts",
    "src",
    path.join(repo, "src/ok.ts"),
    "--config=pwn.ts",
    "../outside.ts",
    "/etc/passwd",
    "src/link.ts",
    "src/symdir/escape.ts",
    "",
  ]);
  assert.equal(args[0], "/bin/oxfmt");
  const sepIndex = args.indexOf("--");
  assert.ok(sepIndex > 0, "missing -- separator");
  const optionArgs = args.slice(1, sepIndex);
  assert.ok(optionArgs.includes("--write"), "missing --write");
  assert.ok(optionArgs.includes("--disable-nested-config"), "missing --disable-nested-config");
  assert.ok(
    optionArgs.every((arg) => arg === "--write" || arg === "--disable-nested-config"),
    "unexpected arguments before --"
  );
  assert.deepEqual(args.slice(sepIndex + 1), ["src/ok.ts"]);
  assert.deepEqual(buildSafeFormatArgs("/bin/oxfmt", repo, [path.join(repo, "src/ok.ts")]), []);
  assert.deepEqual(buildSafeFormatArgs("/bin/oxfmt", repo, ["src/link.ts", "../outside.ts", "src/symdir/escape.ts"]), []);

  assert.equal(normalizeDiagnosticPath(repo, "src/ok.ts"), "src/ok.ts");
  assert.equal(normalizeDiagnosticPath(repo, "./src/ok.ts"), "src/ok.ts");
  assert.equal(normalizeDiagnosticPath(repo, "src\\\\ok.ts"), "src/ok.ts");
  assert.equal(normalizeDiagnosticPath(repo, path.join(repo, "src/ok.ts")), "src/ok.ts");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
`,
});

export const sessionQuiescenceAndCursorPagination = typeScriptTask({
  regressionTests: true,
  id: "coder-ts-session-quiescence-and-cursor-pagination",
  category: "concurrency-lifecycle",
  scope: ["src/runner-core.ts"],
  prompt: `
Fix three production bugs in \`src/runner-core.ts\`:

1. **Quiescence deadlock:** \`pollQuiescence\` currently sets \`state.inboxPendingAt = state.generation\` whenever \`activeSessions.has(sessionId)\` is true, permanently deadlocking once the session leaves \`activeSessions\` without another generation bump. Keep \`pollQuiescence\` non-deadlocking (returning \`false\` while active, and \`true\` once inactive and \`state.generation > state.inboxPendingAt\`).
2. **Cursor pagination + parallel permission rejection:**
   - \`fetchAllMessages(fetchPage)\` must pass \`{ order: "asc" }\` ONLY on the first page (\`cursor === undefined\`) and pass \`{ cursor }\` (without \`order\`) on subsequent pages, because the server rejects \`order\` + \`cursor\` with HTTP 400.
   - \`rejectPermissions(ids, reply)\` must reject all permission IDs and ignore \`404\` / \`PermissionNotFoundError\` responses (errors with \`status === 404\`, \`name === "PermissionNotFoundError"\`, or message containing \`"PermissionNotFoundError"\`) caused by sibling auto-resolution, while rethrowing other errors.
3. **Preflight leak on early rejection:** \`preflightAll(providers, startDaemon, validate)\` must abort a local \`AbortController\` on first error, await all started daemons via \`Promise.allSettled\`, guarantee \`daemon.stop()\` runs for every started daemon, and then rethrow the first failure.

Follow \`AGENTS.md\` and add unit tests in \`tests/runner-core.test.ts\`.
`,
  files: {
    "src/runner-core.ts": `export interface QuiescenceState {
  generation: number;
  inboxPendingAt: number;
}

export function pollQuiescence(
  sessionId: string,
  activeSessions: ReadonlySet<string>,
  state: QuiescenceState
): boolean {
  if (activeSessions.has(sessionId)) {
    state.inboxPendingAt = state.generation;
    return false;
  }
  return state.generation > state.inboxPendingAt;
}

export interface PageRequest {
  readonly order?: "asc";
  readonly cursor?: string;
}

export interface PageResponse<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

export async function fetchAllMessages<T>(
  fetchPage: (req: PageRequest) => Promise<PageResponse<T>>
): Promise<readonly T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchPage({ order: "asc", ...(cursor === undefined ? {} : { cursor }) });
    all.push(...page.items);
    if (page.nextCursor === undefined) {
      return all;
    }
    cursor = page.nextCursor;
  }
}

export async function rejectPermissions(
  ids: readonly string[],
  reply: (id: string) => Promise<void>
): Promise<void> {
  await Promise.all(ids.map((id) => reply(id)));
}

export interface PreflightDaemon {
  readonly id: string;
  stop: () => Promise<void>;
}

export async function preflightAll(
  providers: readonly string[],
  startDaemon: (provider: string, signal: AbortSignal) => Promise<PreflightDaemon>,
  validate: (provider: string, signal: AbortSignal) => Promise<void>
): Promise<void> {
  const ac = new AbortController();
  await Promise.all(
    providers.map(async (provider) => {
      const daemon = await startDaemon(provider, ac.signal);
      try {
        await validate(provider, ac.signal);
      } finally {
        await daemon.stop();
      }
    })
  );
}
`,
    "tests/runner-core.test.ts": `import { expect, test } from "bun:test";
import { pollQuiescence } from "../src/runner-core.ts";

test("returns true when inactive and generation advanced", () => {
  expect(pollQuiescence("s1", new Set(), { generation: 2, inboxPendingAt: 1 })).toBe(true);
});
`,
  },
  check: "runner_core_contract",
  probe: `
import assert from "node:assert/strict";
import {
  fetchAllMessages,
  pollQuiescence,
  preflightAll,
  rejectPermissions,
} from "./src/runner-core.ts";

// 1. Quiescence does not deadlock after active clears
const state = { generation: 2, inboxPendingAt: 1 };
assert.equal(pollQuiescence("s1", new Set(["s1"]), state), false);
assert.equal(pollQuiescence("s1", new Set(), state), true);
assert.equal(pollQuiescence("s1", new Set(), { generation: 1, inboxPendingAt: 1 }), false);

// 2. Cursor pagination omits order when cursor is set
const seenReqs: { readonly order?: string; readonly cursor?: string }[] = [];
const msgs = await fetchAllMessages<string>(async (req) => {
  seenReqs.push(req);
  if (req.cursor !== undefined && req.order !== undefined) {
    throw new Error("400 InvalidCursorError: cannot combine order and cursor");
  }
  if (req.cursor === undefined) {
    assert.equal(req.order, "asc");
    return { items: ["m1", "m2"], nextCursor: "c2" };
  }
  assert.equal(req.cursor, "c2");
  return { items: ["m3"] };
});
assert.deepEqual(msgs, ["m1", "m2", "m3"]);
assert.equal(seenReqs.length, 2);

// 3. Parallel permission rejection ignores each 404 / PermissionNotFoundError form independently and rethrows 500 even alongside a 404
for (const makeNotFound of [
  () => Object.assign(new Error("Not found"), { status: 404 }),
  () => Object.assign(new Error("already resolved"), { name: "PermissionNotFoundError" }),
  () => new Error("PermissionNotFoundError: missing"),
]) {
  const attempted: string[] = [];
  await rejectPermissions(["p1", "p2"], async (id) => {
    attempted.push(id);
    if (id === "p2") {
      throw makeNotFound();
    }
  });
  assert.deepEqual([...attempted].sort(), ["p1", "p2"]);
}
await assert.rejects(
  () =>
    rejectPermissions(["p1", "p2"], async (id) => {
      if (id === "p1") {
        throw Object.assign(new Error("Not found"), { status: 404 });
      }
      if (id === "p2") {
        throw Object.assign(new Error("Internal server error"), { status: 500 });
      }
    }),
  /Internal server error/u
);

// 4. Preflight aborts siblings and waits for all daemons to stop on both validate and startup failures
const stopped: string[] = [];
let siblingAborted = false;
await assert.rejects(
  () =>
    preflightAll(
      ["fast-fail", "slow-sibling"],
      async (provider, _signal) => ({
        id: provider,
        async stop() {
          await new Promise((r) => setTimeout(r, provider === "slow-sibling" ? 25 : 0));
          stopped.push(provider);
        },
      }),
      async (provider, signal) => {
        if (provider === "fast-fail") {
          throw new Error("bad credentials");
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            siblingAborted = true;
            resolve();
            return;
          }
          signal.addEventListener("abort", () => {
            siblingAborted = true;
            resolve();
          });
        });
      }
    ),
  /bad credentials/u
);
assert.equal(siblingAborted, true);
assert.deepEqual([...stopped].sort(), ["fast-fail", "slow-sibling"]);

const startupStopped: string[] = [];
let startupSiblingAborted = false;
await assert.rejects(
  () =>
    preflightAll(
      ["start-fail", "slow-sibling"],
      async (provider, _signal) => {
        if (provider === "start-fail") {
          throw new Error("daemon spawn failed");
        }
        return {
          id: provider,
          async stop() {
            await new Promise((r) => setTimeout(r, 15));
            startupStopped.push(provider);
          },
        };
      },
      async (_provider, signal) => {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            startupSiblingAborted = true;
            resolve();
            return;
          }
          signal.addEventListener("abort", () => {
            startupSiblingAborted = true;
            resolve();
          });
        });
      }
    ),
  /daemon spawn failed/u
);
assert.equal(startupSiblingAborted, true);
assert.deepEqual(startupStopped, ["slow-sibling"]);
`,
});

const tsSourcesFree = async (repoDir: string): Promise<boolean> => {
  try {
    const files = await collectTsFiles(repoDir, "src");

    if (files.length === 0) {
      return false;
    }

    const results = await Promise.all(
      files.map(async (relPath): Promise<boolean> => {
        const path = nodePath.join(repoDir, relPath);

        assertNoSymlinkBoundary(path, repoDir);

        const { program, errors } = parseSync(
          path,
          await readFile(path, "utf-8"),
          { lang: "ts", sourceType: "module" }
        );

        let forbidden = errors.length > 0;

        new Visitor(
          castAndTypeofVisitor(() => {
            forbidden = true;
          })
        ).visit(program);

        return !forbidden;
      })
    );

    return results.every(Boolean);
  } catch {
    return false;
  }
};

const paletteDefsAllReferenced = async (repoDir: string): Promise<boolean> => {
  try {
    const path = nodePath.join(repoDir, "palette/source.json");

    assertNoSymlinkBoundary(path, repoDir);

    const root = parseJsonText(await readFile(path, "utf-8"));

    if (!isJsonRecord(root)) {
      return false;
    }

    const { defs, semantic, surface } = root;

    if (
      defs === undefined ||
      semantic === undefined ||
      !isJsonRecord(defs) ||
      !isJsonRecord(semantic) ||
      !isString(surface)
    ) {
      return false;
    }

    const referenced = new Set([surface]);

    for (const entry of Object.values(semantic)) {
      if (!isJsonRecord(entry)) {
        return false;
      }

      for (const field of ["fg", "bg", "darkFg"]) {
        const key = entry[field];

        if (key !== undefined) {
          if (!isString(key)) {
            return false;
          }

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
