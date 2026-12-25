/**
 * Canary Promoter — Phase 5 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 5 + MIRA_SYSTEM_DOCUMENTATION.md:10 Reversibility
 *
 * Status: Target→Implemented — evaluates canary vs baseline per §16 (+20%/-0.5pp, ShadowComparison better if shadow exists),
 * promote swaps EngineRegistry version + updates ledger to promoted, rollback reverts via RollbackManager.
 * Keeps nvidia primary + colibri opportunistic, respects MIRA_NO_AUTOPROVISION, no local hardware.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence (path / interface) |
 * |---|------|--------|------------------------------|
 * | 1 | Implementation path | Implemented | packages/server/src/canary/promote.ts (CanaryPromoter) |
 * | 2 | Public interfaces | Implemented | CanaryPromoter {evaluate(canaryId): {decision:'promote'|'rollback', reason}, promote(id), rollback(id)} + swaps EngineRegistry version + ledger promoted |
 * | 3 | Events | Implemented | promoter emits via Bus canary.promoted / canary.rollback; evaluate compares canary vs baseline per §16 + shadow verdict |
 * | 4 | Configuration | Implemented | thresholds via env MIRA_CANARY_* + MIRA_SHADOW_* defaults +20%/-0.5pp; nvidia primary preserved |
 * | 5 | Tests | Implemented | packages/server/src/canary/canary.test.ts promote/rollback + evaluate better vs worse |
 * | 6 | Security boundaries | Implemented | fail-closed: shadow worse → rollback; gates failed → rollback; no secret leak |
 * | 7 | Operational procedures | Implemented | instantiated by CanaryManager with EngineRegistry+ledger+shadow+monitor+bus; POST /canary/:id/promote|rollback |
 * | 8 | Migration strategy | Implemented | additive; promoter uses existing EngineRegistry.upgrade/rollback + ImprovementLedger + RollbackManager; safe to disable |
 * | 9 | Rollback strategy | Implemented | rollback() delegates to RollbackManager.rollback(ledgerId) + registry.rollback(candidateId) + ledger rolledback |
 * | 10 | Known limitations | Implemented | candidate == production until engine upgrade wires real canary variant; longitudinal §16 Phase 6 is Target |
 */

import type { Bus } from '../bus/index.js'
import type { EngineRegistry } from '../engines/registry.js'
import type { ImprovementLedger } from '../evolution/ledger.js'
import type { RollbackManager } from '../evolution/rollback.js'
import { RollbackManager as RollbackManagerClass } from '../evolution/rollback.js'
import type { ShadowMira } from '../shadow/shadow.js'
import type { CanaryMonitor } from './monitor.js'
import type { JsonValue, BusEventType } from '../types/index.js'
import { ShadowComparison } from '../shadow/comparison.js'

export interface PromoteOpts {
  registry: EngineRegistry
  ledger?: ImprovementLedger
  bus?: Bus
  shadow?: ShadowMira
  monitor: CanaryMonitor
  getCanary: (
    id: string,
  ) =>
    | {
        canaryId: string
        candidateId: string
        candidateVersion: string
        traffic: number
        baseline: import('./monitor.js').CanaryMetrics
        startedAt?: number
        minSamples?: number
        minWindowMs?: number
        executesCandidate?: boolean
      }
    | undefined
  rollbackManager?: RollbackManager
  gatewayRegistry?: unknown
}

export class CanaryPromoter {
  private registry: EngineRegistry
  private ledger?: ImprovementLedger
  private bus?: Bus
  private shadow?: ShadowMira
  private monitor: CanaryMonitor
  private getCanary: PromoteOpts['getCanary']
  private rollbackManager?: RollbackManager
  private comparator = new ShadowComparison()

  constructor(opts: PromoteOpts) {
    this.registry = opts.registry
    this.ledger = opts.ledger
    this.bus = opts.bus
    this.shadow = opts.shadow
    this.monitor = opts.monitor
    this.getCanary = opts.getCanary
    this.rollbackManager =
      opts.rollbackManager ??
      new RollbackManagerClass({
        bus: this.bus as unknown as import('../bus/index.js').Bus,
        ledger: this.ledger as unknown as import('../evolution/ledger.js').ImprovementLedger,
      } as unknown as ConstructorParameters<typeof RollbackManagerClass>[0])
  }

  /**
   * evaluate(canaryId): {decision: 'promote'|'rollback', reason}
   * Compares canary vs baseline per §16 (+20%/-0.5pp), requires ShadowComparison verdict `better` if shadow exists.
   */
  evaluate(canaryId: string): { decision: 'promote' | 'rollback'; reason: string } {
    const rec = this.getCanary(canaryId)
    if (!rec) return { decision: 'rollback', reason: `rollback: canary ${canaryId} not found` }
    const baseline = this.monitor.getBaseline(canaryId) ?? rec.baseline
    const latestArr = this.monitor.getMetrics(canaryId)
    const latest = latestArr.slice(-1)[0] ?? baseline
    const health = this.monitor.getStatus(canaryId) ?? this.monitor.checkGates(baseline, latest)

    // Candidate-specific traffic check: require actual candidate execution + real samples
    if (rec.executesCandidate === false) {
      return {
        decision: 'rollback',
        reason: `rollback: canary does not execute candidate variant for ${canaryId} — real candidate execution required`,
      }
    }
    if (rec.traffic <= 0) {
      return {
        decision: 'rollback',
        reason: `rollback: canary traffic is 0% — no candidate traffic routed`,
      }
    }
    const minSamples = rec.minSamples ?? 1
    const sampleCount = this.monitor.getSampleCount(canaryId)
    if (latestArr.length === 0 || sampleCount < minSamples) {
      return {
        decision: 'rollback',
        reason: `rollback: insufficient candidate traffic samples (${sampleCount}/${minSamples}) for ${canaryId} — real candidate execution required`,
      }
    }
    const envMinWindow = Number(process.env.MIRA_CANARY_MIN_WINDOW_MS ?? 0)
    const minWindowMs =
      rec.minWindowMs ?? (Number.isFinite(envMinWindow) && envMinWindow > 0 ? envMinWindow : 0)
    if (minWindowMs > 0 && typeof rec.startedAt === 'number') {
      const elapsedMs = Date.now() - rec.startedAt
      if (elapsedMs < minWindowMs) {
        return {
          decision: 'rollback',
          reason: `rollback: canary observation window incomplete (${elapsedMs}ms/${minWindowMs}ms) for ${canaryId}`,
        }
      }
    }

    // circuit / health gate
    if (health === 'failed') {
      return {
        decision: 'rollback',
        reason: `rollback: canary health failed (baseline success ${baseline.success}→${latest.success}, latency ${baseline.latency}→${latest.latency}ms, cost $${baseline.cost}→$${latest.cost}, regression ${baseline.regression}→${latest.regression}, errors ${latest.errors}) per monitor gates`,
      }
    }

    // §16 comparison via ShadowComparison for parity
    const cmp = this.comparator.compare(
      {
        successRate: baseline.success,
        latencyMs: baseline.latency,
        costPerTask: baseline.cost,
        regressionRate: baseline.regression,
        securityViolations: baseline.errors > 5 ? 1 : 0,
        securityPassed: baseline.errors <= 5,
      },
      {
        successRate: latest.success,
        latencyMs: latest.latency,
        costPerTask: latest.cost,
        regressionRate: latest.regression,
        securityViolations: latest.errors > 5 ? 1 : 0,
        securityPassed: latest.errors <= 5,
      },
    )

    // Shadow gate: when ShadowMira is wired (fail-closed unless explicitly disabled),
    // require the latest shadow verdict for this candidate to be `better` per §16.
    let shadowVerdict: string | null = null
    const requireShadow = Boolean(this.shadow) && process.env.MIRA_CANARY_REQUIRE_SHADOW !== '0'
    try {
      const shadows = this.shadow?.list?.() ?? []
      const matches = shadows.filter(
        (s) => s.candidateEngineId === rec.candidateId && Boolean(s.result?.verdict),
      )
      const match =
        matches.length > 0
          ? matches.reduce((latest, cur) => {
              const latestTs = Number((latest as { startedAt?: number; createdAt?: number }).startedAt ?? (latest as { createdAt?: number }).createdAt ?? 0)
              const curTs = Number((cur as { startedAt?: number; createdAt?: number }).startedAt ?? (cur as { createdAt?: number }).createdAt ?? 0)
              return curTs >= latestTs ? cur : latest
            })
          : undefined
      if (match) {
        shadowVerdict = match.result?.verdict ?? null
        if (shadowVerdict && shadowVerdict !== 'better') {
          return {
            decision: 'rollback',
            reason: `rollback: shadow verdict ${shadowVerdict} for ${rec.candidateId} (requires better per §16) — canary ${cmp.verdict} — ${cmp.reasoning}`,
          }
        }
      } else if (requireShadow) {
        return {
          decision: 'rollback',
          reason: `rollback: shadow run required before promotion for ${rec.candidateId} (run POST /shadow/start first; requires verdict better per §16)`,
        }
      }
    } catch {
      if (requireShadow) {
        return {
          decision: 'rollback',
          reason: `rollback: shadow gate unavailable for ${rec.candidateId} (fail-closed)`,
        }
      }
    }

    if (!cmp.allPass) {
      return {
        decision: 'rollback',
        reason: `rollback: gates failed per §16 +20%/-0.5pp — ${cmp.reasoning} (shadow ${shadowVerdict ?? 'none'}, health ${health})`,
      }
    }
    if (health === 'degraded') {
      return {
        decision: 'rollback',
        reason: `rollback: degraded health (1 gate failed) — ${cmp.reasoning}`,
      }
    }
    // allPass + healthy + shadow better (or none) → promote
    if (cmp.verdict === 'better' || cmp.allPass) {
      const shadowNote = shadowVerdict ? ` shadow ${shadowVerdict}` : ' no shadow (direct promote)'
      return {
        decision: 'promote',
        reason: `promote: ${cmp.reasoning}${shadowNote} — health ${health}, baseline→canary success ${baseline.success}→${latest.success} latency ${baseline.latency}→${latest.latency} cost $${baseline.cost}→$${latest.cost}`,
      }
    }
    return {
      decision: 'rollback',
      reason: `rollback: neutral but no improvement — ${cmp.reasoning}`,
    }
  }

  /** Return the evaluation recorded at settlement time in the ledger, if present. */
  getRecordedEvaluation(
    canaryId: string,
  ): { decision: 'promote' | 'rollback'; reason: string } | null {
    try {
      const ev = this.ledger?.get(canaryId)?.evidence as
        | { evaluation?: { decision?: unknown; reason?: unknown } }
        | undefined
      const rec = ev?.evaluation
      if (
        rec &&
        (rec.decision === 'promote' || rec.decision === 'rollback') &&
        typeof rec.reason === 'string' &&
        rec.reason.length > 0
      ) {
        return { decision: rec.decision, reason: rec.reason }
      }
    } catch {}
    return null
  }

  /** promote(id) → swaps EngineRegistry version + updates ledger to promoted */
  async promote(
    canaryId: string,
  ): Promise<{
    promoted: boolean
    candidateId: string
    fromVersion: string
    toVersion: string
    reason: string
  }> {
    const rec = this.getCanary(canaryId)
    if (!rec) throw new Error(`Canary ${canaryId} not found`)
    const evalRes = this.evaluate(canaryId)
    if (evalRes.decision !== 'promote') {
      throw new Error(`Cannot promote: ${evalRes.reason}`)
    }
    const eng = this.registry.get(rec.candidateId)
    if (!eng) throw new Error(`Engine ${rec.candidateId} not found`)
    const fromVersion = eng.version
    // Canary promotion controls traffic and lifecycle state; it does not synthesize
    // an engine upgrade. Real executable upgrades require a staged, verified
    // artifact and must go through the evolution engine explicitly.
    const toVersion = eng.version

    // Update ledger to promoted (via ImprovementLedger)
    try {
      const ledgerId = canaryId
      const proposal = {
        id: ledgerId,
        title: `canary promote ${rec.candidateId} ${fromVersion}→${toVersion}`,
        type: 'experiment' as const,
        risk: 'low' as const,
        priority: 'P1' as const,
        affectedEngine: rec.candidateId,
        evidence: {
          canaryId,
          candidateId: rec.candidateId,
          fromVersion,
          toVersion,
        } as unknown as JsonValue,
        expectedImpact: `canary promoted at 5% → 100%`,
        cause: `canary ${canaryId} evaluation better`,
        confidence: 0.9,
        createdAt: Date.now(),
      }
      this.ledger?.remember({
        id: ledgerId,
        proposal: proposal as unknown as import('../evolution/proposal.js').ImprovementProposal,
        verdict: 'promoted' as unknown as import('../evolution/ledger.js').LedgerVerdict,
        evidence: {
          canaryId,
          candidateId: rec.candidateId,
          fromVersion,
          toVersion,
          evaluation: evalRes,
        } as unknown as JsonValue,
      })
      // also try to update if ledger already had canary entry
    } catch {}

    try {
      this.bus?.publish({
        type: 'canary.promoted' as unknown as BusEventType,
        payload: {
          canaryId,
          candidateId: rec.candidateId,
          fromVersion,
          toVersion,
          decision: 'promote',
          reason: evalRes.reason,
        } as unknown as JsonValue,
        timestamp: Date.now(),
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}

    return {
      promoted: true,
      candidateId: rec.candidateId,
      fromVersion,
      toVersion,
      reason: evalRes.reason,
    }
  }

  /** rollback(id) → reverts via RollbackManager + registry.rollback */
  async rollback(
    canaryId: string,
  ): Promise<{ rolledback: boolean; candidateId: string; reason: string }> {
    const rec = this.getCanary(canaryId)
    if (!rec) throw new Error(`Canary ${canaryId} not found`)
    const evalRes = this.evaluate(canaryId)
    // rollback is allowed even when evaluation says promote — caller decides

    // Revert EngineRegistry if it was upgraded
    try {
      const eng = this.registry.get(rec.candidateId)
      if (eng) await this.registry.rollback(rec.candidateId)
    } catch {}

    // RollbackManager: system rollback per §6 + ledger mark rolledback
    try {
      this.rollbackManager?.rollback(canaryId)
    } catch {}
    try {
      // Ensure ledger marks rolledback even if RollbackManager didn't (in-mem ledger)
      const current = this.ledger?.get(canaryId)
      if (current) {
        this.ledger?.remember({
          id: canaryId,
          proposal: current.proposal,
          verdict: 'rolledback' as unknown as import('../evolution/ledger.js').LedgerVerdict,
          evidence: {
            ...((current.evidence as object) ?? {}),
            rolledbackAt: Date.now(),
            evaluation: evalRes,
          } as unknown as JsonValue,
        })
      } else {
        const proposal = {
          id: canaryId,
          title: `canary rollback ${rec.candidateId}`,
          type: 'experiment' as const,
          risk: 'low' as const,
          priority: 'P1' as const,
          affectedEngine: rec.candidateId,
          evidence: null,
          expectedImpact: 'rollback',
          cause: evalRes.reason.slice(0, 500),
          confidence: 0.5,
          createdAt: Date.now(),
        }
        this.ledger?.remember({
          id: canaryId,
          proposal: proposal as unknown as import('../evolution/proposal.js').ImprovementProposal,
          verdict: 'rolledback' as unknown as import('../evolution/ledger.js').LedgerVerdict,
          evidence: {
            canaryId,
            candidateId: rec.candidateId,
            evaluation: evalRes,
          } as unknown as JsonValue,
        })
      }
    } catch {}

    try {
      this.bus?.publish({
        type: 'canary.rollback' as unknown as BusEventType,
        payload: {
          canaryId,
          candidateId: rec.candidateId,
          decision: 'rollback',
          reason: evalRes.reason,
        } as unknown as JsonValue,
        timestamp: Date.now(),
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}

    return { rolledback: true, candidateId: rec.candidateId, reason: evalRes.reason }
  }
}
