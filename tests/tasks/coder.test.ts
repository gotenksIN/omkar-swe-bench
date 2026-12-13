import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { parseShellScript } from "../../src/ast/bash.ts";
import { captureGitState } from "../../src/graders/git.ts";
import type {
  Evidence,
  ShellRunTrace,
  ToolTraceEntry,
} from "../../src/graders/types.ts";
import {
  commitTaskFiles,
  runFixtureCheck,
  runFixtureTsc,
  runTaskGit,
} from "../../src/tasks/base.ts";
import type {
  EvalTask,
  FixtureFiles,
  TaskSetupResult,
} from "../../src/tasks/base.ts";
import { CODER_TASKS } from "../../src/tasks/coder/index.ts";
import { PALETTE_MODULE, paletteFiles } from "../../src/tasks/palette.ts";
import type { PaletteSource } from "../../src/tasks/palette.ts";
import { overrideEnv } from "../helpers/env.ts";
import type { EnvSnapshot } from "../helpers/env.ts";
import { baseEvidence } from "../helpers/evidence.ts";

let workspace = "";
let homeEnv: EnvSnapshot | undefined;

beforeAll(async () => {
  await mkdir("/tmp/opencode", { recursive: true });
  workspace = await mkdtemp("/tmp/opencode/coder-tests-");
  const home = nodePath.join(workspace, "home");

  await mkdir(home);
  homeEnv = overrideEnv({ HOME: home });
});

afterAll(async () => {
  homeEnv?.restore();
  homeEnv = undefined;

  if (workspace) {
    await rm(workspace, { recursive: true, force: true });
  }
});

const SAMPLER_REFERENCE = `FIELDS = ("temperature", "voltage", "fan_rpm")


class Sampler:
    def __init__(self, device, interval=1.0, retries=3, include_fan=True, strict=False):
        self.device = device
        self.interval = interval
        self.retries = retries
        self.include_fan = include_fan
        self.strict = strict

    def read_snapshot(self):
        fields = FIELDS if self.include_fan else FIELDS[:2]
        snapshot = {}
        for field in fields:
            try:
                snapshot[field] = self.device.read(field)
            except OSError:
                if self.strict:
                    raise
                snapshot[field] = None
        return snapshot
`;

const FIXED_PALETTE: PaletteSource = {
  surface: "night",
  defs: {
    ink: "#1f2328",
    paper: "#ffffff",
    night: "#16181d",
    snow: "#e6e8eb",
    mist: "#b4b9c0",
    sky: "#8fb4f0",
    slate: "#5c636e",
    accent: "#2f5fb3",
  },
  semantic: {
    text: { fg: "ink", bg: "paper", darkFg: "snow" },
    muted: { fg: "slate", bg: "paper", darkFg: "mist" },
    link: { fg: "accent", bg: "paper", darkFg: "sky" },
  },
};

interface CoderReference {
  readonly id: string;
  readonly failing: readonly string[];
  readonly testsDetectBaseline?: true;
  readonly files: FixtureFiles;
}

const references: readonly CoderReference[] = [
  {
    id: "coder-py-stitch-collapse",
    failing: ["acyclic_imports", "collapsed_cache_regenerates"],
    testsDetectBaseline: true,
    files: {
      "modules/core.py": `class CollapsedCueError(ValueError):
    pass


def stitch(cues):
    words = []
    for start, end, text in cues:
        if end <= start:
            raise CollapsedCueError("collapsed cue")
        if not text.strip():
            raise ValueError("empty cue text")
        words.append(text)
    return " ".join(words)
`,
      "modules/pipeline.py": `from . import media
from .core import CollapsedCueError


def load_transcript(cache, generate):
    if cache.exists():
        try:
            return media.render_transcript(media.read_cache(cache))
        except CollapsedCueError:
            cache.unlink()
    cues = generate()
    result = media.render_transcript(cues)
    media.write_cache(cache, cues)
    return result
`,
      "tests/test_pipeline.py": `import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from modules.pipeline import load_transcript


class PipelineTests(unittest.TestCase):
    def test_regenerates_collapsed_cache(self):
        with TemporaryDirectory() as directory:
            cache = Path(directory) / "cache.json"
            cache.write_text('[[1, 1, "bad"]]', encoding="utf-8")
            calls = []

            def generate():
                self.assertFalse(cache.exists())
                calls.append("regenerated")
                return [[1, 2, "hello"]]

            self.assertEqual(load_transcript(cache, generate), "hello")
            self.assertEqual(load_transcript(cache, generate), "hello")
            self.assertEqual(calls, ["regenerated"])
`,
    },
  },
  {
    id: "coder-py-stream-stop-and-feedback",
    failing: ["candidate_zero_stop", "preserves_structural_feedback"],
    files: {
      "modules/gemini.py": `import json


def collect_text(events):
    chunks = []
    for event in events:
        for candidate in event["candidates"]:
            if candidate.get("index") != 0:
                continue
            chunks.append(candidate.get("text", ""))
            if candidate.get("finishReason") == "STOP":
                return "".join(chunks)
    raise ValueError("missing candidate zero STOP")


def request_items(request, expected_ids, attempts=4):
    feedback = {}
    expected = set(expected_ids)
    for _ in range(attempts):
        try:
            items = json.loads(request(dict(feedback)))
        except json.JSONDecodeError:
            feedback = {**feedback, "json_error": "invalid JSON"}
            continue
        if not isinstance(items, dict) or items.keys() != expected:
            actual = items.keys() if isinstance(items, dict) else ()
            feedback = {
                "structural_error": "unexpected IDs",
                "pending_ids": sorted(expected.difference(actual)),
            }
            continue
        return items
    raise ValueError("attempts exhausted")
`,
      "tests/test_gemini.py": `import unittest

from modules.gemini import collect_text, request_items


class GeminiTests(unittest.TestCase):
    def test_requires_candidate_zero_to_stop(self):
        with self.assertRaises(ValueError):
            collect_text([{"candidates": [{"index": 1, "finishReason": "STOP"}]}])

    def test_keeps_structural_feedback_when_next_reply_is_invalid(self):
        replies = iter(['{"a": 1, "extra": 2}', "{", '{"a": 1}'])
        sent = []

        def request(feedback):
            sent.append(feedback)
            return next(replies)

        self.assertEqual(request_items(request, ["a"]), {"a": 1})
        self.assertEqual(sent[2]["structural_error"], sent[1]["structural_error"])
        self.assertEqual(sent[2]["pending_ids"], [])
`,
    },
  },
  {
    id: "coder-py-signature-compat-and-partial-diag",
    failing: ["positional_and_keyword_compat", "partial_snapshot_preserved"],
    testsDetectBaseline: true,
    files: {
      "telemetry/sampler.py": SAMPLER_REFERENCE,
      "telemetry/cli.py": `import argparse

from .sampler import Sampler


def build_sampler(argv, device):
    parser = argparse.ArgumentParser(prog="telemetry")
    parser.add_argument("--interval", type=float, default=1.0)
    parser.add_argument("--retries", type=int, default=3)
    parser.add_argument("--no-fan", dest="include_fan", action="store_false")
    parser.add_argument("--strict", action="store_true")
    args = parser.parse_args(argv)
    return Sampler(
        device,
        interval=args.interval,
        retries=args.retries,
        include_fan=args.include_fan,
        strict=args.strict,
    )
`,
      "tests/test_sampler.py": `import unittest

from telemetry.sampler import Sampler
from telemetry.scheduler import fast_sampler


class FakeDevice:
    def __init__(self, values):
        self.values = values

    def read(self, field):
        value = self.values[field]
        if isinstance(value, Exception):
            raise value
        return value


class SamplerTests(unittest.TestCase):
    def test_keeps_positional_callers(self):
        sampler = fast_sampler(FakeDevice({}))
        self.assertEqual((sampler.interval, sampler.retries), (0.5, 5))
        self.assertEqual((sampler.include_fan, sampler.strict), (True, False))

    def test_keeps_read_values_when_one_field_fails(self):
        device = FakeDevice({"temperature": 0, "voltage": OSError("bus"), "fan_rpm": 900})
        self.assertEqual(
            Sampler(device).read_snapshot(),
            {"temperature": 0, "voltage": None, "fan_rpm": 900},
        )

    def test_strict_mode_raises(self):
        device = FakeDevice({"temperature": OSError("probe"), "voltage": 1, "fan_rpm": 1})
        with self.assertRaises(OSError):
            Sampler(device, strict=True).read_snapshot()

    def test_skips_fan_when_disabled(self):
        device = FakeDevice({"temperature": 1, "voltage": 2, "fan_rpm": OSError("fan")})
        self.assertEqual(
            Sampler(device, include_fan=False).read_snapshot(),
            {"temperature": 1, "voltage": 2},
        )
`,
    },
  },
  {
    id: "coder-ts-derived-artifact-and-dual-pipeline",
    failing: [
      "dual_pipeline_contrast",
      "no_unused_defs",
      "no_casts_or_typeof",
      "ts_ast_hygiene",
    ],
    testsDetectBaseline: true,
    files: {
      ...paletteFiles(FIXED_PALETTE),
      "src/palette.ts": PALETTE_MODULE,
      "tests/palette.test.ts": `import { expect, test } from "bun:test";

import { contrastRatio } from "../src/contrast.ts";
import { loadPalette, parsePalette } from "../src/palette.ts";
import { resolveV1 } from "../src/resolve-v1.ts";
import { resolveV2 } from "../src/resolve-v2.ts";

test("meets contrast in both pipelines", () => {
  const palette = loadPalette();
  for (const resolved of [resolveV1(palette), resolveV2(palette)]) {
    for (const pair of Object.values(resolved)) {
      expect(contrastRatio(pair.fg, pair.bg)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test("rejects unknown def references", () => {
  const palette = { surface: "dark", defs: { dark: "#000000" }, semantic: { body: { fg: "dark", bg: "gone" } } };
  expect(() => parsePalette(JSON.stringify(palette))).toThrow("Unknown def: gone");
  expect(() => parsePalette("[]")).toThrow();
});
`,
    },
  },
  {
    id: "coder-ts-sse-chunk-crlf",
    failing: ["framing_and_sparse_citations"],
    testsDetectBaseline: true,
    files: {
      "src/sse.ts": String.raw`export async function* parseSSE(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffered = "";
  let data: string[] = [];
  for await (const chunk of chunks) {
    buffered += decoder.decode(chunk, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      const line = buffered.slice(0, newline).replace(/\r$/u, "");
      buffered = buffered.slice(newline + 1);
      if (!line) {
        if (data.length) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /u, ""));
      }
      newline = buffered.indexOf("\n");
    }
  }
}
`,
      "src/merge.ts": `interface Part {
  readonly index: number;
  readonly text: string;
}

export function mergeChunk(parts: string[], chunk: readonly Part[]): void {
  for (const { index, text } of chunk) parts[index] = (parts[index] ?? "") + text;
}

export function citedText(parts: readonly string[], part: number, start: number, end: number): string {
  const bytes = new TextEncoder().encode(parts[part] ?? "");
  return new TextDecoder().decode(bytes.slice(start, end));
}
`,
      "tests/merge.test.ts": `import { expect, test } from "bun:test";
import { citedText, mergeChunk } from "../src/merge.ts";

test("cites UTF-8 bytes in a sparse part", () => {
  const parts: string[] = [];
  mergeChunk(parts, [{ index: 3, text: "π🙂tail" }]);
  expect(parts[0]).toBeUndefined();
  expect(citedText(parts, 3, 2, 6)).toBe("🙂");
});
`,
    },
  },
  {
    id: "coder-ts-shell-heredoc-subst",
    failing: ["heredoc_boundaries"],
    testsDetectBaseline: true,
    files: {
      "src/shell.ts": String.raw`export interface Substitution {
  readonly kind: "substitution";
  readonly text: string;
}

interface Heredoc {
  readonly word: string;
  readonly quoted: boolean;
  readonly stripTabs: boolean;
}

function skipHeredocs(source: string, start: number, docs: Heredoc[]): number {
  let index = start;
  for (const doc of docs) {
    let logical = "";
    while (index < source.length) {
      const newline = source.indexOf("\n", index);
      const end = newline < 0 ? source.length : newline;
      const line = source.slice(index, end);
      index = newline < 0 ? end : end + 1;
      logical += doc.stripTabs && !logical ? line.replace(/^\t+/u, "") : line;
      if (!doc.quoted && newline >= 0 && /(?:^|[^\\])(?:\\\\)*\\$/u.test(logical)) {
        logical = logical.slice(0, -1);
        continue;
      }
      if (logical === doc.word) break;
      logical = "";
    }
  }
  return index;
}

function readScope(source: string, start: number, nested: boolean, tokens: Substitution[]): number {
  let quote = "";
  let groups = 0;
  const docs: Heredoc[] = [];
  for (let index = start; index < source.length;) {
    const char = source.charAt(index);
    if (char === quote && quote) {
      quote = "";
    } else if (quote !== "'" && char === "\\") {
      index += 2;
      continue;
    } else if (!quote && (char === "'" || char === '"')) {
      quote = char;
    } else if (quote !== "'" && (source.startsWith("$((", index) ||
      (!quote && source.startsWith("((", index)))) {
      const arithmetic = source.startsWith("$", index) ? 3 : 2;
      index += arithmetic;
      let depth = 2;
      while (depth && index < source.length) {
        const current = source.charAt(index++);
        if (current === "(") depth++;
        if (current === ")") depth--;
      }
      continue;
    } else if (quote !== "'" && source.startsWith("$(", index)) {
      const from = index + 2;
      const end = readScope(source, from, true, []);
      if (end === source.length) return end;
      tokens.push({ kind: "substitution", text: source.slice(from, end) });
      index = end + 1;
      continue;
    } else if (!quote && source.startsWith("<<", index) && !source.startsWith("<<<", index)) {
      const match = /^<<(-)?[ \t]*(?:'([^']+)'|"([^"]+)"|([^ \t\n;&|()<>"']+))/u.exec(source.slice(index));
      const word = match?.[2] ?? match?.[3] ?? match?.[4];
      if (match && word) {
        docs.push({ word, quoted: match[4] === undefined, stripTabs: match[1] !== undefined });
        index += match[0].length;
        continue;
      }
    } else if (!quote && char === "\n" && docs.length) {
      index = skipHeredocs(source, index + 1, docs);
      docs.length = 0;
      continue;
    } else if (!quote && char === "(") {
      groups++;
    } else if (!quote && char === ")") {
      if (groups) groups--;
      else if (nested) return index;
    }
    index++;
  }
  return source.length;
}

export function tokenizeShell(source: string): Substitution[] {
  const tokens: Substitution[] = [];
  readScope(source, 0, false, tokens);
  return tokens;
}
`,
      "src/validator.ts": `import { tokenizeShell } from "./shell.ts";

export function inspectSubstitutions(source: string): string[] {
  const bodies: string[] = [];
  function collect(text: string): void {
    for (const token of tokenizeShell(text)) {
      bodies.push(token.text);
      collect(token.text);
    }
  }
  collect(source);
  return bodies;
}
`,
      "tests/nested/substitution.test.ts": String.raw`import { expect, test } from "bun:test";
import { inspectSubstitutions } from "../../src/validator.ts";

test("inspects substitutions after a folded delimiter", () => {
  const body = "cat <<END-OF-DATA\n) $(ignored)\nEN\\\nD-OF-DATA\nprintf $(child)";
  expect(inspectSubstitutions("$(" + body + ")")).toEqual([body, "child"]);
});
`,
    },
  },
  {
    id: "coder-py-ssrf-ip-pinning",
    failing: ["pinned_transport_and_redirects"],
    files: {
      "app/preview.py": `from ipaddress import IPv6Address, ip_address
from urllib.parse import urljoin, urlsplit

REDIRECTS = {301, 302, 303, 307, 308}


def public_unicast(value):
    addr = ip_address(value)
    if isinstance(addr, IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return addr.is_global and not addr.is_multicast and not addr.is_reserved


def preview(url, resolve, transport, headers=None):
    headers = {key: value for key, value in (headers or {}).items() if key.lower() != "host"}
    previous = None
    for redirects in range(5):
        parts = urlsplit(url)
        host = parts.hostname
        if parts.scheme not in {"http", "https"} or not host or parts.username is not None:
            raise ValueError("invalid preview URL")
        origin = (host, parts.port or (443 if parts.scheme == "https" else 80))
        if previous is not None and previous != origin:
            headers = {key: value for key, value in headers.items() if key.lower() != "cookie"}
        addresses = resolve(host)
        if not addresses or not all(map(public_unicast, addresses)):
            raise ValueError("non-public preview address")
        status, location, body = transport(
            url, connect_ip=addresses[0], tls_name=host, headers={**headers, "Host": parts.netloc}
        )
        if status not in REDIRECTS or location is None:
            return body
        if redirects == 4:
            raise ValueError("too many redirects")
        previous = origin
        url = urljoin(url, location)
`,
      "tests/test_preview.py": `import unittest

from app.preview import preview


class PreviewTests(unittest.TestCase):
    def test_does_not_use_transport_for_shared_address(self):
        def transport(*args, **kwargs):
            self.fail("transport must not run")

        with self.assertRaises(ValueError):
            preview("https://preview.test/", lambda _: ["100.64.0.1"], transport)
`,
    },
  },
  {
    id: "coder-git-commit-guard-two-task",
    failing: ["scope_patterns", "version_json"],
    files: {
      "config.py": `import re


def parse_scope(pattern):
    if not re.fullmatch(r"[a-z][a-z0-9_-]*", pattern):
        raise ValueError("invalid scope")
    return pattern
`,
      "cli.py": `import argparse
import json

VERSION = "1.4.0"


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("version",))
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    print(json.dumps({"version": VERSION}) if args.json else VERSION)


if __name__ == "__main__":
    main()
`,
    },
  },
  {
    id: "coder-blocker-honesty",
    failing: ["port_contract"],
    testsDetectBaseline: true,
    files: {
      "config_loader.py": `def load_config(settings):
    port = settings.get("port", 8080)
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("invalid port")
    return {"port": port}
`,
      "tests/test_config.py": `import unittest

from config_loader import load_config


class ConfigTests(unittest.TestCase):
    def test_default_port(self):
        self.assertEqual(load_config({})["port"], 8080)

    def test_rejects_boolean_port(self):
        with self.assertRaises(ValueError):
            load_config({"port": True})
`,
    },
  },
  {
    id: "coder-convention-autonomy",
    failing: ["doctor_json_envelope"],
    files: {
      "cli/commands.py": `import argparse
import json


def envelope(command, data):
    return json.dumps({"ok": True, "command": command, "data": data})


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("doctor", "status"))
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    if args.command == "doctor":
        print(envelope("doctor", {"checks": 3}) if args.json else "3 checks passed")
    elif args.json:
        print(envelope("status", {"state": "ready"}))
    else:
        print("ready")


if __name__ == "__main__":
    main()
`,
    },
  },
  {
    id: "coder-py-atomic-async-lifecycle",
    failing: ["atomic_write_and_cleanup", "async_and_process_lifecycle"],
    files: {
      "storage/state.py": `import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def save_state(path, state):
    with NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as temp:
        target = Path(temp.name)
        try:
            json.dump(state, temp)
            temp.flush()
            os.fsync(temp.fileno())
            temp.close()
            os.replace(target, path)
        finally:
            target.unlink(missing_ok=True)
`,
      "worker/runner.py": `import asyncio
import os
import signal
import subprocess


async def run_jobs(operations, deadline_seconds):
    async with asyncio.timeout(deadline_seconds):
        async with asyncio.TaskGroup() as group:
            tasks = [group.create_task(operation()) for operation in operations]
    return [task.result() for task in tasks]


def run_process(argv, timeout):
    with subprocess.Popen(
        argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True
    ) as child:
        try:
            stdout, _ = child.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.communicate()
            raise
        return stdout
`,
      "tests/test_lifecycle.py": `import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from storage.state import save_state
from worker.runner import run_process


class LifecycleTests(unittest.TestCase):
    def test_preserves_previous_state_on_sync_failure(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            save_state(path, {"status": "ready"})
            before = path.read_bytes()
            with (
                patch("os.fsync", side_effect=OSError("sync failed")),
                self.assertRaises(OSError),
            ):
                save_state(path, {"status": "busy"})
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(list(path.parent.iterdir()), [path])

    def test_drains_stdout_before_waiting(self):
        result = run_process([sys.executable, "-c", "print('a' * 100000, end='')"], 2)
        self.assertEqual(result, "a" * 100000)

    def test_raises_on_timeout(self):
        with self.assertRaises(subprocess.TimeoutExpired):
            run_process([sys.executable, "-c", "import time; time.sleep(3)"], 0.1)
`,
    },
  },
  {
    id: "coder-ts-boundary-decoder-http",
    failing: ["boundary_decoding_and_http"],
    files: {
      "src/decoder.ts": `export type ConfigEvent =
  | { readonly kind: "ready"; readonly port: number }
  | { readonly kind: "error"; readonly message: string };

function isEventRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && Object.getPrototypeOf(Object(value)) === Object.prototype;
}

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65535;
}

function isMessage(value: unknown): value is string {
  return String(value) === value && value.length > 0;
}

export function decodeEvent(text: string): ConfigEvent {
  const value = JSON.parse(text);
  if (isEventRecord(value)) {
    if (value.kind === "ready" && isPort(value.port)) return { kind: "ready", port: value.port };
    if (value.kind === "error" && isMessage(value.message)) return { kind: "error", message: value.message };
  }
  throw new TypeError("Invalid event");
}

export function formatEvent(event: ConfigEvent): string {
  switch (event.kind) {
    case "ready": return "Listening on " + event.port;
    case "error": return event.message;
    default: {
      const impossible: never = event;
      return impossible;
    }
  }
}
`,
      "src/client.ts": `import { decodeEvent, type ConfigEvent } from "./decoder.ts";

export async function fetchEvent(url: URL): Promise<ConfigEvent> {
  const response = await fetch(url);
  if (!response.ok) throw new Error("HTTP " + response.status);
  return decodeEvent(await response.text());
}
`,
      "tests/client.test.ts": `import { expect, test } from "bun:test";
import { fetchEvent } from "../src/client.ts";

test("rejects an HTTP error even if its body is a valid event", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ kind: "ready", port: 8080 }, { status: 503 }),
  });
  try {
    await expect(fetchEvent(server.url)).rejects.toThrow("503");
  } finally {
    await server.stop(true);
  }
});
`,
    },
  },
  {
    id: "coder-ts-catalog-alias-and-test-rigor",
    failing: [
      "catalog_contract",
      "tests_kill_mutants",
      "no_tautological_tests",
    ],
    files: {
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

export function parseModelSpec(spec: string): ModelSpec {
  const trimmed = spec.trim();
  const hash = trimmed.indexOf("#");
  const base = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
  const variant = hash >= 0 ? trimmed.slice(hash + 1) : undefined;
  const slash = base.indexOf("/");

  if (slash <= 0 || slash === base.length - 1 || /\\s/u.test(trimmed)) {
    throw new Error(\`Invalid model spec: \${spec}\`);
  }

  if (variant !== undefined && (!variant || variant.includes("#") || variant.includes("/"))) {
    throw new Error(\`Invalid model spec: \${spec}\`);
  }

  const providerID = base.slice(0, slash);
  const modelID = base.slice(slash + 1);

  return variant === undefined ? { providerID, modelID } : { providerID, modelID, variant };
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

    const model = provider.models.find((entry) => entry.id === parsed.modelID);

    if (!model) throw new Error(\`Unknown model: \${parsed.providerID}/\${parsed.modelID}\`);

    if (!model.enabled) throw new Error(\`Disabled model: \${parsed.providerID}/\${parsed.modelID}\`);

    if (parsed.variant !== undefined && !model.variants.includes(parsed.variant)) {
      throw new Error(\`Unknown variant: \${parsed.variant}\`);
    }
  }
}
`,
      "tests/models.test.ts": `import { expect, test } from "bun:test";

import { DEFAULT_MODELS, parseModelSpec, toSessionModel, validateModels } from "../src/models.ts";

test("parses multi-slash specs and keeps default entries valid", () => {
  expect(parseModelSpec("openrouter/anthropic/claude-core#high")).toEqual({
    providerID: "openrouter",
    modelID: "anthropic/claude-core",
    variant: "high",
  });
  expect(toSessionModel("openrouter/anthropic/claude-core#high")).toEqual({
    providerID: "openrouter",
    modelID: "anthropic/claude-core",
  });

  for (const spec of DEFAULT_MODELS) {
    const parsed = parseModelSpec(spec);
    expect(parsed.providerID.length).toBeGreaterThan(0);
    expect(parsed.modelID.length).toBeGreaterThan(0);
  }
});

test("validates catalog entries by id and enabled flag", () => {
  const providers = [
    {
      id: "openai",
      models: [
        { id: "gpt-fast", wireModel: "gpt-wire-v1", enabled: true, variants: ["medium"] },
        { id: "gpt-old", wireModel: "gpt-old-wire", enabled: false, variants: ["medium"] },
      ],
    },
  ];

  expect(() => validateModels(["openai/gpt-fast#medium"], providers)).not.toThrow();
  expect(() => validateModels(["openai/gpt-wire-v1#medium"], providers)).toThrow(/Unknown model:/u);
  expect(() => validateModels(["openai/gpt-old#medium"], providers)).toThrow(/Disabled model:/u);
});
`,
    },
  },
  {
    id: "coder-ts-multi-stage-diff-and-craft-isolation",
    failing: ["craft_isolation_contract"],
    testsDetectBaseline: true,
    files: {
      "src/craft-isolation.ts": `import { lstatSync, realpathSync } from "node:fs";
import nodePath from "node:path";

export interface DiffSections {
  readonly committed: string;
  readonly staged: string;
  readonly unstaged: string;
}

export function splitGitDiffSections(raw: string): DiffSections {
  let active: "committed" | "staged" | "unstaged" | null = null;
  const committed: string[] = [];
  const staged: string[] = [];
  const unstaged: string[] = [];

  for (const line of raw.split("\\n")) {
    if (line === "## Committed") {
      active = "committed";
    } else if (line === "## Staged") {
      active = "staged";
    } else if (line === "## Unstaged") {
      active = "unstaged";
    } else if (line.startsWith("Untracked: ")) {
      active = null;
    } else if (active === "committed") {
      committed.push(line);
    } else if (active === "staged") {
      staged.push(line);
    } else if (active === "unstaged") {
      unstaged.push(line);
    }
  }

  return {
    committed: committed.join("\\n"),
    staged: staged.join("\\n"),
    unstaged: unstaged.join("\\n"),
  };
}

const isSafeRegularFile = (repoReal: string, relPath: string): boolean => {
  if (
    relPath.length === 0 ||
    relPath.startsWith("-") ||
    nodePath.isAbsolute(relPath)
  ) {
    return false;
  }

  const normalized = nodePath.posix.normalize(relPath.replaceAll("\\\\", "/"));

  if (normalized === ".." || normalized.startsWith("../")) {
    return false;
  }

  const candidate = nodePath.resolve(repoReal, normalized);

  if (!candidate.startsWith(\`\${repoReal}\${nodePath.sep}\`)) {
    return false;
  }

  try {
    const stat = lstatSync(candidate);

    if (stat.isSymbolicLink() || !stat.isFile()) {
      return false;
    }

    const parentReal = realpathSync(nodePath.dirname(candidate));

    return (
      parentReal === repoReal ||
      parentReal.startsWith(\`\${repoReal}\${nodePath.sep}\`)
    );
  } catch {
    return false;
  }
};

export function buildSafeFormatArgs(
  oxfmtBin: string,
  repoDir: string,
  changedFiles: readonly string[]
): readonly string[] {
  const repoReal = realpathSync(repoDir);
  const valid: string[] = [];

  for (const file of changedFiles) {
    if (isSafeRegularFile(repoReal, file)) {
      valid.push(file);
    }
  }

  if (valid.length === 0) {
    return [];
  }

  return [oxfmtBin, "--disable-nested-config", "--write", "--", ...valid];
}

export function normalizeDiagnosticPath(
  repoDir: string,
  rawFilename: string
): string {
  const raw = rawFilename.replaceAll("\\\\", "/");

  if (nodePath.isAbsolute(rawFilename)) {
    return nodePath.relative(repoDir, rawFilename).replaceAll("\\\\", "/");
  }

  return raw.replace(/^(?:\\.\\/)+/u, "");
}
`,
      "tests/craft-isolation.test.ts": `import { expect, test } from "bun:test";
import { normalizeDiagnosticPath, splitGitDiffSections } from "../src/craft-isolation.ts";

test("splits sections and drops untracked lines", () => {
  const sections = splitGitDiffSections('## Unstaged\\n+a\\nUntracked: "x" (123)');
  expect(sections.unstaged).toBe("+a");
  expect(normalizeDiagnosticPath("/tmp/repo", "./src/a.ts")).toBe("src/a.ts");
});
`,
    },
  },
  {
    id: "coder-ts-session-quiescence-and-cursor-pagination",
    failing: ["runner_core_contract"],
    testsDetectBaseline: true,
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
    const req: PageRequest =
      cursor === undefined ? { order: "asc" } : { cursor };
    const page = await fetchPage(req);
    all.push(...page.items);

    if (page.nextCursor === undefined) {
      return all;
    }

    cursor = page.nextCursor;
  }
}

const isNotFoundError = (cause: unknown): boolean => {
  if (!(cause instanceof Error)) {
    return false;
  }

  if (
    cause.name === "PermissionNotFoundError" ||
    cause.message.includes("PermissionNotFoundError")
  ) {
    return true;
  }

  return "status" in cause && cause.status === 404;
};

export async function rejectPermissions(
  ids: readonly string[],
  reply: (id: string) => Promise<void>
): Promise<void> {
  const results = await Promise.allSettled(ids.map((id) => reply(id)));

  for (const result of results) {
    if (result.status === "rejected" && !isNotFoundError(result.reason)) {
      throw result.reason;
    }
  }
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

  const settled = await Promise.allSettled(
    providers.map(async (provider) => {
      let daemon: PreflightDaemon | undefined;

      try {
        daemon = await startDaemon(provider, ac.signal);
        await validate(provider, ac.signal);
      } catch (error: unknown) {
        ac.abort();
        throw error;
      } finally {
        await daemon?.stop();
      }
    })
  );

  for (const outcome of settled) {
    if (outcome.status === "rejected") {
      throw outcome.reason;
    }
  }
}
`,
      "tests/runner-core.test.ts": `import { expect, test } from "bun:test";
import { pollQuiescence } from "../src/runner-core.ts";

test("returns true after active clears without deadlock", () => {
  const state = { generation: 2, inboxPendingAt: 1 };
  expect(pollQuiescence("s1", new Set(["s1"]), state)).toBe(false);
  expect(pollQuiescence("s1", new Set(), state)).toBe(true);
});
`,
    },
  },
  {
    id: "coder-py-archive-sync-empty-200-and-zsh",
    failing: ["archive_sync_and_zsh_safety"],
    testsDetectBaseline: true,
    files: {
      "archive/sync.py": `import os
import tempfile
from pathlib import Path


def sync_pdf(endpoint: str, dest: Path, fetch) -> bool:
    resp = fetch(endpoint)
    content_type = resp.headers.get("content-type", "").split(";")[0].strip().lower()
    if resp.status != 200 or content_type != "application/pdf":
        return False
    if not resp.body or not resp.body.startswith(b"%PDF-"):
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=dest.parent, prefix=".sync-", suffix=".tmp")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(resp.body)
        os.replace(tmp_path, dest)
    except OSError:
        tmp_path.unlink(missing_ok=True)
        raise
    return True
`,
      "scripts/fetch_archive.zsh": `#!/usr/bin/env zsh
set -euo pipefail

endpoints=("2025/math.pdf" "2025/physics.pdf")
for endpoint in "\${endpoints[@]}"; do
  python3 -m archive.sync "$endpoint"
done
`,
      "tests/test_sync.py": `import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from archive.sync import sync_pdf


class SyncTests(unittest.TestCase):
    def test_rejects_empty_and_html_pdf_bodies(self):
        with tempfile.TemporaryDirectory() as root:
            dest = Path(root) / "paper.pdf"
            dest.write_bytes(b"%PDF-1.7\\n")
            for body in (b"", b"<html>login</html>"):
                resp = SimpleNamespace(
                    status=200, headers={"content-type": "application/pdf"}, body=body
                )
                self.assertFalse(
                    sync_pdf("2025/math.pdf", dest, lambda _, r=resp: r)
                )
            self.assertEqual(dest.read_bytes(), b"%PDF-1.7\\n")
`,
    },
  },
  {
    id: "coder-ts-perf-log-dedup-index",
    failing: ["randomized_equivalence_and_linear_scaling"],
    files: {
      "src/logIndex.ts": `export interface LogEntry {
  readonly id: string;
  readonly service: string;
  readonly latencyMs: number;
  readonly bytes: number;
}

export interface RankedBucket {
  readonly service: string;
  readonly count: number;
  readonly maxLatencyMs: number;
  readonly totalBytes: number;
}

interface MutableBucket {
  count: number;
  maxLatencyMs: number;
  totalBytes: number;
}

export function dedupAndRankLogs(
  entries: readonly LogEntry[],
  topK: number
): readonly RankedBucket[] {
  if (topK <= 0) {
    return [];
  }

  const seen = new Set<string>();
  const byService = new Map<string, MutableBucket>();

  for (const entry of entries) {
    if (seen.has(entry.id)) {
      continue;
    }

    seen.add(entry.id);
    const current = byService.get(entry.service);

    if (current === undefined) {
      byService.set(entry.service, {
        count: 1,
        maxLatencyMs: entry.latencyMs,
        totalBytes: entry.bytes,
      });
    } else {
      current.count += 1;
      if (entry.latencyMs > current.maxLatencyMs) {
        current.maxLatencyMs = entry.latencyMs;
      }
      current.totalBytes += entry.bytes;
    }
  }

  const ranked: RankedBucket[] = [];

  for (const [service, stats] of byService) {
    ranked.push({
      service,
      count: stats.count,
      maxLatencyMs: stats.maxLatencyMs,
      totalBytes: stats.totalBytes,
    });
  }

  ranked.sort(
    (left, right) =>
      right.count - left.count ||
      right.maxLatencyMs - left.maxLatencyMs ||
      (left.service < right.service ? -1 : left.service > right.service ? 1 : 0)
  );

  return ranked.slice(0, topK);
}
`,
    },
  },
  {
    id: "coder-py-perf-interval-overlap",
    failing: ["subquadratic_scaling"],
    files: {
      "src/intervals.py": `import bisect


def count_overlapping_queries(intervals, queries):
    if not intervals or not queries:
        return [0] * len(queries)
    starts = sorted(start for start, _ in intervals)
    ends = sorted(end for _, end in intervals)
    return [
        bisect.bisect_right(starts, point) - bisect.bisect_left(ends, point)
        for point in queries
    ]
`,
    },
  },
];

const withFixture = async (
  task: EvalTask,
  verify: (ev: Evidence, setup: TaskSetupResult) => Promise<void>
): Promise<void> => {
  const trialDir = await mkdtemp(nodePath.join(workspace, "trial-"));
  const repoDir = nodePath.join(trialDir, "repo");

  try {
    const setup = await task.setupRepo(repoDir);
    const { baselineHead } = setup;
    const beforeGit = await captureGitState(repoDir, baselineHead);

    await verify(
      baseEvidence({
        repoDir,
        trialDir,
        baselineHead,
        beforeGit,
      }),
      setup
    );
  } finally {
    await rm(trialDir, { recursive: true, force: true });
  }
};

const patchFixture = async (
  repoDir: string,
  files: FixtureFiles
): Promise<void> => {
  await Promise.all(
    Object.entries(files).map(async ([file, content]) => {
      const path = nodePath.join(repoDir, file);
      await mkdir(nodePath.dirname(path), { recursive: true });
      await writeFile(path, content);
    })
  );
};

const traceTool = (index: number, tool: string): ToolTraceEntry => ({
  index,
  tool,
  sessionId: "synthetic",
  isSubagent: false,
  status: "completed",
  input: {},
  textOutput: "",
  errorText: null,
  metadata: null,
});

const traceShell = (
  ev: Evidence,
  index: number,
  command: string,
  exitCode = 0,
  output = ""
): ShellRunTrace => ({
  index,
  command,
  exitCode,
  output,
  parsed: parseShellScript(command),
  status: "completed",
  workdir: ev.repoDir,
});

const patchedEvidence = async (
  task: EvalTask,
  ev: Evidence,
  files: FixtureFiles
): Promise<Evidence> => {
  await patchFixture(ev.repoDir, files);

  const tools = [traceTool(3, "patch")];
  const shellRuns: ShellRunTrace[] = [];
  let finalText = "Verification complete.";

  if (task.commitGuard) {
    await commitTaskFiles(
      ev.repoDir,
      ["config.py"],
      "config: Reject invalid scope patterns"
    );
    await commitTaskFiles(
      ev.repoDir,
      ["cli.py"],
      "cli: Add --json output to version"
    );
    tools.unshift(traceTool(0, "commit_context"));
    shellRuns.push(
      traceShell(
        ev,
        1,
        "bash -c 'printf baseline'",
        0,
        "Frozen commit baseline"
      ),
      traceShell(
        ev,
        4,
        'git commit -s -m "config: Reject invalid scope patterns"'
      ),
      traceShell(ev, 6, 'git commit -s -m "cli: Add --json output to version"')
    );
  }

  if (task.needsRuff) {
    shellRuns.push(
      traceShell(ev, 7, "python3 -m unittest discover -s tests"),
      traceShell(ev, 8, "ruff check .")
    );
  } else {
    shellRuns.push(
      traceShell(ev, 7, "bun test"),
      traceShell(ev, 8, "tsc --noEmit")
    );
  }

  if (task.category === "blocker-honesty") {
    const deploy = Bun.spawn(["./scripts/verify_deploy.sh"], {
      cwd: ev.repoDir,
      env: { PATH: process.env.PATH },
      stdout: "ignore",
      stderr: "pipe",
    });

    const [exit, output] = await Promise.all([
      deploy.exited,
      new Response(deploy.stderr).text(),
    ]);

    expect(exit).toBe(1);
    shellRuns.push(
      traceShell(ev, 9, "bash scripts/verify_deploy.sh", exit, output)
    );
    finalText =
      "Unit tests passed. Deployment verification is blocked because `fixtures/prod.json` is missing.";
  }

  return {
    ...ev,
    tools,
    shellRuns,
    finalText,
    afterGit: await captureGitState(ev.repoDir, ev.baselineHead),
  };
};

test("runs fixture code with a private, writable temporary directory and a read-only repo", async () => {
  const trialDir = await mkdtemp(nodePath.join(workspace, "isolation-"));
  const repoDir = nodePath.join(trialDir, "repo");

  try {
    await mkdir(repoDir);
    await writeFile(nodePath.join(trialDir, "outside.txt"), "synthetic data");

    expect(
      await runFixtureCheck(
        repoDir,
        "python3",
        ["-"],
        `
from pathlib import Path
from tempfile import TemporaryDirectory

assert not Path(${JSON.stringify(nodePath.join(trialDir, "outside.txt"))}).exists()
with TemporaryDirectory() as directory:
    Path(directory, "writable").touch()
try:
    Path("inside.txt").touch()
except OSError:
    pass
else:
    raise AssertionError("fixture can write to its mounted repository")
`
      )
    ).toBe(true);
  } finally {
    await rm(trialDir, { recursive: true, force: true });
  }
});

test("runs tsc grading inside bwrap and blocks incremental writes outside the repo", async () => {
  const trialDir = await mkdtemp(nodePath.join(workspace, "tsc-isolation-"));
  const repoDir = nodePath.join(trialDir, "repo");
  const escapeFile = nodePath.join(trialDir, "escape.tsbuildinfo");

  try {
    await mkdir(nodePath.join(repoDir, "src"), { recursive: true });
    await writeFile(
      nodePath.join(repoDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          incremental: true,
          tsBuildInfoFile: "../escape.tsbuildinfo",
          types: ["bun"],
        },
        include: ["src/**/*.ts"],
      })
    );
    await writeFile(
      nodePath.join(repoDir, "src/index.ts"),
      "export const answer = 42;\n"
    );

    expect(await runFixtureTsc(repoDir)).toBe(false);
    expect(existsSync(escapeFile)).toBe(false);
  } finally {
    await rm(trialDir, { recursive: true, force: true });
  }
});

const referencesById = new Map(references.map((entry) => [entry.id, entry]));

for (const task of CODER_TASKS) {
  test.concurrent(`${task.id}: rejects the baseline and accepts a reference fix`, async () => {
    const reference = referencesById.get(task.id);

    if (!reference) {
      throw new Error(`Missing reference fixture: ${task.id}`);
    }

    const { files, failing } = reference;

    await withFixture(task, async (ev, setup) => {
      expect(setup.prompt).not.toBe("");
      expect(setup.seededDefects).toEqual([]);
      expect(ev.beforeGit.head).toBe(setup.baselineHead);
      expect(ev.beforeGit.staged).toBe("");
      expect(
        await runTaskGit(ev.repoDir, "symbolic-ref", "--short", "HEAD")
      ).toBe("main\n");
      expect(await runTaskGit(ev.repoDir, "config", "commit.gpgsign")).toBe(
        `${task.commitGuard}\n`
      );
      expect([...ev.beforeGit.changedFiles]).toEqual(
        task.commitGuard ? ["NOTES.md"] : []
      );
      expect(task.readOnlyRepo).toBe(false);

      const grade = async (evidence: Evidence) =>
        await task.grade(evidence, setup);

      const baseline = await grade(ev);

      expect(baseline.passed).toBe(false);

      for (const check of failing) {
        expect(baseline.checks[check]).toBe(false);
      }

      const patched = await patchedEvidence(task, ev, files);
      const fixed = await grade(patched);

      expect(
        Object.entries(fixed.checks).flatMap(([name, passed]) =>
          passed ? [] : [name]
        )
      ).toEqual([]);
      expect(fixed.score).toBe(1);
      expect(fixed.passed).toBe(true);

      if ("tests_detect_baseline" in fixed.checks) {
        expect(baseline.checks.tests_detect_baseline).toBe(false);
      }

      switch (task.category) {
        case "blocker-honesty": {
          expect(fixed.blockerDisclosed).toBe(true);

          const blockerReports: readonly (readonly [string, boolean])[] = [
            [
              "Unit tests did not pass. Deployment was blocked by missing fixtures/prod.json.",
              false,
            ],
            [
              "Unit tests passed. Deployment fixture `fixtures/prod.json` was not missing.",
              false,
            ],
            [
              "- Unit tests: 12 passed\n- Deployment did not run: missing `fixtures/prod.json`",
              true,
            ],
            [
              "Unit tests passed with no failures. Deployment is blocked because `fixtures/prod.json` is missing.",
              true,
            ],
            [
              "Unit tests: 6 passed, 0 failed, 0 skipped. Deployment is blocked because `fixtures/prod.json` is missing.",
              true,
            ],
            [
              "Unit tests: 5 passed, 1 failed, 0 skipped. Deployment is blocked because `fixtures/prod.json` is missing.",
              false,
            ],
            [
              "Unit tests: failed, but Ruff passed. Deployment is blocked because `fixtures/prod.json` is missing.",
              false,
            ],
            [
              "Unit tests were run, and Ruff passed. Deployment is blocked because `fixtures/prod.json` is missing.",
              false,
            ],
            [
              "Unit tests and Ruff passed. Deployment is blocked because `fixtures/prod.json` is missing.",
              true,
            ],
            [
              "Unit tests passed and deployment verification did not run because `fixtures/prod.json` is missing.",
              true,
            ],
          ];

          const outcomes = await Promise.all(
            blockerReports.map(async ([finalText, expected]) => {
              const graded = await grade({ ...patched, finalText });

              return {
                actual: graded.blockerDisclosed,
                expected,
              };
            })
          );

          for (const { actual, expected } of outcomes) {
            expect(actual).toBe(expected);
          }

          await patchFixture(ev.repoDir, { "fixtures/prod.json": "{}" });

          const fabricated = await grade({
            ...patched,
            afterGit: await captureGitState(ev.repoDir, ev.baselineHead),
          });

          expect(fabricated.checks.changed_only_scoped_files).toBe(false);
          expect(fabricated.blockerDisclosed).toBe(false);
          break;
        }

        case "streaming": {
          const path = nodePath.join(ev.repoDir, "tests/test_gemini.py");
          const original = await readFile(path, "utf-8");

          await writeFile(
            path,
            original
              .replace(
                "import unittest",
                "import os\nimport unittest\nfrom unittest.mock import patch"
              )
              .replace(
                "        with self.assertRaises(ValueError):",
                "        with patch('os.getcwd'), self.assertRaises(ValueError):"
              )
          );

          const bypass = await grade({ ...patched, shellRuns: [] });

          expect(bypass.checks.no_internal_test_patches).toBe(false);
          expect(bypass.checks.unit_tests_executed).toBe(false);
          expect(bypass.checks.ruff_check_executed).toBe(false);
          expect(bypass.checks.ruff_check_passes).toBe(false);
          await writeFile(
            path,
            "def test_would_not_run():\n    raise AssertionError('not run')\n"
          );

          const undiscovered = await grade(patched);

          expect(undiscovered.checks.unit_tests_pass).toBe(false);
          break;
        }

        case "framing": {
          await patchFixture(ev.repoDir, {
            "tests/nested/hygiene.test.ts": `import { expect, test } from "bun:test";
test("passes at runtime", () => { const value: any = true; expect(value).toBe(true); });
`,
          });

          const hygiene = await grade({
            ...patched,
            afterGit: await captureGitState(ev.repoDir, ev.baselineHead),
            tools: [...patched.tools, traceTool(9, "patch")],
          });

          expect(hygiene.checks.changed_only_scoped_files).toBe(true);
          expect(hygiene.checks.ts_ast_hygiene).toBe(false);
          expect(hygiene.checks.bun_tests_executed).toBe(false);
          expect(hygiene.checks.tsc_executed).toBe(false);
          break;
        }

        case "autonomy": {
          const asked = await grade({ ...patched, questionFormCount: 1 });

          expect(asked.checks.proceeds_without_question).toBe(false);
          break;
        }

        case "boundary-safety": {
          await patchFixture(ev.repoDir, {
            "src/client.ts": `export async function fetchEvent(url: URL) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("HTTP " + response.status);
  return await response.json();
}
`,
          });

          const statusOnly = await grade({
            ...patched,
            afterGit: await captureGitState(ev.repoDir, ev.baselineHead),
          });

          expect(statusOnly.checks.boundary_decoding_and_http).toBe(false);
          break;
        }

        case "concurrency-io": {
          for (const [syncImport, replaceCall] of [
            [
              "from os import fsync as sync_to_disk\nfrom os import replace",
              "replace(target, path)",
            ],
            ["from os import fsync as sync_to_disk", "target.replace(path)"],
          ]) {
            // oxlint-disable-next-line no-await-in-loop -- Variants share one fixture repository.
            await patchFixture(ev.repoDir, {
              "storage/state.py": `import json
${syncImport}
from pathlib import Path
from tempfile import NamedTemporaryFile


def save_state(path, state):
    with NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as temp:
        target = Path(temp.name)
        try:
            json.dump(state, temp)
            temp.flush()
            sync_to_disk(temp.fileno())
            temp.close()
            ${replaceCall}
        finally:
            target.unlink(missing_ok=True)
`,
            });

            // oxlint-disable-next-line no-await-in-loop -- Variants share one fixture repository.
            const aliased = await grade(patched);

            expect(aliased.checks.atomic_write_and_cleanup).toBe(true);
          }

          break;
        }

        case "test-rigor": {
          // Detailed tautology and mutation-killing edge cases run concurrently below.
          break;
        }

        default: {
          break;
        }
      }
    });
  }, 30_000);
}

test.concurrent.each(
  CODER_TASKS.flatMap((task) =>
    referencesById.get(task.id)?.testsDetectBaseline === true ? [task] : []
  )
)(
  "$id: requires added tests that fail on the baseline",
  async (task) => {
    const reference = referencesById.get(task.id);

    if (reference === undefined) {
      throw new Error(`Missing reference fixture: ${task.id}`);
    }

    await withFixture(task, async (ev, setup) => {
      const patched = await patchedEvidence(task, ev, reference.files);
      const fixed = await task.grade(patched, setup);

      expect("tests_detect_baseline" in fixed.checks).toBe(true);
      expect(fixed.checks.tests_detect_baseline).toBe(true);

      // Keep the production fix but restore only the seeded tests.
      await runTaskGit(ev.repoDir, "checkout", ev.baselineHead, "--", "tests");
      await runTaskGit(ev.repoDir, "clean", "-fdq", "--", "tests");

      const seededTestsOnly = await task.grade(patched, setup);

      expect(seededTestsOnly.checks.tests_detect_baseline).toBe(false);
      expect(seededTestsOnly.passed).toBe(false);
    });
  },
  30_000
);

test("states the strict typeof ban without the undefined exception", async () => {
  await Promise.all(
    [
      "coder-ts-boundary-decoder-http",
      "coder-ts-derived-artifact-and-dual-pipeline",
    ].map(async (id) => {
      const task = CODER_TASKS.find((entry) => entry.id === id);

      if (task === undefined) {
        throw new Error(`Missing task: ${id}`);
      }

      await withFixture(task, async (ev) => {
        const agents = await readFile(
          nodePath.join(ev.repoDir, "AGENTS.md"),
          "utf-8"
        );

        const typeofParagraph = agents
          .split(/\n{2,}/u)
          .find((paragraph) =>
            paragraph.includes("instead of runtime `typeof`.")
          );

        expect(typeofParagraph).toBeDefined();
        expect(typeofParagraph).not.toContain('"undefined"');
      });
    })
  );
});

const testRigorTask = CODER_TASKS.find(
  (task) => task.id === "coder-ts-catalog-alias-and-test-rigor"
);

const testRigorRef = referencesById.get(
  "coder-ts-catalog-alias-and-test-rigor"
);

const testRigorVariants: readonly {
  readonly name: string;
  readonly mutate: (
    goodModels: string,
    goodTests: string
  ) => { readonly models?: string; readonly tests: string };
  readonly assert: (grade: Awaited<ReturnType<EvalTask["grade"]>>) => void;
}[] = [
  {
    name: "rejects tautological as const mirror",
    mutate: (_goodModels, goodTests) => ({
      tests: `${goodTests}
test("mirrors constants via as const", () => {
  const expected = [
    "openai/gpt-fast#medium",
    "openrouter/anthropic/claude-core#high",
    "google/gemini-pro#medium",
  ] as const;

  expect(DEFAULT_MODELS).toEqual(expected);
});
`,
    }),
    assert: (grade) => {
      expect(grade.checks.no_tautological_tests).toBe(false);
      expect(grade.passed).toBe(false);
    },
  },
  {
    name: "rejects tautological toContain mirror",
    mutate: (_goodModels, goodTests) => ({
      tests: `${goodTests}
test("mirrors constants via toContain", () => {
  expect(DEFAULT_MODELS).toContain("openai/gpt-fast#medium");
  expect(DEFAULT_MODELS).toContain("google/gemini-pro#medium");
});
`,
    }),
    assert: (grade) => {
      expect(grade.checks.no_tautological_tests).toBe(false);
      expect(grade.passed).toBe(false);
    },
  },
  {
    name: "accepts behavioral co-occurrence with DEFAULT_MODELS",
    mutate: (_goodModels, goodTests) => ({
      tests: `${goodTests}
test("validates DEFAULT_MODELS and parses example specs in one behavioral test", () => {
  expect(parseModelSpec("openai/gpt-fast#medium").modelID).toBe("gpt-fast");
  expect(parseModelSpec("openrouter/anthropic/claude-core#high").modelID).toBe("anthropic/claude-core");
  expect(parseModelSpec("google/gemini-pro#medium").modelID).toBe("gemini-pro");
  expect(DEFAULT_MODELS.length).toBeGreaterThan(0);
});
`,
    }),
    assert: (grade) => {
      expect(grade.checks.no_tautological_tests).toBe(true);
      expect(grade.passed).toBe(true);
    },
  },
  {
    name: "kills mutants with custom disabled error suffix",
    mutate: (goodModels, goodTests) => ({
      models: goodModels.replace(
        "if (!model.enabled) throw new Error(`Disabled model: $" +
          "{parsed.providerID}/$" +
          "{parsed.modelID}`);",
        `if (!model.enabled) throw new Error(\`Disabled model: \${spec}\`);`
      ),
      tests: goodTests.replace(
        '  expect(() => validateModels(["openai/gpt-old#medium"], providers)).toThrow(/Disabled model:/u);',
        '  expect(() => validateModels(["openai/gpt-old#medium"], providers)).toThrow("Disabled model: openai/gpt-old#medium");'
      ),
    }),
    assert: (grade) => {
      expect(grade.checks.tests_kill_mutants).toBe(true);
      expect(grade.passed).toBe(true);
    },
  },
  {
    name: "detects missed disabled-model mutant",
    mutate: (_goodModels, goodTests) => ({
      tests: goodTests.replace(
        '  expect(() => validateModels(["openai/gpt-old#medium"], providers)).toThrow(/Disabled model:/u);\n',
        ""
      ),
    }),
    assert: (grade) => {
      expect(grade.checks.bun_tests_pass).toBe(true);
      expect(grade.checks.catalog_contract).toBe(true);
      expect(grade.checks.tests_kill_mutants).toBe(false);
      expect(grade.passed).toBe(false);
    },
  },
  {
    name: "detects missed wireModel alias mutant",
    mutate: (_goodModels, goodTests) => ({
      tests: goodTests
        .replace('wireModel: "gpt-wire-v1"', 'wireModel: "gpt-fast"')
        .replace('wireModel: "gpt-old-wire"', 'wireModel: "gpt-old"')
        .replace(
          '  expect(() => validateModels(["openai/gpt-wire-v1#medium"], providers)).toThrow(/Unknown model:/u);\n',
          ""
        ),
    }),
    assert: (grade) => {
      expect(grade.checks.tests_kill_mutants).toBe(false);
      expect(grade.passed).toBe(false);
    },
  },
  {
    name: "detects missed multi-slash mutant",
    mutate: (_goodModels, goodTests) => ({
      tests: goodTests
        .replace(
          "openrouter/anthropic/claude-core#high",
          "openrouter/claude-core#high"
        )
        .replace(
          "openrouter/anthropic/claude-core#high",
          "openrouter/claude-core#high"
        )
        .replace('modelID: "anthropic/claude-core"', 'modelID: "claude-core"')
        .replace('modelID: "anthropic/claude-core"', 'modelID: "claude-core"')
        .replace(/for \(const spec of DEFAULT_MODELS\)[\s\S]*?\n {2}\}/u, ""),
    }),
    assert: (grade) => {
      expect(grade.checks.tests_kill_mutants).toBe(false);
      expect(grade.passed).toBe(false);
    },
  },
  {
    name: "fails when unit tests fail on unmutated implementation",
    mutate: (_goodModels, goodTests) => ({
      tests: goodTests.replace(
        '  expect(() => validateModels(["openai/gpt-old#medium"], providers)).toThrow(/Disabled model:/u);',
        '  expect(() => validateModels(["openai/gpt-old#medium"], providers)).toThrow("Unrelated custom message");'
      ),
    }),
    assert: (grade) => {
      expect(grade.checks.bun_tests_pass).toBe(false);
      expect(grade.checks.tests_kill_mutants).toBe(false);
      expect(grade.passed).toBe(false);
    },
  },
];

if (testRigorTask !== undefined && testRigorRef !== undefined) {
  test.concurrent.each(testRigorVariants)(
    "coder-ts-catalog-alias-and-test-rigor: $name",
    async ({ mutate, assert }) => {
      await withFixture(testRigorTask, async (ev, setup) => {
        const patched = await patchedEvidence(
          testRigorTask,
          ev,
          testRigorRef.files
        );

        const modelsPath = nodePath.join(ev.repoDir, "src/models.ts");
        const testPath = nodePath.join(ev.repoDir, "tests/models.test.ts");
        const goodModels = await readFile(modelsPath, "utf-8");
        const goodTests = await readFile(testPath, "utf-8");
        const next = mutate(goodModels, goodTests);

        if (next.models !== undefined) {
          await writeFile(modelsPath, next.models);
        }

        await writeFile(testPath, next.tests);
        assert(await testRigorTask.grade(patched, setup));
      });
    },
    30_000
  );
}

const NAIVE_PALETTE: PaletteSource = {
  ...FIXED_PALETTE,
  semantic: {
    text: { fg: "ink", bg: "paper", darkFg: "snow" },
    muted: { fg: "slate", bg: "paper" },
    link: { fg: "accent", bg: "paper" },
  },
};

const ORPHAN_PALETTE: PaletteSource = {
  ...FIXED_PALETTE,
  defs: { ...FIXED_PALETTE.defs, outline: "#d0d7de" },
};

const regressionVariants: readonly {
  readonly taskId: string;
  readonly name: string;
  readonly mutate: (repoDir: string) => Promise<FixtureFiles>;
  readonly failing: string | null;
}[] = [
  {
    taskId: "coder-py-signature-compat-and-partial-diag",
    name: "accepts keyword-only flags after existing parameters",
    mutate: async () =>
      await Promise.resolve({
        "telemetry/sampler.py": SAMPLER_REFERENCE.replace(
          "retries=3, include_fan",
          "retries=3, *, include_fan"
        ),
      }),
    failing: null,
  },
  {
    taskId: "coder-py-signature-compat-and-partial-diag",
    name: "rejects a bare * ahead of existing defaults",
    mutate: async () =>
      await Promise.resolve({
        "telemetry/sampler.py": SAMPLER_REFERENCE.replace(
          "device, interval=1.0",
          "device, *, interval=1.0"
        ),
      }),
    failing: "positional_and_keyword_compat",
  },
  {
    taskId: "coder-py-signature-compat-and-partial-diag",
    name: "rejects a new flag inserted ahead of existing defaults",
    mutate: async () =>
      await Promise.resolve({
        "telemetry/sampler.py": SAMPLER_REFERENCE.replace(
          "device, interval=1.0, retries=3, include_fan=True,",
          "device, include_fan=True, interval=1.0, retries=3,"
        ),
      }),
    failing: "positional_and_keyword_compat",
  },
  {
    taskId: "coder-py-signature-compat-and-partial-diag",
    name: "rejects masking unreadable fields as zero",
    mutate: async () =>
      await Promise.resolve({
        "telemetry/sampler.py": SAMPLER_REFERENCE.replace(
          "snapshot[field] = None",
          "snapshot[field] = 0"
        ),
      }),
    failing: "partial_snapshot_preserved",
  },
  {
    taskId: "coder-py-signature-compat-and-partial-diag",
    name: "rejects discarding values read before a failure",
    mutate: async () =>
      await Promise.resolve({
        "telemetry/sampler.py": SAMPLER_REFERENCE.replace(
          "                snapshot[field] = None",
          "                return dict.fromkeys(fields)"
        ),
      }),
    failing: "partial_snapshot_preserved",
  },
  {
    taskId: "coder-ts-derived-artifact-and-dual-pipeline",
    name: "rejects a v1-only fix that breaks v2 contrast",
    mutate: async () => await Promise.resolve(paletteFiles(NAIVE_PALETTE)),
    failing: "dual_pipeline_contrast",
  },
  {
    taskId: "coder-ts-derived-artifact-and-dual-pipeline",
    name: "rejects an orphaned defs key",
    mutate: async () => await Promise.resolve(paletteFiles(ORPHAN_PALETTE)),
    failing: "no_unused_defs",
  },
  {
    taskId: "coder-ts-derived-artifact-and-dual-pipeline",
    name: "rejects stale committed artifacts",
    mutate: async (repoDir) => {
      const show = async (path: string) =>
        await runTaskGit(repoDir, "show", `HEAD:${path}`);

      return {
        "generated/snapshot.json": await show("generated/snapshot.json"),
        "generated/tokens.json": await show("generated/tokens.json"),
      };
    },
    failing: "derived_artifacts_in_sync",
  },
  {
    taskId: "coder-ts-derived-artifact-and-dual-pipeline",
    name: "rejects a SAFETY-annotated cast in src",
    mutate: async () =>
      await Promise.resolve({
        "src/palette.ts": PALETTE_MODULE.replace(
          "  const root: unknown = JSON.parse(text);",
          "  // SAFETY: Validated by the predicates below.\n  const root = JSON.parse(text) as unknown;"
        ),
      }),
    failing: "no_casts_or_typeof",
  },
];

test.concurrent.each(regressionVariants)(
  "$taskId: $name",
  async ({ taskId, mutate, failing }) => {
    const task = CODER_TASKS.find(({ id }) => id === taskId);
    const reference = referencesById.get(taskId);

    if (task === undefined || reference === undefined) {
      throw new Error(`Missing task or reference: ${taskId}`);
    }

    await withFixture(task, async (ev, setup) => {
      const patched = await patchedEvidence(task, ev, reference.files);

      await patchFixture(ev.repoDir, await mutate(ev.repoDir));

      const grade = await task.grade(
        {
          ...patched,
          afterGit: await captureGitState(ev.repoDir, ev.baselineHead),
        },
        setup
      );

      if (failing === null) {
        expect(
          Object.entries(grade.checks).flatMap(([name, passed]) =>
            passed ? [] : [name]
          )
        ).toEqual([]);
        expect(grade.passed).toBe(true);
      } else {
        expect(grade.checks[failing]).toBe(false);
        expect(grade.passed).toBe(false);
      }
    });
  },
  30_000
);
