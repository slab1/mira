---
name: eval-benchmark-design
description: Measurable evaluation design — positive recall sets, false-activation negative sets, regression gates, and before/after telemetry.
triggers:
  - eval harness
  - evaluation suite
  - false activation
  - precision recall
  - regression gate
  - baseline comparison
---

# Evaluation & Benchmark Design

## Principles
- **Measure both precision and recall**: Every routing, retrieval, or classifier suite needs positive cases (missed activations) AND negative trap cases (false activations).
- **Deterministic baselines first**: Benchmark heuristic/lexical behavior cleanly before adding optional model or embedding layers, so deltas are measurable.
- **Keep suites fast and hermetic**: Avoid live network calls or wall-clock sleeps in regression gates.

## Suite Checklist
1. Positive cases covering every supported category or pack.
2. Hard negative cases: substring collisions, stopwords, domain-adjacent decoys, and suppressed triggers.
3. Adversarial inputs: malformed metadata, injected boundaries, and error fallback paths.
4. Explicit threshold assertions and repeatable pass/fail exit codes.
