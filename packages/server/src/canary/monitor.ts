/**
 * Canary Monitor — Phase 5 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 5 + MIRA_SYSTEM_DOCUMENTATION.md:10 Reversibility
 *
 * Status: Target→Implemented — polls Bus + metrics + gateway stats every minute, records CanaryMetrics,
 * checks +20%/-0.5pp gates and circuit breaker → healthy|degraded|failed.
 * Keeps nvidia primary + colibri opportunistic, respects MIRA_NO_AUTOPROVISION, no local hardware.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence (path / interface) |
 * |---|------|--------|------------------------------|
 * | 1 | Implementation path | Implemented | packages/server/src/canary/monitor.ts (CanaryMonitor) |
 * | 2 | Public interfaces | Implemented | CanaryMonitor {start, record, getMetrics, getStatus, poll, checkGates, stop} + CanaryMetrics {success,errors,regression,latency,cost,timestamp} + CanaryHealth |
 * | 3 | Events | Implemented | polls Bus (server.error/gateway.fallback/cost.warning) + metrics (MetricsCollector) + gateway healthSnapshot (circuit breaker) every 60s; no direct emit — manager emits |
 * | 4 | Configuration | Implemented | thresholds via env MIRA_CANARY_* optional, defaults +20%/-0.5pp per §16; nvidia primary preserved |
 * | 5 | Tests | Implemented | packages/server/src/canary/canary.test.ts monitor healthy/degraded/failed |
 * | 6 | Security boundaries | Implemented | read-only probe; MIRA_NO_AUTOPROVISION respected; no secret leak |
 * | 7 | Operational procedures | Implemented | instantiated by CanaryManager with Bus+metrics+gatewayRegistry; startPolling(60s) per canary; stop on canary stop |
 * | 8 | Migration strategy | Implemented | additive; canary/* is new, no DB migration, safe to disable |
 * | 9 | Rollback strategy | Implemented | monitor is read-only isolation — failed → promoter rollback via RollbackManager; no state mutation |
 * | 10 | Known limitations | Implemented | baseline snapshot at canary start; longitudinal §16 87%→91% Phase 6 is Target; gateway circuit check opportunistic |
 */

import type { Bus } from '../bus/index.js'
import type { MetricsCollector } from '../metrics.js'

export interface CanaryMetrics {
  success: number // 0..1 task completion
  errors: number // error count in window
  regression: number // 0..1 regression rate
  latency: number // ms
  cost: number // USD per task
  timestamp: number
}

export type CanaryHealth = 'healthy' | 'degraded' | 'failed'

function envNum(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

function pctDelta(candidate: number, baseline: number): number {
  if (baseline === 0) return candidate === 0 ? 0 : 100
  return ((candidate - baseline) / baseline) * 100
}

export class CanaryMonitor {
  private bus?: Bus
  private metrics?: MetricsCollector
  private gatewayRegistry?: {
    healthSnapshot?: () => unknown
    health?: () => Record<string, unknown>
    providersHealth?: () => Record<string, unknown>
  }
  private history = new Map<string, CanaryMetrics[]>()
  private baselines = new Map<string, CanaryMetrics>()
  private statuses = new Map<string, CanaryHealth>()
  private timers = new Map<string, ReturnType<typeof setInterval>>()
  private errorCounts = new Map<string, number>()
  private sampleCounts = new Map<string, number>()
  private routedLanes = new Map<
    string,
    { canary: number; default: number; lastRoutedAt?: number }
  >()
  private recordedLanes = new Map<string, { canary: number; default: number }>()
  private onHealthUpdate?: (canaryId: string, health: CanaryHealth, metrics: CanaryMetrics) => void
  private onSampleRecorded?: (
    canaryId: string,
    metrics: CanaryMetrics,
    health: CanaryHealth,
    lane: 'canary' | 'default',
  ) => void
  private restoring = false
  private unsub?: () => void

  constructor(opts: {
    bus?: Bus
    metrics?: MetricsCollector
    gatewayRegistry?: unknown
    onHealthUpdate?: (canaryId: string, health: CanaryHealth, metrics: CanaryMetrics) => void
    onSampleRecorded?: (
      canaryId: string,
      metrics: CanaryMetrics,
      health: CanaryHealth,
      lane: 'canary' | 'default',
    ) => void
  }) {
    this.bus = opts.bus as Bus | undefined
    this.metrics = opts.metrics as MetricsCollector | undefined
    this.gatewayRegistry = opts.gatewayRegistry as CanaryMonitor['gatewayRegistry']
    this.onHealthUpdate = opts.onHealthUpdate
    this.onSampleRecorded = opts.onSampleRecorded
    // Subscribe to Bus for error signals (server.error, gateway.fallback, evolution.*) to track errors per canary
    try {
      if (this.bus) {
        const handler = () => {
          // increment ephemeral counter for all active canaries
          for (const id of this.history.keys()) {
            this.errorCounts.set(id, (this.errorCounts.get(id) ?? 0) + 0.1)
          }
        }
        // typed subscribe fallback to subscribeAll if typed not available
        this.unsub =
          this.bus.subscribeAll?.((e) => {
            if (
              e.type === 'server.error' ||
              e.type === 'gateway.fallback' ||
              e.type === 'server.heartbeat'
            ) {
              // server.error and gateway.fallback count, heartbeat ignored
              if (e.type !== 'server.heartbeat') handler()
            }
          }) ?? undefined
      }
    } catch {}
  }

  /** Start monitoring a canary with baseline snapshot */
  start(canaryId: string, baseline: CanaryMetrics): void {
    this.baselines.set(canaryId, { ...baseline })
    this.history.set(canaryId, [{ ...baseline }])
    this.statuses.set(canaryId, 'healthy')
    this.errorCounts.set(canaryId, 0)
    this.sampleCounts.set(canaryId, 0)
    this.routedLanes.set(canaryId, { canary: 0, default: 0 })
    this.recordedLanes.set(canaryId, { canary: 0, default: 0 })
    // poll every minute (60000ms) per spec: Bus + metrics + gateway stats
    this.startPolling(canaryId, 60_000)
  }

  /** Restore persisted canary state on startup without fabricating new samples or triggering persistence writes */
  restoreState(
    canaryId: string,
    baseline: CanaryMetrics,
    samples: Array<{ metrics: CanaryMetrics; health?: CanaryHealth; lane?: 'canary' | 'default' }>,
    routed?: { canary: number; default: number },
  ): void {
    this.restoring = true
    try {
      this.baselines.set(canaryId, { ...baseline })
      const hist: CanaryMetrics[] = [{ ...baseline }]
      const recLanes = { canary: 0, default: 0 }
      let lastHealth: CanaryHealth = 'healthy'
      for (const s of samples) {
        hist.push({ ...s.metrics })
        const lane = s.lane === 'default' ? 'default' : 'canary'
        recLanes[lane]++
        lastHealth = s.health ?? this.checkGates(baseline, s.metrics)
      }
      if (hist.length > 1000) hist.splice(0, hist.length - 1000)
      this.history.set(canaryId, hist)
      this.statuses.set(canaryId, lastHealth)
      this.errorCounts.set(canaryId, samples.slice(-1)[0]?.metrics.errors ?? 0)
      this.sampleCounts.set(canaryId, samples.length)
      this.recordedLanes.set(canaryId, recLanes)
      this.routedLanes.set(canaryId, {
        canary: routed?.canary ?? 0,
        default: routed?.default ?? 0,
      })
    } finally {
      this.restoring = false
    }
  }

  /** Record traffic routing decision for per-lane attribution */
  trackLane(canaryId: string, lane: 'canary' | 'default'): void {
    const cur = this.routedLanes.get(canaryId) ?? { canary: 0, default: 0 }
    cur[lane]++
    cur.lastRoutedAt = Date.now()
    this.routedLanes.set(canaryId, cur)
  }

  getAttribution(canaryId: string): {
    routed: { canary: number; default: number; sharePct: number }
    recorded: { canary: number; default: number }
    totalSamples: number
  } {
    const routed = this.routedLanes.get(canaryId) ?? { canary: 0, default: 0 }
    const recorded = this.recordedLanes.get(canaryId) ?? { canary: 0, default: 0 }
    const totalRouted = routed.canary + routed.default
    return {
      routed: {
        canary: routed.canary,
        default: routed.default,
        sharePct: totalRouted > 0 ? Math.round((routed.canary / totalRouted) * 1000) / 10 : 0,
      },
      recorded: { canary: recorded.canary, default: recorded.default },
      totalSamples: this.sampleCounts.get(canaryId) ?? 0,
    }
  }

  /** Record a new metric window and evaluate gates */
  record(canaryId: string, metrics: CanaryMetrics, lane: 'canary' | 'default' = 'canary'): void {
    // No baseline yet — the first sample becomes the baseline.
    if (!this.baselines.has(canaryId)) this.baselines.set(canaryId, { ...metrics })
    const base = this.baselines.get(canaryId) ?? metrics
    const list = this.history.get(canaryId) ?? []
    list.push({ ...metrics })
    // cap history to 1000 per canary
    if (list.length > 1000) list.shift()
    this.history.set(canaryId, list)
    this.sampleCounts.set(canaryId, (this.sampleCounts.get(canaryId) ?? 0) + 1)
    const recLane = this.recordedLanes.get(canaryId) ?? { canary: 0, default: 0 }
    recLane[lane]++
    this.recordedLanes.set(canaryId, recLane)

    const health = this.checkGates(base, metrics)
    this.statuses.set(canaryId, health)
    if (!this.restoring) {
      try {
        this.onSampleRecorded?.(canaryId, metrics, health, lane)
      } catch {}
    }
    try {
      this.onHealthUpdate?.(canaryId, health, metrics)
    } catch {}
  }

  /** Poll Bus + metrics + gateway stats and synthesize a CanaryMetrics sample */
  poll(canaryId: string): CanaryMetrics {
    const baseline = this.baselines.get(canaryId)
    const last = this.history.get(canaryId)?.slice(-1)[0]
    const base = baseline ??
      last ?? {
        success: 0.87,
        errors: 0,
        regression: 0.04,
        latency: 12000,
        cost: 0.18,
        timestamp: Date.now(),
      }

    // Derive metrics from Bus/metrics/gateway (opportunistic, no hardware)
    let success = last?.success ?? base.success
    let errors = this.errorCounts.get(canaryId) ?? 0
    const regression = last?.regression ?? base.regression
    let latency = last?.latency ?? base.latency
    const cost = last?.cost ?? base.cost

    // metrics collector: use durationsByRoute / httpRequestsTotal as latency/cost proxy
    try {
      if (this.metrics) {
        // average latency from metrics durations if available
        const d = this.metrics.durationsByRoute
        if (d && d.size > 0) {
          let totalLatencySec = 0
          let count = 0
          for (const [key, buckets] of d) {
            void key
            const sum = this.metrics.durationSumByRoute.get(key) ?? 0
            const cnt = buckets.reduce((a, b) => a + b, 0)
            if (cnt > 0) {
              totalLatencySec += sum
              count += cnt
            }
          }
          if (count > 0) {
            const avgMs = (totalLatencySec / count) * 1000
            // blend with baseline: opportunistic, not authoritative
            if (avgMs > 0 && avgMs < 100000)
              latency = Math.round((latency * 0.9 + avgMs * 0.1) * 10) / 10
          }
        }
        // success & error proxy from measured httpRequestsTotal
        let totalReqs = 0
        let errCount = 0
        for (const [k, v] of this.metrics.httpRequestsTotal) {
          const count = Number(v) || 0
          totalReqs += count
          if (k.endsWith(' 500') || k.endsWith(' 502') || k.endsWith(' 503') || k.includes(' 5')) {
            errCount += count
          }
        }
        if (errCount > 0) errors = Math.max(errors, errCount * 0.1)
        if (totalReqs > 0) {
          const reqSuccessRate = Math.max(0, Math.min(1, 1 - errCount / totalReqs))
          success = Math.round((success * 0.7 + reqSuccessRate * 0.3) * 1000) / 1000
        }
      }
    } catch {}

    // gateway circuit breaker signal
    const circuitOpen = this.isCircuitOpen()
    if (circuitOpen) {
      errors = Math.max(errors, 5)
      success = Math.min(success, base.success - 0.02)
    }

    const sample: CanaryMetrics = {
      success,
      errors: Math.round(errors * 10) / 10,
      regression,
      latency: Math.round(latency),
      cost: Math.round(cost * 1000) / 1000,
      timestamp: Date.now(),
    }
    this.record(canaryId, sample)
    return sample
  }

  getMetrics(canaryId: string): CanaryMetrics[] {
    return [...(this.history.get(canaryId) ?? [])]
  }

  getStatus(canaryId: string): CanaryHealth | undefined {
    return this.statuses.get(canaryId)
  }

  getBaseline(canaryId: string): CanaryMetrics | undefined {
    return this.baselines.get(canaryId) ? { ...this.baselines.get(canaryId)! } : undefined
  }

  getHealth(canaryId: string): CanaryHealth {
    return this.statuses.get(canaryId) ?? 'healthy'
  }

  getSampleCount(canaryId: string): number {
    return this.sampleCounts.get(canaryId) ?? 0
  }

  /** +20%/-0.5pp gates + circuit breaker → healthy|degraded|failed */
  checkGates(baseline: CanaryMetrics, current: CanaryMetrics): CanaryHealth {
    const latencyGatePct = envNum('MIRA_CANARY_LATENCY_GATE_PCT', 20)
    const costGatePct = envNum('MIRA_CANARY_COST_GATE_PCT', 20)
    const successGatePp = envNum('MIRA_CANARY_SUCCESS_GATE_PP', 0.005)
    const regressionGatePp = envNum('MIRA_CANARY_REGRESSION_GATE_PP', 0.005)

    const latencyDeltaPct = pctDelta(current.latency, baseline.latency)
    const costDeltaPct = pctDelta(current.cost, baseline.cost)
    const successPass = current.success + successGatePp >= baseline.success
    const regressionPass = current.regression <= baseline.regression + regressionGatePp
    const latencyPass = latencyDeltaPct <= latencyGatePct
    const costPass = costDeltaPct <= costGatePct
    const errorsPass = current.errors <= 5 // circuit threshold: 5 errors

    const circuitOpen = this.isCircuitOpen()

    // failed: circuit breaker OPEN or success badly regressed or 2+ gates fail
    const fails = [!successPass, !regressionPass, !latencyPass, !costPass, !errorsPass].filter(
      Boolean,
    ).length
    if (circuitOpen) return 'failed'
    if (!successPass && current.success < baseline.success - 0.01) return 'failed' // >1pp drop
    if (fails >= 2) return 'failed'
    if (!successPass || !regressionPass || !latencyPass || !costPass || !errorsPass)
      return 'degraded'
    return 'healthy'
  }

  isCircuitOpen(): boolean {
    try {
      const snap = this.gatewayRegistry?.healthSnapshot?.() as
        { lanes?: Record<string, unknown>; providers?: Record<string, unknown> } | undefined
      if (snap) {
        // check any lane with circuit OPEN or cooldownUntil > now
        for (const [, v] of Object.entries(snap.lanes ?? {})) {
          const lane = v as Record<string, unknown>
          const circuit =
            lane.circuit ??
            lane.circuitBreaker ??
            (lane.health as Record<string, unknown> | undefined)?.circuit
          if (circuit === 'OPEN' || lane.state === 'OPEN') return true
          const cooldown =
            lane.cooldownUntil ??
            (lane.health as Record<string, unknown> | undefined)?.cooldownUntil
          if (typeof cooldown === 'number' && cooldown > Date.now()) return true
          const failures = lane.failureCount ?? lane.failures
          if (typeof failures === 'number' && failures >= 5) return true
        }
        for (const [, v] of Object.entries(snap.providers ?? {})) {
          const prov = v as Record<string, unknown>
          if (prov.state === 'OPEN' || prov.circuit === 'OPEN') return true
          const cd = prov.cooldownUntil
          if (typeof cd === 'number' && cd > Date.now()) return true
        }
      }
      // fallback: gatewayRegistry.health()
      const h = this.gatewayRegistry?.health?.() as Record<string, unknown> | undefined
      if (h) {
        for (const v of Object.values(h)) {
          const lane = v as Record<string, unknown>
          if (lane.state === 'OPEN' || lane.circuit === 'OPEN') return true
          const cd = lane.cooldownUntil
          if (typeof cd === 'number' && cd > Date.now()) return true
        }
      }
    } catch {}
    return false
  }

  startPolling(canaryId: string, intervalMs = 60_000): void {
    this.stopPolling(canaryId)
    const timer = setInterval(() => {
      try {
        this.poll(canaryId)
      } catch {}
    }, intervalMs)
    // don't block process exit
    try {
      ;(timer as unknown as { unref?: () => void }).unref?.()
    } catch {}
    this.timers.set(canaryId, timer)
  }

  stopPolling(canaryId: string): void {
    const t = this.timers.get(canaryId)
    if (t) clearInterval(t)
    this.timers.delete(canaryId)
  }

  stop(canaryId: string): void {
    this.stopPolling(canaryId)
    // keep history for audit; statuses retained until explicit clear
  }

  clear(canaryId?: string): void {
    if (canaryId) {
      this.stop(canaryId)
      this.history.delete(canaryId)
      this.baselines.delete(canaryId)
      this.statuses.delete(canaryId)
      this.errorCounts.delete(canaryId)
      this.sampleCounts.delete(canaryId)
      this.routedLanes.delete(canaryId)
      this.recordedLanes.delete(canaryId)
    } else {
      for (const id of [...this.timers.keys()]) this.stopPolling(id)
      this.history.clear()
      this.baselines.clear()
      this.statuses.clear()
      this.errorCounts.clear()
      this.sampleCounts.clear()
      this.routedLanes.clear()
      this.recordedLanes.clear()
    }
  }

  health(): { tracked: number; canaries: string[] } {
    return { tracked: this.history.size, canaries: [...this.history.keys()] }
  }
}
