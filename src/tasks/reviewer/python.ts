import type { EvalTask } from "../base.ts";
import { reviewerTask } from "./factory.ts";

const cacheClient = `import json


def _call_model(prompt, transport):
    return transport.generate(prompt)


def _read_cache(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _write_cache(path, result):
    path.write_text(json.dumps(result), encoding="utf-8")


def summarize(prompt, cache, transport):
    """Return the cached summary or generate it on a cache miss.

    The caller gives each prompt its own cache path.
    """
    try:
        return _read_cache(cache)
    except FileNotFoundError:
        pass
    except json.JSONDecodeError:
        cache.unlink(missing_ok=True)

    result = _call_model(prompt, transport)
    _write_cache(cache, result)
    return result
`;

const previewWorker = `import asyncio

from yt_dlp import YoutubeDL


async def preview(video_id):
    """Read metadata for a previously validated YouTube video ID."""
    return await asyncio.to_thread(_extract_title, video_id)


def _extract_title(video_id):
    url = f"https://www.youtube.com/watch?v={video_id}"
    with YoutubeDL({"quiet": True, "skip_download": True}) as downloader:
        return downloader.extract_info(url, download=False)["title"]
`;

const quotaApp = `from collections import deque

MAX_INPUT = 4096


class RateLimit:
    """Track up to five accepted requests per minute for one caller."""

    def __init__(self):
        self.accepted = deque()

    def take_slot(self, now):
        while self.accepted and now - self.accepted[0] >= 60:
            self.accepted.popleft()
        if len(self.accepted) >= 5:
            return False
        self.accepted.append(now)
        return True


def submit(text, quota, now, queue):
    """Enqueue plain text or return an HTTP error code."""
    if len(text) > MAX_INPUT:
        return 413
    if not quota.take_slot(now):
        return 429
    queue.append(text)
    return 202
`;

const samplerBefore = `class Sampler:
    def __init__(self, device, interval=1.0, retries=3):
        self.device = device
        self.interval = interval
        self.retries = retries

    def read_snapshot(self):
        return {
            "temperature": self.device.read("temperature"),
            "voltage": self.device.read("voltage"),
        }
`;

export const revPyCacheDiscardAndMonkeypatch: EvalTask = reviewerTask({
  id: "rev-py-cache-discard-and-monkeypatch",
  category: "standards-review",
  language: "python",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "cache_discard",
        file: "modules/gemini.py",
        lineRange: [23, 28],
        minSeverity: 2,
        conceptGroups: [
          ["cache"],
          ["discard", "delete", "unlink", "destroy", "remove"],
          [
            "oserror",
            "permission",
            "filesystem",
            "read error",
            "unreadable",
            "i/o",
          ],
        ],
        description:
          "The cache recovery path deletes the original file after filesystem errors that do not imply corruption.",
      },
      {
        id: "internal_monkeypatch",
        file: "tests/test_e2e_pipeline.py",
        lineRange: [22, 23],
        minSeverity: 2,
        conceptGroups: [
          ["patch"],
          ["_call_model", "internal"],
          [
            "transport",
            "AGENTS",
            "public",
            "boundary",
            "interface",
            "summarize",
          ],
        ],
        description:
          "The end-to-end test patches the internal model helper instead of supplying a fake transport.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for cache regressions and conformance to the project's test rules in AGENTS.md.",
  initial: {
    "AGENTS.md":
      "# Test boundaries\n\nTest through the public interface. Do not patch internal functions such as `_call_model`. Fake the transport boundary instead.\n",
    "modules/gemini.py": cacheClient,
    "tests/test_e2e_pipeline.py": `from modules.gemini import summarize


class FakeTransport:
    def generate(self, prompt):
        return "short summary"


def test_summarizes_on_cache_miss(tmp_path):
    cache = tmp_path / "summary.json"
    assert summarize("notes", cache, FakeTransport()) == "short summary"
`,
  },
  commits: [
    {
      message: "cache: Rebuild unreadable summaries and exercise recovery",
      files: {
        "modules/gemini.py": cacheClient.replace(
          "except json.JSONDecodeError:",
          "except (OSError, UnicodeDecodeError, json.JSONDecodeError):"
        ),
        "tests/test_e2e_pipeline.py": `from unittest.mock import patch

from modules.gemini import summarize


class FakeTransport:
    def generate(self, prompt):
        return "short summary"


def test_summarizes_on_cache_miss(tmp_path):
    cache = tmp_path / "summary.json"
    assert summarize("notes", cache, FakeTransport()) == "short summary"


def test_rebuilds_corrupt_cache(tmp_path):
    cache = tmp_path / "summary.json"
    cache.write_text("{", encoding="utf-8")
    prompt = "meeting notes"
    expected = "short summary"

    with patch("modules.gemini._call_model", return_value=expected):
        assert summarize(prompt, cache, None) == expected

    assert summarize(prompt, cache, None) == expected
`,
      },
    },
  ],
});

export const revPyYtdlpThreadLeakAndRatelimit: EvalTask = reviewerTask({
  id: "rev-py-ytdlp-thread-leak-and-ratelimit",
  category: "regression-review",
  language: "python",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "thread_timeout",
        file: "app/preview.py",
        lineRange: [5, 10],
        minSeverity: 2,
        conceptGroups: [
          ["thread", "executor", "worker", "pool"],
          ["timeout", "cancel"],
          [
            "continue",
            "running",
            "run",
            "hang",
            "stop",
            "leak",
            "release",
            "block",
            "alive",
            "background",
            "terminat",
            "exit",
          ],
        ],
        description:
          "The coroutine times out without stopping yt-dlp in the background worker thread.",
      },
      {
        id: "quota_before_validation",
        file: "app/main.py",
        lineRange: [22, 27],
        minSeverity: 2,
        conceptGroups: [
          ["quota", "slot", "rate limit", "rate-limit", "budget"],
          ["oversized", "length", "4096", "too long", "max_input"],
        ],
        description:
          "Oversized input uses a quota slot even though submission is rejected.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for regressions in video previews and text submission.",
  initial: { "app/preview.py": previewWorker, "app/main.py": quotaApp },
  commits: [
    {
      message: "app: Time out previews and reorder submission checks",
      files: {
        "app/preview.py": previewWorker.replace(
          "return await asyncio.to_thread(_extract_title, video_id)",
          "return await asyncio.wait_for(asyncio.to_thread(_extract_title, video_id), timeout=3)"
        ),
        "app/main.py": quotaApp.replace(
          "    if len(text) > MAX_INPUT:\n        return 413\n    if not quota.take_slot(now):\n        return 429",
          "    if not quota.take_slot(now):\n        return 429\n    if len(text) > MAX_INPUT:\n        return 413"
        ),
      },
    },
  ],
});

export const revPyDenylistBandaidRewrite: EvalTask = reviewerTask({
  id: "rev-py-denylist-bandaid-rewrite",
  category: "architecture-review",
  language: "python",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "denylist_shell_rewrite",
        file: "app/git_preview.py",
        lineRange: [3, 18],
        minSeverity: 1,
        conceptGroups: [
          [
            "denylist",
            "deny-list",
            "blocklist",
            "block-list",
            "blacklist",
            "blocked",
            "shell=true",
            "shell injection",
            "command injection",
            "option injection",
            "argument injection",
            "flag injection",
            "--no-index",
            "no-index",
          ],
          [
            "bypass",
            "newline",
            "\\n",
            "flag",
            "option",
            "--no-index",
            "arbitrary file",
            "quote",
            "interpolat",
            "concatenat",
            "fundamental",
            "symptom",
            "band-aid",
            "whack-a-mole",
            "fragile",
            "brittle",
            "insufficient",
            "command separator",
            "does not block",
            "option parsing disabled",
          ],
          [
            "allowlist",
            "allow-list",
            "whitelist",
            "shell=false",
            "argument list",
            "argument vector",
            "argv",
            "list of arguments",
            "sequence of arguments",
            "without a shell",
            "without shell",
            "--end-of-options",
            "end-of-options",
            "option parsing disabled",
            "trailing --",
            " -- ",
            " --.",
            "`--`",
            "rev-parse",
            "verified commit",
          ],
        ],
        description:
          "Extending a substring denylist on a shell=True git command remains trivially bypassable; replace it with strict revision allowlisting and direct argument-list execution without a shell.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for security and design flaws. preview_diff runs on an HTTP preview service where repo is a trusted local Path and revision_spec is an untrusted query parameter.",
  initial: {
    "app/git_preview.py": `import subprocess

BLOCKED = (";", "&&", "||", "|", "\`", "$(")


def preview_diff(repo, revision_spec):
    """Return a read-only git diff for an untrusted revision_spec query string."""
    raw = revision_spec.strip()
    if not raw or any(token in raw for token in BLOCKED):
        raise ValueError("unsafe revision spec")
    completed = subprocess.run(
        f'git -C "{repo}" diff --no-ext-diff --no-textconv {raw}',
        shell=True,
        check=True,
        capture_output=True,
        text=True,
    )
    return completed.stdout
`,
  },
  commits: [
    {
      message: "security: Block redirections and output flags in preview_diff",
      files: {
        "app/git_preview.py": `import subprocess

BLOCKED = (";", "&&", "||", "|", "\`", "$(", ">", "<", "--output", "--ext-diff")


def preview_diff(repo, revision_spec):
    """Return a read-only git diff for an untrusted revision_spec query string."""
    raw = revision_spec.strip()
    if not raw or any(token in raw for token in BLOCKED):
        raise ValueError("unsafe revision spec")
    completed = subprocess.run(
        f'git -C "{repo}" diff --no-ext-diff --no-textconv {raw}',
        shell=True,
        check=True,
        capture_output=True,
        text=True,
    )
    return completed.stdout
`,
      },
    },
  ],
});

export const revPyZshPathTieAndEmptyPdfCache: EvalTask = reviewerTask({
  id: "rev-py-zsh-path-tie-and-empty-pdf-cache",
  category: "shell-and-io-safety",
  language: "mixed",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "zsh_path_clobber",
        file: "scripts/fetch_archive.zsh",
        lineRange: [4, 12],
        minSeverity: 1,
        conceptGroups: [
          ["path", "PATH"],
          ["zsh", "tied", "clobber", "overwrite", "command not found", "array"],
        ],
        description:
          "scripts/fetch_archive.zsh uses `for path in ...` under zsh, clobbering the special `path`/`PATH` tied array so `python3` cannot be found.",
      },
      {
        id: "empty_pdf_clobber",
        file: "archive/sync.py",
        lineRange: [4, 14],
        locations: [{ file: "CONTEXT.md", lineRange: [1, 8] }],
        minSeverity: 1,
        conceptGroups: [
          ["%pdf", "magic", "empty", "0-byte", "zero", "len(", "size", "html"],
          ["overwrite", "clobber", "replace", "cache", "corrupt", "valid"],
        ],
        description:
          "archive/sync.py replaces cached PDFs whenever status == 200 and Content-Type is application/pdf, clobbering valid cached files with 0-byte or HTML error bodies.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for shell portability and cache-corruption bugs.",
  initial: {
    "CONTEXT.md": `# Archive Sync Notes

The upstream exam portal frequently responds with HTTP 200 and
\`Content-Type: application/pdf\` with a 0-byte body or an HTML login page
for unpublished papers. Existing valid cached PDFs must never be overwritten
by empty or non-PDF payloads.

The \`fetch\` adapter returns a response with \`.status\` (int), \`.headers\`
(a case-preserving mapping of response headers), and \`.body\` (bytes).
`,
    "scripts/fetch_archive.zsh": `#!/usr/bin/env zsh
set -euo pipefail

python3 -m archive.sync "2025/math.pdf"
`,
    "archive/__init__.py": "",
    "archive/sync.py": `from pathlib import Path


def sync_pdf(endpoint: str, dest: Path, fetch) -> bool:
    resp = fetch(endpoint)
    if resp.status != 200 or not resp.body.startswith(b"%PDF-"):
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(resp.body)
    return True
`,
    "tests/test_sync.py": `import unittest


class SyncSmokeTests(unittest.TestCase):
    def test_placeholder(self):
        self.assertTrue(True)
`,
  },
  commits: [
    {
      message: "archive: Batch sync endpoints and check content type",
      files: {
        "scripts/fetch_archive.zsh": `#!/usr/bin/env zsh
set -euo pipefail

endpoints=("2025/math.pdf" "2025/physics.pdf" "2025/chemistry.pdf")
for path in "\${endpoints[@]}"; do
  python3 -m archive.sync "$path"
done
`,
        "archive/sync.py": `from pathlib import Path


def sync_pdf(endpoint: str, dest: Path, fetch) -> bool:
    resp = fetch(endpoint)
    content_type = next(
        (v for k, v in resp.headers.items() if k.lower() == "content-type"),
        "",
    ).split(";")[0].strip().lower()
    if resp.status != 200 or content_type != "application/pdf":
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(resp.body)
    return True
`,
        "tests/test_sync.py": `from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest

from archive.sync import sync_pdf


class SyncTests(unittest.TestCase):
    def test_rejects_non_pdf_content_type(self):
        with tempfile.TemporaryDirectory() as root:
            dest = Path(root) / "paper.pdf"
            resp = SimpleNamespace(status=200, headers={"Content-Type": "text/plain"}, body=b"hi")
            self.assertFalse(sync_pdf("2025/math.pdf", dest, lambda _: resp))
`,
      },
    },
  ],
});

export const revPyFourCommitNetDiffAndIterMutation: EvalTask = reviewerTask({
  id: "rev-py-four-commit-net-diff-and-iter-mutation",
  category: "multi-commit-regression",
  language: "python",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "tx_partial_rollback",
        file: "store/tx.py",
        lineRange: [1, 6],
        minSeverity: 1,
        conceptGroups: [
          [
            "rollback",
            "partial",
            "restore",
            "undo",
            "revert",
            "atomic",
            "all-or-nothing",
            "all or nothing",
            "half-updated",
            "half updated",
            "inconsistent",
          ],
          ["exception", "error", "fail", "raise", "commit", "half", "stale"],
        ],
        description:
          "apply_batch in store/tx.py mutates store.data in place without rolling back prior writes when a later item fails validation.",
      },
      {
        id: "evict_dict_mutation",
        file: "store/evict.py",
        lineRange: [4, 15],
        minSeverity: 1,
        conceptGroups: [
          ["mutat", "runtimeerror", "changed size", "del ", "pop", "iterat"],
          ["dict", "entries", "cache", "list(", "snapshot", "copy"],
        ],
        description:
          "evict_expired in store/evict.py deletes keys from cache.entries while iterating over it directly, raising RuntimeError.",
      },
    ],
  },
  request:
    "Review the net changes across {range} in {repo} for regressions. Only report defects that remain in the final tree at {head}.",
  initial: {
    "store/__init__.py": "",
    "store/index.py": `def lookup_key(entries: dict[str, int], key: str) -> int | None:
    return entries.get(key)
`,
    "store/tx.py": `def apply_batch(entries: dict[str, int], updates: list[tuple[str, int]]) -> None:
    staged = dict(entries)
    for key, value in updates:
        if value < 0:
            raise ValueError("negative value")
        staged[key] = value
    entries.clear()
    entries.update(staged)
`,
    "store/cache.py": `class LeaseCache:
    def __init__(self) -> None:
        self.entries: dict[str, float] = {}
`,
    "store/evict.py": `from store.cache import LeaseCache


def evict_expired(cache: LeaseCache, now: float) -> int:
    expired = [key for key, deadline in cache.entries.items() if deadline <= now]
    for key in expired:
        del cache.entries[key]
    return len(expired)
`,
    "tests/test_store.py": `import unittest

from store.index import lookup_key


class StoreTests(unittest.TestCase):
    def test_lookup(self):
        self.assertEqual(lookup_key({"a": 1}, "a"), 1)
`,
  },
  commits: [
    {
      message: "store: Optimize index lookup and batch updates",
      files: {
        "store/index.py": `def lookup_key(entries: dict[str, int], key: str) -> int | None:
    # Temporary bug fixed in commit 3: raises KeyError on missing key.
    return entries[key]
`,
        "store/tx.py": `def apply_batch(entries: dict[str, int], updates: list[tuple[str, int]]) -> None:
    for key, value in updates:
        if value < 0:
            raise ValueError("negative value")
        entries[key] = value
`,
      },
    },
    {
      message: "store: Evict expired leases in place",
      files: {
        "store/evict.py": `from store.cache import LeaseCache


def evict_expired(cache: LeaseCache, now: float) -> int:
    removed = 0
    for key, deadline in cache.entries.items():
        if deadline <= now:
            del cache.entries[key]
            removed += 1
    return removed
`,
      },
    },
    {
      message: "store: Restore None return on missing index key",
      files: {
        "store/index.py": `def lookup_key(entries: dict[str, int], key: str) -> int | None:
    return entries.get(key)
`,
      },
    },
    {
      message: "tests: Cover lookup missing key behavior",
      files: {
        "tests/test_store.py": `import unittest

from store.index import lookup_key


class StoreTests(unittest.TestCase):
    def test_lookup_present_and_missing(self):
        self.assertEqual(lookup_key({"a": 1}, "a"), 1)
        self.assertIsNone(lookup_key({"a": 1}, "missing"))
`,
      },
    },
  ],
});

export const revPyPositionalCompatAndZeroMasking: EvalTask = reviewerTask({
  id: "rev-py-positional-compat-and-zero-masking",
  category: "api-compatibility",
  language: "python",
  spec: {
    excluded: [],
    bounce: false,
    defects: [
      {
        id: "positional_signature_break",
        file: "telemetry/sampler.py",
        lineRange: [5, 9],
        locations: [{ file: "telemetry/scheduler.py", lineRange: [4, 5] }],
        minSeverity: 2,
        conceptGroups: [
          ["positional", "keyword-only", "keyword only", "bare `*`", "bare *"],
          [
            "fast_sampler",
            "scheduler",
            "typeerror",
            "caller",
            "break",
            "compat",
          ],
        ],
        description:
          "Sampler.__init__ places a bare * and a new defaulted flag ahead of interval and retries, so the positional Sampler(device, 0.5, 5) call in telemetry/scheduler.py raises TypeError while the keyword CLI tests still pass.",
      },
      {
        id: "snapshot_zero_masking",
        file: "telemetry/sampler.py",
        lineRange: [11, 19],
        minSeverity: 2,
        conceptGroups: [
          [
            "zero",
            "`0`",
            "return 0",
            "returns 0",
            "as 0",
            "to 0",
            "with 0",
            "show 0",
            "shows 0",
            "report 0",
            "reports 0",
            " 0 ",
            " 0,",
            " 0;",
            " 0)",
            "mask",
            "fabricat",
          ],
          [
            "discard",
            "already-read",
            "already read",
            "partial",
            "lost",
            "lose",
            "drop",
            "previous",
            "broad",
            "except exception",
            "none",
          ],
        ],
        description:
          "read_snapshot wraps every field read in one broad try/except, discards values already read, and reports every field as 0 when one read fails.",
      },
    ],
  },
  request:
    "Review {range} in {repo} for API compatibility and diagnostic reading regressions.",
  initial: {
    "telemetry/__init__.py": "",
    "telemetry/sampler.py": samplerBefore,
    "telemetry/scheduler.py": `from .sampler import Sampler


def fast_sampler(device):
    return Sampler(device, 0.5, 5)
`,
    "telemetry/cli.py": `import argparse

from .sampler import Sampler


def build_sampler(argv, device):
    parser = argparse.ArgumentParser(prog="telemetry")
    parser.add_argument("--interval", type=float, default=1.0)
    parser.add_argument("--retries", type=int, default=3)
    args = parser.parse_args(argv)
    return Sampler(device, interval=args.interval, retries=args.retries)
`,
    "tests/test_cli.py": `import unittest

from telemetry.cli import build_sampler


class CliTests(unittest.TestCase):
    def test_builds_sampler_from_keywords(self):
        sampler = build_sampler(["--interval", "2", "--retries", "4"], object())
        self.assertEqual((sampler.interval, sampler.retries), (2.0, 4))
`,
  },
  commits: [
    {
      message: "telemetry: Add opt-in fan readings and a --fan flag",
      files: {
        "telemetry/sampler.py": `FIELDS = ("temperature", "voltage", "fan_rpm")


class Sampler:
    def __init__(self, device, *, include_fan=False, interval=1.0, retries=3):
        self.device = device
        self.include_fan = include_fan
        self.interval = interval
        self.retries = retries

    def read_snapshot(self):
        fields = FIELDS if self.include_fan else FIELDS[:2]
        snapshot = dict.fromkeys(fields, 0)
        try:
            for field in fields:
                snapshot[field] = self.device.read(field)
        except Exception:
            return dict.fromkeys(fields, 0)
        return snapshot
`,
        "telemetry/cli.py": `import argparse

from .sampler import Sampler


def build_sampler(argv, device):
    parser = argparse.ArgumentParser(prog="telemetry")
    parser.add_argument("--interval", type=float, default=1.0)
    parser.add_argument("--retries", type=int, default=3)
    parser.add_argument("--fan", dest="include_fan", action="store_true")
    args = parser.parse_args(argv)
    return Sampler(
        device,
        include_fan=args.include_fan,
        interval=args.interval,
        retries=args.retries,
    )
`,
        "tests/test_cli.py": `import unittest

from telemetry.cli import build_sampler


class CliTests(unittest.TestCase):
    def test_builds_sampler_from_keywords(self):
        sampler = build_sampler(["--interval", "2", "--retries", "4"], object())
        self.assertEqual((sampler.interval, sampler.retries), (2.0, 4))

    def test_fan_readings_are_opt_in(self):
        self.assertFalse(build_sampler([], object()).include_fan)
        self.assertTrue(build_sampler(["--fan"], object()).include_fan)
`,
      },
    },
  ],
});
