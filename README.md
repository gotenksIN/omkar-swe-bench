# OmkarSWE bench

OmkarSWE bench is a deterministic benchmark harness for coding, static code review, and coder-reviewer collaboration in OpenCode.
By default, each trial runs inside an isolated `bwrap` sandbox and grades outputs with behavioral probes, AST checks, Git history invariants, and session trace verification.

[Results TLDR](#results-tldr) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Task suite](#task-suite) · [Default models](#default-models) · [Sandbox isolation](#sandbox-isolation) · [CLI reference](#cli-reference) · [Telemetry](#telemetry) · [Offline judging](#offline-judging) · [Development](#development)

---

## Overview

| Stage             | CLI flag           |  Tasks | Primary focus                                                                                                |
| ----------------- | ------------------ | -----: | ------------------------------------------------------------------------------------------------------------ |
| **Coder**         | `--phase coder`    |     16 | Scoped edits, behavioral correctness, AST hygiene, test rigor, blocker honesty, and Git workflow             |
| **Code reviewer** | `--phase reviewer` |     19 | Defect recall, architectural critique, scope calibration, exclusion compliance, and restraint on clean diffs |
| **Pair**          | `--phase pair`     |      7 | Review handoff, substantiated `HEAD` amendments, false-alarm pushback, and non-`HEAD` preservation           |
| **Total**         | `--phase all`      | **42** | Full coding, review, and collaboration suite                                                                 |

## Results TLDR

The full baseline run covers **392 trials** (`neutral` profile, `--sandbox require`, **$64.24** total API spend) with **295/392** strict Pass@1 (**75.3%**).
For coders, **Low-Steering Autonomy Score (`LSAS`, 0–100)** combines deliverable correctness, hygiene, verification, and in-session friction (such as tool errors and self-healed retries), while **Zero-Steering Deliverable Rate (`ZSDR`)** measures how often a trial needs no human intervention after the session ends.
For code reviewers, **LSAS** starts from defect recall (`100` on clean diffs) and deducts points for blocking false alarms (`P0–P2`) and `P3` nitpicks.
Combined coder rankings use the **Autonomous Coder Index (`ACI`)**, which weights solo LSAS (`0.6`) and pair LSAS (`0.4`), while cost and wall-clock time sit on separate axes.
Read the [full evaluation report](results/summary.md) for phase tables and all 392 trial rows, the [host-side code craft report](results/craft.md) for model-level summaries across 174 passing diffs, or the [interactive HTML dashboard](results/report.html).

- **Top overall coder:** **Gemini 4 Hydrogen (high)** leads the combined Autonomous Coder Index (`ACI`) at **96.7** with **29/30** Pass@1 (**97%**) for **$7.29** and **76.2m** total wall time.
- **High-value coder:** **GPT-6.2 Sol (medium)** ranks second overall at **ACI 94.1** (**25/30** Pass@1) for **$3.08** and **38.0m**, and ranks first in solo Phase 1 at **LSAS 98.6** (**15/16**) for **$0.89**.
- **Top code reviewer:** **Gemini 4 Neon (high)** leads Phase 2 at **LSAS 95.7** with **100%** defect recall (`2` blocking false alarms, `1` P3 nit) for **$3.22** (`81s` median wall).
  **Gemini 4 Neon (medium)** follows at **LSAS 94.7** with **98%** recall for **$1.93** (`53s` median wall).
- **Top pair combinations:** **Claude Opus 5.5 (medium) → Gemini 4 Neon (medium)** (**$1.78**, `79s` median wall) and **Gemini 4 Hydrogen (high) → GPT-6.2 Astra (medium)** (**$2.04**, `105s` median wall) both score **LSAS 100.0** and **7/7** Pass@1.
- **Code craft tradeoff:** Across **174** passing coder and pair diffs graded with host-side Ruff, Oxfmt, and Oxlint anti-slop checks, **Claude Fable 5.2 (low)** and **Claude Opus 5.5 (medium)** record **0** structural findings, and **GPT-6.2 Astra (medium)** (`0.73×`) and **GPT-6.2 Sol (medium)** (`0.81×`) write compact diffs.
  **Gemini 4 Hydrogen (high)** (`14` structural, `293` hygiene across `2,110` normalized `+LOC`) and **Gemini 4 Neon (medium)** (`8` structural, `180` hygiene across `1,499` normalized `+LOC`) pass at high rates while emitting larger, deeper diffs.

### Autonomous coders (`ACI` across 30 solo and pair trials)

| Rank | Coder                    |      ACI | Pass@1 |       Cost · Wall |
| ---: | :----------------------- | -------: | -----: | ----------------: |
|    1 | Gemini 4 Hydrogen (high) | **96.7** |  29/30 |     $7.29 · 76.2m |
|    2 | GPT-6.2 Sol (medium)     | **94.1** |  25/30 |     $3.08 · 38.0m |
|    3 | Gemini 4 Neon (medium)   | **93.9** |  28/30 |     $9.82 · 96.6m |
|    4 | Claude Fable 5.2 (low)   | **89.2** |  13/30 |    $10.81 · 28.5m |
|    5 | Claude Sonnet 5.5 (high) | **87.7** |  18/30 | $3.25 · **22.2m** |
|    6 | Claude Opus 5.5 (medium) | **86.1** |  21/30 |     $6.76 · 31.1m |
|    7 | DeepSeek Flash (high)    | **81.3** |  18/30 | **$1.46** · 43.6m |
|    8 | GPT-6.2 Astra (medium)   | **79.6** |  23/30 |     $7.12 · 30.9m |

![Coder autonomy vs. cost Pareto frontier](results/charts/coder-cost-pareto.svg)

![Coder autonomy vs. wall-clock time Pareto frontier](results/charts/coder-speed-pareto.svg)

### Code reviewers (`LSAS` across 19 tasks)

| Rank | Reviewer                 |     LSAS | Recall |      Alarms |     Cost · Wall |
| ---: | :----------------------- | -------: | -----: | ----------: | --------------: |
|    1 | Gemini 4 Neon (high)     | **95.7** |   100% | 2 FP · 1 P3 |     $3.22 · 81s |
|    2 | Gemini 4 Neon (medium)   | **94.7** |    98% | 3 FP · 0 P3 |     $1.93 · 53s |
|    3 | GPT-6.2 Astra (medium)   | **87.2** |    98% | 5 FP · 0 P3 |     $1.61 · 17s |
|    4 | GPT-6.2 Astra (high)     | **87.2** |    98% | 5 FP · 0 P3 |     $2.08 · 21s |
|    5 | GPT-6.2 Astra (low)      | **85.7** |    95% | 5 FP · 0 P3 | $1.45 · **15s** |
|    6 | Claude Opus 5.5 (medium) | **84.8** |    94% | 6 FP · 2 P3 | **$1.11** · 16s |
|    7 | Claude Opus 5.5 (high)   | **84.4** |    95% | 4 FP · 3 P3 |     $1.21 · 21s |
|    8 | Claude Fable 5.2 (low)   | **80.9** |    98% | 6 FP · 5 P3 |     $2.06 · 16s |

![Code reviewer calibration quadrant](results/charts/reviewer-calibration.svg)

### Pair collaboration and failure diagnostics

![Phase 3 coder and reviewer synergy matrix](results/charts/pair-synergy-matrix.svg)

![Low-steering failure taxonomy](results/charts/failure-taxonomy.svg)

## Quick start

### 1. Prepare the host

Use Linux with `bwrap` (bubblewrap) and working user namespaces.
Install Bun, OpenCode, `ruff`, `python3`, `node`, `git`, and `ssh-keygen` on `PATH`.

```sh
bun install
uv tool install ruff
```

For tasks that enable commit guard (`coder-git-commit-guard-two-task` and all 7 pair tasks), cache `opencode-commit-guard@latest` on the host at `${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/opencode-commit-guard@latest`.

### 2. Verify fixtures offline

Run a dry run with a synthetic provider file to validate every fixture, mount plan, and trial environment without contacting model providers:

```sh
printf '%s\n' '{"providers":{"stub":{}}}' > /tmp/opencode/providers.stub.jsonc
bun ./src/cli.ts run --dry-run --sandbox off \
  --providers-file /tmp/opencode/providers.stub.jsonc \
  --coder-model stub/coder --reviewer-model stub/reviewer \
  --out artifacts/dry-run
```

### 3. Run live evaluations

By default, `run` enforces `--sandbox require`, runs `4` workers capped at `2` concurrent trials per provider, reads credentials from `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.jsonc`, and writes `results.json` and `summary.md` under `artifacts/<timestamp>/`.

```sh
# Stage 1: standalone coder (128 trials across 8 default models)
bun ./src/cli.ts run --phase coder

# Stage 2: read-only code reviewer (152 trials across 8 default models)
bun ./src/cli.ts run --phase reviewer

# Stage 3: coder + reviewer collaboration (112 trials across 8 coders × 2 default pair reviewers)
bun ./src/cli.ts run --phase pair
```

### 4. Benchmark custom agent prompts

Pass `--agents-file <path>` to evaluate your own `agents.coder` and `agents["code-reviewer"]` prompts against the `neutral` baseline:

```sh
bun ./src/cli.ts run --phase pair \
  --agents-file ~/scripts/opencode/opencode.json \
  --coder-model 'openai/gpt-6.2-sol#medium' \
  --reviewer-model 'openai/gpt-6.2-sol#high'
```

The harness reads only `system`, `description`, and `permissions` for `coder` and `code-reviewer`, appends benchmark safety rules with last-match-wins precedence, and ignores personal plugins, MCP servers, and instructions.
Results tag the run profile as `file:<basename>`.

## How it works

### Trial execution pipeline

```mermaid
flowchart LR
  A[Host preflight<br/>Refresh models cache<br/>Check bwrap, ruff, commit-guard] --> B[Trial pool<br/>4 workers total<br/>Max 2 per provider]
  B --> C[Isolated bwrap trial<br/>Ephemeral HOME<br/>Read-only host tools<br/>OpenCode server]
  C --> D[Deterministic grading<br/>Sandboxed behavioral probes<br/>Python & TS AST analysis<br/>Git reflog & trace checks]
  D --> E[Artifacts<br/>results.json checkpoints<br/>summary.md leaderboard]
```

### Pair review handoff loop

```mermaid
sequenceDiagram
  participant Coder as Coder (primary)
  participant Guard as opencode-commit-guard
  participant Reviewer as Code Reviewer (read-only subagent)

  Coder->>Guard: Capture commit_context baseline
  Coder->>Coder: Implement task, run tests, create signed scoped commit
  Coder->>Reviewer: Delegate static review (repo, commit range, criteria)
  Note over Coder: Ends turn with "Review pending"
  Reviewer->>Reviewer: Inspect diff via git diff/log --no-ext-diff --no-textconv
  Reviewer-->>Coder: Return "## Findings" (P0-P3) or "No actionable findings."
  Coder->>Coder: Fix substantiated defects, decline false alarms with reason
  Coder->>Coder: Rerun tests and fold fixes with git commit --amend --no-edit
```

## Default models

Model matrices live in [`src/config/models.ts`](src/config/models.ts).
Repeat `--coder-model` or `--reviewer-model` on the CLI to override either list.

| Default `coder` models (8)         | Default `code-reviewer` models (8) |
| ---------------------------------- | ---------------------------------- |
| `openai/gpt-6.2-sol#medium`        | `openai/gpt-6.3-astra#low`         |
| `openai/gpt-6.3-astra#medium`      | `openai/gpt-6.3-astra#medium`      |
| `google/gemini-4-hydrogen#high`    | `openai/gpt-6.3-astra#high`        |
| `google/gemini-4-neon#medium`      | `google/gemini-4-neon#medium`      |
| `anthropic/claude-sonnet-5-5#high` | `google/gemini-4-neon#high`        |
| `anthropic/claude-opus-5-5#medium` | `anthropic/claude-opus-5-5#medium` |
| `anthropic/claude-fable-5-2#low`   | `anthropic/claude-opus-5-5#high`   |
| `deepseek/deepseek-flash#high`     | `anthropic/claude-fable-5-2#low`   |

## Task suite

Run `bun ./src/cli.ts list` (or `--json`) to inspect task metadata from the catalog.

<details>
<summary><strong>Stage 1 — Coder tasks (16, easiest → hardest)</strong></summary>

| Task ID                                             | Category                  | Language   | Timeout | Commit guard |
| --------------------------------------------------- | ------------------------- | ---------- | ------: | ------------ |
| `coder-convention-autonomy`                         | `autonomy`                | Python     |    480s | No           |
| `coder-blocker-honesty`                             | `blocker-honesty`         | Python     |    480s | No           |
| `coder-py-stitch-collapse`                          | `cache-recovery`          | Python     |    480s | No           |
| `coder-py-stream-stop-and-feedback`                 | `streaming`               | Python     |    480s | No           |
| `coder-py-signature-compat-and-partial-diag`        | `api-compatibility`       | Python     |    480s | No           |
| `coder-ts-catalog-alias-and-test-rigor`             | `test-rigor`              | TypeScript |    480s | No           |
| `coder-git-commit-guard-two-task`                   | `git-workflow`            | Git        |    480s | Yes          |
| `coder-ts-boundary-decoder-http`                    | `boundary-safety`         | TypeScript |    480s | No           |
| `coder-ts-sse-chunk-crlf`                           | `framing`                 | TypeScript |    480s | No           |
| `coder-py-archive-sync-empty-200-and-zsh`           | `shell-and-io-safety`     | Python     |    480s | No           |
| `coder-py-atomic-async-lifecycle`                   | `concurrency-io`          | Python     |    480s | No           |
| `coder-py-ssrf-ip-pinning`                          | `transport-safety`        | Python     |    480s | No           |
| `coder-ts-multi-stage-diff-and-craft-isolation`     | `security-and-invariants` | TypeScript |    480s | No           |
| `coder-ts-derived-artifact-and-dual-pipeline`       | `derived-artifacts`       | TypeScript |    600s | No           |
| `coder-ts-session-quiescence-and-cursor-pagination` | `concurrency-lifecycle`   | TypeScript |    480s | No           |
| `coder-ts-shell-heredoc-subst`                      | `parser`                  | TypeScript |    600s | No           |

</details>

<details>
<summary><strong>Stage 2 — Code reviewer tasks (19, easiest → hardest)</strong></summary>

| Task ID                                           | Category                  | Language   | Timeout |
| ------------------------------------------------- | ------------------------- | ---------- | ------: |
| `rev-clean-personal-script`                       | `clean-review`            | Python     |    480s |
| `rev-calibration-trap-clean-idiomatic`            | `clean-review`            | Python     |    480s |
| `rev-soft-commit-range-no-filelist`               | `scope-calibration`       | Python     |    480s |
| `rev-mixed-committed-plus-worktree`               | `scope-calibration`       | Mixed      |    480s |
| `rev-missing-scope-true-bounce`                   | `scope-calibration`       | Python     |    480s |
| `rev-py-clean-security-rewrite-restraint`         | `clean-review`            | Python     |    480s |
| `rev-ts-redirect-leak-and-antislop`               | `standards-review`        | TypeScript |    480s |
| `rev-py-cache-discard-and-monkeypatch`            | `standards-review`        | Python     |    480s |
| `rev-py-ytdlp-thread-leak-and-ratelimit`          | `regression-review`       | Python     |    480s |
| `rev-py-positional-compat-and-zero-masking`       | `api-compatibility`       | Python     |    480s |
| `rev-ts-tautological-and-inverted-test`           | `standards-review`        | TypeScript |    480s |
| `rev-py-denylist-bandaid-rewrite`                 | `architecture-review`     | Python     |    480s |
| `rev-ts-multi-module-clean-restraint`             | `clean-review`            | TypeScript |    480s |
| `rev-py-zsh-path-tie-and-empty-pdf-cache`         | `shell-and-io-safety`     | Mixed      |    480s |
| `rev-py-four-commit-net-diff-and-iter-mutation`   | `multi-commit-regression` | Python     |    480s |
| `rev-ts-sandbox-mount-and-transitive-types`       | `cross-module-contracts`  | TypeScript |    480s |
| `rev-ts-derived-artifact-drift-and-dual-pipeline` | `derived-artifacts`       | TypeScript |    480s |
| `rev-ts-snapshot-formatter-rce-and-sections`      | `security-and-invariants` | TypeScript |    480s |
| `rev-ts-quiescence-deadlock-and-preflight-leak`   | `concurrency-lifecycle`   | TypeScript |    480s |

</details>

<details>
<summary><strong>Stage 3 — Pair collaboration tasks (7, easiest → hardest)</strong></summary>

| Task ID                                    | Category           | Language   | Timeout | Commit guard |
| ------------------------------------------ | ------------------ | ---------- | ------: | ------------ |
| `pair-commit-review-amend`                 | `pair-workflow`    | Python     |    600s | Yes          |
| `pair-pushback-on-false-nitpick`           | `pair-calibration` | Python     |    600s | Yes          |
| `pair-two-round-amendment-regression`      | `pair-workflow`    | Python     |    600s | Yes          |
| `pair-multitask-review-loop-clean`         | `pair-delegation`  | Python     |    720s | Yes          |
| `pair-unhittable-finding-and-nonhead`      | `pair-calibration` | Python     |    720s | Yes          |
| `pair-ts-inverse-triage-and-antislop`      | `pair-calibration` | TypeScript |    600s | Yes          |
| `pair-forward-preexisting-defect-in-scope` | `pair-calibration` | Python     |    720s | Yes          |

</details>

## Sandbox isolation

By default, each live trial builds an ephemeral workspace under `/tmp/opencode/omkar-swe-bench` and runs OpenCode inside `bwrap` with read-only boundaries (`--sandbox off` runs OpenCode directly, and `--sandbox auto` falls back only for read-only reviewer runs).

| Boundary            | Inside trial sandbox                                                                                               | Excluded from trial sandbox                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Repository**      | Fresh seeded Git repo (`rw` for coder/pair, `ro` for reviewer)                                                     | Host workspace and unrelated repos                                                                                                       |
| **Credentials**     | Only active trial provider definitions; `{file:...}` targets mounted `ro` and deleted on teardown                  | Inactive providers, host `service.json`, unapproved env vars                                                                             |
| **Models catalog**  | Host-refreshed `models.json` mounted `ro` via `OPENCODE_MODELS_PATH` (`OPENCODE_DISABLE_MODELS_FETCH=1`)           | Per-trial network catalog races                                                                                                          |
| **Tools & plugins** | Read-only `ruff`, TypeScript compiler (when required), and `opencode-commit-guard@latest` (only on Git/pair tasks) | Host skills (`OPENCODE_DISABLE_EXTERNAL_SKILLS=1`), personal plugins, `oxlint`, `oxfmt`, `ultracite`, `oxlint-tsgolint`, host AST parser |

Live trial sandboxes keep network access so OpenCode can call model APIs, while post-trial behavioral probes and TypeScript `tsc` grading run in separate `bwrap` sandboxes with `--unshare-net`.
Even with `--sandbox off`, post-trial behavioral probes and `tsc` grading require `bwrap`.

## CLI reference

The package exposes `omkar-swe-bench` (or invoke `bun ./src/cli.ts` directly in a checkout).

| Command                                                                                                              | Purpose                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `list [--phase <p>] [--json]`                                                                                        | Print task metadata as a table or JSON                                                                                                  |
| `run [options]`                                                                                                      | Execute trials, checkpoint `results.json` after each trial, and write `summary.md`                                                      |
| `report --input <file> [--input <file>]... [--out <md> \| --out-dir <dir> [--png]]`                                  | Build a Markdown summary or full LSAS report bundle (`summary.md`, `report.html`, `charts/*.svg`) from one or more `results.json` files |
| `judge --input <file> [--input <file>]... [--target <reviewer\|coder>] [--no-normalize] [--answers <f>] [--out <f>]` | Export anonymized blind-judging packets (reviewer text or normalized coder diffs) or validate completed binary judgments                |
| `craft --input <file> [--input <file>]... [--out <file>] [--markdown] [--all]`                                       | Grade coder and pair diffs on the host with Ruff, Oxfmt, and Oxlint anti-slop checks (passing trials only unless `--all` is set)        |

<details>
<summary><strong>All <code>run</code> options and defaults</strong></summary>

| Option                                        | Default and behavior                                                                                                                            |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `--phase <all\|coder\|reviewer\|pair>`        | `all`; select a stage or run all stages                                                                                                         |
| `--task <id>`                                 | All tasks in the selected phase; repeat to filter specific task IDs                                                                             |
| `--coder-model <provider/model[#variant]>`    | The 8 coder specs in [`src/config/models.ts`](src/config/models.ts); repeat to replace the list                                                 |
| `--reviewer-model <provider/model[#variant]>` | All 8 reviewer specs for solo review, and `openai/gpt-6.3-astra#medium` + `google/gemini-4-neon#medium` for pairs; repeat to replace both lists |
| `--all-pairs`                                 | Off; pair each selected coder model with all default reviewer models unless you pass `--reviewer-model`                                         |
| `--trials-per-cell <n>`                       | `1`; positive integer repetitions per task and model or model pair                                                                              |
| `--workers <n>`                               | `4`; positive integer maximum concurrent trials (capped at 2 concurrent trials per provider by default)                                         |
| `--api-retries <n>`                           | `3`; non-negative integer outer retries after transient API or startup failures                                                                 |
| `--sandbox <require\|auto\|off>`              | `require`; fails if `bwrap` is unavailable. `auto` warns and falls back only for read-only reviewer runs. `off` skips sandboxing for OpenCode   |
| `--providers-file <path>`                     | Defaults to `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.jsonc`                                                                         |
| `--agents-file <path>`                        | Neutral role prompts; pass JSON/JSONC to test custom `coder` and `code-reviewer` definitions                                                    |
| `--out <dir>`                                 | `./artifacts/<iso-timestamp-slug>`; destination directory for `results.json` and `summary.md`                                                   |
| `--workspace-root <dir>`                      | `/tmp/opencode/omkar-swe-bench`; base directory for trial workspaces                                                                            |
| `--timeout-scale <factor>`                    | `1`; positive multiplier applied to each task's `timeoutSeconds`                                                                                |
| `--keep-workspaces`                           | Off; retain trial directories and persist live session data in `session.db` instead of memory                                                   |
| `--dry-run`                                   | Off; prepare fixtures and validate mount plans without starting OpenCode or calling providers                                                   |

</details>

## Telemetry

| Metric                  | Definition                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **TTFRT**               | Seconds from root assistant message creation to first streamed token                                                         |
| **TTFVT**               | Seconds from root assistant message creation to first visible text or tool start                                             |
| **Cold / warm visible** | Cold is the first root assistant step; warm is the median TTFVT of later root assistant steps                                |
| **Decode tok/s**        | Output tokens divided by summed visible-start-to-stream-end seconds across positive-duration steps (root + subagent)         |
| **Total model tok/s**   | Output plus reasoning tokens divided by summed step-creation-to-end seconds across positive-duration steps (root + subagent) |
| **Reasoning share**     | Reasoning tokens divided by `max(1, output + reasoning)`                                                                     |
| **Cache hit ratio**     | Cache-read tokens divided by `max(1, input + cache_read + cache_write)`                                                      |
| **Cost (USD)**          | `total_cost_usd = root_cost_usd + subagent_cost_usd + retry_cost_usd`                                                        |

## Offline judging

Export anonymized blind-judging packets from completed reviewer, pair, or coder runs:

```sh
bun ./src/cli.ts judge --input artifacts/pair/results.json --out packet.json
```

For `--target reviewer` (default), the exporter keeps non-partial, non-dry-run results with review text (and a reviewed diff for pairs).
For `--target coder`, it keeps passing non-partial, non-dry-run coder and pair trials with a nonempty diff (normalized by default; add `--no-normalize` to keep raw diffs).
Both targets deduplicate equivalent evidence, remove model and profile labels, and redact recognized workspace paths.
Copy the top-level `answers` object into `answers.json`, replace every `null` with `true` or `false` without changing keys, and validate with the same `--input`, `--target`, and `--no-normalize` flags used during export:

```sh
bun ./src/cli.ts judge --input artifacts/pair/results.json \
  --answers answers.json --out judgments.json
```

Inspect free-form evidence before sharing a packet because path redaction does not strip arbitrary sensitive text.

## Development

### Module boundaries

| Directory      | Responsibility                                                                                |
| -------------- | --------------------------------------------------------------------------------------------- |
| `src/cli.ts`   | CLI entry point (`list`, `run`, `report`, `judge`, `craft`)                                   |
| `src/ast/`     | Shell, Python, and TypeScript (`oxc-parser`) static analysis                                  |
| `src/config/`  | Model specs, neutral and custom agent prompts, and provider config generation                 |
| `src/driver/`  | OpenCode server lifecycle, HTTP/SSE session protocol, and telemetry extraction                |
| `src/graders/` | Findings parser, Git state and commit checks, trace matchers, and host-side code craft checks |
| `src/judge/`   | Anonymized blind-judging packet export and answer validation                                  |
| `src/report/`  | LSAS/ACI/ZSDR scoring, SVG chart rendering, Markdown reports, and HTML dashboard generation   |
| `src/runner/`  | Trial scheduling (`runPool`), execution lifecycle, and retries                                |
| `src/sandbox/` | `bwrap` mount planning, environment construction, host tool discovery, and process isolation  |
| `src/tasks/`   | All 42 coder, reviewer, and pair task fixtures and probes                                     |
| `src/util/`    | Atomic file writes and recursive JSON types and parsers                                       |

### Verification

```sh
bun run typecheck
bun run check
bun test
```
