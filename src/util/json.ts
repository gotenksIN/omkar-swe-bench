import { Schema } from "effect";

export type JsonValue = Schema.Json;

export type JsonObject = Schema.JsonObject;

type JsonArray = readonly JsonValue[];

const decodeJsonValue = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Json)
);

const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject);
const isJsonObjectValue = Schema.is(Schema.JsonObject);

const isJsonArrayValue = (value: JsonValue): value is JsonArray =>
  Array.isArray(value);

export const decodeJsonString = (text: string): JsonValue => {
  try {
    return decodeJsonValue(text);
  } catch (error) {
    throw new SyntaxError("Invalid JSON text.", { cause: error });
  }
};

export const parseJsoncObject = (text: string): JsonObject => {
  let parsed: unknown;

  try {
    parsed = Bun.JSONC.parse(text);
  } catch (error) {
    throw new SyntaxError("Invalid JSONC text.", { cause: error });
  }

  try {
    return decodeJsonObject(parsed);
  } catch (error) {
    throw new SyntaxError("Expected a JSONC object at the root.", {
      cause: error,
    });
  }
};

const compareStrings = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }

  if (left > right) {
    return 1;
  }

  return 0;
};

export const canonicalJsonStringify = (value: JsonValue): string => {
  if (isJsonArrayValue(value)) {
    const entries: string[] = [];

    for (const item of value) {
      entries.push(canonicalJsonStringify(item));
    }

    return `[${entries.join(",")}]`;
  }

  if (isJsonObjectValue(value)) {
    const entries = Object.entries(value).toSorted(([left], [right]) =>
      compareStrings(left, right)
    );

    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJsonStringify(entry)}`).join(",")}}`;
  }

  return JSON.stringify(value);
};
