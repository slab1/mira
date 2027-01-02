/**
 * Hard Token Budget Circuit Breaker & Loop Detector (Gap 12)
 *
 * Prevents runaway autonomous loops and cost explosions:
 *  1. Tracks cumulative per-session tokens (input + output) and estimated USD spend.
 *  2. Tracks consecutive autonomous iterations against a configurable hard ceiling.
 *  3. Detects exact tool-call and multi-step tool-call sequences repeated 3+ times
 *     (cycles of length 1..6) by wrapping `DoomLoopDetector` with explicit 3x
 *     sequence repetition accounting.
 *  4. Emits an early warning alert at `warningRatio` (default 80%).
 *  5. Trips into `'open'` (paused) state when any hard budget or loop ceiling is
 *     breached, creating a structured `HitlReviewAlert` for human-in-the-loop review.
 *  6. Allows explicit human approval (`approveResume`) to extend budget/iterations
 *     or reset loop history before resuming execution.
 */

import type { JsonValue } from '../types/index.js'
import { DoomLoopDetector, type ToolCall } from './doom-loop-detector.js'

export type CircuitState = 'closed' | 'warning' | 'open'

export type CircuitTripKind =
  | 'token_budget'
  | 'cost_budget'
  | 'loop_detected'
  | 'iteration_limit'

export interface CircuitBreakerConfig {
  /** Hard per-session token limit (input + output). Default: 500_000. */
  maxSessionTokens?: number
  /** Hard per-session USD spend limit. Default: $10.00. */
  maxSessionCostUSD?: number
  /** Hard per-session autonomous iteration limit. Default: 40. */
  maxIterations?: number
  /** Number of consecutive identical tool-call sequences that trips the breaker. Default: 3. */
  maxLoopRepeats?: number
  /** Maximum repeating sequence cycle length to track (1..6). Default: 6. */
  maxCycleLength?: number
  /** Fraction (0..1) of budget/iterations that emits an early warning. Default: 0.8. */
  warningRatio?: number
}

export interface CircuitMetrics {
  tokensIn: number
  tokensOut: number
  totalTokens: number
  costUSD: number
  iterations: number
  maxSessionTokens: number
  maxSessionCostUSD: number
  maxIterations: number
  maxLoopRepeats: number
}

export interface HitlReviewAlert {
  id: string
  sessionID: string
  kind: CircuitTripKind
  reason: string
  status: 'pending_review' | 'approved' | 'aborted'
  metrics: CircuitMetrics
  suggestedActions: Array<'resume_with_budget' | 'adjust_strategy' | 'abort'>
  pattern?: string[]
  createdAt: number
  resolvedAt?: number
}

export interface CircuitCheckResult {
  state: CircuitState
  allowed: boolean
  warning?: string
  warningKind?: CircuitTripKind
  alert?: HitlReviewAlert
  metrics: CircuitMetrics
}

const DEFAULT_MAX_SESSION_TOKENS = 500_000
const DEFAULT_MAX_SESSION_COST_USD = 10.0
const DEFAULT_MAX_ITERATIONS = 40
const DEFAULT_MAX_LOOP_REPEATS = 3
const DEFAULT_MAX_CYCLE_LENGTH = 6
const DEFAULT_WARNING_RATIO = 0.8

function envNumber(name: string, fallback: number, min: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= min ? n : fallback
}

function stableArgsKey(args: JsonValue): string {
  if (args === null || args === undefined) return ''
  if (typeof args !== 'object') return JSON.stringify(args)
  if (Array.isArray(args)) return JSON.stringify(args.map((v) => stableValue(v)))
  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(args as Record<string, unknown>).sort()) {
    sorted[k] = stableValue((args as Record<string, JsonValue>)[k]!)
  }
  return JSON.stringify(sorted)
}

function stableValue(v: JsonValue): unknown {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map((item) => stableValue(item))
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(v).sort()) {
    out[k] = stableValue((v as Record<string, JsonValue>)[k]!)
  }
  return out
}

export class SessionCircuitBreaker {
  private readonly sessionID: string
  private readonly maxCycleLength: number
  private readonly maxLoopRepeats: number
  private readonly warningRatio: number
  private readonly doomDetector = new DoomLoopDetector()

  private maxSessionTokens: number
  private maxSessionCostUSD: number
  private maxIterations: number

  private tokensIn = 0
  private tokensOut = 0
  private costUSD = 0
  private iterations = 0
  private sequenceHistory: string[] = []
  private state: CircuitState = 'closed'
  private activeAlert: HitlReviewAlert | null = null
  private warnedKinds = new Set<CircuitTripKind>()

  constructor(sessionID: string, config?: CircuitBreakerConfig) {
    this.sessionID = sessionID
    this.maxSessionTokens =
      config?.maxSessionTokens ??
      envNumber('MIRA_SESSION_MAX_TOKENS', DEFAULT_MAX_SESSION_TOKENS, 100)
    this.maxSessionCostUSD =
      config?.maxSessionCostUSD ??
      envNumber('MIRA_SESSION_MAX_COST_USD', DEFAULT_MAX_SESSION_COST_USD, 0.001)
    this.maxIterations =
      config?.maxIterations ??
      envNumber('MIRA_SESSION_MAX_ITERATIONS', DEFAULT_MAX_ITERATIONS, 1)
    this.maxLoopRepeats =
      config?.maxLoopRepeats ??
      envNumber('MIRA_CIRCUIT_BREAKER_LOOP_REPEATS', DEFAULT_MAX_LOOP_REPEATS, 2)
    this.maxCycleLength = Math.max(
      1,
      Math.min(10, Math.floor(config?.maxCycleLength ?? DEFAULT_MAX_CYCLE_LENGTH)),
    )
    const wr =
      config?.warningRatio ??
      envNumber('MIRA_CIRCUIT_BREAKER_WARNING_RATIO', DEFAULT_WARNING_RATIO, 0.1)
    this.warningRatio = Math.max(0.1, Math.min(0.99, wr))
  }

  getMetrics(): CircuitMetrics {
    return {
      tokensIn: this.tokensIn,
      tokensOut: this.tokensOut,
      totalTokens: this.tokensIn + this.tokensOut,
      costUSD: Number(this.costUSD.toFixed(6)),
      iterations: this.iterations,
      maxSessionTokens: this.maxSessionTokens,
      maxSessionCostUSD: this.maxSessionCostUSD,
      maxIterations: this.maxIterations,
      maxLoopRepeats: this.maxLoopRepeats,
    }
  }

  getState(): CircuitState {
    return this.state
  }

  getPendingAlert(): HitlReviewAlert | null {
    return this.activeAlert && this.activeAlert.status === 'pending_review'
      ? { ...this.activeAlert, metrics: this.getMetrics() }
      : null
  }

  /** Pre-step gate: blocks further LLM execution whenever the breaker is tripped open. */
  checkCanProceed(): CircuitCheckResult {
    if (this.state === 'open' && this.activeAlert) {
      return {
        state: 'open',
        allowed: false,
        alert: { ...this.activeAlert, metrics: this.getMetrics() },
        metrics: this.getMetrics(),
      }
    }
    return {
      state: this.state,
      allowed: true,
      metrics: this.getMetrics(),
    }
  }

  /** Record token and USD cost spend for a completed step/call and evaluate hard caps. */
  recordUsage(usage: { tokensIn?: number; tokensOut?: number; costUSD?: number }): CircuitCheckResult {
    const tin = Number.isFinite(usage.tokensIn) && (usage.tokensIn ?? 0) > 0 ? Math.floor(usage.tokensIn!) : 0
    const tout = Number.isFinite(usage.tokensOut) && (usage.tokensOut ?? 0) > 0 ? Math.floor(usage.tokensOut!) : 0
    const cost = Number.isFinite(usage.costUSD) && (usage.costUSD ?? 0) > 0 ? usage.costUSD! : 0

    this.tokensIn += tin
    this.tokensOut += tout
    this.costUSD += cost

    const totalTokens = this.tokensIn + this.tokensOut

    // Hard token cap
    if (totalTokens > this.maxSessionTokens) {
      return this.trip(
        'token_budget',
        `Hard token budget exceeded (${totalTokens.toLocaleString()} > ${this.maxSessionTokens.toLocaleString()} tokens). Pausing for human review.`,
      )
    }

    // Hard dollar cap
    if (this.costUSD > this.maxSessionCostUSD) {
      return this.trip(
        'cost_budget',
        `Hard session cost budget exceeded ($${this.costUSD.toFixed(4)} > $${this.maxSessionCostUSD.toFixed(2)}). Pausing for human review.`,
      )
    }

    // Early warning threshold checks (emit once per kind)
    if (
      !this.warnedKinds.has('token_budget') &&
      totalTokens >= this.maxSessionTokens * this.warningRatio
    ) {
      this.warnedKinds.add('token_budget')
      if (this.state === 'closed') this.state = 'warning'
      const pct = Math.round((totalTokens / this.maxSessionTokens) * 100)
      return {
        state: this.state,
        allowed: true,
        warningKind: 'token_budget',
        warning: `Session has consumed ${pct}% of token budget (${totalTokens.toLocaleString()}/${this.maxSessionTokens.toLocaleString()} tokens).`,
        metrics: this.getMetrics(),
      }
    }

    if (
      !this.warnedKinds.has('cost_budget') &&
      this.costUSD >= this.maxSessionCostUSD * this.warningRatio
    ) {
      this.warnedKinds.add('cost_budget')
      if (this.state === 'closed') this.state = 'warning'
      const pct = Math.round((this.costUSD / this.maxSessionCostUSD) * 100)
      return {
        state: this.state,
        allowed: true,
        warningKind: 'cost_budget',
        warning: `Session has consumed ${pct}% of cost budget ($${this.costUSD.toFixed(4)}/$${this.maxSessionCostUSD.toFixed(2)}).`,
        metrics: this.getMetrics(),
      }
    }

    return this.checkCanProceed()
  }

  /** Increment and enforce the consecutive autonomous iteration limit. */
  recordIteration(): CircuitCheckResult {
    if (this.state === 'open' && this.activeAlert) {
      return this.checkCanProceed()
    }
    this.iterations++
    if (this.iterations > this.maxIterations) {
      return this.trip(
        'iteration_limit',
        `Autonomous iteration limit reached (${this.iterations}/${this.maxIterations} steps). Pausing for human review.`,
      )
    }
    if (
      !this.warnedKinds.has('iteration_limit') &&
      this.iterations >= this.maxIterations * this.warningRatio
    ) {
      this.warnedKinds.add('iteration_limit')
      if (this.state === 'closed') this.state = 'warning'
      return {
        state: this.state,
        allowed: true,
        warningKind: 'iteration_limit',
        warning: `Session reached ${this.iterations}/${this.maxIterations} autonomous iterations.`,
        metrics: this.getMetrics(),
      }
    }
    return this.checkCanProceed()
  }

  /**
   * Record a tool call and detect:
   *  - Exact same call sequence repeated `maxLoopRepeats` (default 3) consecutive times
   *    across cycle lengths 1..`maxCycleLength` (default 6).
   *  - Fallback/complementary checks from `DoomLoopDetector`.
   */
  recordToolCall(call: ToolCall): CircuitCheckResult {
    if (this.state === 'open' && this.activeAlert) {
      return this.checkCanProceed()
    }

    const fp = `${call.name}:${stableArgsKey(call.args)}`
    this.sequenceHistory.push(fp)
    const maxHistory = this.maxCycleLength * (this.maxLoopRepeats + 1)
    if (this.sequenceHistory.length > maxHistory) {
      this.sequenceHistory.splice(0, this.sequenceHistory.length - maxHistory)
    }

    // Check explicit N-times repeating sequence across cycle lengths 1..maxCycleLength
    for (let cycleLen = 1; cycleLen <= this.maxCycleLength; cycleLen++) {
      const needed = cycleLen * this.maxLoopRepeats
      if (this.sequenceHistory.length < needed) continue
      const tail = this.sequenceHistory.slice(-needed)
      const base = tail.slice(0, cycleLen)
      let allMatch = true
      for (let rep = 1; rep < this.maxLoopRepeats; rep++) {
        for (let i = 0; i < cycleLen; i++) {
          if (tail[rep * cycleLen + i] !== base[i]) {
            allMatch = false
            break
          }
        }
        if (!allMatch) break
      }
      if (allMatch) {
        const desc =
          cycleLen === 1
            ? `Tool call "${call.name}" repeated identically ${this.maxLoopRepeats} consecutive times.`
            : `Tool call sequence (${cycleLen} steps) repeated ${this.maxLoopRepeats} consecutive times.`
        return this.trip('loop_detected', `${desc} Pausing for human review.`, base)
      }
    }

    // Delegate additional heuristics (poll_no_progress, file edit no-change) to DoomLoopDetector
    const doomSignal = this.doomDetector.check(call)
    if (doomSignal.detected && doomSignal.reason === 'poll_no_progress') {
      return this.trip(
        'loop_detected',
        `No-progress polling loop detected on "${call.name}". Pausing for human review.`,
        doomSignal.pattern,
      )
    }

    return this.checkCanProceed()
  }

  /** Trip the circuit breaker open and create a pending HITL review alert. */
  trip(kind: CircuitTripKind, reason: string, pattern?: string[]): CircuitCheckResult {
    this.state = 'open'
    const alert: HitlReviewAlert = {
      id: `cb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      sessionID: this.sessionID,
      kind,
      reason,
      status: 'pending_review',
      metrics: this.getMetrics(),
      suggestedActions: ['resume_with_budget', 'adjust_strategy', 'abort'],
      ...(pattern ? { pattern } : {}),
      createdAt: Date.now(),
    }
    this.activeAlert = alert
    return {
      state: 'open',
      allowed: false,
      alert: { ...alert },
      metrics: this.getMetrics(),
    }
  }

  /**
   * Human-in-the-loop approval to resume a paused session.
   * Optionally grants extra token/cost/iteration headroom and clears loop history.
   */
  approveResume(opts?: {
    grantTokens?: number
    grantCostUSD?: number
    grantIterations?: number
    resetLoopHistory?: boolean
  }): CircuitMetrics {
    if (opts?.grantTokens && opts.grantTokens > 0) {
      this.maxSessionTokens += Math.floor(opts.grantTokens)
      this.warnedKinds.delete('token_budget')
    }
    if (opts?.grantCostUSD && opts.grantCostUSD > 0) {
      this.maxSessionCostUSD += opts.grantCostUSD
      this.warnedKinds.delete('cost_budget')
    }
    if (opts?.grantIterations && opts.grantIterations > 0) {
      this.maxIterations += Math.floor(opts.grantIterations)
      this.warnedKinds.delete('iteration_limit')
    }
    if (opts?.resetLoopHistory !== false) {
      this.sequenceHistory = []
      this.doomDetector.reset()
    }
    if (this.activeAlert) {
      this.activeAlert.status = 'approved'
      this.activeAlert.resolvedAt = Date.now()
    }
    this.state = 'closed'
    return this.getMetrics()
  }

  /** Mark the pending HITL alert as aborted by the reviewer. */
  markAborted(): void {
    if (this.activeAlert && this.activeAlert.status === 'pending_review') {
      this.activeAlert.status = 'aborted'
      this.activeAlert.resolvedAt = Date.now()
    }
  }

  reset(): void {
    this.tokensIn = 0
    this.tokensOut = 0
    this.costUSD = 0
    this.iterations = 0
    this.sequenceHistory = []
    this.doomDetector.reset()
    this.warnedKinds.clear()
    this.activeAlert = null
    this.state = 'closed'
  }
}

/** Per-session registry so server routes, HITL approvals, and loop runners share state. */
export class SessionCircuitBreakerRegistry {
  private readonly breakers = new Map<string, SessionCircuitBreaker>()

  constructor(private readonly defaults?: CircuitBreakerConfig) {}

  get(sessionID: string): SessionCircuitBreaker {
    let breaker = this.breakers.get(sessionID)
    if (!breaker) {
      breaker = new SessionCircuitBreaker(sessionID, this.defaults)
      this.breakers.set(sessionID, breaker)
    }
    return breaker
  }

  listPendingAlerts(): HitlReviewAlert[] {
    const out: HitlReviewAlert[] = []
    for (const breaker of this.breakers.values()) {
      const alert = breaker.getPendingAlert()
      if (alert) out.push(alert)
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  delete(sessionID: string): void {
    this.breakers.delete(sessionID)
  }
}

export {
  HierarchicalBudgetManager,
  type BudgetBreachReason,
  type BudgetCheckDecision,
  type BudgetInterventionAlert,
  type BudgetLedger,
  type BudgetScopeLevel,
  type HierarchicalBudgetConfig,
} from './hierarchical-budget.js'

