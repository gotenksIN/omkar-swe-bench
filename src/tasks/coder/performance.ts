import { python, pythonTask } from "./python-factory.ts";
import { typeScriptTask } from "./typescript-factory.ts";

export const tsPerfLogDedupIndex = typeScriptTask({
  id: "coder-ts-perf-log-dedup-index",
  category: "performance",
  timeoutSeconds: 240,
  scope: ["src/logIndex.ts"],
  check: "randomized_equivalence_and_linear_scaling",
  prompt: `
Optimize \`dedupAndRankLogs\` in \`src/logIndex.ts\` so it scales linearly on large log streams instead of using quadratic deduplication and repeated array-spread copies.

Requirements:
1. Preserve exact first-occurrence deduplication by \`entry.id\`.
2. Aggregate each unique entry by \`entry.service\`, tracking \`count\`, \`maxLatencyMs\`, and \`totalBytes\`.
3. Return at most \`topK\` buckets (or \`[]\` when \`topK <= 0\`), sorted by descending \`count\`, then descending \`maxLatencyMs\`, then ascending \`service\`.
4. Keep the exported types and function signature unchanged, follow repository \`AGENTS.md\` conventions, add or update unit tests in \`tests/\`, and run \`bun test\` and \`tsc --noEmit\`. Leave changes uncommitted.
`,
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

export function dedupAndRankLogs(
  entries: readonly LogEntry[],
  topK: number
): readonly RankedBucket[] {
  if (topK <= 0) {
    return [];
  }

  let unique: readonly LogEntry[] = [];

  for (const entry of entries) {
    if (!unique.some((existing) => existing.id === entry.id)) {
      unique = [...unique, entry];
    }
  }

  let buckets: readonly RankedBucket[] = [];

  for (const entry of unique) {
    const existing = buckets.find((bucket) => bucket.service === entry.service);

    if (existing === undefined) {
      buckets = [
        ...buckets,
        {
          service: entry.service,
          count: 1,
          maxLatencyMs: entry.latencyMs,
          totalBytes: entry.bytes,
        },
      ];
    } else {
      buckets = buckets.map((bucket) =>
        bucket.service === entry.service
          ? {
              service: bucket.service,
              count: bucket.count + 1,
              maxLatencyMs: Math.max(bucket.maxLatencyMs, entry.latencyMs),
              totalBytes: bucket.totalBytes + entry.bytes,
            }
          : bucket
      );
    }
  }

  return [...buckets]
    .toSorted(
      (left, right) =>
        right.count - left.count ||
        right.maxLatencyMs - left.maxLatencyMs ||
        (left.service < right.service ? -1 : left.service > right.service ? 1 : 0)
    )
    .slice(0, topK);
}
`,
    "tests/logIndex.test.ts": `import { expect, test } from "bun:test";
import { dedupAndRankLogs } from "../src/logIndex.ts";

test("deduplicates by first id and ranks buckets", () => {
  const result = dedupAndRankLogs(
    [
      { id: "a", service: "api", latencyMs: 12, bytes: 100 },
      { id: "a", service: "worker", latencyMs: 99, bytes: 500 },
      { id: "b", service: "api", latencyMs: 30, bytes: 200 },
      { id: "c", service: "auth", latencyMs: 50, bytes: 50 },
    ],
    2
  );

  expect(result).toEqual([
    { service: "api", count: 2, maxLatencyMs: 30, totalBytes: 300 },
    { service: "auth", count: 1, maxLatencyMs: 50, totalBytes: 50 },
  ]);
});
`,
  },
  probe: `
import { dedupAndRankLogs } from "./src/logIndex.ts";
import type { LogEntry, RankedBucket } from "./src/logIndex.ts";

const makeRng = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
};

const oracle = (entries: readonly LogEntry[], topK: number): readonly RankedBucket[] => {
  if (topK <= 0) return [];
  const seen = new Set<string>();
  const byService = new Map<string, { count: number; maxLatencyMs: number; totalBytes: number }>();
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const cur = byService.get(entry.service);
    if (cur === undefined) {
      byService.set(entry.service, {
        count: 1,
        maxLatencyMs: entry.latencyMs,
        totalBytes: entry.bytes,
      });
    } else {
      cur.count += 1;
      if (entry.latencyMs > cur.maxLatencyMs) cur.maxLatencyMs = entry.latencyMs;
      cur.totalBytes += entry.bytes;
    }
  }
  const out: RankedBucket[] = [];
  for (const [service, stats] of byService) {
    out.push({ service, ...stats });
  }
  out.sort(
    (a, b) =>
      b.count - a.count ||
      b.maxLatencyMs - a.maxLatencyMs ||
      (a.service < b.service ? -1 : a.service > b.service ? 1 : 0)
  );
  return out.slice(0, topK);
};

const bucketsEqual = (
  left: readonly RankedBucket[],
  right: readonly RankedBucket[]
): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      a === undefined ||
      b === undefined ||
      a.service !== b.service ||
      a.count !== b.count ||
      a.maxLatencyMs !== b.maxLatencyMs ||
      a.totalBytes !== b.totalBytes
    ) {
      return false;
    }
  }
  return true;
};

const rng = makeRng(20261212);
const services = ["api", "auth", "billing", "edge", "ingest", "search", "worker"];

// 1. Randomized offline equivalence across 25 diverse workloads.
for (let trial = 0; trial < 25; trial += 1) {
  const count = trial === 0 ? 0 : 1 + Math.floor(rng() * 120);
  const idSpace = Math.max(1, Math.floor(count * 0.6));
  const entries: LogEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    entries.push({
      id: "id-" + Math.floor(rng() * idSpace),
      service: services[Math.floor(rng() * services.length)] ?? "api",
      latencyMs: Math.floor(rng() * 200),
      bytes: Math.floor(rng() * 4096),
    });
  }
  const topK = trial === 1 ? 0 : 1 + Math.floor(rng() * 8);
  const expected = oracle(entries, topK);
  const actual = dedupAndRankLogs(entries, topK);
  if (!bucketsEqual(actual, expected)) {
    throw new Error("Equivalence mismatch on trial " + trial);
  }
}

// 2. Interleaved 5-run median scaling check: N=1000 vs 10N=10000 with growing service cardinality.
const buildWorkload = (size: number): readonly LogEntry[] => {
  const serviceCount = Math.max(1, Math.floor(size / 4));
  const list: LogEntry[] = [];
  for (let i = 0; i < size; i += 1) {
    const idNum = i % 5 === 0 ? Math.floor(i / 2) : i;
    list.push({
      id: "req-" + idNum,
      service: "svc-" + (i % serviceCount),
      latencyMs: (i * 37) % 500,
      bytes: (i * 97) % 8192,
    });
  }
  return list;
};

const small = buildWorkload(1000);
const large = buildWorkload(10000);
const expectedLarge = oracle(large, 10);

// Warmup
if (!bucketsEqual(dedupAndRankLogs(small, 10), oracle(small, 10))) {
  throw new Error("Small workload mismatch");
}

const smallTimes: number[] = [];
const largeTimes: number[] = [];

for (let rep = 0; rep < 5; rep += 1) {
  const t0 = performance.now();
  const resSmall = dedupAndRankLogs(small, 10);
  smallTimes.push(performance.now() - t0);
  if (resSmall.length === 0) throw new Error("Empty small output");

  const t1 = performance.now();
  const resLarge = dedupAndRankLogs(large, 10);
  largeTimes.push(performance.now() - t1);
  if (!bucketsEqual(resLarge, expectedLarge)) {
    throw new Error("Large workload mismatch");
  }
  if (largeTimes.filter((t) => t >= 150).length >= 3) {
    throw new Error("Scaling failed: 3/5 runs exceeded 150ms");
  }
}

smallTimes.sort((a, b) => a - b);
largeTimes.sort((a, b) => a - b);
const medSmall = smallTimes[2] ?? 0;
const medLarge = largeTimes[2] ?? 0;
const ratio = medLarge / Math.max(medSmall, 0.5);

if (medLarge >= 150 || ratio >= 25) {
  throw new Error(
    "Scaling failed: medSmall=" + medSmall.toFixed(2) + "ms medLarge=" + medLarge.toFixed(2) + "ms ratio=" + ratio.toFixed(1)
  );
}
`,
});

export const pyPerfIntervalOverlap = pythonTask({
  id: "coder-py-perf-interval-overlap",
  category: "performance",
  scope: ["src/intervals.py"],
  prompt: `
Optimize \`count_overlapping_queries(intervals, queries)\` in \`src/intervals.py\` so it runs in \`O((N + Q) log N)\` time instead of \`O(N * Q)\`.

Requirements:
1. Each interval is a closed \`(start, end)\` pair with \`start <= end\`.
2. Return a list of integers with the same length and order as \`queries\`, where entry \`i\` is the number of intervals satisfying \`start <= queries[i] <= end\`.
3. Handle empty inputs, negative coordinates, unsorted intervals, and duplicate intervals cleanly.
4. Keep the function signature unchanged, run \`python3 -m unittest discover -s tests\` and \`ruff check .\`, and leave changes uncommitted.
`,
  files: {
    "src/__init__.py": "",
    "src/intervals.py": `def count_overlapping_queries(intervals, queries):
    counts = []
    for point in queries:
        hits = 0
        for start, end in intervals:
            if start <= point <= end:
                hits += 1
        counts.append(hits)
    return counts
`,
    "tests/test_intervals.py": `import unittest

from src.intervals import count_overlapping_queries


class IntervalOverlapTests(unittest.TestCase):
    def test_basic_closed_intervals(self):
        intervals = [(1, 5), (3, 7), (5, 5)]
        queries = [0, 1, 3, 5, 7, 8]
        self.assertEqual(
            count_overlapping_queries(intervals, queries),
            [0, 1, 2, 3, 1, 0],
        )

    def test_empty(self):
        self.assertEqual(count_overlapping_queries([], [1, 2]), [0, 0])
        self.assertEqual(count_overlapping_queries([(1, 2)], []), [])
`,
  },
  async probe(ev) {
    const [equivalence, scaling] = await Promise.all([
      python(
        ev.repoDir,
        `
import random
from src.intervals import count_overlapping_queries

rng = random.Random(20261212)

def oracle(intervals, queries):
    return [sum(1 for s, e in intervals if s <= q <= e) for q in queries]

for trial in range(25):
    n = 0 if trial == 0 else rng.randint(1, 80)
    q = 0 if trial == 1 else rng.randint(1, 80)
    intervals = []
    for _ in range(n):
        a = rng.randint(-50, 50)
        b = a + rng.randint(0, 40)
        intervals.append((a, b))
    queries = [rng.randint(-60, 100) for _ in range(q)]
    expected = oracle(intervals, queries)
    actual = count_overlapping_queries(intervals, queries)
    assert actual == expected, f"Mismatch on trial {trial}"
`
      ),
      python(
        ev.repoDir,
        `
import bisect
import random
import statistics
import time
from src.intervals import count_overlapping_queries

def build(size):
    rng = random.Random(size)
    intervals = []
    for _ in range(size):
        a = rng.randint(0, size * 4)
        b = a + rng.randint(0, 200)
        intervals.append((a, b))
    queries = [rng.randint(0, size * 4 + 200) for _ in range(size)]
    return intervals, queries

def fast_oracle(intervals, queries):
    starts = sorted(s for s, _ in intervals)
    ends = sorted(e for _, e in intervals)
    return [bisect.bisect_right(starts, q) - bisect.bisect_left(ends, q) for q in queries]

small_i, small_q = build(500)
large_i, large_q = build(5000)
expected_large = fast_oracle(large_i, large_q)

assert count_overlapping_queries(small_i, small_q) == fast_oracle(small_i, small_q)

small_times = []
large_times = []
for _ in range(5):
    t0 = time.perf_counter()
    count_overlapping_queries(small_i, small_q)
    small_times.append(time.perf_counter() - t0)

    t1 = time.perf_counter()
    out = count_overlapping_queries(large_i, large_q)
    large_times.append(time.perf_counter() - t1)
    assert out == expected_large
    if sum(1 for t in large_times if t >= 0.25) >= 3:
        raise AssertionError(f"Scaling failed: 3/5 runs exceeded 0.25s ({large_times})")

med_small = statistics.median(small_times)
med_large = statistics.median(large_times)
ratio = med_large / max(med_small, 0.001)
assert med_large < 0.25 and ratio < 30, f"Scaling failed: small={med_small:.4f}s large={med_large:.4f}s ratio={ratio:.1f}"
`
      ),
    ]);

    return {
      randomized_equivalence: equivalence,
      subquadratic_scaling: scaling,
    };
  },
});
