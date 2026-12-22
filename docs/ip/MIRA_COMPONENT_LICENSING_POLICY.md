# Mira component licensing policy (DRAFT, owner approval required)

Per-file view of the modules where the commercial boundary matters. **Classifications are PROPOSED by
file name and import graph, not yet reviewed line by line.** `REVIEW` means undecided. Nothing here is a
legal declaration; no license is granted by this document. Principles (from the owner's reviews):

1. Trust and safety mechanisms stay open: approval, signing, rollback, budgets, modification gate,
   patching and verification, canary and shadow controls.
2. Community Mira must run on its own with basic open implementations; no dependency on private code.
3. Private intelligence must plug in through documented interfaces and must not bypass governance
   (approval, budgets, audit, rollback are enforced by the host regardless of the engine installed).
4. Models, datasets and training scripts are assessed separately (see MIRA_MODEL_DATA_PROVENANCE.md).

"Imported by" counts non-test files in other directories that import the file (coupling to untangle).

## `evolution/`

| File                      | Lines | Imported by (other dirs) | Proposed class        |
| ------------------------- | ----- | ------------------------ | --------------------- |
| `apply-guard.ts`          | 49    | 3                        | Community             |
| `approval-signing.ts`     | 112   | 4                        | Community             |
| `approval.ts`             | 1176  | 2                        | Community             |
| `artifact-hash.ts`        | 48    | 3                        | Community             |
| `autonomy.ts`             | 84    | 1                        | Candidate-proprietary |
| `bandit.ts`               | 959   | 1                        | Candidate-proprietary |
| `budget-ledger.ts`        | 326   | 0                        | Community             |
| `candidate.ts`            | 140   | 1                        | REVIEW                |
| `complete-rollback.ts`    | 414   | 0                        | Community             |
| `complexity.ts`           | 152   | 1                        | Candidate-proprietary |
| `context-budget.ts`       | 217   | 1                        | Community             |
| `control-plane.ts`        | 224   | 2                        | Community             |
| `coordinator.ts`          | 1481  | 5                        | Community             |
| `diagnosis.ts`            | 213   | 4                        | Candidate-proprietary |
| `durable-budget-store.ts` | 549   | 0                        | Community             |
| `evaluator.ts`            | 357   | 1                        | REVIEW                |
| `experiment.ts`           | 188   | 2                        | Candidate-proprietary |
| `generalization.ts`       | 671   | 2                        | Candidate-proprietary |
| `ledger.ts`               | 528   | 6                        | Community             |
| `lineage.ts`              | 857   | 1                        | Community             |
| `loop-guard.ts`           | 365   | 1                        | Community             |
| `modification-gate.ts`    | 111   | 1                        | Community             |
| `observer.ts`             | 229   | 4                        | Community             |
| `patcher.ts`              | 215   | 0                        | Community             |
| `proposal.ts`             | 164   | 3                        | REVIEW                |
| `research.ts`             | 381   | 4                        | Candidate-proprietary |
| `resources.ts`            | 263   | 2                        | Community             |
| `risk.ts`                 | 165   | 1                        | Candidate-proprietary |
| `rollback.ts`             | 706   | 5                        | Community             |
| `security.ts`             | 120   | 1                        | Community             |
| `skill-candidate.ts`      | 1160  | 0                        | Candidate-proprietary |
| `synthesizer.ts`          | 152   | 1                        | Candidate-proprietary |
| `system-rollback.ts`      | 660   | 2                        | REVIEW                |
| `verifier.ts`             | 375   | 2                        | Community             |

## `learning/`

| File                 | Lines | Imported by (other dirs) | Proposed class        |
| -------------------- | ----- | ------------------------ | --------------------- |
| `improvement.ts`     | 760   | 0                        | Candidate-proprietary |
| `index.ts`           | 1065  | 4                        | Community             |
| `knowledge.ts`       | 1338  | 13                       | Community             |
| `ledger.ts`          | 499   | 5                        | Community             |
| `online.ts`          | 928   | 0                        | Candidate-proprietary |
| `quality.ts`         | 100   | 1                        | Candidate-proprietary |
| `scheduler.ts`       | 624   | 0                        | Candidate-proprietary |
| `training-export.ts` | 173   | 2                        | REVIEW                |
| `usage.ts`           | 711   | 2                        | Community             |

## `patching/`

| File              | Lines | Imported by (other dirs) | Proposed class |
| ----------------- | ----- | ------------------------ | -------------- |
| `applier.ts`      | 339   | 3                        | Community      |
| `apply-change.ts` | 110   | 1                        | Community      |
| `autopilot.ts`    | 212   | 1                        | Community      |
| `detector.ts`     | 321   | 0                        | Community      |
| `diff.ts`         | 259   | 1                        | Community      |
| `index.ts`        | 415   | 2                        | Community      |
| `latency.ts`      | 212   | 7                        | Community      |
| `patcher.ts`      | 238   | 5                        | Community      |
| `security.ts`     | 635   | 2                        | Community      |
| `verifier.ts`     | 317   | 4                        | Community      |

## `eval/`

| File                         | Lines | Imported by (other dirs) | Proposed class |
| ---------------------------- | ----- | ------------------------ | -------------- |
| `benchmarks.ts`              | 1044  | 0                        | REVIEW         |
| `index.ts`                   | 496   | 3                        | REVIEW         |
| `judge.ts`                   | 733   | 0                        | REVIEW         |
| `run-metrics.ts`             | 274   | 3                        | REVIEW         |
| `secrets.ts`                 | 106   | 0                        | REVIEW         |
| `security-behavior-suite.ts` | 303   | 0                        | REVIEW         |
| `tiers.ts`                   | 478   | 0                        | REVIEW         |
| `tool-search-retrieval.ts`   | 153   | 0                        | REVIEW         |
| `tool-suite.ts`              | 94    | 0                        | REVIEW         |
| `tool-surface-bench.ts`      | 161   | 0                        | REVIEW         |
| `tracing.ts`                 | 426   | 0                        | REVIEW         |

## `memory-evolution/`

| File                     | Lines | Imported by (other dirs) | Proposed class |
| ------------------------ | ----- | ------------------------ | -------------- |
| `evolution-memory.ts`    | 421   | 5                        | REVIEW         |
| `provenance.ts`          | 291   | 1                        | REVIEW         |
| `retrieval-evolution.ts` | 331   | 1                        | REVIEW         |

## `canary/`

| File         | Lines | Imported by (other dirs) | Proposed class |
| ------------ | ----- | ------------------------ | -------------- |
| `canary.ts`  | 895   | 4                        | Community      |
| `monitor.ts` | 436   | 0                        | Community      |
| `promote.ts` | 358   | 0                        | Community      |

## `shadow/`

| File                   | Lines | Imported by (other dirs) | Proposed class |
| ---------------------- | ----- | ------------------------ | -------------- |
| `benchmark.ts`         | 237   | 0                        | Community      |
| `comparison.ts`        | 184   | 3                        | Community      |
| `shadow.ts`            | 405   | 7                        | Community      |
| `telemetry.ts`         | 221   | 0                        | Community      |
| `variant-benchmark.ts` | 363   | 3                        | Community      |

## `engines/`

| File                     | Lines | Imported by (other dirs) | Proposed class |
| ------------------------ | ----- | ------------------------ | -------------- |
| `agent.ts`               | 208   | 2                        | REVIEW         |
| `artifact-upgrade.ts`    | 210   | 1                        | REVIEW         |
| `evaluation.ts`          | 121   | 2                        | REVIEW         |
| `evolution.ts`           | 220   | 2                        | REVIEW         |
| `governance-verifier.ts` | 33    | 2                        | REVIEW         |
| `learning.ts`            | 177   | 2                        | REVIEW         |
| `ledger.ts`              | 161   | 2                        | REVIEW         |
| `memory.ts`              | 178   | 2                        | REVIEW         |
| `model.ts`               | 230   | 2                        | REVIEW         |
| `patch.ts`               | 183   | 2                        | REVIEW         |
| `planning.ts`            | 266   | 2                        | REVIEW         |
| `registry.ts`            | 283   | 7                        | REVIEW         |
| `research.ts`            | 170   | 2                        | REVIEW         |
| `retrieval.ts`           | 208   | 2                        | REVIEW         |
| `security.ts`            | 144   | 2                        | REVIEW         |
| `self-healing.ts`        | 148   | 2                        | REVIEW         |
| `shadow.ts`              | 217   | 2                        | REVIEW         |
| `state-store.ts`         | 99    | 2                        | REVIEW         |
| `tool.ts`                | 131   | 2                        | REVIEW         |

## Interfaces to introduce before any private package (no behavior change)

`EvolutionEngine`, `LearningOptimizer`, `QualityScorer`, registered through the existing engine registry;
the host enforces approval, budget, audit and rollback around every call.

## Open question for the owner

Will Hoodx retain exclusive commercial rights to the Mira Intelligence layer permanently, with the
Community framework remaining open source? The answer decides the proprietary license, CLA and
contributor terms.
