import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import { Option, Predicate, Schema } from "effect";

import { ensureDir0700, writePrivateFile0600 } from "../util/fs.ts";
import { parseJsoncObject } from "../util/json.ts";
import type { JsonObject, JsonValue } from "../util/json.ts";

const decodeProvidersRecord = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Json)
);

const decodeProviderObject = Schema.decodeUnknownOption(Schema.JsonObject);
const isJsonObjectValue = Schema.is(Schema.JsonObject);

export interface ProviderConfigOptions {
  readonly activeProviderIds: Iterable<string>;
  readonly providersFile?: string;
  readonly dryRun?: boolean;
}

interface ProviderConfig {
  readonly filteredProviders: JsonObject;
  readonly extraRoFiles: readonly string[];
  readonly extraEnvNames: readonly string[];
}

const providerSource = (
  path: string,
  allowSynthetic: boolean
): string | undefined => {
  try {
    return realpathSync(path);
  } catch (error) {
    if (
      allowSynthetic &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return undefined;
    }

    throw new Error(`Cannot resolve the OpenCode providers file at ${path}.`, {
      cause: error,
    });
  }
};

export const loadProviderConfig = ({
  activeProviderIds,
  providersFile,
  dryRun = false,
}: ProviderConfigOptions): ProviderConfig => {
  const home =
    process.env.HOME !== undefined && process.env.HOME.length > 0
      ? process.env.HOME
      : homedir();

  const xdgConfigHome =
    process.env.XDG_CONFIG_HOME !== undefined &&
    process.env.XDG_CONFIG_HOME.length > 0
      ? process.env.XDG_CONFIG_HOME
      : nodePath.join(home, ".config");

  const path = providerSource(
    providersFile ?? nodePath.join(xdgConfigHome, "opencode", "opencode.jsonc"),
    dryRun && providersFile === undefined
  );

  if (path === undefined) {
    return {
      filteredProviders: Object.fromEntries(
        Array.from(activeProviderIds, (id) => [id, {}])
      ),
      extraRoFiles: [],
      extraEnvNames: [],
    };
  }

  if (!statSync(path).isFile()) {
    throw new Error(
      `Expected the OpenCode providers file to be a regular file: ${path}`
    );
  }

  const { providers } = parseJsoncObject(readFileSync(path, "utf-8"));
  const extraRoFiles = new Set<string>();
  const extraEnvNames = new Set<string>();
  const sourceDirectory = nodePath.dirname(path);

  const rewriteTokens = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) {
      return value.map(rewriteTokens);
    }

    if (isJsonObjectValue(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, rewriteTokens(entry)])
      );
    }

    if (!Predicate.isString(value)) {
      return value;
    }

    return value.replaceAll(
      /\{(?<kind>file|env):(?<name>[^{}]+)\}/gu,
      (token: string, kind: string, name: string) => {
        if (kind === "env") {
          extraEnvNames.add(name);

          return token;
        }

        const target = name.startsWith("~/")
          ? nodePath.join(home, name.slice(2))
          : nodePath.resolve(sourceDirectory, name);

        const realPath = realpathSync(target);

        if (!statSync(realPath).isFile()) {
          throw new Error(`Expected a regular file for ${token} in ${path}.`);
        }

        extraRoFiles.add(realPath);

        return `{file:${realPath}}`;
      }
    );
  };

  const providersRecord = decodeProvidersRecord(providers);
  const entries: [string, JsonValue][] = [];

  for (const id of new Set(activeProviderIds)) {
    if (
      Option.isNone(providersRecord) ||
      !Object.hasOwn(providersRecord.value, id)
    ) {
      throw new Error(
        `Missing active provider ${JSON.stringify(id)} in ${path}.`
      );
    }

    const provider = decodeProviderObject(providersRecord.value[id]);

    if (Option.isNone(provider)) {
      throw new Error(
        `Expected provider ${JSON.stringify(id)} in ${path} to be an object.`
      );
    }

    entries.push([id, rewriteTokens(provider.value)]);
  }

  return {
    filteredProviders: Object.fromEntries(entries),
    extraRoFiles: [...extraRoFiles],
    extraEnvNames: [...extraEnvNames],
  };
};

export const writeProviderConfig = (
  trialDir: string,
  { filteredProviders }: ProviderConfig
): string => {
  const configDir = nodePath.join(trialDir, "config", "opencode");
  const path = nodePath.join(configDir, "opencode.jsonc");

  ensureDir0700(configDir);
  writePrivateFile0600(
    path,
    `${JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        providers: filteredProviders,
      },
      null,
      2
    )}\n`
  );

  return path;
};
