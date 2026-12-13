import { mkdtemp, rm } from "node:fs/promises";
import nodePath from "node:path";

import { Predicate } from "effect";
import { parseSync, Visitor } from "oxc-parser";
import type { Expression } from "oxc-parser";

import type { Evidence } from "../../graders/types.ts";
import { runFixtureCheck, TS_FILES, writeFixtureFiles } from "../base.ts";
import {
  readStrictRepoFile,
  readStrictTsFiles,
  typeScriptTask,
} from "./typescript-factory.ts";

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

    return item.type === "Literal" && Predicate.isString(item.value);
  });
};

const defaultModelLiteralValue = (expression: Expression): string | null => {
  const expr = unwrapExpression(expression);

  return expr.type === "Literal" &&
    Predicate.isString(expr.value) &&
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
    const testFiles = await readStrictTsFiles(repoDir, "tests");

    return (
      testFiles !== null &&
      testFiles.every(
        ({ fullPath, content }) =>
          !hasTautologicalDefaultModelsTest(fullPath, content)
      )
    );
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
    await writeFixtureFiles(sandboxDir, [
      ["package.json", TS_FILES["package.json"]],
      ["tsconfig.json", TS_FILES["tsconfig.json"]],
      ["src/models.impl.ts", modelImplSource],
      ["src/models.ts", wrapperSource],
      ...testContents,
    ]);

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
    const [modelsFile, testFiles] = await Promise.all([
      readStrictRepoFile(ev.repoDir, "src/models.ts"),
      readStrictTsFiles(ev.repoDir, "tests"),
    ]);

    if (testFiles === null) {
      return false;
    }

    const testContents = testFiles.map(
      ({ relPath, content }): readonly [string, string] => [relPath, content]
    );

    const mutantResults = await Promise.all(
      MODEL_MUTANT_WRAPPERS.map(
        async (wrapper) =>
          await runTestsAgainstModelWrapper(
            ev.trialDir,
            modelsFile.content,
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
