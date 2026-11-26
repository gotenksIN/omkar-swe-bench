# Host-Side Code Craft Summary

Evaluated **174** passing coder/pair diffs with host-side Ruff, Oxfmt, and Oxlint anti-slop checks (never mounted into trial sandboxes).

Back to [`summary.md`](summary.md) or [`report.html`](report.html).

| Model | Trials | Norm +LOC | Hygiene | Structural | Diff Ratio |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Claude Fable 5.2 (low) | 13 | 278 | 43 | 0 | 1.00× |
| Claude Opus 5.5 (medium) | 21 | 431 | 169 | 0 | 1.18× |
| Claude Sonnet 5.5 (high) | 18 | 540 | 134 | 2 | 1.00× |
| GPT-6.2 Astra (medium) | 23 | 679 | 156 | 2 | 0.73× |
| GPT-6.2 Sol (medium) | 25 | 808 | 168 | 2 | 0.81× |
| DeepSeek Flash (high) | 18 | 848 | 75 | 5 | 1.00× |
| Gemini 4 Neon (medium) | 27 | 1499 | 180 | 8 | 1.00× |
| Gemini 4 Hydrogen (high) | 29 | 2110 | 293 | 14 | 1.10× |

<details>
<summary>Detailed craft metrics (11 columns)</summary>

| Model | Trials | Norm +LOC | Py Churn | TS Spacing | TS Curly | Curly / 100 LOC | Complexity | Nesting | Perf / Slop | Med Log Ratio |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `anthropic/claude-fable-5-2#low` | 13 | 278 | 43 | 0 | 0 | — | 0 | 0 | 0 | 0.00 |
| `anthropic/claude-opus-5-5#medium` | 21 | 431 | 158 | 11 | 0 | 0.0 | 0 | 0 | 0 | 0.17 |
| `anthropic/claude-sonnet-5-5#high` | 18 | 540 | 74 | 47 | 13 | 5.6 | 1 | 0 | 1 | 0.00 |
| `openai/gpt-6.2-astra#medium` | 23 | 679 | 65 | 70 | 21 | 6.3 | 2 | 0 | 0 | -0.31 |
| `openai/gpt-6.2-sol#medium` | 25 | 808 | 61 | 80 | 27 | 6.0 | 2 | 0 | 0 | -0.21 |
| `deepseek/deepseek-flash#high` | 18 | 848 | 13 | 62 | 0 | 0.0 | 3 | 2 | 0 | 0.00 |
| `google/gemini-4-neon#medium` | 27 | 1499 | 30 | 149 | 1 | 0.1 | 5 | 3 | 0 | 0.00 |
| `google/gemini-4-hydrogen#high` | 29 | 2110 | 35 | 249 | 9 | 0.7 | 4 | 10 | 0 | 0.10 |

</details>
