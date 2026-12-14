# OmkarSWE bench

OmkarSWE bench is a deterministic benchmark harness for coding, static code review, and coder-reviewer collaboration in OpenCode.
By default, each trial runs inside an isolated `bwrap` sandbox and grades outputs with offline behavioral probes, AST analysis, Git history invariants, and session trace checks.

| Stage             | CLI flag           |  Tasks | Primary focus                                                                                      |
| ----------------- | ------------------ | -----: | -------------------------------------------------------------------------------------------------- |
| **Coder**         | `--phase coder`    |     18 | Scoped edits, behavioral correctness, performance, AST hygiene, test rigor, and Git workflow       |
| **Code reviewer** | `--phase reviewer` |     19 | Defect recall, architectural critique, scope calibration, and restraint on clean diffs             |
| **Pair**          | `--phase pair`     |      7 | Review handoff, substantiated `HEAD` amendments, false-alarm pushback, and non-`HEAD` preservation |
| **Total**         | `--phase all`      | **44** | Full coding, review, and collaboration suite                                                       |

## Latest results

Current harness scoring ranks models by **Banded Quality Score (`Q`, 0–100)**, **Code Reviewer `Q_rev`**, **Task-Proportional `ACI`** (combining solo `Q` and pair `CoderCollabQ`), and **Resolved** (`Pass@1`), while reporting replicate reliability as `Pass@k` and `Pass^k`.
Mean attempt cost and `PAR-1` timeout-penalized wall time stay on separate Pareto axes.
The current [`results/results.json`](results/results.json) dataset records **408 trials** (`neutral` profile, `--sandbox require`, **$57.67** API spend).
In this dataset, `deepseek/deepseek-flash#high` maps to `DeepSeek-V4.1-Flash-1214` (released 2026-12-14).

Browse the interactive multi-page report, Pareto charts, and per-trial diagnostics at [gotenksin.github.io/omkar-swe-bench](https://gotenksin.github.io/omkar-swe-bench/).
Build the site locally from [`results/results.json`](results/results.json) with `node src/report/build-pages.ts --in results --out _site`, or render a standalone report bundle with `bun ./src/cli.ts report --input results/results.json --out-dir _site`.

## Host setup

Run on Linux with `bwrap` (bubblewrap) and enabled user namespaces.
Install `bun`, `opencode`, `ruff`, `python3`, `node`, `git`, and `ssh-keygen` on `PATH`.

```sh
bun install
uv tool install ruff
```

For commit-guard tasks (`coder-git-commit-guard-two-task` and all 7 pair tasks), cache `opencode-commit-guard@latest` at `${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm/opencode-commit-guard@latest`.

Verify fixtures and mount plans offline without provider credentials:

```sh
printf '%s\n' '{"providers":{"stub":{}}}' > /tmp/opencode/providers.stub.jsonc
bun ./src/cli.ts run --dry-run --sandbox off \
  --providers-file /tmp/opencode/providers.stub.jsonc \
  --coder-model stub/coder --reviewer-model stub/reviewer \
  --out artifacts/dry-run
```

## Usage

Inspect available tasks and CLI flags with `list` and `--help`.
Default model matrices live in [`src/config/models.ts`](src/config/models.ts):

```sh
bun ./src/cli.ts list [--phase <all|coder|reviewer|pair>] [--json]
bun ./src/cli.ts <list|run|report|judge|craft> --help
```

| Command  | Purpose                                                                                                                                         |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`   | Print task metadata as a table or `--json`                                                                                                      |
| `run`    | Run trials (`--sandbox require`, `4` workers, max `2` per provider), checkpoint `results.json`, and write `summary.md`                          |
| `report` | Render Markdown (`--out <md>`) or a multi-page HTML/Markdown/SVG bundle (`--out-dir <dir> [--png] [--prune-min-delta <n>]`) from `results.json` |
| `judge`  | Export/validate blind packets (`--target <reviewer\|coder> [--no-normalize] [--include-notes] [--answers <f>]`) or `--run --judge-model <m>`    |
| `craft`  | Grade coder and pair diffs on the host with Ruff, Oxfmt, and Oxlint anti-slop checks (`--input <f> [--markdown] [--all]`)                       |

### Run evaluations

`run` reads active provider credentials from `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.jsonc`.
It mounts `{file:...}` secret targets read-only and unlinks generated trial credential files on teardown.
Post-trial behavioral probes and `tsc` checks always run under `bwrap --unshare-net`, even when you pass `--sandbox off`.

```sh
# Stage 1: standalone coder (144 trials across 8 default models)
bun ./src/cli.ts run --phase coder

# Stage 2: read-only code reviewer (152 trials across 8 default models)
bun ./src/cli.ts run --phase reviewer

# Stage 3: coder + reviewer collaboration (112 trials across 8 coders × 2 default pair reviewers)
bun ./src/cli.ts run --phase pair
```

### Compare custom agent prompts

Repeat `--agents-file` with `neutral`, `<path>`, or `<label>=<path>` to run matched prompt ablations.
The runner imports only `system`, `description`, and `permissions` for `coder` and `code-reviewer`, and benchmark safety rules take precedence:

```sh
bun ./src/cli.ts run --phase pair \
  --agents-file neutral \
  --agents-file candidate=~/scripts/opencode/opencode.json \
  --coder-model 'openai/gpt-6.2-sol#medium' \
  --reviewer-model 'openai/gpt-6.3-astra#medium'
```

### Blind and automated judging

Export an anonymized packet, fill every `answers` key with `true` or `false` in `answers.json`, and validate with matching flags.
Pass `--run --judge-model <provider/model>` for automated cross-vendor order-swapped pairwise judging:

```sh
bun ./src/cli.ts judge --input artifacts/pair/results.json --out packet.json
bun ./src/cli.ts judge --input artifacts/pair/results.json --answers answers.json --out judgments.json
```

Inspect free-form evidence before you share exported packets externally.
Packet export redacts workspace paths and preserves arbitrary user text.

## Verification

```sh
bun run typecheck
bun run check
bun test
```
