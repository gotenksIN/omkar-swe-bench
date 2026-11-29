# OmkarSWE bench

## Project constraints

- `typescript` 7 (`tsgo`) does not expose a JavaScript compiler AST API, so analyze TypeScript on the host with native `oxc-parser`, Python via host `python3` stdlib `ast`, and shell traces in pure TypeScript.
- Never mount harness lint or anti-slop packages or configs (`ultracite`, `oxlint`, `oxlint-tsgolint`, `oxfmt`) into trial sandboxes, and never seed trial repositories with them; deliver task-specific coding guidance as prose.
- Treat live trial sandboxes as workspace and credential scoping, not a network security boundary (OpenCode requires network access to reach model APIs).
  Post-trial behavioral probes and TypeScript grading must stay network-isolated (`--unshare-net`) and must never fall back to unsandboxed execution if `bwrap` fails.
- Keep provider credentials separate from benchmark settings and always unlink generated credential files on teardown, even when workspaces are retained.
- Mount the global host `ruff` binary read-only instead of creating per-trial `uv` environments, to avoid cache clones, tmpfs duplication, and shadowing `/usr/bin/python3`.

## Source conventions

- Use concrete types instead of `any`, `: object` parameters, or broad dictionaries.
  Use `unknown` only for type predicate subjects and `cause: unknown`.
  Use the recursive JSON types in `src/util/json.ts` for arbitrary JSON.
- Name symbols for their domain and omit `shape` from identifiers.
- Use runtime predicates or AST discriminants instead of `typeof`, except for `"undefined"` checks.
- Narrow values before use.
  Prefix any unavoidable type assertion with `// SAFETY: <verified invariant>` and never chain assertions.
- Use a single loop, `flatMap`, or iterator helpers instead of chaining array `filter` and `map`, and mutate a fresh local accumulator instead of accumulating spreads.
- Use Effect v4 (`Schema`, `Scope`, `Data.TaggedError`, `Effect.gen`) for async orchestration, structured validation, and resource lifecycles.
- Keep benchmark task fixture data separate from grading mechanics, presentation inside `src/report/`, and shared test builders in `tests/helpers/`.
- Keep internal helpers and types unexported unless another `src/` module or a contract test needs them; never add test-only fields to production return types.
- Anchor tests to observable behavior rather than internal poll counts or silent early returns (`if (!check) return;`).

## Module boundaries

| Module                   | Owns                                                                        |
| ------------------------ | --------------------------------------------------------------------------- |
| `src/cli.ts`, `src/cli/` | CLI entry point and subcommands (`list`, `run`, `report`, `judge`, `craft`) |
| `src/ast/`               | Shell, Python, and TypeScript (`oxc-parser`) static analysis                |
| `src/config/`            | Model specs, neutral/custom agent prompts, and provider config generation   |
| `src/driver/`            | OpenCode server lifecycle, HTTP/SSE session protocol, and telemetry         |
| `src/graders/`           | Findings parser, Git invariants, trace checks, and host-side craft grading  |
| `src/judge/`             | Anonymized blind-judging packet export and answer validation                |
| `src/report/`            | LSAS/ACI/ZSDR scoring, SVG charts, Markdown, and HTML reports               |
| `src/runner/`            | Trial scheduling (`runPool`), retry lifecycle, and attempt orchestration    |
| `src/sandbox/`           | `bwrap` mount planning, environment filtering, host tools, and isolation    |
| `src/tasks/`             | Benchmark task definitions, fixtures, and sandboxed behavioral probes       |
| `src/util/`              | Atomic file writes and recursive JSON types and parsers                     |

## Verification and commits

- Run `bun run typecheck`, `bun run check` (`oxlint`, `oxfmt`, and `knip`), and `bun test`.
- Run `everystate` state-machine checks when changing concurrency, quiescence, teardown, retry, or git-history reconciliation logic (`src/driver/session-runner.ts`, `src/runner/pool.ts`, `src/runner/run-trial.ts`, `src/tasks/pair/handoffs.ts`).
- Create one scoped commit per task with subject `<scope>: <Capitalized summary>` and sign off with `-s`.
