/**
 * Hierarchical Budget Enforcement & Recursion Circuit Breakers (Gap 32)
 *
 * Extends per-session `SessionCircuitBreaker` with multi-tier cost/token/depth
 * enforcement across:
 *   Global/Org  ->  Project/Workspace  ->  Session  ->  Sub-agent Recursion Depth
 *
 * Protects against runaway self-correction loops and multi-agent cost spikes by:
 *  1. Rejecting execution immediately if ANY hierarchy level breaches its USD
 *     spend cap or token ceiling.
 *  2. Enforcing strict `maxRecursionDepth` on nested tool / sub-agent spawns.
 *  3. Detecting repeated no-progress failure signatures (even when tool args
 *     mutate slightly between retry attempts).
 *  4. Capturing an automatic state snapshot via `onSnapshot` when tripped and
 *     returning a structured `BudgetInterventionAlert` pausing execution until
 *     explicit manual approval (`approveIntervention`).
 */

import { createHash } from 'node:crypto'
import type { CircuitBreakerConfig } from './circuit-breaker.js'

export type BudgetScopeLevel = 'global' | 'project' | 'session' | 'recursion'

export type BudgetBreachReason =
  | 'cost_cap_exceeded'
  | 'token_cap_exceeded'
  | 'max_recursion_depth'
  | 'stalled_retry_loop'

export interface HierarchicalBudgetConfig {
  globalMaxCostUSD?: number
  globalMaxTokens?: number
  projectMaxCostUSD?: number
  projectMaxTokens?: number
  sessionMaxCostUSD?: number
  sessionMaxTokens?: number
  /** Maximum nested sub-agent / recursive tool-call depth (default: 4). */
  maxRecursionDepth?: number
  /** Consecutive identical error signatures before halting (default: 3). */
  maxNoProgressRetries?: number
  /** Optional snapshot hook invoked automatically when a breaker trips. */
  onSnapshot?: (alert: BudgetInterventionAlert) => Promise<string | undefined> | string | undefined
  /** Base defaults for compatibility with `CircuitBreakerConfig`. */
  sessionDefaults?: CircuitBreakerConfig
}

export interface BudgetLedger {
  tokens: number
  costUSD: number
}

export interface BudgetInterventionAlert {
  id: string
  scope: BudgetScopeLevel
  reason: BudgetBreachReason
  sessionId: string
  projectId: string
  message: string
  snapshotRef?: string
  status: 'pending_intervention' | 'approved' | 'aborted'
  usage: {
    global: BudgetLedger
    project: BudgetLedger
    session: BudgetLedger
    depth: number
    maxDepth: number
  }
  createdAt: number
  resolvedAt?: number
}

export interface BudgetCheckDecision {
  allowed: boolean
  alert?: BudgetInterventionAlert
}

function hashErrorSignature(sig: string): string {
  return createHash('sha256').update(sig.trim().toLowerCase(), 'utf8').digest('hex').slice(0, 16)
}

/**
 * Hierarchical budget & recursion depth guard across global, project, session,
 * and nested sub-agent scopes.
 */
export class HierarchicalBudgetManager {
  private readonly cfg: Required<
    Pick<
      HierarchicalBudgetConfig,
      | 'globalMaxCostUSD'
      | 'globalMaxTokens'
      | 'projectMaxCostUSD'
      | 'projectMaxTokens'
      | 'sessionMaxCostUSD'
      | 'sessionMaxTokens'
      | 'maxRecursionDepth'
      | 'maxNoProgressRetries'
    >
  >
  private readonly onSnapshot?: HierarchicalBudgetConfig['onSnapshot']

  private globalLedger: BudgetLedger = { tokens: 0, costUSD: 0 }
  private readonly projectLedgers = new Map<string, BudgetLedger>()
  private readonly sessionLedgers = new Map<string, BudgetLedger>()
  private readonly sessionDepths = new Map<string, number>()
  private readonly sessionErrorHistory = new Map<string, string[]>()
  private readonly pausedAlerts = new Map<string, BudgetInterventionAlert>()

  constructor(config: HierarchicalBudgetConfig = {}) {
    this.cfg = {
      globalMaxCostUSD: config.globalMaxCostUSD ?? 50.0,
      globalMaxTokens: config.globalMaxTokens ?? 5_000_000,
      projectMaxCostUSD: config.projectMaxCostUSD ?? 20.0,
      projectMaxTokens: config.projectMaxTokens ?? 1_500_000,
      sessionMaxCostUSD: config.sessionMaxCostUSD ?? config.sessionDefaults?.maxSessionCostUSD ?? 5.0,
      sessionMaxTokens: config.sessionMaxTokens ?? config.sessionDefaults?.maxSessionTokens ?? 500_000,
      maxRecursionDepth: Math.max(1, Math.floor(config.maxRecursionDepth ?? 4)),
      maxNoProgressRetries: Math.max(2, Math.floor(config.maxNoProgressRetries ?? 3)),
    }
    this.onSnapshot = config.onSnapshot
  }

  private getOrCreate(map: Map<string, BudgetLedger>, key: string): BudgetLedger {
    let entry = map.get(key)
    if (!entry) {
      entry = { tokens: 0, costUSD: 0 }
      map.set(key, entry)
    }
    return entry
  }

  private async trip(
    scope: BudgetScopeLevel,
    reason: BudgetBreachReason,
    sessionId: string,
    projectId: string,
    message: string,
  ): Promise<BudgetCheckDecision> {
    const alert: BudgetInterventionAlert = {
      id: `hbud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      scope,
      reason,
      sessionId,
      projectId,
      message,
      status: 'pending_intervention',
      usage: {
        global: { ...this.globalLedger },
        project: { ...this.getOrCreate(this.projectLedgers, projectId) },
        session: { ...this.getOrCreate(this.sessionLedgers, sessionId) },
        depth: this.sessionDepths.get(sessionId) ?? 0,
        maxDepth: this.cfg.maxRecursionDepth,
      },
      createdAt: Date.now(),
    }

    if (this.onSnapshot) {
      try {
        const ref = await this.onSnapshot(alert)
        if (ref) alert.snapshotRef = ref
      } catch {
        // Snapshot failures must never bypass budget enforcement
      }
    }

    this.pausedAlerts.set(sessionId, alert)
    return { allowed: false, alert: { ...alert } }
  }

  /** Pre-step gate checking whether `sessionId` is currently paused for intervention. */
  checkCanProceed(sessionId: string): BudgetCheckDecision {
    const pending = this.pausedAlerts.get(sessionId)
    if (pending && pending.status === 'pending_intervention') {
      return { allowed: false, alert: { ...pending } }
    }
    return { allowed: true }
  }

  /** Enter a nested sub-agent / recursive call frame and enforce `maxRecursionDepth`. */
  async enterRecursion(sessionId: string, projectId: string): Promise<BudgetCheckDecision> {
    const gate = this.checkCanProceed(sessionId)
    if (!gate.allowed) return gate

    const nextDepth = (this.sessionDepths.get(sessionId) ?? 0) + 1
    this.sessionDepths.set(sessionId, nextDepth)
    if (nextDepth > this.cfg.maxRecursionDepth) {
      return this.trip(
        'recursion',
        'max_recursion_depth',
        sessionId,
        projectId,
        `Max recursion depth exceeded (${nextDepth} > ${this.cfg.maxRecursionDepth}). Execution paused for user intervention.`,
      )
    }
    return { allowed: true }
  }

  /** Exit a nested recursion frame cleanly. */
  exitRecursion(sessionId: string): number {
    const next = Math.max(0, (this.sessionDepths.get(sessionId) ?? 0) - 1)
    this.sessionDepths.set(sessionId, next)
    return next
  }

  /** Record token & cost consumption across session, project, and global tiers. */
  async recordUsage(input: {
    sessionId: string
    projectId: string
    tokens: number
    costUSD: number
  }): Promise<BudgetCheckDecision> {
    const gate = this.checkCanProceed(input.sessionId)
    if (!gate.allowed) return gate

    const tok = Math.max(0, Math.floor(Number.isFinite(input.tokens) ? input.tokens : 0))
    const cost = Math.max(0, Number.isFinite(input.costUSD) ? input.costUSD : 0)

    const s = this.getOrCreate(this.sessionLedgers, input.sessionId)
    const p = this.getOrCreate(this.projectLedgers, input.projectId)

    s.tokens += tok
    s.costUSD += cost
    p.tokens += tok
    p.costUSD += cost
    this.globalLedger.tokens += tok
    this.globalLedger.costUSD += cost

    if (s.costUSD > this.cfg.sessionMaxCostUSD) {
      return this.trip(
        'session',
        'cost_cap_exceeded',
        input.sessionId,
        input.projectId,
        `Session cost cap exceeded ($${s.costUSD.toFixed(4)} > $${this.cfg.sessionMaxCostUSD.toFixed(2)}).`,
      )
    }
    if (s.tokens > this.cfg.sessionMaxTokens) {
      return this.trip(
        'session',
        'token_cap_exceeded',
        input.sessionId,
        input.projectId,
        `Session token cap exceeded (${s.tokens} > ${this.cfg.sessionMaxTokens}).`,
      )
    }
    if (p.costUSD > this.cfg.projectMaxCostUSD) {
      return this.trip(
        'project',
        'cost_cap_exceeded',
        input.sessionId,
        input.projectId,
        `Project "${input.projectId}" cost cap exceeded ($${p.costUSD.toFixed(4)} > $${this.cfg.projectMaxCostUSD.toFixed(2)}).`,
      )
    }
    if (p.tokens > this.cfg.projectMaxTokens) {
      return this.trip(
        'project',
        'token_cap_exceeded',
        input.sessionId,
        input.projectId,
        `Project "${input.projectId}" token cap exceeded (${p.tokens} > ${this.cfg.projectMaxTokens}).`,
      )
    }
    if (this.globalLedger.costUSD > this.cfg.globalMaxCostUSD) {
      return this.trip(
        'global',
        'cost_cap_exceeded',
        input.sessionId,
        input.projectId,
        `Global cost cap exceeded ($${this.globalLedger.costUSD.toFixed(4)} > $${this.cfg.globalMaxCostUSD.toFixed(2)}).`,
      )
    }
    if (this.globalLedger.tokens > this.cfg.globalMaxTokens) {
      return this.trip(
        'global',
        'token_cap_exceeded',
        input.sessionId,
        input.projectId,
        `Global token cap exceeded (${this.globalLedger.tokens} > ${this.cfg.globalMaxTokens}).`,
      )
    }

    return { allowed: true }
  }

  /**
   * Track error signatures to break stalled self-correction loops even when
   * exact tool parameters vary slightly across retry attempts.
   */
  async recordErrorSignature(
    sessionId: string,
    projectId: string,
    errorSignature: string,
  ): Promise<BudgetCheckDecision> {
    const gate = this.checkCanProceed(sessionId)
    if (!gate.allowed) return gate

    const h = hashErrorSignature(errorSignature)
    const hist = this.sessionErrorHistory.get(sessionId) ?? []
    hist.push(h)
    if (hist.length > this.cfg.maxNoProgressRetries) {
      hist.splice(0, hist.length - this.cfg.maxNoProgressRetries)
    }
    this.sessionErrorHistory.set(sessionId, hist)

    if (
      hist.length === this.cfg.maxNoProgressRetries &&
      hist.every((entry) => entry === h)
    ) {
      return this.trip(
        'session',
        'stalled_retry_loop',
        sessionId,
        projectId,
        `Identical failure repeated ${this.cfg.maxNoProgressRetries} consecutive times without progress. Pausing for manual intervention.`,
      )
    }
    return { allowed: true }
  }

  /** Clear failure streak once a step makes genuine forward progress. */
  recordProgress(sessionId: string): void {
    this.sessionErrorHistory.delete(sessionId)
  }

  /** Explicit user approval to grant headroom/reset depth and resume a paused session. */
  approveIntervention(
    sessionId: string,
    opts?: {
      grantCostUSD?: number
      grantTokens?: number
      resetRecursionDepth?: boolean
      clearErrorStreak?: boolean
    },
  ): void {
    const alert = this.pausedAlerts.get(sessionId)
    if (alert) {
      alert.status = 'approved'
      alert.resolvedAt = Date.now()
      this.pausedAlerts.delete(sessionId)
    }
    if (opts?.grantCostUSD && opts.grantCostUSD > 0) {
      this.cfg.sessionMaxCostUSD += opts.grantCostUSD
      this.cfg.projectMaxCostUSD += opts.grantCostUSD
      this.cfg.globalMaxCostUSD += opts.grantCostUSD
    }
    if (opts?.grantTokens && opts.grantTokens > 0) {
      this.cfg.sessionMaxTokens += Math.floor(opts.grantTokens)
      this.cfg.projectMaxTokens += Math.floor(opts.grantTokens)
      this.cfg.globalMaxTokens += Math.floor(opts.grantTokens)
    }
    if (opts?.resetRecursionDepth !== false) {
      this.sessionDepths.set(sessionId, 0)
    }
    if (opts?.clearErrorStreak !== false) {
      this.sessionErrorHistory.delete(sessionId)
    }
  }

  listPendingInterventions(): BudgetInterventionAlert[] {
    return [...this.pausedAlerts.values()]
      .filter((a) => a.status === 'pending_intervention')
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  getSnapshot(sessionId: string, projectId: string) {
    return {
      global: { ...this.globalLedger },
      project: { ...this.getOrCreate(this.projectLedgers, projectId) },
      session: { ...this.getOrCreate(this.sessionLedgers, sessionId) },
      depth: this.sessionDepths.get(sessionId) ?? 0,
      limits: { ...this.cfg },
    }
  }
}
