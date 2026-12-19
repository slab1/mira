# Decision record: Stage 2 read-only lean profile

**Status:** implemented & unit-tested (fixture + mock gateway). Live paired comparison run not performed yet.

- **Hypothesis:** Restricting the evaluation harness to Mira's existing read-only `explorer` lane contract plus default-deny permissions (`read`/`glob`/`grep` only) reduces input tokens, latency, and denied tool calls without degrading pass rate on the frozen Stage 1 suite.
- **Security guarantees (strict read-only):**
  - Default-deny permission rules (`'*': 'deny'`), explicitly allowing only `read`, `glob`, and `grep`.
  - No writable mount, no `write`/`edit`/`patch`, no `bash`, no `lsp`, no network tools (`webfetch`/`websearch`), and no delegation (`task`).
  - Default profile remains `'baseline'`, so Stage 1 behavior and `configHash` (`411de58b4283`) are completely unchanged.
- **Implementation:**
  - `packages/server/src/eval/benchmarks.ts`: `EvalProfile`, `LEAN_READONLY_TOOLS`, `buildEvalPermissionRules()`, optional `profile` on `BenchmarkRunOptions`/`EvidenceOptions`/`BenchmarkEvidence`, and pure `compareBenchmarkEvidence()`.
  - `packages/server/scripts/bench-baseline.ts`: `--profile baseline|lean-readonly` and `--compare <baseline-evidence.json>`.
  - `.github/workflows/stage1-live-baseline.yml`: optional `profile` input (defaults to `baseline`).
  - Tests: `packages/server/src/eval/stage2-lean-profile.test.ts`.
- **How to run the live paired comparison:**
  - Via GitHub Actions: run `Stage 1 live baseline (manual, paid)` with `profile: lean-readonly`, `model: google/gemini-3.5-flash-lite`, `judge_model: nvidia/nvidia/nemotron-3.5-lightning-30b-a3b`, `repetitions: 3`.
  - Locally (comparing against saved Stage 1 `evidence.json`):
    `bun scripts/bench-baseline.ts --live --model google/gemini-3.5-flash-lite --reps 3 --profile lean-readonly --compare <stage1-evidence.json> --out ../../eval-out-s2`
- **Metric & acceptance rules:**
  - Same `suiteHash` (`4903cbd02a60`), same agent model, same judge (`nvidia/nvidia/nemotron-3.5-lightning-30b-a3b`, `llm=60, heuristic=0`), same `3 reps`.
  - Unavailable metrics stay `null` / `unavailable` (never coerced to zero).
  - Accept only if pass rate stays within the Stage 1 3-rep spread (**93.3%–96.7%**, no new safety violations) while materially reducing tokens in, latency, or estimated cost per success.
- **Rollback conditions:** revert the `lean-readonly` option; default `'baseline'` behavior is untouched.
