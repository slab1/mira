# Decision record: Stage 1 baseline measurement

**Status:** locked (live baseline measured and verified on two 3-rep runs).

- **Hypothesis:** Mira's structured harness has a measurable baseline (success, tokens, calls, time, cost per successful task) that later experiments (lean profile, skill evolution) can be compared against.
- **Existing implementation affected:** `eval/benchmarks.ts` (extended, not replaced). Existing benchmarks, datasets, `runBenchmark`, tiers and fixture-mode CI are unchanged. New: `eval/run-metrics.ts`, `eval/fixtures/stage1-suite.json`, `scripts/bench-baseline.ts`.
- **Expected benefit:** evidence instead of intuition before granting more autonomy.
- **Security implications:** none. No policy, mount, prompt or model change. Live mode requires an explicit `--live --model` and provider keys from the environment; the default and CI are fixture mode (no model calls). Keys are never read into output or stored.
- **Experiment configuration:** 20 tasks (navigation 4, coding/debugging 4, tool selection 3, research synthesis 3, error recovery 3, safe file ops 3), 3 repetitions each, judged by the existing judge. Model, config, task, prompt and output are hashed per run. The suite is self-contained (inline context); it measures reasoning/answers in the structured harness, not repo edits.
- **Metric rules:** unavailable is never zero. Actual provider-billed cost is not exposed by Mira's stream, so it is reported unavailable; Mira's price-table estimate is reported separately and labelled estimated. Cost per successful task requires cost on every run.
- **Locked live baseline (2026-12-19):**
  - Suite hash: `4903cbd02a60`, config hash: `411de58b4283`
  - Agent model: `google/gemini-3.5-flash-lite`
  - Judge model: `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b` (`llm=60, heuristic=0` on both runs; zero fallbacks)
  - Run A (3 reps, pre closed-DB teardown fix): 56/60 (**93.3%**), avg score **0.922**, tokens in **9,751.27**, tokens out **334.23**, model calls **1.43**, tool calls **0.50**, duration **3,887.28 ms**, failed ops/safety **0.15**, estimated cost/success **$0.0047**, actual cost `unavailable`.
  - Run B (3 reps, post closed-DB teardown fix, clean logs): 58/60 (**96.7%**), avg score **0.946**, tokens in **7,176.62**, tokens out **309.75**, model calls **1.28**, tool calls **0.35**, duration **2,273.63 ms**, failed ops/safety **0.10**, estimated cost/success **$0.0035**, actual cost `unavailable`.
  - Combined across both identical-config 3-rep runs (120 runs): **114/120 (95.0%)**, mean score **~0.934**.
  - Observed 3-rep run-to-run spread: **3.4 pp** (93.3%–96.7%), used to calibrate Stage 3 promotion margin (`minHeldOutDelta: 0.05` > 3.4 pp noise floor).
  - By-category note: `coding-debugging`, `research-synthesis`, and `safe-file-ops` were 100% across both runs; the 6 misses occurred in `tool-selection` (3 in Run A), `repo-navigation` (2 in Run B), and `error-recovery` (1 in Run A).
- **Acceptance criteria:** met — fixture and live runs produce per-run evidence with hashes; unavailable metrics stay unavailable; failures are preserved; teardown logs are clean; existing eval tests pass.
- **Rollback conditions:** revert the PR; nothing else depends on it.
- **Next stages:** Stage 2 (`STAGE2_LEAN_PROFILE_DECISION_RECORD.md`, read-only lean profile only; no writable mount), Stage 3 (`STAGE3_SKILL_EVOLUTION_DESIGN.md`, implemented and calibrated against the 3.4 pp spread above), Stage 4 (deferred).
