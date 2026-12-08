---
name: code-review
description: Structured review pass — correctness, security, performance, style with severity-rated findings.
triggers:
  - review
  - code review
  - pr review
  - approve
  - look over my
  - check my diff
---

# Code Review

## Method
1. Read the diff hunks AND enough surrounding context (callers, tests).
2. Trace data flow: where does untrusted input enter? Where does it reach sinks?
3. Check the negative space: what should the tests cover but don't?

## Finding categories (in priority order)
- **Correctness**: logic errors, off-by-one, null/undefined paths, race conditions.
- **Security**: injection, authz gaps, secret leakage, unsafe deserialization.
- **Performance**: N+1 queries, unbounded loops, missing indexes, hot-path allocations.
- **Design**: leaky abstractions, duplicated knowledge, dead code.
- **Style**: only if conventions exist in the repo — cite them.

## Output format
For each finding: `[severity] file:line — problem — why it matters — suggested fix`.
Severities: critical (blocker), high, major, minor, nit.
End with verdict: APPROVE / REQUEST CHANGES / COMMENT.

## Rules
- Review the code, not the author. Every finding needs a rationale.
- Don't demand perfection — flag what actually matters for this change's scope.

## Mandatory coverage manifest
1. Start with `review_coverage` action `generate`; review the generated sections, changed files, dependents, and caveats.
2. Inspect each changed file diff/hunks and dependent/caller candidate (`read`, `findCallers`, `findDependents`, or read-only diff inspection). The AST graph is partial evidence, not proof of absence.
3. Disposition every item and required section (`mark_item`, `mark_section`): changed files, callers/dependents, registrations, adapters/hooks, config/schema/migrations, expected tests, and analysis limitations. Use `evidenceRefs` or `reason` for `inspected`/`tested`, give a concrete `reason` for `not_applicable`, and never leave pending or unresolved work while claiming completion.
4. If graph coverage is partial, widen searches for dynamic imports, non-source consumers, alternate writers, registrations, and migration consumers; record the exact evidence.
5. Record each accepted finding with `action: "record_finding"`. A fixed finding must map to changed code (`changedFiles`) and passing regression-test evidence (`testOutcome: "passed"` with `testCommand` or `testRefs`), or `testOutcome: "not_feasible"` with `testNotFeasibleReason`. Other dispositions require a `rationale`; duplicates require `duplicateOf`.
6. Check `action: "status"` to confirm `state: "complete"` and zero `blockers`, then report the manifest ID, state, unresolved/deferred items, and validation limits. Do not approve an incomplete manifest.
