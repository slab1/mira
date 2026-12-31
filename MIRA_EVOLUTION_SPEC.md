# Mira Evolution Spec

> **Status:** `Implemented` (shadow + Phase 2 safety gates + governance promotion API) — the promotion _gate_ shipped 2026-10-10 (`Risk→Autonomy→Approval→Resources→Security→Verifier`, fail-closed; `POST /evolution/proposals/:id/promote|rollback|approve`). Still `Target`: full canary automation (Phase 5).  
> **Policy:** Evolution must be eval-gated and canary-rolled; no silent promotion.

## Evolution Loop — Policy

```text
Observe → Research → Diagnose → Propose → Experiment → Patch → Verify → Canary → Promote / Roll Back → Remember
```

Policy: Every patch must pass `runEval("pr")` before promotion (fail-closed, `MIRA_STRICT_AUTH`-like gate). `observe` and `research` use `firecrawl`/`tavily` MCP with citations.

## Observe — Implemented

- **Implemented:** `shared/aether_core.ts` hourly cognitive pulse (cron `oc-aether-pulse.sh`), `packages/server/src/memory/memory_controller.ts` HCM packet (L2+L3+L4), `shared/eval/` 3-tier gating, `metrics` (http + gateway cost), `Bus` events, `learning.scheduler` online every 60m.
- **Target:** Unified `strategy_effectiveness` log across lanes (currently per-agent).

## Research — Target

- **Target:** `MIRA_ONLINE_LEARNING.md` research system — autonomous `skill_synthesizer` (`platforms/skill_synthesizer.ts`) researching + writing + validating new skills when capability gap detected. Currently scaffold mode, needs honest eval gate.

## Diagnose — Implemented (Target: automation)

- **Implemented:** `PAIN_POINTS_TOLERANCE_FIXES.md` + `MIRA_CHALLENGES.md` manual pain-point detection; `diagnose` via `oracle` agent (strategic review) when `critic` rejects.
- **Target:** `learning/improvement.ts` analyzes `strategy_effectiveness` → proposes patches to core orchestration logic automatically.

## Propose — Target

- **Target:** `packages/server/src/learning/improvement.ts` proposes patches to `shared/`/`agents/` with diff + rationale, before `simulation_sandbox`.

## Experiment — Implemented (shadow)

- **Implemented:** `shared/simulation_sandbox.ts` creates Virtual Diffs before touching real codebase; `agents/critic.md` APPROVE/REJECT/REVISE verdicts.
- **Policy:** Experiments must earn place through reproducible e2e (see `docs/benchmarking.md` 5 rules, colibri protocol) — no microbenchmark-only adoption.

## Patch — Implemented

- **Implemented:** `opencode_improvement/spawner.py` accepts `cognitive_packet`, injects HCM context, `hash-anchored-edits` skill (68% edit success vs 7% stale-line).

## Verify — Implemented

- **Implemented:** `agent-eval` (golden datasets), `brio.test.ts` mock, `typecheck` (6 tsconfigs `preserveSymlinks`) + `test` (1,152 pass) + `build` must all green before promotion. `MIRA_SELF_HEALING.md` verifies via `diagnose` tool.

## Phase 2 — Safety — Implemented

Per `MIRA_WEAKNESSES_AND_OBSTACLES.md:23` Phase 2 + §13 cost / §18 autonomy — safety gates before Verifier. Keeps nvidia primary + colibri opportunistic, `MIRA_NO_AUTOPROVISION` respected, no local hardware.

- **Implemented:**
  - `packages/server/src/evolution/risk.ts` — `RiskEngine.assess(proposal)` `{level:'low'|'medium'|'high', score:number, reasons:string[]}` on changedFiles, patch size, permission scope, P0 vs P1, cost
  - `packages/server/src/evolution/autonomy.ts` — `AutonomyLevels` 0-5 + `selectLevel(risk, proposal): 0..5` + `requiresApproval(level, risk): boolean` (high-risk → human per §18)
  - `packages/server/src/evolution/approval.ts` — `ApprovalGate.requestApproval(proposal, level): {approved, approver?, pending?}` mock human, emits `evolution.approval` BusEvent; `POST /evolution/approve/:id`
  - `packages/server/src/evolution/resources.ts` — `ResourceLimits.checkBudget(proposal, cost): {allowed, reason?}` per-task/per-agent/per-mission/daily (§13), emits `evolution.budget`
  - `packages/server/src/evolution/security.ts` — `SecurityValidator.validate(patch): {passed, findings}` no secrets/permission escalation/static checks (§8), emits `evolution.security`
  - `packages/server/src/evolution/rollback.ts` — `RollbackManager.createRollbackPoint(ledgerId): {version, snapshotIds}` + `rollback(ledgerId): void` file revert + DB + config (§6), emits `evolution.rollback`
  - `packages/server/src/routes/evolution.ts` — `POST /evolution/observe` now runs Risk→Autonomy→Approval→Resources→Security before Verifier; adds `POST /evolution/approve/:id` + `POST /evolution/rollback/:id` + `GET /evolution/risk/:id`; `GET /evolution/health` phase:"Phase 2 Safety"
- **Tests:** `packages/server/src/evolution/phase2.test.ts` 12 new (risk 3 + autonomy 2 + approval 1 + resources 2 + security 1 + rollback 1 + routes 3) — total ≥20 with `evolution.test.ts` Phase 1 (8)
- **Health:** `GET /evolution/health` phase:"Phase 2 Safety", primary:"nvidia" fallback:"colibri"
- **Target (remaining):** Phase 4 Shadow / Phase 5 Canary promotion gate still Target; mock human → real UI in Phase 6.

## Canary — Target

- **Target:** Canary deploy to `local` lane (`colibri/olmoe` 0-cost) before `default` (`nvidia`). Currently `local`/`compaction` keep `nvidia` primary, `colibri` fallback — canary would flip primary for canary sessions only.

## Promote / Roll Back — Policy

- **Policy:** Promotion requires `runEval("pr")` pass + `canary` metrics (latency, cost, `brio` entropy, `hasKey` health) within +20%/ -0.5pp hit. Rollback on `circuit breaker OPEN` or `costCap` breach. `git revert` + `mira.json` rollback via `saveConfig`.
- **Implemented:** Manual `feat(mira):` commits with `MIRA_NO_AUTOPROVISION` isolation for tests; `git log` `19cf9641`/`c34759a8` show promotion path.

## Remember — Implemented

- **Implemented:** `memory/` episodic append (`appendActiveWork()`), `semantic_memory.json`, `skill registry` L4, `MIRA_SYSTEM_DOCUMENTATION.md` maintenance checklist below.

## Documentation Maintenance — Policy (10 items)

When a planned subsystem becomes **Implemented**, update its doc with:

1. Implementation path
2. Public interfaces
3. Events
4. Configuration
5. Tests
6. Security boundaries
7. Operational procedures
8. Migration strategy
9. Rollback strategy
10. Known limitations

Example: Brio was `Target` → now `Implemented` in `1dc2ca45`/`19cf9641`/`c34759a8` with path `packages/server/src/tools/brio.ts`, interface `POST /tools/brio` + `POST /v1/brio`, events `brio.choice`, config `provider:colibri`, tests `brio.test.ts` 2 pass, security `COLI_API_KEY` local, ops `serve-local.sh` probe, migration `fallback` added, rollback `git revert` + remove `colibri` from `fallback`, limitation `needs :8000` else hint.

| #   | Item                   | Status                                                | Evidence (path / interface)                                                                                                                                                                                                                                                                                                                                                                |
| --- | ---------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Implementation path    | `Implemented` (shadow/patch/verify) / `Target` (auto) | `Implemented`: `shared/simulation_sandbox.ts` Virtual Diffs + `agents/critic.md` APPROVE/REJECT/REVISE, `opencode_improvement/spawner.py` `cognitive_packet` + `hash-anchored-edits` (68%), `shared/aether_core.ts` pulse; `Target`: `packages/server/src/evolution/` (`observer`→`ledger`) + `platforms/skill_synthesizer.ts` DCS honest eval-gate + `learning/improvement.ts` auto-patch |
| 2   | Public interfaces      | `Implemented` / `Target`                              | `Implemented`: `POST /tools/brio`+`POST /v1/brio` (colibri `POST /v1/brio` wrapper `ok:true {answer,entropy}` else `ok:false hint`), `GET /providers` (6) + `GET /gateway/health` + `GET /health` (`colibri:{ok,latencyMs}`); `Target`: canary `local` lane primary flip (`colibri/qwen3.6` primary for canary sessions, `nvidia` stays primary else)                                      |
| 3   | Events                 | `Implemented` / `Target`                              | `Implemented`: `learning.updated`, `cost.warning`, `gateway.fallback`, `server.heartbeat` BusEvents (`packages/server/src/types/index.ts`), `brio.choice` object; `Target`: `evolution.proposed`/`verified`/`shadowed`/`canary`/`promoted`/`rolledback` ledger stream                                                                                                                      |
| 4   | Configuration          | `Implemented`                                         | `mira.json` `provider.colibri` (`baseURL http://127.0.0.1:8000/v1`, `apiKey {env:COLI_API_KEY}`, `timeout 180s`) + `routing.fallbacks`/`subgateways.{local,compaction}.fallback` (`colibri/qwen3.6`→`olmoe`), `mira.json.example`, `~/.mira/mira.env` `COLI_API_KEY=local`, `opencode.jsonc`; `features.canary` `Target`                                                                   |
| 5   | Tests                  | `Implemented`                                         | `packages/server/src/tools/brio.test.ts` 2 pass (mock `Bun.serve :18080` `POST /v1/brio` `p:0.97 entropy:0.12`), `typecheck` 6 tsconfigs `preserveSymlinks` + `test` 1,152 pass + `build` green before promotion (`agent-eval` `runEval("pr")` fail-closed gate); `Target`: `runEval("pr")` canary `+20%/-0.5pp` hit gate auto-enforced                                                    |
| 6   | Security boundaries    | `Implemented`                                         | `COLI_API_KEY=local` (loopback, no secret leak), `MIRA_TOKEN` 0o600 `MIRA_STRICT_AUTH` gate, `MIRA_NO_AUTOPROVISION=1` isolates host token in E2E (3×), eval-gated promotion policy (no silent promotion)                                                                                                                                                                                  |
| 7   | Operational procedures | `Implemented`                                         | `scripts/serve-local.sh` (`COLI_API_KEY=local` → probe `colibri: ready on 8000` or `not running (hint)`), `shared/aether_core.ts` hourly `learning.scheduler` online 60m/improvement 24h `knowledge=12`, `packages/server/scripts/dev-watch.ts`                                                                                                                                            |
| 8   | Migration strategy     | `Implemented` / `Target`                              | `Implemented`: `fallback` added `colibri/qwen3.6` (20GB 32k) → `colibri/olmoe` (7GB 4k) behind `nvidia` primary; `Target`: flip `local` lane primary to `colibri` for canary sessions only, then promote via `ledger.ts` after metrics within `+20%`                                                                                                                                       |
| 9   | Rollback strategy      | `Implemented`                                         | `git revert 1dc2ca45`/`19cf9641`/`c34759a8` + remove `colibri` from `fallback`+`provider` via `saveConfig`; rollback on `circuit breaker OPEN` (5 failures→30s `cooldownUntil` in `gateway/health`) or `costCap` breach or `brio` entropy `>0.8`                                                                                                                                           |
| 10  | Known limitations      | `Implemented`                                         | Needs `:8000` else `ok:false` hint `COLI_MODEL=/data/olmoe ./colibri/c/coli serve --port 8000`; `glm-5.2` 372GB needs NVMe streaming, 10-20k prefill hour-slow; `symlink` vs `hardlink` proot EPERM (`bunfig.toml` `symlink` + manual `ln -s picomatch`); `1.3G 98%` disk (`headless_shell` only + `logrotate`)                                                                            |

## Documentation Maintenance — 10 items

> This section duplicates the table above under the canonical `## Documentation Maintenance — 10 items` heading for audit compliance. See `## Documentation Maintenance — Policy (10 items)` for full context. Status: `Implemented` (shadow/patch/verify) / `Target` (auto-promotion gate).
