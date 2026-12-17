# Decision record: Stage 1 baseline measurement

**Status:** implemented, awaiting review. Live runs not performed.

- **Hypothesis:** Mira's structured harness has a measurable baseline (success, tokens, calls, time, cost per successful task) that later experiments (lean profile, skill evolution) can be compared against.
- **Existing implementation affected:** `eval/benchmarks.ts` (extended, not replaced). Existing benchmarks, datasets, `runBenchmark`, tiers and fixture-mode CI are unchanged. New: `eval/run-metrics.ts`, `eval/fixtures/stage1-suite.json`, `scripts/bench-baseline.ts`.
- **Expected benefit:** evidence instead of intuition before granting more autonomy.
- **Security implications:** none. No policy, mount, prompt or model change. Live mode requires an explicit `--live --model` and provider keys from the environment; the default and CI are fixture mode (no model calls). Keys are never read into output or stored.
- **Experiment configuration:** 20 tasks (navigation 4, coding/debugging 4, tool selection 3, research synthesis 3, error recovery 3, safe file ops 3), 3 repetitions each, judged by the existing judge. Model, config, task, prompt and output are hashed per run. The suite is self-contained (inline context); it measures reasoning/answers in the structured harness, not repo edits.
- **Metric rules:** unavailable is never zero. Actual provider-billed cost is not exposed by Mira's stream, so it is reported unavailable; Mira's price-table estimate is reported separately and labelled estimated. Cost per successful task requires cost on every run.
- **Acceptance criteria:** fixture run produces per-run evidence with hashes; unavailable metrics stay unavailable; failures are preserved; existing eval tests pass.
- **Rollback conditions:** revert the PR; nothing else depends on it.
- **Not decided here:** Stage 2 (read-only lean profile only; no writable mount), Stage 3 (needs `evolution/evaluator.ts` audit), Stage 4 (deferred).
- **Caveat:** fixture mode only validates plumbing. The baseline is not established until someone runs `--live` deliberately.
