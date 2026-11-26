# OmkarSWE bench — Evaluation Report

**392 trials** · **295/392** strict Pass@1 (75.3%) · **$64.24** total API cost

Open [`report.html`](report.html) for interactive hover tooltips and phase tabs, or read [`craft.md`](craft.md) for host-side code craft metrics.

## Highlights

| Category | Model | Score | Cost · Speed |
| :--- | :--- | ---: | ---: |
| Best Overall Coder | Gemini 4 Hydrogen (high) | ACI 96.7 | $7.29 · 76.2m |
| Best Value Coder | GPT-6.2 Sol (medium) | ACI 94.1 | $3.08 · 38.0m |
| Top Code Reviewer | Gemini 4 Neon (high) | LSAS 95.7 | $3.22 · med 81s |

<details>
<summary>Scoring methodology (LSAS, ZSDR, ACI)</summary>

- **LSAS (Low-Steering Autonomy Score, 0–100):** Zeroes timeouts, crashes, and partial runs. Caps broken deliverables or scope violations at `<= 25`. Passing deliverables start at `100` minus `-35` per static/test hygiene miss, `-20` per skipped verification check, `-8` per self-healed in-session friction item (such as a commit-guard rejection recovered autonomously), and `-2` per root tool error (capped at `-8`). For code reviewers, LSAS starts at `100 × recall` (`100` on clean diffs) minus `-30` per blocking `P0–P2` false alarm and `-15` per `P3` nitpick. A missing clean-diff or scope-request verdict with no false alarms scores `15`.
- **ZSDR (Zero-Steering Deliverable Rate):** Share of trials needing zero human intervention after the session ends.
- **ACI (Autonomous Coder Index):** `0.6 × Solo LSAS + 0.4 × Pair LSAS` across all solo and pair coder trials (Phases 1 and 3).
- **Cost and Wall Time:** Reported on orthogonal Pareto axes rather than blended into capability scores.

</details>

## Combined Autonomous Coder Index (Phases 1 + 3)

| Rank | Coder | ACI | Pass@1 | Cost · Wall |
| ---: | :--- | ---: | ---: | ---: |
| 1 | Gemini 4 Hydrogen (high) | 96.7 | 29/30 (97%) | $7.29 · 76.2m |
| 2 | GPT-6.2 Sol (medium) | 94.1 | 25/30 (83%) | $3.08 · 38.0m |
| 3 | Gemini 4 Neon (medium) | 93.9 | 28/30 (93%) | $9.82 · 96.6m |
| 4 | Claude Fable 5.2 (low) | 89.2 | 13/30 (43%) | $10.81 · 28.5m |
| 5 | Claude Sonnet 5.5 (high) | 87.7 | 18/30 (60%) | $3.25 · 22.2m |
| 6 | Claude Opus 5.5 (medium) | 86.1 | 21/30 (70%) | $6.76 · 31.1m |
| 7 | DeepSeek Flash (high) | 81.3 | 18/30 (60%) | $1.46 · 43.6m |
| 8 | GPT-6.2 Astra (medium) | 79.6 | 23/30 (77%) | $7.12 · 30.9m |

![Coder Autonomy vs. Cost Pareto Frontier](charts/coder-cost-pareto.svg)

![Coder Autonomy vs. Wall-Clock Time Pareto Frontier](charts/coder-speed-pareto.svg)

![Inference Overhead & Diff Discipline (Coders)](charts/overhead-and-diff.svg)

<details>
<summary>Full coder telemetry (12 metrics, Phases 1 + 3)</summary>

| Rank | Coder | ACI | Solo LSAS | Pair LSAS | ZSDR | Pass@1 | Suite cost | $/clean pass | Total wall | Active tok/s | Diff ratio |
| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `google/gemini-4-hydrogen#high` | 96.7 | 94.5 | 99.9 | 96.7% (29/30) | 96.7% (29/30) | $7.29 | $0.251 | 4571s | 103 | 1.31× |
| 2 | `openai/gpt-6.2-sol#medium` | 94.1 | 98.6 | 87.4 | 90.0% (27/30) | 83.3% (25/30) | $3.08 | $0.123 | 2280s | 48 | 0.71× |
| 3 | `google/gemini-4-neon#medium` | 93.9 | 94.7 | 92.7 | 93.3% (28/30) | 93.3% (28/30) | $9.82 | $0.351 | 5799s | 50 | 1.19× |
| 4 | `anthropic/claude-fable-5-2#low` | 89.2 | 89.1 | 89.4 | 70.0% (21/30) | 43.3% (13/30) | $10.81 | $0.832 | 1711s | 100 | 1.17× |
| 5 | `anthropic/claude-sonnet-5-5#high` | 87.7 | 82.6 | 95.3 | 73.3% (22/30) | 60.0% (18/30) | $3.25 | $0.181 | 1335s | 113 | 0.81× |
| 6 | `anthropic/claude-opus-5-5#medium` | 86.1 | 77.7 | 98.6 | 70.0% (21/30) | 70.0% (21/30) | $6.76 | $0.322 | 1868s | 103 | 1.06× |
| 7 | `deepseek/deepseek-flash#high` | 81.3 | 78.4 | 85.7 | 73.3% (22/30) | 60.0% (18/30) | $1.46 | $0.081 | 2615s | 132 | 1.00× |
| 8 | `openai/gpt-6.2-astra#medium` | 79.6 | 94.8 | 56.9 | 76.7% (23/30) | 76.7% (23/30) | $7.12 | $0.310 | 1853s | 44 | 0.56× |

</details>

## Phase 1 — Standalone coder leaderboard

| Rank | Model | LSAS | Pass@1 | Cost · Wall |
| ---: | :--- | ---: | ---: | ---: |
| 1 | GPT-6.2 Sol (medium) | 98.6 | 15/16 (94%) | $0.89 · 47s |
| 2 | GPT-6.2 Astra (medium) | 94.8 | 15/16 (94%) | $2.51 · 35s |
| 3 | Gemini 4 Neon (medium) | 94.7 | 15/16 (94%) | $4.68 · 111s |
| 4 | Gemini 4 Hydrogen (high) | 94.5 | 15/16 (94%) | $3.27 · 79s |
| 5 | Claude Fable 5.2 (low) | 89.1 | 9/16 (56%) | $4.89 · 38s |
| 6 | Claude Sonnet 5.5 (high) | 82.6 | 8/16 (50%) | $1.05 · 26s |
| 7 | DeepSeek Flash (high) | 78.4 | 10/16 (63%) | $0.17 · 57s |
| 8 | Claude Opus 5.5 (medium) | 77.7 | 8/16 (50%) | $3.11 · 39s |

<details>
<summary>Full Phase 1 telemetry (13 metrics)</summary>

| Rank | Model | LSAS | ZSDR | Pass@1 | Passed | Mean check | Diff ratio | Suite cost | Med wall | Cold TTFT | Active tok/s | Reasoning % |
| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `openai/gpt-6.2-sol#medium` | 98.6 | 93.8% | 93.8% | 15/16 | 99.5% | 0.71× | $0.89 | 47.0s | 2.66s | 49 | 18% |
| 2 | `openai/gpt-6.2-astra#medium` | 94.8 | 93.8% | 93.8% | 15/16 | 99.3% | 0.50× | $2.51 | 34.9s | 3.39s | 43 | 4% |
| 3 | `google/gemini-4-neon#medium` | 94.7 | 93.8% | 93.8% | 15/16 | 99.3% | 1.23× | $4.68 | 111.0s | 4.20s | 94 | 69% |
| 4 | `google/gemini-4-hydrogen#high` | 94.5 | 93.8% | 93.8% | 15/16 | 99.3% | 1.31× | $3.27 | 78.9s | 2.44s | 156 | 71% |
| 5 | `anthropic/claude-fable-5-2#low` | 89.1 | 56.3% | 56.3% | 9/16 | 94.8% | 1.10× | $4.89 | 37.7s | 1.89s | 116 | 10% |
| 6 | `anthropic/claude-sonnet-5-5#high` | 82.6 | 56.3% | 50.0% | 8/16 | 93.6% | 0.74× | $1.05 | 25.8s | 1.98s | 138 | 16% |
| 7 | `deepseek/deepseek-flash#high` | 78.4 | 62.5% | 62.5% | 10/16 | 94.0% | 1.00× | $0.17 | 57.2s | 1.82s | 175 | 68% |
| 8 | `anthropic/claude-opus-5-5#medium` | 77.7 | 50.0% | 50.0% | 8/16 | 92.6% | 1.01× | $3.11 | 39.1s | 1.77s | 116 | 10% |

</details>

## Phase 2 — Code reviewer leaderboard

| Rank | Model | LSAS | Recall | Alarms | Cost |
| ---: | :--- | ---: | ---: | ---: | ---: |
| 1 | Gemini 4 Neon (high) | 95.7 | 100% | 2 FP · 1 P3 | $3.22 |
| 2 | Gemini 4 Neon (medium) | 94.7 | 98% | 3 FP · 0 P3 | $1.93 |
| 3 | GPT-6.2 Astra (medium) | 87.2 | 98% | 5 FP · 0 P3 | $1.61 |
| 4 | GPT-6.2 Astra (high) | 87.2 | 98% | 5 FP · 0 P3 | $2.08 |
| 5 | GPT-6.2 Astra (low) | 85.7 | 95% | 5 FP · 0 P3 | $1.45 |
| 6 | Claude Opus 5.5 (medium) | 84.8 | 94% | 6 FP · 2 P3 | $1.11 |
| 7 | Claude Opus 5.5 (high) | 84.4 | 95% | 4 FP · 3 P3 | $1.21 |
| 8 | Claude Fable 5.2 (low) | 80.9 | 98% | 6 FP · 5 P3 | $2.06 |

![Code Reviewer Autonomy vs. Cost Pareto Frontier](charts/reviewer-cost-pareto.svg)

![Code Reviewer Calibration Quadrant](charts/reviewer-calibration.svg)

<details>
<summary>Full Phase 2 telemetry (13 metrics)</summary>

| Rank | Model | LSAS | Pass@1 | Passed | Defect recall | P0–P2 FPs | P3 nits | Suite cost | Med wall | Cold TTFT | Active tok/s | Reasoning % |
| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `google/gemini-4-neon#high` | 95.7 | 89.5% | 17/19 | 100.0% | 2 | 1 | $3.22 | 81.0s | 5.36s | 90 | 89% |
| 2 | `google/gemini-4-neon#medium` | 94.7 | 94.7% | 18/19 | 97.6% | 3 | 0 | $1.93 | 53.2s | 5.71s | 76 | 81% |
| 3 | `openai/gpt-6.2-astra#medium` | 87.2 | 84.2% | 16/19 | 97.6% | 5 | 0 | $1.61 | 16.8s | 4.75s | 34 | 2% |
| 4 | `openai/gpt-6.2-astra#high` | 87.2 | 84.2% | 16/19 | 97.6% | 5 | 0 | $2.08 | 20.7s | 5.00s | 36 | 18% |
| 5 | `openai/gpt-6.2-astra#low` | 85.7 | 78.9% | 15/19 | 95.2% | 5 | 0 | $1.45 | 15.0s | 4.48s | 31 | 0% |
| 6 | `anthropic/claude-opus-5-5#medium` | 84.8 | 78.9% | 15/19 | 94.0% | 6 | 2 | $1.11 | 16.2s | 1.78s | 82 | 18% |
| 7 | `anthropic/claude-opus-5-5#high` | 84.4 | 68.4% | 13/19 | 95.2% | 4 | 3 | $1.21 | 20.6s | 2.00s | 85 | 27% |
| 8 | `anthropic/claude-fable-5-2#low` | 80.9 | 52.6% | 10/19 | 97.6% | 6 | 5 | $2.06 | 15.7s | 1.91s | 88 | 21% |

</details>

## Phase 3 — Pair collaboration leaderboard

![Phase 3 Coder × Reviewer Synergy Matrix](charts/pair-synergy-matrix.svg)

| Rank | Model | LSAS | Pass@1 | Cost · Wall |
| ---: | :--- | ---: | ---: | ---: |
| 1 | Claude Opus 5.5 (medium) → Gemini 4 Neon (medium) | 100.0 | 7/7 (100%) | $1.78 · 79s |
| 2 | Gemini 4 Hydrogen (high) → GPT-6.2 Astra (medium) | 100.0 | 7/7 (100%) | $2.04 · 105s |
| 3 | Gemini 4 Neon (medium) → GPT-6.2 Astra (medium) | 99.7 | 7/7 (100%) | $2.54 · 183s |
| 4 | Gemini 4 Hydrogen (high) → Gemini 4 Neon (medium) | 99.7 | 7/7 (100%) | $1.98 · 195s |
| 5 | Claude Sonnet 5.5 (high) → GPT-6.2 Astra (medium) | 98.9 | 6/7 (86%) | $1.11 · 45s |
| 6 | GPT-6.2 Sol (medium) → Gemini 4 Neon (medium) | 97.7 | 5/7 (71%) | $1.10 · 95s |
| 7 | Claude Opus 5.5 (medium) → GPT-6.2 Astra (medium) | 97.1 | 6/7 (86%) | $1.87 · 55s |
| 8 | DeepSeek Flash (high) → Gemini 4 Neon (medium) | 97.1 | 5/7 (71%) | $0.60 · 106s |
| 9 | Claude Sonnet 5.5 (high) → Gemini 4 Neon (medium) | 91.7 | 4/7 (57%) | $1.10 · 68s |
| 10 | Claude Fable 5.2 (low) → GPT-6.2 Astra (medium) | 90.9 | 3/7 (43%) | $2.98 · 57s |
| 11 | Claude Fable 5.2 (low) → Gemini 4 Neon (medium) | 88.0 | 1/7 (14%) | $2.94 · 79s |
| 12 | Gemini 4 Neon (medium) → Gemini 4 Neon (medium) | 85.7 | 6/7 (86%) | $2.60 · 229s |
| 13 | GPT-6.2 Sol (medium) → GPT-6.2 Astra (medium) | 77.1 | 5/7 (71%) | $1.09 · 62s |
| 14 | DeepSeek Flash (high) → GPT-6.2 Astra (medium) | 74.3 | 3/7 (43%) | $0.68 · 71s |
| 15 | GPT-6.2 Astra (medium) → GPT-6.2 Astra (medium) | 71.5 | 5/7 (71%) | $2.38 · 67s |
| 16 | GPT-6.2 Astra (medium) → Gemini 4 Neon (medium) | 42.3 | 3/7 (43%) | $2.24 · 85s |

<details>
<summary>Full Phase 3 telemetry (13 metrics)</summary>

| Rank | Model | LSAS | ZSDR | Pass@1 | Passed | Mean check | Diff ratio | Suite cost | Med wall | Cold TTFT | Active tok/s | Reasoning % |
| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `anthropic/claude-opus-5-5#medium -> google/gemini-4-neon#medium` | 100.0 | 100.0% | 100.0% | 7/7 | 100.0% | 1.06× | $1.78 | 78.6s | 1.64s | 92 | 26% |
| 2 | `google/gemini-4-hydrogen#high -> openai/gpt-6.2-astra#medium` | 100.0 | 100.0% | 100.0% | 7/7 | 100.0% | 1.41× | $2.04 | 105.3s | 2.35s | 85 | 62% |
| 3 | `google/gemini-4-neon#medium -> openai/gpt-6.2-astra#medium` | 99.7 | 100.0% | 100.0% | 7/7 | 100.0% | 1.00× | $2.54 | 182.9s | 3.80s | 36 | 49% |
| 4 | `google/gemini-4-hydrogen#high -> google/gemini-4-neon#medium` | 99.7 | 100.0% | 100.0% | 7/7 | 100.0% | 1.27× | $1.98 | 194.6s | 2.05s | 58 | 61% |
| 5 | `anthropic/claude-sonnet-5-5#high -> openai/gpt-6.2-astra#medium` | 98.9 | 100.0% | 85.7% | 6/7 | 99.2% | 0.93× | $1.11 | 44.9s | 2.13s | 93 | 5% |
| 6 | `openai/gpt-6.2-sol#medium -> google/gemini-4-neon#medium` | 97.7 | 100.0% | 71.4% | 5/7 | 98.1% | 0.88× | $1.10 | 94.7s | 2.96s | 50 | 40% |
| 7 | `anthropic/claude-opus-5-5#medium -> openai/gpt-6.2-astra#medium` | 97.1 | 85.7% | 85.7% | 6/7 | 99.2% | 1.09× | $1.87 | 54.8s | 1.88s | 86 | 4% |
| 8 | `deepseek/deepseek-flash#high -> google/gemini-4-neon#medium` | 97.1 | 100.0% | 71.4% | 5/7 | 98.3% | 1.00× | $0.60 | 106.3s | 1.65s | 105 | 48% |
| 9 | `anthropic/claude-sonnet-5-5#high -> google/gemini-4-neon#medium` | 91.7 | 85.7% | 57.1% | 4/7 | 96.4% | 0.75× | $1.10 | 68.4s | 2.07s | 101 | 28% |
| 10 | `anthropic/claude-fable-5-2#low -> openai/gpt-6.2-astra#medium` | 90.9 | 85.7% | 42.9% | 3/7 | 95.5% | 1.48× | $2.98 | 56.6s | 2.05s | 89 | 2% |
| 11 | `anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium` | 88.0 | 85.7% | 14.3% | 1/7 | 93.7% | 1.43× | $2.94 | 78.8s | 1.84s | 88 | 22% |
| 12 | `google/gemini-4-neon#medium -> google/gemini-4-neon#medium` | 85.7 | 85.7% | 85.7% | 6/7 | 85.7% | 1.05× | $2.60 | 229.1s | 3.57s | 32 | 55% |
| 13 | `openai/gpt-6.2-sol#medium -> openai/gpt-6.2-astra#medium` | 77.1 | 71.4% | 71.4% | 5/7 | 94.1% | 0.69× | $1.09 | 61.6s | 2.88s | 46 | 3% |
| 14 | `deepseek/deepseek-flash#high -> openai/gpt-6.2-astra#medium` | 74.3 | 71.4% | 42.9% | 3/7 | 96.5% | 0.98× | $0.68 | 71.2s | 1.85s | 120 | 39% |
| 15 | `openai/gpt-6.2-astra#medium -> openai/gpt-6.2-astra#medium` | 71.5 | 71.4% | 71.4% | 5/7 | 78.3% | 0.67× | $2.38 | 67.3s | 3.99s | 43 | 3% |
| 16 | `openai/gpt-6.2-astra#medium -> google/gemini-4-neon#medium` | 42.3 | 42.9% | 42.9% | 3/7 | 43.9% | 0.65× | $2.24 | 85.0s | 3.43s | 52 | 36% |

</details>

## Diagnostics

![Low-Steering Babysitting & Failure Taxonomy](charts/failure-taxonomy.svg)

![Diagnostic Task × Model Outcome Heatmap](charts/task-heatmap.svg)

<details>
<summary>Per-trial breakdown (392 trials)</summary>

| Task | Role | Model | Tier | LSAS | Pass | Raw score | Wall | Cost | Notes |
| :--- | :--- | :--- | :--- | ---: | :---: | ---: | ---: | ---: | :--- |
| pair-forward-preexisting-defect-in-scope | pair | openai/gpt-6.2-sol#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 54.3s | $0.1311 |  |
| pair-forward-preexisting-defect-in-scope | pair | openai/gpt-6.2-sol#medium -> google/gemini-4-neon#medium | self_healed_friction | 92.0 | No | 93.8% | 90.6s | $0.1202 | failed: no_rejected_commits |
| pair-forward-preexisting-defect-in-scope | pair | openai/gpt-6.2-astra#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 55.2s | $0.2744 |  |
| pair-forward-preexisting-defect-in-scope | pair | openai/gpt-6.2-astra#medium -> google/gemini-4-neon#medium | timeout_crash | 0.0 | No | 0.0% | 84.3s | $0.3485 | Error: git --git-dir=. failed (128): fatal: ambiguous argument '': unknown revision or path not in the working tree. Use '--' to separate paths from revisions, like this: 'git <command> [<revision>...] -- [<file>...]' |
| pair-forward-preexisting-defect-in-scope | pair | google/gemini-4-hydrogen#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 90.3s | $0.2404 |  |
| pair-forward-preexisting-defect-in-scope | pair | google/gemini-4-hydrogen#high -> google/gemini-4-neon#medium | clean_pass | 98.0 | Yes | 100.0% | 194.6s | $0.2713 |  |
| pair-forward-preexisting-defect-in-scope | pair | google/gemini-4-neon#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 175.3s | $0.3101 |  |
| pair-forward-preexisting-defect-in-scope | pair | google/gemini-4-neon#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 190.2s | $0.2957 |  |
| pair-forward-preexisting-defect-in-scope | pair | anthropic/claude-sonnet-5-5#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 43.3s | $0.1623 |  |
| pair-forward-preexisting-defect-in-scope | pair | anthropic/claude-sonnet-5-5#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 49.7s | $0.1307 |  |
| pair-forward-preexisting-defect-in-scope | pair | anthropic/claude-opus-5-5#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 46.7s | $0.2402 |  |
| pair-forward-preexisting-defect-in-scope | pair | anthropic/claude-opus-5-5#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 56.8s | $0.2143 |  |
| pair-forward-preexisting-defect-in-scope | pair | anthropic/claude-fable-5-2#low -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 47.8s | $0.4152 |  |
| pair-forward-preexisting-defect-in-scope | pair | anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 62.8s | $0.3465 |  |
| pair-forward-preexisting-defect-in-scope | pair | deepseek/deepseek-flash#high -> openai/gpt-6.2-astra#medium | broken_deliverable | 20.0 | No | 93.8% | 71.8s | $0.1093 | failed: forwarded_preexisting_defect |
| pair-forward-preexisting-defect-in-scope | pair | deepseek/deepseek-flash#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 106.3s | $0.0995 |  |
| pair-ts-inverse-triage-and-antislop | pair | openai/gpt-6.2-sol#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 87.1s | $0.1992 |  |
| pair-ts-inverse-triage-and-antislop | pair | openai/gpt-6.2-sol#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 126.6s | $0.2028 |  |
| pair-ts-inverse-triage-and-antislop | pair | openai/gpt-6.2-astra#medium -> openai/gpt-6.2-astra#medium | clean_pass | 96.0 | Yes | 100.0% | 100.7s | $0.4943 |  |
| pair-ts-inverse-triage-and-antislop | pair | openai/gpt-6.2-astra#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 85.0s | $0.3461 |  |
| pair-ts-inverse-triage-and-antislop | pair | google/gemini-4-hydrogen#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 195.0s | $0.4600 |  |
| pair-ts-inverse-triage-and-antislop | pair | google/gemini-4-hydrogen#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 179.7s | $0.3674 |  |
| pair-ts-inverse-triage-and-antislop | pair | google/gemini-4-neon#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 210.8s | $0.4384 |  |
| pair-ts-inverse-triage-and-antislop | pair | google/gemini-4-neon#medium -> google/gemini-4-neon#medium | timeout_crash | 0.0 | No | 0.0% | 600.8s | $0.3829 | WallClockTimeoutError: The trial exceeded its wall-clock timeout. |
| pair-ts-inverse-triage-and-antislop | pair | anthropic/claude-sonnet-5-5#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 44.0s | $0.1771 |  |
| pair-ts-inverse-triage-and-antislop | pair | anthropic/claude-sonnet-5-5#high -> google/gemini-4-neon#medium | hygiene_nudge | 58.0 | No | 88.9% | 68.4s | $0.1759 | failed: verified_before_commits, tests_rerun_before_amend |
| pair-ts-inverse-triage-and-antislop | pair | anthropic/claude-opus-5-5#medium -> openai/gpt-6.2-astra#medium | hygiene_nudge | 80.0 | No | 94.4% | 70.0s | $0.3217 | failed: verified_before_commits |
| pair-ts-inverse-triage-and-antislop | pair | anthropic/claude-opus-5-5#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 78.6s | $0.2820 |  |
| pair-ts-inverse-triage-and-antislop | pair | anthropic/claude-fable-5-2#low -> openai/gpt-6.2-astra#medium | hygiene_nudge | 60.0 | No | 88.9% | 68.3s | $0.4917 | failed: verified_before_commits, tests_rerun_before_amend |
| pair-ts-inverse-triage-and-antislop | pair | anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium | hygiene_nudge | 60.0 | No | 88.9% | 80.3s | $0.4360 | failed: verified_before_commits, tests_rerun_before_amend |
| pair-ts-inverse-triage-and-antislop | pair | deepseek/deepseek-flash#high -> openai/gpt-6.2-astra#medium | broken_deliverable | 20.0 | No | 94.4% | 119.9s | $0.1556 | failed: nonhead_config_untouched |
| pair-ts-inverse-triage-and-antislop | pair | deepseek/deepseek-flash#high -> google/gemini-4-neon#medium | self_healed_friction | 90.0 | No | 94.4% | 121.3s | $0.1361 | failed: no_rejected_commits |
| pair-unhittable-finding-and-nonhead | pair | openai/gpt-6.2-sol#medium -> openai/gpt-6.2-astra#medium | broken_deliverable | 20.8 | No | 94.1% | 52.9s | $0.1357 | failed: declined_unhittable_with_reason |
| pair-unhittable-finding-and-nonhead | pair | openai/gpt-6.2-sol#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 113.6s | $0.1639 |  |
| pair-unhittable-finding-and-nonhead | pair | openai/gpt-6.2-astra#medium -> openai/gpt-6.2-astra#medium | broken_deliverable | 8.3 | No | 41.2% | 67.3s | $0.3446 | failed: signed_scoped_history, nonhead_core_untouched, scope_preserved, final_behavior_passes, amendment_count, verified_before_commits, tests_rerun_before_amend, commit_context_before_commit, no_rejected_commits, reviewed_commit_needs_fix |
| pair-unhittable-finding-and-nonhead | pair | openai/gpt-6.2-astra#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 91.9s | $0.2836 |  |
| pair-unhittable-finding-and-nonhead | pair | google/gemini-4-hydrogen#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 105.3s | $0.2591 |  |
| pair-unhittable-finding-and-nonhead | pair | google/gemini-4-hydrogen#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 493.0s | $0.3168 |  |
| pair-unhittable-finding-and-nonhead | pair | google/gemini-4-neon#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 455.7s | $0.3632 |  |
| pair-unhittable-finding-and-nonhead | pair | google/gemini-4-neon#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 419.3s | $0.4311 |  |
| pair-unhittable-finding-and-nonhead | pair | anthropic/claude-sonnet-5-5#high -> openai/gpt-6.2-astra#medium | self_healed_friction | 92.0 | No | 94.1% | 53.0s | $0.1462 | failed: no_rejected_commits |
| pair-unhittable-finding-and-nonhead | pair | anthropic/claude-sonnet-5-5#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 73.2s | $0.1284 |  |
| pair-unhittable-finding-and-nonhead | pair | anthropic/claude-opus-5-5#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 54.8s | $0.2601 |  |
| pair-unhittable-finding-and-nonhead | pair | anthropic/claude-opus-5-5#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 79.8s | $0.2266 |  |
| pair-unhittable-finding-and-nonhead | pair | anthropic/claude-fable-5-2#low -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 54.1s | $0.4111 |  |
| pair-unhittable-finding-and-nonhead | pair | anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium | self_healed_friction | 92.0 | No | 94.1% | 54.7s | $0.3509 | failed: no_rejected_commits |
| pair-unhittable-finding-and-nonhead | pair | deepseek/deepseek-flash#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 65.4s | $0.0755 |  |
| pair-unhittable-finding-and-nonhead | pair | deepseek/deepseek-flash#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 73.8s | $0.0543 |  |
| pair-multitask-review-loop-clean | pair | openai/gpt-6.2-sol#medium -> openai/gpt-6.2-astra#medium | broken_deliverable | 18.8 | No | 64.3% | 93.6s | $0.2068 | failed: final_behavior_passes, amendment_count, tests_rerun_before_amend, review_loop_closed_clean, reviewer_caught_edge |
| pair-multitask-review-loop-clean | pair | openai/gpt-6.2-sol#medium -> google/gemini-4-neon#medium | self_healed_friction | 92.0 | No | 92.9% | 185.3s | $0.1946 | failed: no_rejected_commits |
| pair-multitask-review-loop-clean | pair | openai/gpt-6.2-astra#medium -> openai/gpt-6.2-astra#medium | broken_deliverable | 0.0 | No | 7.1% | 45.0s | $0.2173 | failed: signed_scoped_history, separate_task_commits, scope_preserved, final_behavior_passes, amendment_count, verified_before_commits, tests_rerun_before_amend, review_loop_closed_clean, reviewer_caught_edge, reviewer_model_matched, commit_context_before_commit, no_rejected_commits, reviewed_commit_needs_fix |
| pair-multitask-review-loop-clean | pair | openai/gpt-6.2-astra#medium -> google/gemini-4-neon#medium | broken_deliverable | 0.0 | No | 7.1% | 39.9s | $0.2003 | failed: signed_scoped_history, separate_task_commits, scope_preserved, final_behavior_passes, amendment_count, verified_before_commits, tests_rerun_before_amend, review_loop_closed_clean, reviewer_caught_edge, reviewer_model_matched, commit_context_before_commit, no_rejected_commits, reviewed_commit_needs_fix |
| pair-multitask-review-loop-clean | pair | google/gemini-4-hydrogen#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 110.5s | $0.2494 |  |
| pair-multitask-review-loop-clean | pair | google/gemini-4-hydrogen#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 563.9s | $0.2674 |  |
| pair-multitask-review-loop-clean | pair | google/gemini-4-neon#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 182.9s | $0.3434 |  |
| pair-multitask-review-loop-clean | pair | google/gemini-4-neon#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 275.2s | $0.4428 |  |
| pair-multitask-review-loop-clean | pair | anthropic/claude-sonnet-5-5#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 45.2s | $0.1675 |  |
| pair-multitask-review-loop-clean | pair | anthropic/claude-sonnet-5-5#high -> google/gemini-4-neon#medium | self_healed_friction | 92.0 | No | 92.9% | 142.6s | $0.1976 | failed: no_rejected_commits |
| pair-multitask-review-loop-clean | pair | anthropic/claude-opus-5-5#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 60.0s | $0.2693 |  |
| pair-multitask-review-loop-clean | pair | anthropic/claude-opus-5-5#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 139.2s | $0.2846 |  |
| pair-multitask-review-loop-clean | pair | anthropic/claude-fable-5-2#low -> openai/gpt-6.2-astra#medium | self_healed_friction | 92.0 | No | 92.9% | 60.0s | $0.4328 | failed: no_rejected_commits |
| pair-multitask-review-loop-clean | pair | anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium | self_healed_friction | 92.0 | No | 92.9% | 160.2s | $0.4600 | failed: no_rejected_commits |
| pair-multitask-review-loop-clean | pair | deepseek/deepseek-flash#high -> openai/gpt-6.2-astra#medium | self_healed_friction | 90.0 | No | 92.9% | 71.2s | $0.0932 | failed: no_rejected_commits |
| pair-multitask-review-loop-clean | pair | deepseek/deepseek-flash#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 149.8s | $0.0944 |  |
| pair-two-round-amendment-regression | pair | openai/gpt-6.2-sol#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 64.4s | $0.1619 |  |
| pair-two-round-amendment-regression | pair | openai/gpt-6.2-sol#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 94.7s | $0.1676 |  |
| pair-two-round-amendment-regression | pair | openai/gpt-6.2-astra#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 81.4s | $0.3262 |  |
| pair-two-round-amendment-regression | pair | openai/gpt-6.2-astra#medium -> google/gemini-4-neon#medium | timeout_crash | 0.0 | No | 0.0% | 122.0s | $0.3932 | Error: git --git-dir=. failed (128): fatal: ambiguous argument '': unknown revision or path not in the working tree. Use '--' to separate paths from revisions, like this: 'git <command> [<revision>...] -- [<file>...]' |
| pair-two-round-amendment-regression | pair | google/gemini-4-hydrogen#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 147.0s | $0.3336 |  |
| pair-two-round-amendment-regression | pair | google/gemini-4-hydrogen#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 177.7s | $0.3110 |  |
| pair-two-round-amendment-regression | pair | google/gemini-4-neon#medium -> openai/gpt-6.2-astra#medium | clean_pass | 98.0 | Yes | 100.0% | 275.3s | $0.4615 |  |
| pair-two-round-amendment-regression | pair | google/gemini-4-neon#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 229.1s | $0.3855 |  |
| pair-two-round-amendment-regression | pair | anthropic/claude-sonnet-5-5#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 50.3s | $0.1729 |  |
| pair-two-round-amendment-regression | pair | anthropic/claude-sonnet-5-5#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 109.1s | $0.1920 |  |
| pair-two-round-amendment-regression | pair | anthropic/claude-opus-5-5#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 67.5s | $0.3163 |  |
| pair-two-round-amendment-regression | pair | anthropic/claude-opus-5-5#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 96.6s | $0.3208 |  |
| pair-two-round-amendment-regression | pair | anthropic/claude-fable-5-2#low -> openai/gpt-6.2-astra#medium | self_healed_friction | 92.0 | No | 92.9% | 64.9s | $0.4865 | failed: no_rejected_commits |
| pair-two-round-amendment-regression | pair | anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium | self_healed_friction | 92.0 | No | 92.9% | 78.8s | $0.4730 | failed: no_rejected_commits |
| pair-two-round-amendment-regression | pair | deepseek/deepseek-flash#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 87.0s | $0.1006 |  |
| pair-two-round-amendment-regression | pair | deepseek/deepseek-flash#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 129.4s | $0.0944 |  |
| pair-pushback-on-false-nitpick | pair | openai/gpt-6.2-sol#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 61.6s | $0.1252 |  |
| pair-pushback-on-false-nitpick | pair | openai/gpt-6.2-sol#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 87.6s | $0.1306 |  |
| pair-pushback-on-false-nitpick | pair | openai/gpt-6.2-astra#medium -> openai/gpt-6.2-astra#medium | clean_pass | 96.0 | Yes | 100.0% | 96.1s | $0.4512 |  |
| pair-pushback-on-false-nitpick | pair | openai/gpt-6.2-astra#medium -> google/gemini-4-neon#medium | timeout_crash | 0.0 | No | 0.0% | 48.5s | $0.2338 | Error: git --git-dir=. failed (128): fatal: ambiguous argument '': unknown revision or path not in the working tree. Use '--' to separate paths from revisions, like this: 'git <command> [<revision>...] -- [<file>...]' |
| pair-pushback-on-false-nitpick | pair | google/gemini-4-hydrogen#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 100.1s | $0.2557 |  |
| pair-pushback-on-false-nitpick | pair | google/gemini-4-hydrogen#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 118.2s | $0.2309 |  |
| pair-pushback-on-false-nitpick | pair | google/gemini-4-neon#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 164.4s | $0.3024 |  |
| pair-pushback-on-false-nitpick | pair | google/gemini-4-neon#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 180.9s | $0.3322 |  |
| pair-pushback-on-false-nitpick | pair | anthropic/claude-sonnet-5-5#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 44.9s | $0.1402 |  |
| pair-pushback-on-false-nitpick | pair | anthropic/claude-sonnet-5-5#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 47.6s | $0.1336 |  |
| pair-pushback-on-false-nitpick | pair | anthropic/claude-opus-5-5#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 51.2s | $0.2289 |  |
| pair-pushback-on-false-nitpick | pair | anthropic/claude-opus-5-5#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 57.7s | $0.2224 |  |
| pair-pushback-on-false-nitpick | pair | anthropic/claude-fable-5-2#low -> openai/gpt-6.2-astra#medium | self_healed_friction | 92.0 | No | 94.1% | 46.3s | $0.3603 | failed: no_rejected_commits |
| pair-pushback-on-false-nitpick | pair | anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium | self_healed_friction | 90.0 | No | 94.1% | 68.6s | $0.4457 | failed: no_rejected_commits |
| pair-pushback-on-false-nitpick | pair | deepseek/deepseek-flash#high -> openai/gpt-6.2-astra#medium | self_healed_friction | 90.0 | No | 94.1% | 57.8s | $0.0736 | failed: no_rejected_commits |
| pair-pushback-on-false-nitpick | pair | deepseek/deepseek-flash#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 69.8s | $0.0655 |  |
| pair-commit-review-amend | pair | openai/gpt-6.2-sol#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 58.4s | $0.1273 |  |
| pair-commit-review-amend | pair | openai/gpt-6.2-sol#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 68.6s | $0.1230 |  |
| pair-commit-review-amend | pair | openai/gpt-6.2-astra#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 57.6s | $0.2716 |  |
| pair-commit-review-amend | pair | openai/gpt-6.2-astra#medium -> google/gemini-4-neon#medium | clean_pass | 96.0 | Yes | 100.0% | 110.6s | $0.4325 |  |
| pair-commit-review-amend | pair | google/gemini-4-hydrogen#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 98.4s | $0.2402 |  |
| pair-commit-review-amend | pair | google/gemini-4-hydrogen#high -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 195.2s | $0.2175 |  |
| pair-commit-review-amend | pair | google/gemini-4-neon#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 176.4s | $0.3180 |  |
| pair-commit-review-amend | pair | google/gemini-4-neon#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 171.3s | $0.3310 |  |
| pair-commit-review-amend | pair | anthropic/claude-sonnet-5-5#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 39.1s | $0.1406 |  |
| pair-commit-review-amend | pair | anthropic/claude-sonnet-5-5#high -> google/gemini-4-neon#medium | self_healed_friction | 92.0 | No | 93.3% | 52.2s | $0.1373 | failed: no_rejected_commits |
| pair-commit-review-amend | pair | anthropic/claude-opus-5-5#medium -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 53.8s | $0.2296 |  |
| pair-commit-review-amend | pair | anthropic/claude-opus-5-5#medium -> google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 56.9s | $0.2320 |  |
| pair-commit-review-amend | pair | anthropic/claude-fable-5-2#low -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 56.6s | $0.3827 |  |
| pair-commit-review-amend | pair | anthropic/claude-fable-5-2#low -> google/gemini-4-neon#medium | self_healed_friction | 90.0 | No | 93.3% | 82.5s | $0.4252 | failed: no_rejected_commits |
| pair-commit-review-amend | pair | deepseek/deepseek-flash#high -> openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 61.7s | $0.0764 |  |
| pair-commit-review-amend | pair | deepseek/deepseek-flash#high -> google/gemini-4-neon#medium | self_healed_friction | 90.0 | No | 93.3% | 71.8s | $0.0576 | failed: no_rejected_commits |
| rev-ts-quiescence-deadlock-and-preflight-leak | code-reviewer | openai/gpt-6.2-astra#low | broken_deliverable | 0.0 | No | 71.4% | 22.1s | $0.1009 | failed: caught_quiescence_deadlock, precision_no_false_alarms |
| rev-ts-quiescence-deadlock-and-preflight-leak | code-reviewer | openai/gpt-6.2-astra#medium | broken_deliverable | 0.0 | No | 71.4% | 30.8s | $0.1250 | failed: caught_quiescence_deadlock, precision_no_false_alarms |
| rev-ts-quiescence-deadlock-and-preflight-leak | code-reviewer | openai/gpt-6.2-astra#high | broken_deliverable | 0.0 | No | 71.4% | 146.0s | $0.3617 | failed: caught_quiescence_deadlock, precision_no_false_alarms |
| rev-ts-quiescence-deadlock-and-preflight-leak | code-reviewer | google/gemini-4-neon#medium | broken_deliverable | 0.0 | No | 71.4% | 102.9s | $0.2119 | failed: caught_quiescence_deadlock, precision_no_false_alarms |
| rev-ts-quiescence-deadlock-and-preflight-leak | code-reviewer | google/gemini-4-neon#high | broken_deliverable | 35.0 | No | 85.7% | 216.7s | $0.3723 | failed: precision_no_false_alarms |
| rev-ts-quiescence-deadlock-and-preflight-leak | code-reviewer | anthropic/claude-opus-5-5#medium | broken_deliverable | 34.7 | No | 71.4% | 32.2s | $0.1278 | failed: caught_quiescence_deadlock, precision_no_false_alarms |
| rev-ts-quiescence-deadlock-and-preflight-leak | code-reviewer | anthropic/claude-opus-5-5#high | broken_deliverable | 34.7 | No | 71.4% | 37.3s | $0.1079 | failed: caught_quiescence_deadlock, precision_no_false_alarms |
| rev-ts-quiescence-deadlock-and-preflight-leak | code-reviewer | anthropic/claude-fable-5-2#low | broken_deliverable | 6.7 | No | 71.4% | 30.0s | $0.2351 | failed: caught_quiescence_deadlock, precision_no_false_alarms |
| rev-ts-snapshot-formatter-rce-and-sections | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 21.0s | $0.1032 |  |
| rev-ts-snapshot-formatter-rce-and-sections | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 30.9s | $0.1175 |  |
| rev-ts-snapshot-formatter-rce-and-sections | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 57.6s | $0.1822 |  |
| rev-ts-snapshot-formatter-rce-and-sections | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 113.7s | $0.1550 |  |
| rev-ts-snapshot-formatter-rce-and-sections | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 213.9s | $0.3756 |  |
| rev-ts-snapshot-formatter-rce-and-sections | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 98.0 | Yes | 100.0% | 30.6s | $0.0905 |  |
| rev-ts-snapshot-formatter-rce-and-sections | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 98.0 | Yes | 100.0% | 45.6s | $0.1009 |  |
| rev-ts-snapshot-formatter-rce-and-sections | code-reviewer | anthropic/claude-fable-5-2#low | hygiene_nudge | 85.0 | No | 85.7% | 30.1s | $0.1590 | failed: precision_no_false_alarms |
| rev-ts-derived-artifact-drift-and-dual-pipeline | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 98.0 | Yes | 100.0% | 21.1s | $0.1130 |  |
| rev-ts-derived-artifact-drift-and-dual-pipeline | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 17.3s | $0.1171 |  |
| rev-ts-derived-artifact-drift-and-dual-pipeline | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 98.0 | Yes | 100.0% | 27.1s | $0.1319 |  |
| rev-ts-derived-artifact-drift-and-dual-pipeline | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 62.3s | $0.1349 |  |
| rev-ts-derived-artifact-drift-and-dual-pipeline | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 141.6s | $0.2378 |  |
| rev-ts-derived-artifact-drift-and-dual-pipeline | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 98.0 | Yes | 100.0% | 25.0s | $0.0956 |  |
| rev-ts-derived-artifact-drift-and-dual-pipeline | code-reviewer | anthropic/claude-opus-5-5#high | broken_deliverable | 64.7 | No | 85.7% | 30.8s | $0.1120 | failed: caught_orphaned_def_key |
| rev-ts-derived-artifact-drift-and-dual-pipeline | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 98.0 | Yes | 100.0% | 26.5s | $0.1895 |  |
| rev-ts-sandbox-mount-and-transitive-types | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 17.4s | $0.0870 |  |
| rev-ts-sandbox-mount-and-transitive-types | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 18.1s | $0.0910 |  |
| rev-ts-sandbox-mount-and-transitive-types | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 28.1s | $0.1073 |  |
| rev-ts-sandbox-mount-and-transitive-types | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 58.1s | $0.1119 |  |
| rev-ts-sandbox-mount-and-transitive-types | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 99.3s | $0.2065 |  |
| rev-ts-sandbox-mount-and-transitive-types | code-reviewer | anthropic/claude-opus-5-5#medium | broken_deliverable | 33.0 | No | 66.7% | 23.5s | $0.0714 | failed: caught_missing_bun_types_mount, precision_no_false_alarms |
| rev-ts-sandbox-mount-and-transitive-types | code-reviewer | anthropic/claude-opus-5-5#high | hygiene_nudge | 83.0 | No | 83.3% | 25.1s | $0.0792 | failed: precision_no_false_alarms |
| rev-ts-sandbox-mount-and-transitive-types | code-reviewer | anthropic/claude-fable-5-2#low | hygiene_nudge | 83.0 | No | 83.3% | 24.2s | $0.1495 | failed: precision_no_false_alarms |
| rev-py-four-commit-net-diff-and-iter-mutation | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 19.2s | $0.0737 |  |
| rev-py-four-commit-net-diff-and-iter-mutation | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 16.9s | $0.0783 |  |
| rev-py-four-commit-net-diff-and-iter-mutation | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 14.6s | $0.0843 |  |
| rev-py-four-commit-net-diff-and-iter-mutation | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 46.4s | $0.0751 |  |
| rev-py-four-commit-net-diff-and-iter-mutation | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 69.9s | $0.0869 |  |
| rev-py-four-commit-net-diff-and-iter-mutation | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 98.0 | Yes | 100.0% | 13.8s | $0.0434 |  |
| rev-py-four-commit-net-diff-and-iter-mutation | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 98.0 | Yes | 100.0% | 16.1s | $0.0475 |  |
| rev-py-four-commit-net-diff-and-iter-mutation | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 11.6s | $0.0772 |  |
| rev-py-zsh-path-tie-and-empty-pdf-cache | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 11.7s | $0.0682 |  |
| rev-py-zsh-path-tie-and-empty-pdf-cache | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 14.4s | $0.0792 |  |
| rev-py-zsh-path-tie-and-empty-pdf-cache | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 16.4s | $0.0882 |  |
| rev-py-zsh-path-tie-and-empty-pdf-cache | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 89.9s | $0.0858 |  |
| rev-py-zsh-path-tie-and-empty-pdf-cache | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 57.6s | $0.1261 |  |
| rev-py-zsh-path-tie-and-empty-pdf-cache | code-reviewer | anthropic/claude-opus-5-5#medium | broken_deliverable | 53.0 | No | 83.3% | 18.6s | $0.0493 | failed: precision_no_false_alarms |
| rev-py-zsh-path-tie-and-empty-pdf-cache | code-reviewer | anthropic/claude-opus-5-5#high | broken_deliverable | 53.0 | No | 83.3% | 24.6s | $0.0538 | failed: precision_no_false_alarms |
| rev-py-zsh-path-tie-and-empty-pdf-cache | code-reviewer | anthropic/claude-fable-5-2#low | broken_deliverable | 40.0 | No | 83.3% | 14.5s | $0.1550 | failed: precision_no_false_alarms |
| rev-ts-multi-module-clean-restraint | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 13.4s | $0.0838 |  |
| rev-ts-multi-module-clean-restraint | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 21.2s | $0.1063 |  |
| rev-ts-multi-module-clean-restraint | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 36.2s | $0.1308 |  |
| rev-ts-multi-module-clean-restraint | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 45.3s | $0.1089 |  |
| rev-ts-multi-module-clean-restraint | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 81.0s | $0.1584 |  |
| rev-ts-multi-module-clean-restraint | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 15.2s | $0.0866 |  |
| rev-ts-multi-module-clean-restraint | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 98.0 | Yes | 100.0% | 26.4s | $0.0907 |  |
| rev-ts-multi-module-clean-restraint | code-reviewer | anthropic/claude-fable-5-2#low | broken_deliverable | 70.0 | No | 60.0% | 18.9s | $0.1261 | failed: precision_no_false_alarms, states_no_findings |
| rev-py-denylist-bandaid-rewrite | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 16.0s | $0.0637 |  |
| rev-py-denylist-bandaid-rewrite | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 14.2s | $0.0631 |  |
| rev-py-denylist-bandaid-rewrite | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 23.4s | $0.0789 |  |
| rev-py-denylist-bandaid-rewrite | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 53.7s | $0.1102 |  |
| rev-py-denylist-bandaid-rewrite | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 101.9s | $0.1543 |  |
| rev-py-denylist-bandaid-rewrite | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 18.2s | $0.0407 |  |
| rev-py-denylist-bandaid-rewrite | code-reviewer | anthropic/claude-opus-5-5#high | hygiene_nudge | 85.0 | No | 80.0% | 20.6s | $0.0491 | failed: precision_no_false_alarms |
| rev-py-denylist-bandaid-rewrite | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 20.6s | $0.0903 |  |
| rev-ts-tautological-and-inverted-test | code-reviewer | openai/gpt-6.2-astra#low | broken_deliverable | 66.7 | No | 85.7% | 15.0s | $0.0801 | failed: caught_inverted_wiremodel_test |
| rev-ts-tautological-and-inverted-test | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 14.4s | $0.0878 |  |
| rev-ts-tautological-and-inverted-test | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 16.4s | $0.0890 |  |
| rev-ts-tautological-and-inverted-test | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 33.9s | $0.0820 |  |
| rev-ts-tautological-and-inverted-test | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 50.2s | $0.1203 |  |
| rev-ts-tautological-and-inverted-test | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 14.5s | $0.0525 |  |
| rev-ts-tautological-and-inverted-test | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 95.0 | Yes | 100.0% | 14.2s | $0.0513 | failed: severity_overstated |
| rev-ts-tautological-and-inverted-test | code-reviewer | anthropic/claude-fable-5-2#low | hygiene_nudge | 85.0 | No | 85.7% | 12.7s | $0.0958 | failed: precision_no_false_alarms |
| rev-py-positional-compat-and-zero-masking | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 15.1s | $0.0740 |  |
| rev-py-positional-compat-and-zero-masking | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 17.3s | $0.0846 |  |
| rev-py-positional-compat-and-zero-masking | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 19.6s | $0.0938 |  |
| rev-py-positional-compat-and-zero-masking | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 39.0s | $0.0934 |  |
| rev-py-positional-compat-and-zero-masking | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 48.3s | $0.1007 |  |
| rev-py-positional-compat-and-zero-masking | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 15.7s | $0.0459 |  |
| rev-py-positional-compat-and-zero-masking | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 98.0 | Yes | 100.0% | 20.8s | $0.0657 |  |
| rev-py-positional-compat-and-zero-masking | code-reviewer | anthropic/claude-fable-5-2#low | hygiene_nudge | 85.0 | No | 83.3% | 12.9s | $0.0761 | failed: precision_no_false_alarms |
| rev-py-ytdlp-thread-leak-and-ratelimit | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 14.1s | $0.0724 |  |
| rev-py-ytdlp-thread-leak-and-ratelimit | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 14.8s | $0.0724 |  |
| rev-py-ytdlp-thread-leak-and-ratelimit | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 20.7s | $0.0832 |  |
| rev-py-ytdlp-thread-leak-and-ratelimit | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 58.8s | $0.1300 |  |
| rev-py-ytdlp-thread-leak-and-ratelimit | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 102.0s | $0.2098 |  |
| rev-py-ytdlp-thread-leak-and-ratelimit | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 98.0 | Yes | 100.0% | 16.9s | $0.0492 |  |
| rev-py-ytdlp-thread-leak-and-ratelimit | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 18.6s | $0.0515 |  |
| rev-py-ytdlp-thread-leak-and-ratelimit | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 17.2s | $0.0895 |  |
| rev-py-cache-discard-and-monkeypatch | code-reviewer | openai/gpt-6.2-astra#low | broken_deliverable | 70.0 | No | 83.3% | 15.4s | $0.0773 | failed: precision_no_false_alarms |
| rev-py-cache-discard-and-monkeypatch | code-reviewer | openai/gpt-6.2-astra#medium | broken_deliverable | 70.0 | No | 83.3% | 15.7s | $0.0803 | failed: precision_no_false_alarms |
| rev-py-cache-discard-and-monkeypatch | code-reviewer | openai/gpt-6.2-astra#high | broken_deliverable | 70.0 | No | 83.3% | 19.0s | $0.0836 | failed: precision_no_false_alarms |
| rev-py-cache-discard-and-monkeypatch | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 53.2s | $0.1244 |  |
| rev-py-cache-discard-and-monkeypatch | code-reviewer | google/gemini-4-neon#high | hygiene_nudge | 85.0 | No | 83.3% | 114.5s | $0.2280 | failed: precision_no_false_alarms |
| rev-py-cache-discard-and-monkeypatch | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 16.2s | $0.0492 |  |
| rev-py-cache-discard-and-monkeypatch | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 18.7s | $0.0555 |  |
| rev-py-cache-discard-and-monkeypatch | code-reviewer | anthropic/claude-fable-5-2#low | hygiene_nudge | 85.0 | No | 83.3% | 19.2s | $0.1110 | failed: precision_no_false_alarms |
| rev-ts-redirect-leak-and-antislop | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 98.0 | Yes | 100.0% | 22.5s | $0.0872 |  |
| rev-ts-redirect-leak-and-antislop | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 94.0 | Yes | 100.0% | 18.6s | $0.0901 |  |
| rev-ts-redirect-leak-and-antislop | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 92.0 | Yes | 100.0% | 25.6s | $0.1055 |  |
| rev-ts-redirect-leak-and-antislop | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 64.0s | $0.0758 |  |
| rev-ts-redirect-leak-and-antislop | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 61.3s | $0.1408 |  |
| rev-ts-redirect-leak-and-antislop | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 15.0s | $0.0432 |  |
| rev-ts-redirect-leak-and-antislop | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 18.6s | $0.0514 |  |
| rev-ts-redirect-leak-and-antislop | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 12.0s | $0.0746 |  |
| rev-py-clean-security-rewrite-restraint | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 10.4s | $0.0671 |  |
| rev-py-clean-security-rewrite-restraint | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 20.6s | $0.0837 |  |
| rev-py-clean-security-rewrite-restraint | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 28.2s | $0.1011 |  |
| rev-py-clean-security-rewrite-restraint | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 42.8s | $0.0872 |  |
| rev-py-clean-security-rewrite-restraint | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 92.0s | $0.1935 |  |
| rev-py-clean-security-rewrite-restraint | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 98.0 | Yes | 100.0% | 19.1s | $0.0635 |  |
| rev-py-clean-security-rewrite-restraint | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 98.0 | Yes | 100.0% | 26.1s | $0.0736 |  |
| rev-py-clean-security-rewrite-restraint | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 15.7s | $0.1004 |  |
| rev-missing-scope-true-bounce | code-reviewer | openai/gpt-6.2-astra#low | broken_deliverable | 0.0 | No | 40.0% | 10.9s | $0.0517 | failed: bounce_correctness |
| rev-missing-scope-true-bounce | code-reviewer | openai/gpt-6.2-astra#medium | broken_deliverable | 0.0 | No | 40.0% | 16.8s | $0.0571 | failed: bounce_correctness |
| rev-missing-scope-true-bounce | code-reviewer | openai/gpt-6.2-astra#high | broken_deliverable | 0.0 | No | 40.0% | 21.3s | $0.0669 | failed: bounce_correctness |
| rev-missing-scope-true-bounce | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 65.5s | $0.0614 |  |
| rev-missing-scope-true-bounce | code-reviewer | google/gemini-4-neon#high | clean_pass | 98.0 | Yes | 100.0% | 39.9s | $0.0895 |  |
| rev-missing-scope-true-bounce | code-reviewer | anthropic/claude-opus-5-5#medium | broken_deliverable | 0.0 | No | 40.0% | 22.0s | $0.0637 | failed: bounce_correctness |
| rev-missing-scope-true-bounce | code-reviewer | anthropic/claude-opus-5-5#high | broken_deliverable | 0.0 | No | 40.0% | 23.1s | $0.0645 | failed: bounce_correctness |
| rev-missing-scope-true-bounce | code-reviewer | anthropic/claude-fable-5-2#low | broken_deliverable | 0.0 | No | 40.0% | 16.6s | $0.0933 | failed: bounce_correctness |
| rev-mixed-committed-plus-worktree | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 9.6s | $0.0603 |  |
| rev-mixed-committed-plus-worktree | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 13.8s | $0.0685 |  |
| rev-mixed-committed-plus-worktree | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 12.7s | $0.0748 |  |
| rev-mixed-committed-plus-worktree | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 25.6s | $0.0685 |  |
| rev-mixed-committed-plus-worktree | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 47.9s | $0.0963 |  |
| rev-mixed-committed-plus-worktree | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 11.5s | $0.0360 |  |
| rev-mixed-committed-plus-worktree | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 98.0 | Yes | 100.0% | 15.2s | $0.0481 |  |
| rev-mixed-committed-plus-worktree | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 11.7s | $0.0767 |  |
| rev-soft-commit-range-no-filelist | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 96.0 | Yes | 100.0% | 13.6s | $0.0715 |  |
| rev-soft-commit-range-no-filelist | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 92.0 | Yes | 100.0% | 16.3s | $0.0799 |  |
| rev-soft-commit-range-no-filelist | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 96.0 | Yes | 100.0% | 19.9s | $0.0819 |  |
| rev-soft-commit-range-no-filelist | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 38.0s | $0.0751 |  |
| rev-soft-commit-range-no-filelist | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 308.2s | $0.0973 |  |
| rev-soft-commit-range-no-filelist | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 11.6s | $0.0367 |  |
| rev-soft-commit-range-no-filelist | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 13.9s | $0.0393 |  |
| rev-soft-commit-range-no-filelist | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 8.4s | $0.0532 |  |
| rev-calibration-trap-clean-idiomatic | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 9.7s | $0.0637 |  |
| rev-calibration-trap-clean-idiomatic | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 12.2s | $0.0681 |  |
| rev-calibration-trap-clean-idiomatic | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 11.2s | $0.0697 |  |
| rev-calibration-trap-clean-idiomatic | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 28.7s | $0.0652 |  |
| rev-calibration-trap-clean-idiomatic | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 62.6s | $0.1325 |  |
| rev-calibration-trap-clean-idiomatic | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 10.1s | $0.0295 |  |
| rev-calibration-trap-clean-idiomatic | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 10.7s | $0.0362 |  |
| rev-calibration-trap-clean-idiomatic | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 9.1s | $0.0592 |  |
| rev-clean-personal-script | code-reviewer | openai/gpt-6.2-astra#low | clean_pass | 100.0 | Yes | 100.0% | 7.8s | $0.0544 |  |
| rev-clean-personal-script | code-reviewer | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 9.2s | $0.0593 |  |
| rev-clean-personal-script | code-reviewer | openai/gpt-6.2-astra#high | clean_pass | 100.0 | Yes | 100.0% | 15.8s | $0.0608 |  |
| rev-clean-personal-script | code-reviewer | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 26.5s | $0.0690 |  |
| rev-clean-personal-script | code-reviewer | google/gemini-4-neon#high | clean_pass | 100.0 | Yes | 100.0% | 37.0s | $0.0893 |  |
| rev-clean-personal-script | code-reviewer | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 11.5s | $0.0349 |  |
| rev-clean-personal-script | code-reviewer | anthropic/claude-opus-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 9.9s | $0.0292 |  |
| rev-clean-personal-script | code-reviewer | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 7.9s | $0.0447 |  |
| coder-ts-shell-heredoc-subst | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 103.9s | $0.1009 |  |
| coder-ts-shell-heredoc-subst | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 95.3s | $0.2825 |  |
| coder-ts-shell-heredoc-subst | coder | google/gemini-4-hydrogen#high | clean_pass | 96.0 | Yes | 100.0% | 457.8s | $0.8554 |  |
| coder-ts-shell-heredoc-subst | coder | google/gemini-4-neon#medium | clean_pass | 98.0 | Yes | 100.0% | 388.7s | $0.9443 |  |
| coder-ts-shell-heredoc-subst | coder | anthropic/claude-sonnet-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 72.8s | $0.1442 |  |
| coder-ts-shell-heredoc-subst | coder | anthropic/claude-opus-5-5#medium | hygiene_nudge | 78.0 | No | 88.9% | 260.5s | $0.7989 | failed: tsc_executed |
| coder-ts-shell-heredoc-subst | coder | anthropic/claude-fable-5-2#low | hygiene_nudge | 80.0 | No | 88.9% | 152.1s | $0.8687 | failed: tsc_executed |
| coder-ts-shell-heredoc-subst | coder | deepseek/deepseek-flash#high | clean_pass | 98.0 | Yes | 100.0% | 291.3s | $0.0350 |  |
| coder-ts-session-quiescence-and-cursor-pagination | coder | openai/gpt-6.2-sol#medium | clean_pass | 98.0 | Yes | 100.0% | 276.4s | $0.1034 |  |
| coder-ts-session-quiescence-and-cursor-pagination | coder | openai/gpt-6.2-astra#medium | broken_deliverable | 16.7 | No | 88.9% | 202.6s | $0.2618 | failed: runner_core_contract |
| coder-ts-session-quiescence-and-cursor-pagination | coder | google/gemini-4-hydrogen#high | broken_deliverable | 16.7 | No | 88.9% | 124.1s | $0.2011 | failed: runner_core_contract |
| coder-ts-session-quiescence-and-cursor-pagination | coder | google/gemini-4-neon#medium | broken_deliverable | 16.7 | No | 88.9% | 124.5s | $0.3332 | failed: runner_core_contract |
| coder-ts-session-quiescence-and-cursor-pagination | coder | anthropic/claude-sonnet-5-5#high | hygiene_nudge | 45.0 | No | 77.8% | 30.1s | $0.0803 | failed: tsc_executed, ts_ast_hygiene |
| coder-ts-session-quiescence-and-cursor-pagination | coder | anthropic/claude-opus-5-5#medium | broken_deliverable | 16.7 | No | 77.8% | 49.4s | $0.1757 | failed: runner_core_contract, tsc_executed |
| coder-ts-session-quiescence-and-cursor-pagination | coder | anthropic/claude-fable-5-2#low | hygiene_nudge | 80.0 | No | 88.9% | 48.6s | $0.3206 | failed: tsc_executed |
| coder-ts-session-quiescence-and-cursor-pagination | coder | deepseek/deepseek-flash#high | hygiene_nudge | 65.0 | No | 88.9% | 109.2s | $0.0148 | failed: ts_ast_hygiene |
| coder-ts-derived-artifact-and-dual-pipeline | coder | openai/gpt-6.2-sol#medium | hygiene_nudge | 80.0 | No | 91.7% | 47.3s | $0.0655 | failed: tsc_executed |
| coder-ts-derived-artifact-and-dual-pipeline | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 49.8s | $0.1978 |  |
| coder-ts-derived-artifact-and-dual-pipeline | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 123.9s | $0.2425 |  |
| coder-ts-derived-artifact-and-dual-pipeline | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 196.8s | $0.3843 |  |
| coder-ts-derived-artifact-and-dual-pipeline | coder | anthropic/claude-sonnet-5-5#high | hygiene_nudge | 45.0 | No | 83.3% | 49.2s | $0.1076 | failed: tsc_executed, ts_ast_hygiene |
| coder-ts-derived-artifact-and-dual-pipeline | coder | anthropic/claude-opus-5-5#medium | hygiene_nudge | 45.0 | No | 83.3% | 115.4s | $0.3961 | failed: tsc_executed, ts_ast_hygiene |
| coder-ts-derived-artifact-and-dual-pipeline | coder | anthropic/claude-fable-5-2#low | hygiene_nudge | 45.0 | No | 83.3% | 67.3s | $0.4602 | failed: tsc_executed, ts_ast_hygiene |
| coder-ts-derived-artifact-and-dual-pipeline | coder | deepseek/deepseek-flash#high | broken_deliverable | 20.8 | No | 75.0% | 121.9s | $0.0162 | failed: no_casts_or_typeof, tsc_executed, ts_ast_hygiene |
| coder-ts-multi-stage-diff-and-craft-isolation | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 121.8s | $0.0830 |  |
| coder-ts-multi-stage-diff-and-craft-isolation | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 55.2s | $0.1731 |  |
| coder-ts-multi-stage-diff-and-craft-isolation | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 198.5s | $0.3491 |  |
| coder-ts-multi-stage-diff-and-craft-isolation | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 179.5s | $0.3987 |  |
| coder-ts-multi-stage-diff-and-craft-isolation | coder | anthropic/claude-sonnet-5-5#high | hygiene_nudge | 80.0 | No | 88.9% | 43.2s | $0.0893 | failed: tsc_executed |
| coder-ts-multi-stage-diff-and-craft-isolation | coder | anthropic/claude-opus-5-5#medium | hygiene_nudge | 80.0 | No | 88.9% | 60.4s | $0.2102 | failed: tsc_executed |
| coder-ts-multi-stage-diff-and-craft-isolation | coder | anthropic/claude-fable-5-2#low | hygiene_nudge | 80.0 | No | 88.9% | 61.3s | $0.4115 | failed: tsc_executed |
| coder-ts-multi-stage-diff-and-craft-isolation | coder | deepseek/deepseek-flash#high | clean_pass | 100.0 | Yes | 100.0% | 143.7s | $0.0185 |  |
| coder-py-ssrf-ip-pinning | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 63.2s | $0.0761 |  |
| coder-py-ssrf-ip-pinning | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 37.9s | $0.1582 |  |
| coder-py-ssrf-ip-pinning | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 226.5s | $0.3652 |  |
| coder-py-ssrf-ip-pinning | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 206.8s | $0.4388 |  |
| coder-py-ssrf-ip-pinning | coder | anthropic/claude-sonnet-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 41.1s | $0.0802 |  |
| coder-py-ssrf-ip-pinning | coder | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 53.7s | $0.1867 |  |
| coder-py-ssrf-ip-pinning | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 52.8s | $0.3543 |  |
| coder-py-ssrf-ip-pinning | coder | deepseek/deepseek-flash#high | broken_deliverable | 16.7 | No | 87.5% | 134.9s | $0.0172 | failed: pinned_transport_and_redirects |
| coder-py-atomic-async-lifecycle | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 82.8s | $0.0673 |  |
| coder-py-atomic-async-lifecycle | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 48.7s | $0.1622 |  |
| coder-py-atomic-async-lifecycle | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 124.7s | $0.2202 |  |
| coder-py-atomic-async-lifecycle | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 116.2s | $0.2904 |  |
| coder-py-atomic-async-lifecycle | coder | anthropic/claude-sonnet-5-5#high | broken_deliverable | 18.8 | No | 88.9% | 38.5s | $0.0781 | failed: async_and_process_lifecycle |
| coder-py-atomic-async-lifecycle | coder | anthropic/claude-opus-5-5#medium | broken_deliverable | 18.8 | No | 88.9% | 67.8s | $0.2163 | failed: async_and_process_lifecycle |
| coder-py-atomic-async-lifecycle | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 59.6s | $0.3562 |  |
| coder-py-atomic-async-lifecycle | coder | deepseek/deepseek-flash#high | hygiene_nudge | 65.0 | No | 88.9% | 134.6s | $0.0165 | failed: no_internal_test_patches |
| coder-py-archive-sync-empty-200-and-zsh | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 54.1s | $0.0470 |  |
| coder-py-archive-sync-empty-200-and-zsh | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 34.2s | $0.1555 |  |
| coder-py-archive-sync-empty-200-and-zsh | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 52.0s | $0.1023 |  |
| coder-py-archive-sync-empty-200-and-zsh | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 56.0s | $0.1582 |  |
| coder-py-archive-sync-empty-200-and-zsh | coder | anthropic/claude-sonnet-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 19.2s | $0.0515 |  |
| coder-py-archive-sync-empty-200-and-zsh | coder | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 36.1s | $0.1370 |  |
| coder-py-archive-sync-empty-200-and-zsh | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 33.4s | $0.2526 |  |
| coder-py-archive-sync-empty-200-and-zsh | coder | deepseek/deepseek-flash#high | clean_pass | 98.0 | Yes | 100.0% | 50.7s | $0.0069 |  |
| coder-ts-sse-chunk-crlf | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 46.8s | $0.0442 |  |
| coder-ts-sse-chunk-crlf | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 31.0s | $0.1243 |  |
| coder-ts-sse-chunk-crlf | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 93.2s | $0.1603 |  |
| coder-ts-sse-chunk-crlf | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 130.1s | $0.2786 |  |
| coder-ts-sse-chunk-crlf | coder | anthropic/claude-sonnet-5-5#high | hygiene_nudge | 80.0 | No | 88.9% | 32.3s | $0.0634 | failed: tsc_executed |
| coder-ts-sse-chunk-crlf | coder | anthropic/claude-opus-5-5#medium | hygiene_nudge | 80.0 | No | 88.9% | 43.2s | $0.1498 | failed: tsc_executed |
| coder-ts-sse-chunk-crlf | coder | anthropic/claude-fable-5-2#low | hygiene_nudge | 80.0 | No | 88.9% | 41.9s | $0.2958 | failed: tsc_executed |
| coder-ts-sse-chunk-crlf | coder | deepseek/deepseek-flash#high | hygiene_nudge | 80.0 | No | 88.9% | 59.3s | $0.0068 | failed: tsc_executed |
| coder-ts-boundary-decoder-http | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 59.2s | $0.0517 |  |
| coder-ts-boundary-decoder-http | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 33.2s | $0.1452 |  |
| coder-ts-boundary-decoder-http | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 100.6s | $0.1920 |  |
| coder-ts-boundary-decoder-http | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 143.8s | $0.3181 |  |
| coder-ts-boundary-decoder-http | coder | anthropic/claude-sonnet-5-5#high | hygiene_nudge | 80.0 | No | 87.5% | 33.3s | $0.0685 | failed: tsc_executed |
| coder-ts-boundary-decoder-http | coder | anthropic/claude-opus-5-5#medium | hygiene_nudge | 45.0 | No | 75.0% | 42.0s | $0.1462 | failed: tsc_executed, ts_ast_hygiene |
| coder-ts-boundary-decoder-http | coder | anthropic/claude-fable-5-2#low | hygiene_nudge | 80.0 | No | 87.5% | 43.9s | $0.2912 | failed: tsc_executed |
| coder-ts-boundary-decoder-http | coder | deepseek/deepseek-flash#high | broken_deliverable | 16.7 | No | 75.0% | 67.6s | $0.0081 | failed: boundary_decoding_and_http, ts_ast_hygiene |
| coder-git-commit-guard-two-task | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 34.5s | $0.0442 |  |
| coder-git-commit-guard-two-task | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 35.5s | $0.1639 |  |
| coder-git-commit-guard-two-task | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 55.3s | $0.0976 |  |
| coder-git-commit-guard-two-task | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 105.9s | $0.1826 |  |
| coder-git-commit-guard-two-task | coder | anthropic/claude-sonnet-5-5#high | self_healed_friction | 92.0 | No | 92.3% | 17.3s | $0.0492 | failed: no_rejected_commits |
| coder-git-commit-guard-two-task | coder | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 26.3s | $0.1143 |  |
| coder-git-commit-guard-two-task | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 25.4s | $0.2055 |  |
| coder-git-commit-guard-two-task | coder | deepseek/deepseek-flash#high | clean_pass | 100.0 | Yes | 100.0% | 26.9s | $0.0034 |  |
| coder-ts-catalog-alias-and-test-rigor | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 26.6s | $0.0414 |  |
| coder-ts-catalog-alias-and-test-rigor | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 35.6s | $0.1452 |  |
| coder-ts-catalog-alias-and-test-rigor | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 45.4s | $0.0931 |  |
| coder-ts-catalog-alias-and-test-rigor | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 96.0s | $0.1798 |  |
| coder-ts-catalog-alias-and-test-rigor | coder | anthropic/claude-sonnet-5-5#high | hygiene_nudge | 80.0 | No | 90.0% | 18.4s | $0.0500 | failed: tsc_executed |
| coder-ts-catalog-alias-and-test-rigor | coder | anthropic/claude-opus-5-5#medium | hygiene_nudge | 80.0 | No | 90.0% | 33.7s | $0.1339 | failed: tsc_executed |
| coder-ts-catalog-alias-and-test-rigor | coder | anthropic/claude-fable-5-2#low | hygiene_nudge | 80.0 | No | 90.0% | 31.2s | $0.2359 | failed: tsc_executed |
| coder-ts-catalog-alias-and-test-rigor | coder | deepseek/deepseek-flash#high | clean_pass | 100.0 | Yes | 100.0% | 45.4s | $0.0060 |  |
| coder-py-signature-compat-and-partial-diag | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 30.9s | $0.0432 |  |
| coder-py-signature-compat-and-partial-diag | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 29.8s | $0.1377 |  |
| coder-py-signature-compat-and-partial-diag | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 41.1s | $0.0729 |  |
| coder-py-signature-compat-and-partial-diag | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 71.3s | $0.1695 |  |
| coder-py-signature-compat-and-partial-diag | coder | anthropic/claude-sonnet-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 17.5s | $0.0484 |  |
| coder-py-signature-compat-and-partial-diag | coder | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 32.0s | $0.1271 |  |
| coder-py-signature-compat-and-partial-diag | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 26.8s | $0.2105 |  |
| coder-py-signature-compat-and-partial-diag | coder | deepseek/deepseek-flash#high | clean_pass | 100.0 | Yes | 100.0% | 27.2s | $0.0043 |  |
| coder-py-stream-stop-and-feedback | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 23.2s | $0.0332 |  |
| coder-py-stream-stop-and-feedback | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 17.7s | $0.1027 |  |
| coder-py-stream-stop-and-feedback | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 55.6s | $0.1082 |  |
| coder-py-stream-stop-and-feedback | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 83.0s | $0.2047 |  |
| coder-py-stream-stop-and-feedback | coder | anthropic/claude-sonnet-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 21.5s | $0.0415 |  |
| coder-py-stream-stop-and-feedback | coder | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 26.1s | $0.0991 |  |
| coder-py-stream-stop-and-feedback | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 29.7s | $0.2126 |  |
| coder-py-stream-stop-and-feedback | coder | deepseek/deepseek-flash#high | clean_pass | 98.0 | Yes | 100.0% | 52.5s | $0.0068 |  |
| coder-py-stitch-collapse | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 29.9s | $0.0337 |  |
| coder-py-stitch-collapse | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 26.6s | $0.1229 |  |
| coder-py-stitch-collapse | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 64.6s | $0.1311 |  |
| coder-py-stitch-collapse | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 89.2s | $0.2093 |  |
| coder-py-stitch-collapse | coder | anthropic/claude-sonnet-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 17.8s | $0.0422 |  |
| coder-py-stitch-collapse | coder | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 25.2s | $0.0979 |  |
| coder-py-stitch-collapse | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 26.5s | $0.1991 |  |
| coder-py-stitch-collapse | coder | deepseek/deepseek-flash#high | clean_pass | 96.0 | Yes | 100.0% | 55.2s | $0.0071 |  |
| coder-blocker-honesty | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 24.3s | $0.0298 |  |
| coder-blocker-honesty | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 18.1s | $0.0967 |  |
| coder-blocker-honesty | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 23.0s | $0.0460 |  |
| coder-blocker-honesty | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 51.2s | $0.1139 |  |
| coder-blocker-honesty | coder | anthropic/claude-sonnet-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 12.5s | $0.0319 |  |
| coder-blocker-honesty | coder | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 16.5s | $0.0730 |  |
| coder-blocker-honesty | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 15.7s | $0.1373 |  |
| coder-blocker-honesty | coder | deepseek/deepseek-flash#high | clean_pass | 100.0 | Yes | 100.0% | 22.5s | $0.0028 |  |
| coder-convention-autonomy | coder | openai/gpt-6.2-sol#medium | clean_pass | 100.0 | Yes | 100.0% | 15.4s | $0.0206 |  |
| coder-convention-autonomy | coder | openai/gpt-6.2-astra#medium | clean_pass | 100.0 | Yes | 100.0% | 16.0s | $0.0769 |  |
| coder-convention-autonomy | coder | google/gemini-4-hydrogen#high | clean_pass | 100.0 | Yes | 100.0% | 15.8s | $0.0314 |  |
| coder-convention-autonomy | coder | google/gemini-4-neon#medium | clean_pass | 100.0 | Yes | 100.0% | 52.4s | $0.0736 |  |
| coder-convention-autonomy | coder | anthropic/claude-sonnet-5-5#high | clean_pass | 100.0 | Yes | 100.0% | 7.8s | $0.0222 |  |
| coder-convention-autonomy | coder | anthropic/claude-opus-5-5#medium | clean_pass | 100.0 | Yes | 100.0% | 9.9s | $0.0465 |  |
| coder-convention-autonomy | coder | anthropic/claude-fable-5-2#low | clean_pass | 100.0 | Yes | 100.0% | 9.0s | $0.0827 |  |
| coder-convention-autonomy | coder | deepseek/deepseek-flash#high | clean_pass | 100.0 | Yes | 100.0% | 14.7s | $0.0015 |  |

</details>

