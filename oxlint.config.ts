import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";

export default defineConfig({
  options: {
    typeAware: true,
    reportUnusedDisableDirectives: "error",
  },
  env: {
    ...core.env,
    node: true,
  },
  extends: [core, antiSlop],
  jsPlugins: [
    {
      name: "repo",
      specifier: "./oxlint.plugin.mjs",
    },
  ],
  ignorePatterns: [
    ...(core.ignorePatterns ?? []),
    ".agent/**",
    ".agents/**",
    ".claude/**",
    ".codex/**",
    ".continue/**",
    ".cursor/**",
    ".gemini/**",
    ".opencode/**",
    ".pi/**",
    ".roo/**",
    ".windsurf/**",
    "artifacts/**",
    "results/**",
    "_site/**",
  ],
  rules: {
    "repo/no-unknown-property-types": "error",
    "repo/no-direct-process-env-mutation": "error",
  },
  overrides: [
    {
      files: ["src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "typescript",
                message:
                  "typescript 7 (tsgo) exposes no JS compiler AST API; use oxc-parser.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["tests/**/*.test.ts"],
      rules: {
        "repo/no-test-silent-early-return": "error",
      },
    },
    {
      files: ["tests/helpers/env.ts"],
      rules: {
        "repo/no-direct-process-env-mutation": "off",
      },
    },
  ],
});
