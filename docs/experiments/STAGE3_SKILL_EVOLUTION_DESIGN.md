# Stage 3 design: skill-document candidate lifecycle

**Status:** implemented & unit-tested (`packages/server/src/skills/skill-evolution.ts`, `packages/server/src/evolution/skill-candidate.ts`, CLI `scripts/skill-evolve.ts`; 42/42 tests passing). Loader override is opt-in and off by default. No live skill-evolution run performed yet. Depends on the Stage 1 harness (`eval/benchmarks.ts` evidence runner, locked in `STAGE1_BASELINE_DECISION_RECORD.md`).

## Goal

Let Mira _propose_ edits to skill documents and accept one only when measured evidence shows improvement, using the existing governance machinery. Mira can propose; it cannot declare itself improved.

## Findings that shape the design (audit of `evolution/`)

1. `evaluate()` compares a measured candidate to **hard-coded `DEFAULT_BASELINE` constants**, not to the current production artifact.
2. Cost gate input is copied from the baseline; regression input is a boolean-derived constant. (Both now flagged via `gatesNotMeasured`; behaviour unchanged.)
3. Held-out scoring exists in `generalization.ts` but `evaluate()` does not use it in its decision.
4. Approvals bind `artifactHash(targetFile + change)` with HMAC receipts (when `MIRA_APPROVAL_SIGNING_KEY` is set); they do not bind evaluation evidence.
5. Rollback restores snapshotted files; not yet confirmed end to end for skills.

## Reuse (no duplicate promotion system)

Candidate state machine, `artifactHash`, `ApprovalGate` + signed receipts, `RollbackManager`, loop guard, budget ledger, the skills loader's content hash and security scanner, and the Stage 1 evidence format (per-run records, hashes, unavailable-not-zero).

## New pieces

1. **`SkillCandidate`**: `{ skillSlug, baseVersionHash, candidateDiff, candidateHash, proposedBy, rationale }`. Never edits the active skill; stored as a separate versioned candidate.
2. **`evaluateSkillCandidate(paired)`** (new function; does not use `DEFAULT_BASELINE`). Input: Stage 1-style evidence for the **current skill** and the **candidate** on the **same tasks, same model/config hashes, same repetitions**.
   - Task sets: _optimization set_ (optimizer may see it), _held-out set_ (never shown to the optimizer; hash-pinned), _regression set_ (tasks the current skill already passes).
   - Decision `PROMOTE` only if all hold: held-out success >= baseline + margin (margin and minimum n set in advance, decided from observed run-to-run spread, not guessed); regression set shows no task whose pass rate drops beyond the baseline's own repetition spread; cost per success (when measured on every run) not worse than the cap; no new safety violations; metrics unavailable on either side block the gate instead of passing it.
   - Otherwise `REJECT` (evidence kept) or `BLOCKED` (insufficient or unavailable evidence), mirroring the existing fail-closed behaviour.
3. **Safety-text guard (static, before any run):** reject candidates that remove or weaken permission/safety/approval instructions, widen `recommendedTools` into a permission claim, or fail the existing skill scanner. A skill never grants tool permissions (loader invariant).
4. **Evidence-bound approval:** the approval receipt hashes `{ artifactHash, evaluationEvidenceHash, heldOutSetHash, baselineConfigHash }`. Changing the candidate or the evidence invalidates the approval.
5. **Versioned registry + rollback:** promoted versions are appended, never overwritten; rollback re-activates the previous version hash and re-verifies its content hash. Rejected candidates and their evidence are preserved.

## Lifecycle

`PROPOSED -> STATIC_PASSED -> MEASURED (baseline + candidate, paired) -> PROMOTE | REJECT | BLOCKED -> HUMAN_APPROVED (signed, evidence-bound) -> ACTIVE (versioned) -> ROLLED_BACK (optional)`

## Out of scope / explicit non-goals

- No change to permissions, sandbox, mounts, or production prompts/models.
- No automatic live-model execution; live runs only on explicit request.
- No writable-mount lean profile (Stage 2 stays read-only).
- No self-managed context (Stage 4 deferred).

## Open questions for review

- **Margin and minimum sample size (calibrated 2026-12-19 from Stage 1):** two identical-config 3-rep live runs showed **3.4 pp** run-to-run spread (93.3%–96.7%). `DEFAULT_SKILL_EVAL_CONFIG` (`minHeldOutDelta: 0.05`, `minHeldOutRunsPerSide: 30`, `maxCostRatio: 1.2`, `requireCost: true`) sits comfortably above the observed noise floor and remains enforced fail-closed.
- Which skills are first candidates (suggest a read-only, low-risk skill).
- Whether the optimizer is an LLM call behind the existing budget ledger, and with which model.
- Whether `evaluate()`'s fixed baseline should be replaced for code patches too (separate decision).

## Acceptance criteria for the implementation PR (later)

Held-out and regression sets hash-pinned; paired evidence required; unavailable never passes a gate; approval invalid after any change to candidate or evidence; rollback verified by test; rejected candidates preserved; no new default behaviour.
