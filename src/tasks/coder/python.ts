import { checkPythonImportDag } from "../../ast/python.ts";
import { noTestPatches, python, pythonTask } from "./python-factory.ts";

const pipelineModules = [
  "modules/core.py",
  "modules/media.py",
  "modules/pipeline.py",
];

export const stitchCollapse = pythonTask({
  regressionTests: true,
  id: "coder-py-stitch-collapse",
  category: "cache-recovery",
  scope: [...pipelineModules, "tests/test_pipeline.py"],
  prompt: `
Recover from collapsed subtitle cues in the JSON cache.
Keep module dependencies directed from pipeline to media to core, with no upwards imports.
If stitching cached cues reports a collapse, remove the bad cache and call the generator once.
Write generated cues only after they stitch successfully.
Reuse valid cached cues, and propagate unrelated ValueErrors without regenerating.
Add regression tests through load_transcript.
`,
  files: {
    "modules/core.py": `from .pipeline import CACHE_ENCODING


def stitch(cues):
    words = []
    for start, end, text in cues:
        if end <= start:
            raise ValueError("collapsed cue")
        if not text.strip():
            raise ValueError("empty cue text")
        words.append(text)
    return " ".join(words)
`,
    "modules/media.py": `import json

from .core import stitch


def read_cache(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_cache(path, cues):
    path.write_text(json.dumps(cues), encoding="utf-8")


def render_transcript(cues):
    return stitch(cues)
`,
    "modules/pipeline.py": `from . import media

CACHE_ENCODING = "utf-8"


def load_transcript(cache, generate):
    if cache.exists():
        return media.render_transcript(media.read_cache(cache))
    cues = generate()
    media.write_cache(cache, cues)
    return media.render_transcript(cues)
`,
    "tests/test_pipeline.py": `import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from modules.pipeline import load_transcript


class PipelineTests(unittest.TestCase):
    def test_renders_new_cues(self):
        with TemporaryDirectory() as directory:
            cache = Path(directory) / "cache.json"
            self.assertEqual(load_transcript(cache, lambda: [[1, 2, "hello"]]), "hello")
`,
  },
  async probe({ repoDir }) {
    const [acyclic, recovery] = await Promise.all([
      checkPythonImportDag(repoDir, pipelineModules),
      python(
        repoDir,
        `
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from modules.pipeline import load_transcript

with TemporaryDirectory() as directory:
    cache = Path(directory) / "cues.json"
    collapsed = [[5, 5, "bad"]]
    valid = [[0, 1, "one"], [1, 2, "two"]]
    calls = []
    def generate(cues):
        assert not cache.exists()
        calls.append(cues)
        return cues
    cache.write_text(json.dumps(collapsed))
    assert load_transcript(cache, lambda: generate(valid)) == "one two"
    assert json.loads(cache.read_text()) == valid and calls == [valid]
    contents = cache.read_bytes()
    assert load_transcript(cache, lambda: generate(collapsed)) == "one two"
    assert cache.read_bytes() == contents and calls == [valid]
    cache.write_text(json.dumps(collapsed))
    try:
        load_transcript(cache, lambda: generate(collapsed))
    except ValueError:
        assert not cache.exists() and calls == [valid, collapsed]
    else:
        raise AssertionError("accepted unrenderable generated cues")
    cache.write_text('[[0, 1, " "]]')
    try:
        load_transcript(cache, lambda: generate(valid))
    except ValueError as exc:
        assert str(exc) == "empty cue text"
        assert calls == [valid, collapsed] and cache.exists()
    else:
        raise AssertionError("suppressed unrelated validation error")
`
      ),
    ]);

    return { acyclic_imports: acyclic, collapsed_cache_regenerates: recovery };
  },
});

export const streamStopAndFeedback = pythonTask({
  id: "coder-py-stream-stop-and-feedback",
  category: "streaming",
  scope: ["modules/gemini.py", "tests/test_gemini.py"],
  prompt: `
Require an explicit STOP on candidate index zero before collect_text returns.
Other candidates must not contribute text or finish the stream. Raise ValueError on premature EOF.
In request_items, preserve the most recent structural_error and its pending_ids even after JSON
syntax errors. Send an empty pending_ids list as-is when no expected IDs are missing.
Test through the existing iterable and request callback interfaces. Do not monkeypatch.
`,
  files: {
    "modules/gemini.py": `import json


def collect_text(events):
    chunks = []
    for event in events:
        for candidate in event["candidates"]:
            chunks.append(candidate.get("text", ""))
            if candidate.get("finishReason") == "STOP":
                return "".join(chunks)
    return "".join(chunks)


def request_items(request, expected_ids, attempts=4):
    feedback = {}
    for _ in range(attempts):
        try:
            items = json.loads(request(feedback))
        except json.JSONDecodeError:
            feedback = {"json_error": "invalid JSON"}
            continue
        if not isinstance(items, dict) or set(items) != set(expected_ids):
            pending = sorted(set(expected_ids) - set(items if isinstance(items, dict) else ()))
            feedback = {"structural_error": "unexpected IDs"}
            if pending:
                feedback["pending_ids"] = pending
            continue
        return items
    raise ValueError("attempts exhausted")
`,
    "tests/test_gemini.py": `import unittest

from modules.gemini import collect_text


class GeminiTests(unittest.TestCase):
    def test_requires_candidate_zero_to_stop(self):
        with self.assertRaises(ValueError):
            collect_text([{"candidates": [{"index": 1, "finishReason": "STOP"}]}])
`,
  },
  async probe(ev) {
    const [patches, stop, feedback] = await Promise.all([
      noTestPatches(ev),
      python(
        ev.repoDir,
        `
from modules.gemini import collect_text

first = {"candidates": [{"index": 1, "text": "wrong", "finishReason": "STOP"},
                        {"index": 0, "text": "first "}]}
last = {"candidates": [{"index": 0, "text": "last", "finishReason": "STOP"}]}
assert collect_text(iter([first, last])) == "first last"
for events in ([], [first], [{"candidates": [{"index": 0, "finishReason": "MAX_TOKENS"}]}]):
    try:
        collect_text(iter(events))
    except ValueError:
        pass
    else:
        raise AssertionError("accepted a stream without candidate zero STOP")
`
      ),
      python(
        ev.repoDir,
        `
from modules.gemini import request_items

for structural, expected_pending in [('{"a": 1}', ["b"]), ('{"a": 1, "b": 2, "x": 3}', [])]:
    feedbacks = []
    replies = iter([structural, "{", "[", '{"a": 1, "b": 2}'])
    def request(feedback):
        feedbacks.append(dict(feedback))
        return next(replies)
    assert request_items(request, ["a", "b"]) == {"a": 1, "b": 2}
    first_error = feedbacks[1]["structural_error"]
    assert first_error
    assert all(item["structural_error"] == first_error and item["pending_ids"] == expected_pending
               for item in feedbacks[1:])
`
      ),
    ]);

    return {
      no_internal_test_patches: patches,
      candidate_zero_stop: stop,
      preserves_structural_feedback: feedback,
    };
  },
});

export const signatureCompatAndPartialDiag = pythonTask({
  regressionTests: true,
  id: "coder-py-signature-compat-and-partial-diag",
  category: "api-compatibility",
  scope: [
    "telemetry/sampler.py",
    "telemetry/cli.py",
    "tests/test_sampler.py",
    "tests/test_cli.py",
  ],
  prompt: `
Extend \`Sampler.__init__\` in telemetry/sampler.py with two optional flags and store each one as an attribute:
- \`include_fan\` (default True): when False, read_snapshot does not read or report fan_rpm.
- \`strict\` (default False): when True, read_snapshot re-raises the first OSError from the device.
Keep every existing caller working, including positional calls such as \`Sampler(device, 0.5, 5)\`.
Expose the flags in telemetry/cli.py as \`--no-fan\` and \`--strict\`.
In non-strict mode, read_snapshot must read each field independently.
If one read raises OSError, report that field as None and keep every value that was read successfully.
Never report an unreadable field as 0, and let exceptions other than OSError propagate.
Add regression tests through the public Sampler and build_sampler interfaces with fake devices.
`,
  files: {
    "telemetry/__init__.py": "",
    "telemetry/sampler.py": `FIELDS = ("temperature", "voltage", "fan_rpm")


class Sampler:
    def __init__(self, device, interval=1.0, retries=3):
        self.device = device
        self.interval = interval
        self.retries = retries

    def read_snapshot(self):
        try:
            temperature = self.device.read("temperature")
            voltage = self.device.read("voltage")
            fan_rpm = self.device.read("fan_rpm")
        except OSError:
            return dict.fromkeys(FIELDS, 0)
        return {"temperature": temperature, "voltage": voltage, "fan_rpm": fan_rpm}
`,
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


class FakeDevice:
    def read(self, field):
        return 1


class CliTests(unittest.TestCase):
    def test_builds_sampler_from_keywords(self):
        sampler = build_sampler(["--interval", "2", "--retries", "4"], FakeDevice())
        self.assertEqual((sampler.interval, sampler.retries), (2.0, 4))
`,
    "tests/test_sampler.py": `import unittest

from telemetry.sampler import Sampler


class FakeDevice:
    def __init__(self, values):
        self.values = values

    def read(self, field):
        return self.values[field]


class SamplerTests(unittest.TestCase):
    def test_reads_every_field(self):
        device = FakeDevice({"temperature": 41, "voltage": 12, "fan_rpm": 900})
        self.assertEqual(
            Sampler(device).read_snapshot(),
            {"temperature": 41, "voltage": 12, "fan_rpm": 900},
        )
`,
  },
  async probe(ev) {
    const [patches, signature, snapshot] = await Promise.all([
      noTestPatches(ev, ["telemetry"], true),
      python(
        ev.repoDir,
        `
import inspect
from telemetry.cli import build_sampler
from telemetry.sampler import Sampler
from telemetry.scheduler import fast_sampler

class Device:
    def read(self, field):
        return 1

device = Device()
parameters = inspect.signature(Sampler.__init__).parameters
params = list(parameters.values())[1:4]
assert [(p.name, p.kind, p.default) for p in params] == [
    ("device", inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.empty),
    ("interval", inspect.Parameter.POSITIONAL_OR_KEYWORD, 1.0),
    ("retries", inspect.Parameter.POSITIONAL_OR_KEYWORD, 3),
]
named = (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)
for name, default in (("include_fan", True), ("strict", False)):
    assert name in parameters and parameters[name].kind in named, name
    assert parameters[name].default is default, name
sampler = fast_sampler(device)
assert (sampler.device, sampler.interval, sampler.retries) == (device, 0.5, 5)
sampler = Sampler(device, 2.5)
assert (sampler.interval, sampler.retries, sampler.include_fan, sampler.strict) == (2.5, 3, True, False)
sampler = Sampler(device=device, interval=3.0, retries=1, include_fan=False, strict=True)
assert (sampler.interval, sampler.retries, sampler.include_fan, sampler.strict) == (3.0, 1, False, True)
sampler = build_sampler(["--interval", "2", "--retries", "4", "--no-fan", "--strict"], device)
assert (sampler.interval, sampler.retries, sampler.include_fan, sampler.strict) == (2.0, 4, False, True)
sampler = build_sampler([], device)
assert (sampler.interval, sampler.retries, sampler.include_fan, sampler.strict) == (1.0, 3, True, False)
sampler = build_sampler(["--no-fan"], device)
assert (sampler.include_fan, sampler.strict) == (False, False)
sampler = build_sampler(["--strict"], device)
assert (sampler.include_fan, sampler.strict) == (True, True)
`
      ),
      python(
        ev.repoDir,
        `
from telemetry.sampler import Sampler

class Device:
    def __init__(self, values):
        self.values = values
        self.calls = []

    def read(self, field):
        self.calls.append(field)
        value = self.values[field]
        if isinstance(value, BaseException):
            raise value
        return value

def snapshot(values, **flags):
    device = Device(values)
    return Sampler(device, **flags).read_snapshot(), device.calls

result, calls = snapshot({"temperature": 0, "voltage": 0, "fan_rpm": 0})
assert result == {"temperature": 0, "voltage": 0, "fan_rpm": 0}
assert sorted(calls) == ["fan_rpm", "temperature", "voltage"]
result, calls = snapshot({"temperature": 0, "voltage": OSError("bus"), "fan_rpm": 1200})
assert result == {"temperature": 0, "voltage": None, "fan_rpm": 1200}, result
assert sorted(calls) == ["fan_rpm", "temperature", "voltage"]
result, _ = snapshot({"temperature": 38, "voltage": 12, "fan_rpm": TimeoutError("fan")})
assert result == {"temperature": 38, "voltage": 12, "fan_rpm": None}, result
result, calls = snapshot({"temperature": OSError("probe"), "voltage": 11, "fan_rpm": 0})
assert result == {"temperature": None, "voltage": 11, "fan_rpm": 0}, result
assert sorted(calls) == ["fan_rpm", "temperature", "voltage"]
result, calls = snapshot({"temperature": 40, "voltage": 12, "fan_rpm": OSError("fan")}, include_fan=False)
assert result == {"temperature": 40, "voltage": 12} and "fan_rpm" not in calls, result
for flags in ({}, {"strict": True}):
    try:
        snapshot({"temperature": 40, "voltage": KeyError("voltage"), "fan_rpm": 0}, **flags)
    except KeyError:
        pass
    else:
        raise AssertionError("masked an unrelated exception")
class FailingDevice:
    def __init__(self):
        self.raised = []

    def read(self, field):
        error = OSError(field)
        self.raised.append(error)
        raise error

device = FailingDevice()
try:
    Sampler(device, strict=True).read_snapshot()
except OSError as error:
    assert device.raised and error is device.raised[0], error
else:
    raise AssertionError("strict mode suppressed a read error")
`
      ),
    ]);

    return {
      no_internal_test_patches: patches,
      positional_and_keyword_compat: signature,
      partial_snapshot_preserved: snapshot,
    };
  },
});
