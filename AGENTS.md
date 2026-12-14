# OmkarSWE bench

- `typescript` 7 (`tsgo`) exposes no JavaScript compiler AST API; analyze TypeScript on the host with `oxc-parser`, Python via host `python3` stdlib `ast`, and shell traces in pure TypeScript.
- Deliver task coding guidance as prose; trial sandboxes and seeded task fixtures must exclude harness lint, formatter, and AST packages or configs (`ultracite`, `oxlint`, `oxlint-tsgolint`, `oxfmt`, `oxc-parser`).
- Live trial sandboxes scope workspaces and credentials while retaining network access for model APIs; post-trial behavioral probes and TypeScript `tsc` grading must run under `bwrap --unshare-net` and fail closed if `bwrap` fails.
- Store provider credentials separately from trial settings (`0600` `opencode.jsonc`) and unlink generated credential files on teardown, even under `--keep-workspaces`.
- Mount the global host `ruff` binary read-only rather than creating per-trial `uv` environments, avoiding cache clones, tmpfs bloat, and `/usr/bin/python3` shadowing.
- Use Effect v4 (`Schema`, `Scope`, `Data.TaggedError`, `Effect.gen`) for async orchestration, boundary decoding, and resource lifecycles.
- Update the `everystate` TLA+ models in `tests/state-machines.test.ts` when changing pool scheduling, session quiescence, trial retry/teardown, or pair Git-history reconciliation.
- Verify `src/report/` HTML/SVG changes across mobile (`402–440px`), MacBook (`1470–1728px`), and desktop (`1920–2560px`) CSS viewports: zero page-level horizontal overflow and native-size scrollable wide charts/tables.
- Create one scoped commit per task with subject `<scope>: <Capitalized summary>` and sign off with `-s`.
