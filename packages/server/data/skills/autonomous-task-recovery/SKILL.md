---
name: autonomous-task-recovery
description: Resilient autonomous execution — pre-mutation checkpoints, bounded retries, wave-failure isolation, and fail-closed escalation.
triggers:
  - task recovery
  - wave failure
  - retry loop
  - checkpoint recovery
  - fail closed
  - circuit breaker
---

# Autonomous Task Recovery

## Execution Safeguards
1. **Snapshot before mutating**: Record checkpoints or file snapshots before applying automated patches so every step stays reversible.
2. **Bound retries cleanly**: Retry transient failures with narrow context and a strict retry budget; never spin in identical doom loops.
3. **Isolate blast radius**: When a DAG/wave node fails, block dependent mutations while preserving independent completed work.
4. **Fail closed on boundary loss**: Stop rather than falling back to weaker isolation, unverified promotion, or silent skips.

## Recovery Loop
- Capture exact failing command, exit code, and minimal context diff.
- Diagnose root cause before retrying with a changed hypothesis.
- Stage unverified recovery ideas as reviewable drafts rather than mutating active skills or core configuration.
- Escalate with concrete blocker evidence once retry budget is exhausted.
