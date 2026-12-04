---
name: incident-postmortem
description: Structured incident postmortem — verified timeline, contributing factors, invariant gaps, and preventive regression tests.
triggers:
  - postmortem
  - incident review
  - outage analysis
  - root cause report
  - blameless review
  - timeline reconstruction
---

# Incident Postmortem

## Structure
1. **Impact Summary**: Scope, duration, affected components, and detection latency based on observed telemetry/logs.
2. **Verified Timeline**: Timestamped sequence of triggers, state transitions, mitigations, and recovery.
3. **Root Cause & Contributing Factors**: Trace the chain back to missing invariants, boundary assumptions, or observability gaps.
4. **Action Items**: Concrete code fixes, fail-closed guards, alerts, and regression tests with owners and verification criteria.

## Rules
- Keep analysis blameless and evidence-driven; cite logs, commits, and test outputs directly.
- Every root cause must pair with at least one automated regression check preventing silent recurrence.
