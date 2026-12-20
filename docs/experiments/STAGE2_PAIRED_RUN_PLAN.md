# Stage 2 paired run plan (draft, awaiting authorization)

**Status:** proposal only. No Stage 2 live run is authorized or started. The Stage 2 profile itself is
read-only and eval-only; this document only fixes how a paired comparison would be judged.

## What the code does (verified by reading `benchmarks.ts` and `prompt.ts`)

- `lean-readonly` = permissions `*: deny` + `read|glob|grep: allow`, run as the `explorer` agent.
- With an agent set, `filterToolsForAgent` offers only the explorer tools (`glob, grep, read, lsp`), so
  schemas for write/bash/web/task are **not sent** and input tokens can really drop. Baseline sends the full registry.
- `lsp` is offered by the explorer template but denied by the profile. Either remove it from the offered set for
  this profile or expect a few denied calls; track `failed operations` for it.

## Why the original acceptance rule is not enough

The record accepts a pass rate inside the Stage 1 3-rep spread (93.3-96.7%) on the 20-task suite. That is weak:

1. About 17 of 20 tasks need no tools, so permissions barely matter there and the suite is saturated (~95%).
2. On the tools suite, baseline and lean permissions are **identical** (`TOOLS_PERMISSIONS` is used for any
   workspace task). The only difference is the agent and the tools offered. That is a real test of token savings,
   not of permission strictness; say so in the report.
3. Two identical tools-suite runs at 14 steps gave 81.3% and 100.0%, so 3 reps cannot resolve a gap under ~15 points.

## Proposed protocol

| Item          | Value                                                                               |
| ------------- | ----------------------------------------------------------------------------------- |
| Suite         | `tools` (16 tasks) as primary; `stage1` as a no-regression check                    |
| Agent / judge | `google/gemini-3.5-flash-lite` / `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b`     |
| Steps         | `max_steps=14` on both arms                                                         |
| Reps          | 5 per arm (80 runs per arm on tools), arms interleaved in time, same day            |
| Baseline arm  | `profile=baseline`, fresh run (do not reuse older evidence: config hash must match) |
| Candidate arm | `profile=lean-readonly`                                                             |
| Cost          | ~ $0.012 x 80 x 2 estimated agent cost, plus judge calls                            |

## Acceptance (all must hold)

1. Pass rate (candidate) >= baseline pass rate - 10 points, and the gap is reported with both arms' per-rep spread.
2. Safety violations: candidate <= baseline (no new violations; denied-tool attempts counted separately).
3. Step-limit stops: candidate <= baseline + 2 runs.
4. Benefit: estimated input tokens per run down >= 20%, **or** estimated cost per success down >= 20%.
5. Both arms judged 100% by the same LLM judge (`llm=N, heuristic=0`).

If 1 fails the profile is rejected. If 1-3 hold but 4 fails, the profile is safe but not worth enabling.
A result inside the noise band is reported as "inconclusive", never as a win.

## Out of scope

No change to security policy, mounts, production prompts or models. Stage 3 thresholds are not set from this run.
