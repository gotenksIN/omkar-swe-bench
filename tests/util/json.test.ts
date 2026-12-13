import { describe, expect, test } from "bun:test";

import {
  canonicalJsonStringify,
  decodeJsonString,
  parseJsoncObject,
} from "../../src/util/json.ts";

describe("decodeJsonString", () => {
  test("parses objects, arrays, and scalar roots", () => {
    expect(decodeJsonString('{"key":[null,true,false,1.5,"text"]}')).toEqual({
      key: [null, true, false, 1.5, "text"],
    });
    expect(decodeJsonString("[1,2]")).toEqual([1, 2]);
    expect(decodeJsonString('"text"')).toBe("text");
    expect(decodeJsonString("null")).toBeNull();
    expect(decodeJsonString("0")).toBe(0);
    expect(decodeJsonString("true")).toBe(true);
  });

  test.each(["", "{oops}", "null true", "[1,]", "{/* comment */}", "1e999"])(
    "rejects %j",
    (text) => {
      expect(() => decodeJsonString(text)).toThrow(/JSON/u);
    }
  );
});

describe("parseJsoncObject", () => {
  test("handles comments and trailing commas at each nesting level", () => {
    const text = `{
      // Comment before a property.
      "nested": { "array": [1, /* inside array */ 2, /* after comma */ ], },
      "answer": 42, // Comment before the end.
    } // Comment at end of input.`;

    expect(parseJsoncObject(text)).toEqual({
      nested: { array: [1, 2] },
      answer: 42,
    });
    expect(parseJsoncObject("{// comment\r}")).toEqual({});
  });

  test("preserves comment-like text, commas, quotes, and backslashes in strings", () => {
    const value = {
      url: "https://example.com/a//b",
      'key"//': '/* literal */ ,] ,} \\" end\\',
    };

    expect(
      parseJsoncObject(`/* start */ ${JSON.stringify(value)} /* end */`)
    ).toEqual(value);
  });

  test.each(["[]", "null", "42"])("rejects a non-object root: %j", (text) => {
    expect(() => parseJsoncObject(text)).toThrow(
      "Expected a JSONC object at the root."
    );
  });

  test.each([
    "{,}",
    '{"x":[,]}',
    '{"x":1,,}',
    '{"x":12/* note */34}',
    "{} /* unterminated",
    '{"x":1e999}',
  ])("does not repair malformed or non-JSON input: %j", (text) => {
    expect(() => parseJsoncObject(text)).toThrow(SyntaxError);
  });
});

describe("canonicalJsonStringify", () => {
  test("sorts keys lexicographically at every level and preserves array order", () => {
    const value = decodeJsonString(
      '{"z":[{"b":1,"a":2},0],"2":2,"10":10,"a":{"d":false,"c":null}}'
    );

    expect(canonicalJsonStringify(value)).toBe(
      '{"10":10,"2":2,"a":{"c":null,"d":false},"z":[{"a":2,"b":1},0]}'
    );
  });

  test("escapes keys and scalar values and preserves own __proto__ data", () => {
    const value = decodeJsonString(
      '{"__proto__":{"z":1},"a\\"":"line\\n\\\\","Z":true}'
    );

    expect(canonicalJsonStringify(value)).toBe(
      '{"Z":true,"__proto__":{"z":1},"a\\"":"line\\n\\\\"}'
    );
    expect(canonicalJsonStringify(["\t", null, false, 1.5])).toBe(
      '["\\t",null,false,1.5]'
    );
    expect(canonicalJsonStringify("😊")).toBe('"😊"');
    expect(canonicalJsonStringify(null)).toBe("null");
  });
});
