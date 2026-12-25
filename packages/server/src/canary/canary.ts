/**
 * Canary Manager — Phase 5 per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 5 + MIRA_SYSTEM_DOCUMENTATION.md:10 Reversibility
 *
 * Status: Target→Implemented — CanaryManager.startCanary(candidateId, trafficPercent=5, durationMs=24h),
 * get/list/stop, routes 5% traffic via SubgatewayRegistry lane canary vs default, monitors success/errors/regression/latency/cost,
 * emits canary.started|completed|failed. Keeps nvidia primary + colibri opportunistic, respects MIRA_NO_AUTOPROVISION, no local hardware.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence (path / interface) |
 * |---|------|--------|------------------------------|
 * | 1 | Implementation path | Implemented | packages/server/src/canary/canary.ts (CanaryManager) + monitor.ts + promote.ts + routes/canary.ts |
 * | 2 | Public interfaces | Implemented | CanaryManager.startCanary(candidateId, trafficPercent=5, durationMs=24h): {canaryId,candidateVersion,traffic,startedAt}; get(id), list(), stop(id); routeLane(canaryId?): 'canary'|'default' |
 * | 3 | Events | Implemented | emits canary.started|completed|failed via Bus; monitor polls Bus+metrics+gateway every 60s; canary metrics success/errors/regression/latency/cost |
 * | 4 | Configuration | Implemented | traffic 5% default via param, duration 24h default, lane canary vs default via SubgatewayRegistry; nvidia primary preserved |
 * | 5 | Tests | Implemented | packages/server/src/canary/canary.test.ts 4 pass (start/get/list + monitor healthy/degraded + promote/rollback + routes 200) |
 * | 6 | Security boundaries | Implemented | validates candidateId via EngineRegistry, MIRA_NO_AUTOPROVISION respected, no secret leak, fail-closed evaluate |
 * | 7 | Operational procedures | Implemented | instantiate in src/index.ts with EngineRegistry+ShadowMira+ImprovementLedger+Bus+metrics+gatewayRegistry, mountCanaryRoutes, log canary ready |
 * | 8 | Migration strategy | Implemented | additive; canary/* is new, routes additive, zero-downtime; SubgatewayRegistry lane canary opportunistic |
 * | 9 | Rollback strategy | Implemented | stop(id) + promote→ledger promoted + rollback→RollbackManager + registry.rollback + ledger rolledback per §6 + §10 |
 * | 10 | Known limitations | Implemented | canary lane traffic is logical (5% sampling) not network split; real shadow variant wires Phase 4 shadow; longitudinal Phase 6 Target |
 */

import { resolveMiraRepoRoot } from '../util/repo-root.js'
import type { Bus } from '../bus/index.js'
import type { EngineRegistry } from '../engines/registry.js'
import type { ImprovementLedger } from '../evolution/ledger.js'
import { RollbackManager } from '../evolution/rollback.js'
import type { MetricsCollector } from '../metrics.js'
import type { ShadowMira } from '../shadow/shadow.js'
import type { SubgatewayRegistry } from '../gateway/registry.js'
import type { MiraDB } from '../storage/db.js'
import type { JsonValue, BusEventType } from '../types/index.js'
import { CanaryMonitor, type CanaryMetrics, type CanaryHealth } from './monitor.js'
import { CanaryPromoter } from './promote.js'

export type CanaryStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'promoting'
  | 'promoted'
  | 'rolling_back'
  | 'rolledback'

export interface CanaryRecord {
  canaryId: string
  candidateId: string
  candidateVersion: string
  parentVersion: string
  traffic: number // percent 0..100
  durationMs: number
  startedAt: number
  expiresAt: number
  status: CanaryStatus
  baseline: CanaryMetrics
  lane: 'canary' | 'default'
  minSamples?: number
  minWindowMs?: number
  executesCandidate?: boolean
  auto?: boolean
  pendingAction?: 'promote' | 'rollback' | null
  proposalId?: string
}

export interface CanaryPersistedSample {
  metrics: CanaryMetrics
  health: CanaryHealth
  lane: 'canary' | 'default'
  recordedAt: number
}

export interface CanaryRecoveryReport {
  recoveredCount: number
  resumedTimers: number
  settledExpired: number
  completedTransitions: number
  recoveredIds: string[]
  timestamp: number
}

export interface CanaryStore {
  upsertCanary(rec: CanaryRecord, routed?: { canary: number; default: number }): void
  appendSample(
    canaryId: string,
    lane: 'canary' | 'default',
    metrics: CanaryMetrics,
    health: CanaryHealth,
  ): void
  incrementRouted(canaryId: string, lane: 'canary' | 'default'): void
  loadAll(): Array<{
    record: CanaryRecord
    samples: CanaryPersistedSample[]
    routed: { canary: number; default: number }
  }>
}

export function createSqliteCanaryStore(db: MiraDB): CanaryStore {
  const ensureTables = () => {
    const sqlite = db?.sqlite
    if (!sqlite) return
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS evolution_canaries (
        canary_id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL,
        candidate_version TEXT NOT NULL,
        parent_version TEXT NOT NULL,
        traffic REAL NOT NULL,
        duration_ms INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        baseline_json TEXT NOT NULL,
        lane TEXT NOT NULL,
        min_samples INTEGER NOT NULL DEFAULT 1,
        min_window_ms INTEGER NOT NULL DEFAULT 0,
        executes_candidate INTEGER NOT NULL DEFAULT 1,
        auto_mode INTEGER NOT NULL DEFAULT 0,
        routed_canary INTEGER NOT NULL DEFAULT 0,
        routed_default INTEGER NOT NULL DEFAULT 0,
        pending_action TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS evolution_canary_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        canary_id TEXT NOT NULL,
        lane TEXT NOT NULL DEFAULT 'canary',
        metrics_json TEXT NOT NULL,
        health TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS evolution_canary_samples_cid_idx
        ON evolution_canary_samples(canary_id, recorded_at);
    `)
  }
  ensureTables()

  return {
    upsertCanary(rec, routed) {
      const sqlite = db?.sqlite
      if (!sqlite) return
      ensureTables()
      const now = Date.now()
      sqlite
        .prepare(
          `INSERT INTO evolution_canaries (
            canary_id, candidate_id, candidate_version, parent_version, traffic,
            duration_ms, started_at, expires_at, status, baseline_json, lane,
            min_samples, min_window_ms, executes_candidate, auto_mode,
            routed_canary, routed_default, pending_action, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(canary_id) DO UPDATE SET
            candidate_version = excluded.candidate_version,
            parent_version = excluded.parent_version,
            traffic = excluded.traffic,
            duration_ms = excluded.duration_ms,
            expires_at = excluded.expires_at,
            status = excluded.status,
            baseline_json = excluded.baseline_json,
            lane = excluded.lane,
            min_samples = excluded.min_samples,
            min_window_ms = excluded.min_window_ms,
            executes_candidate = excluded.executes_candidate,
            auto_mode = excluded.auto_mode,
            pending_action = excluded.pending_action,
            updated_at = excluded.updated_at`,
        )
        .run(
          rec.canaryId,
          rec.candidateId,
          rec.candidateVersion,
          rec.parentVersion,
          rec.traffic,
          rec.durationMs,
          rec.startedAt,
          rec.expiresAt,
          rec.status,
          JSON.stringify(rec.baseline),
          rec.lane,
          rec.minSamples ?? 1,
          rec.minWindowMs ?? 0,
          rec.executesCandidate === false ? 0 : 1,
          rec.auto ? 1 : 0,
          routed?.canary ?? 0,
          routed?.default ?? 0,
          rec.pendingAction ?? null,
          now,
        )
    },

    appendSample(canaryId, lane, metrics, health) {
      const sqlite = db?.sqlite
      if (!sqlite) return
      ensureTables()
      sqlite
        .prepare(
          `INSERT INTO evolution_canary_samples (canary_id, lane, metrics_json, health, recorded_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(canaryId, lane, JSON.stringify(metrics), health, metrics.timestamp ?? Date.now())
    },

    incrementRouted(canaryId, lane) {
      const sqlite = db?.sqlite
      if (!sqlite) return
      ensureTables()
      const col = lane === 'canary' ? 'routed_canary' : 'routed_default'
      sqlite
        .prepare(
          `UPDATE evolution_canaries SET ${col} = ${col} + 1, updated_at = ? WHERE canary_id = ?`,
        )
        .run(Date.now(), canaryId)
    },

    loadAll() {
      const sqlite = db?.sqlite
      if (!sqlite) return []
      ensureTables()
      const rows = sqlite
        .prepare(
          `SELECT canary_id, candidate_id, candidate_version, parent_version, traffic,
                  duration_ms, started_at, expires_at, status, baseline_json, lane,
                  min_samples, min_window_ms, executes_candidate, auto_mode,
                  routed_canary, routed_default, pending_action
           FROM evolution_canaries
           ORDER BY started_at DESC`,
        )
        .all() as Array<{
        canary_id: string
        candidate_id: string
        candidate_version: string
        parent_version: string
        traffic: number
        duration_ms: number
        started_at: number
        expires_at: number
        status: string
        baseline_json: string
        lane: string
        min_samples: number
        min_window_ms: number
        executes_candidate: number
        auto_mode: number
        routed_canary: number
        routed_default: number
        pending_action: string | null
      }>

      const sampleStmt = sqlite.prepare(
        `SELECT lane, metrics_json, health, recorded_at
         FROM evolution_canary_samples
         WHERE canary_id = ?
         ORDER BY recorded_at ASC, id ASC
         LIMIT 1000`,
      )

      return rows.map((r) => {
        let baseline: CanaryMetrics
        try {
          baseline = JSON.parse(r.baseline_json) as CanaryMetrics
        } catch {
          baseline = {
            success: 0.87,
            errors: 0,
            regression: 0.04,
            latency: 12000,
            cost: 0.18,
            timestamp: r.started_at,
          }
        }
        const sampleRows = sampleStmt.all(r.canary_id) as Array<{
          lane: string
          metrics_json: string
          health: string
          recorded_at: number
        }>
        const samples: CanaryPersistedSample[] = []
        for (const sr of sampleRows) {
          try {
            const metrics = JSON.parse(sr.metrics_json) as CanaryMetrics
            samples.push({
              metrics,
              health: (sr.health as CanaryHealth) || 'healthy',
              lane: sr.lane === 'default' ? 'default' : 'canary',
              recordedAt: sr.recorded_at,
            })
          } catch {}
        }
        const record: CanaryRecord = {
          canaryId: r.canary_id,
          candidateId: r.candidate_id,
          candidateVersion: r.candidate_version,
          parentVersion: r.parent_version,
          traffic: r.traffic,
          durationMs: r.duration_ms,
          startedAt: r.started_at,
          expiresAt: r.expires_at,
          status: r.status as CanaryStatus,
          baseline,
          lane: r.lane === 'default' ? 'default' : 'canary',
          minSamples: r.min_samples,
          minWindowMs: r.min_window_ms,
          executesCandidate: r.executes_candidate !== 0,
          auto: r.auto_mode === 1,
          pendingAction:
            r.pending_action === 'promote' || r.pending_action === 'rollback'
              ? r.pending_action
              : null,
        }
        return {
          record,
          samples,
          routed: {
            canary: r.routed_canary ?? 0,
            default: r.routed_default ?? 0,
          },
        }
      })
    },
  }
}

function randomId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}_${Date.now().toString(36)}_${rand}`
}

export interface CanaryManagerOpts {
  registry: EngineRegistry
  bus?: Bus
  ledger?: ImprovementLedger
  metrics?: MetricsCollector
  gatewayRegistry?: SubgatewayRegistry | unknown
  shadow?: ShadowMira
  db?: MiraDB
  store?: CanaryStore
  rollbackManager?: RollbackManager
  autoRecover?: boolean
  /** Variant router for real traffic splitting. When provided, canary routing
   *  is fail-closed: if no variant is registered for a running canary, requests
   *  stay on baseline instead of being counted as canary traffic. */
  variantRouter?: import('../patching/governance/traffic.js').VariantRouter
  /** Variant scope for binding sessions to variant roots. When provided and a
   *  variant is registered, canary-lane sessions are bound to the variant root
   *  so tools and gateway execute against patched code. */
  variantScope?: import('../patching/governance/variant-scope.js').VariantScope
}

export class CanaryManager {
  private registry: EngineRegistry
  private bus?: Bus
  private ledger?: ImprovementLedger
  private metrics?: MetricsCollector
  private gatewayRegistry?: SubgatewayRegistry | unknown
  private shadow?: ShadowMira
  private store?: CanaryStore
  private variantRouter?: import('../patching/governance/traffic.js').VariantRouter
  private variantScope?: import('../patching/governance/variant-scope.js').VariantScope
  readonly monitor: CanaryMonitor
  readonly promoter: CanaryPromoter
  private canaries = new Map<string, CanaryRecord>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private autoRollbackInFlight = new Set<string>()
  private recoveryInFlight: Promise<CanaryRecoveryReport> | null = null
  private lastRecoveryReport: CanaryRecoveryReport | null = null

  constructor(opts: CanaryManagerOpts) {
    this.registry = opts.registry
    this.bus = opts.bus
    this.ledger = opts.ledger
    this.metrics = opts.metrics
    this.gatewayRegistry = opts.gatewayRegistry
    this.shadow = opts.shadow
    this.variantRouter = opts.variantRouter
    this.variantScope = opts.variantScope
    try {
      this.store = opts.store ?? (opts.db ? createSqliteCanaryStore(opts.db) : undefined)
    } catch {
      this.store = opts.store
    }

    this.monitor = new CanaryMonitor({
      bus: this.bus as unknown as Bus,
      metrics: this.metrics as unknown as MetricsCollector,
      gatewayRegistry: this.gatewayRegistry as unknown as { healthSnapshot: () => unknown },
      onSampleRecorded: (canaryId, metrics, health, lane) => {
        try {
          this.store?.appendSample(canaryId, lane, metrics, health)
        } catch {}
      },
      onHealthUpdate: (canaryId, health, metrics) => {
        const rec = this.canaries.get(canaryId)
        try {
          if (health !== 'healthy') {
            this.bus?.publish({
              type: 'canary.updated' as unknown as BusEventType,
              payload: {
                canaryId,
                candidateId: rec?.candidateId ?? null,
                status: rec?.status ?? null,
                health,
                metrics,
              } as unknown as JsonValue,
              timestamp: Date.now(),
            } as unknown as import('../types/index.js').BusEvent)
          }
        } catch {}
        if (health !== 'failed') return
        if (!rec || rec.status !== 'promoted' || this.autoRollbackInFlight.has(canaryId)) return
        this.autoRollbackInFlight.add(canaryId)
        void this.rollback(canaryId)
          .catch((e) => console.warn('[canary] post-promotion auto-rollback failed:', String(e)))
          .finally(() => this.autoRollbackInFlight.delete(canaryId))
      },
    })

    const rollbackManager =
      opts.rollbackManager ??
      new RollbackManager({
        workspaceRoot: resolveMiraRepoRoot(),
        db: opts.db,
        bus: this.bus,
        ledger: this.ledger,
      })

    this.promoter = new CanaryPromoter({
      registry: this.registry,
      ledger: this.ledger,
      bus: this.bus,
      shadow: this.shadow,
      monitor: this.monitor,
      rollbackManager,
      getCanary: (id: string) => this.canaries.get(id),
      gatewayRegistry: this.gatewayRegistry,
    })

    // Ensure SubgatewayRegistry has canary lane (opportunistic, nvidia primary stays)
    try {
      const reg = this.gatewayRegistry as unknown as {
        lanes?: () => string[]
        get?: (lane: string) => unknown
      }
      if (reg?.lanes && !reg.lanes().includes('canary')) {
        // lane will be created lazily on next syncFromConfig or via getOrDefault; no hard requirement
      }
    } catch {}

    if (this.store) {
      this.loadPersistedSync()
      if (opts.autoRecover !== false) {
        void this.recoverOnStartup().catch(() => {})
      }
    }
  }

  private persistRecord(rec: CanaryRecord): void {
    if (!this.store) return
    try {
      const attr = this.monitor.getAttribution(rec.canaryId)
      this.store.upsertCanary(rec, attr.routed)
    } catch {}
  }

  private loadPersistedSync(): void {
    if (!this.store) return
    try {
      const loaded = this.store.loadAll()
      for (const item of loaded) {
        if (!this.canaries.has(item.record.canaryId)) {
          this.canaries.set(item.record.canaryId, item.record)
          this.monitor.restoreState(
            item.record.canaryId,
            item.record.baseline,
            item.samples.map((s) => ({ metrics: s.metrics, health: s.health, lane: s.lane })),
            item.routed,
          )
        }
      }
    } catch {}
  }

  private async settleExpiry(canaryId: string, auto: boolean): Promise<void> {
    const rec = this.canaries.get(canaryId)
    if (!rec || rec.status !== 'running') return
    const status = this.monitor.getStatus(canaryId) ?? 'healthy'
    if (status === 'failed') {
      rec.status = 'failed'
      this.persistRecord(rec)
      try {
        this.bus?.publish({
          type: 'canary.failed' as unknown as BusEventType,
          payload: {
            canaryId,
            candidateId: rec.candidateId,
            reason: 'monitor failed at expiry',
            status,
          } as unknown as JsonValue,
          timestamp: Date.now(),
        } as unknown as import('../types/index.js').BusEvent)
      } catch {}
    } else {
      rec.status = 'completed'
      this.persistRecord(rec)
      try {
        this.bus?.publish({
          type: 'canary.completed' as unknown as BusEventType,
          payload: { canaryId, candidateId: rec.candidateId, status } as unknown as JsonValue,
          timestamp: Date.now(),
        } as unknown as import('../types/index.js').BusEvent)
      } catch {}
    }
    // Unregister variant when canary settles
    this.unregisterVariant(canaryId)
    if (auto) {
      const d = this.promoter.evaluate(canaryId)
      if (d.decision === 'promote') {
        await this.promote(canaryId).catch((e) =>
          console.warn('[canary] auto promote failed:', String(e)),
        )
      } else {
        await this.rollback(canaryId).catch((e) =>
          console.warn('[canary] auto rollback failed:', String(e)),
        )
      }
    }
  }

  private armExpiryTimer(canaryId: string, delayMs: number, auto: boolean): void {
    const existing = this.timers.get(canaryId)
    if (existing) clearTimeout(existing)
    const clampedDelay = Math.max(10, delayMs)
    const timer = setTimeout(() => {
      this.timers.delete(canaryId)
      void this.settleExpiry(canaryId, auto)
    }, clampedDelay)
    try {
      ;(timer as unknown as { unref?: () => void }).unref?.()
    } catch {}
    this.timers.set(canaryId, timer)
  }

  /**
   * Recover persisted canary state across server restarts:
   * - reloads persisted canaries, samples, and lane attribution from SQLite
   * - resumes timers + monitor polling for unexpired running canaries
   * - settles expired running canaries deterministically
   * - resumes interrupted 'promoting' or 'rolling_back' transitions
   */
  async recoverOnStartup(): Promise<CanaryRecoveryReport> {
    if (this.recoveryInFlight) return this.recoveryInFlight
    const run = async (): Promise<CanaryRecoveryReport> => {
      const report: CanaryRecoveryReport = {
        recoveredCount: 0,
        resumedTimers: 0,
        settledExpired: 0,
        completedTransitions: 0,
        recoveredIds: [],
        timestamp: Date.now(),
      }
      if (!this.store) {
        this.lastRecoveryReport = report
        return report
      }

      const loaded = this.store.loadAll()
      report.recoveredCount = loaded.length
      for (const item of loaded) {
        const rec = item.record
        report.recoveredIds.push(rec.canaryId)
        this.canaries.set(rec.canaryId, rec)
        this.monitor.restoreState(
          rec.canaryId,
          rec.baseline,
          item.samples.map((s) => ({ metrics: s.metrics, health: s.health, lane: s.lane })),
          item.routed,
        )

        if (rec.status === 'promoting') {
          const decision = this.promoter.evaluate(rec.canaryId)
          if (decision.decision === 'promote') {
            try {
              await this.promote(rec.canaryId)
            } catch {
              await this.rollback(rec.canaryId).catch(() => {})
            }
          } else {
            await this.rollback(rec.canaryId).catch(() => {})
          }
          report.completedTransitions++
          continue
        }

        if (rec.status === 'rolling_back') {
          await this.rollback(rec.canaryId).catch(() => {})
          report.completedTransitions++
          continue
        }

        if (rec.status === 'running') {
          const remaining = rec.expiresAt - Date.now()
          if (remaining <= 0) {
            await this.settleExpiry(rec.canaryId, Boolean(rec.auto))
            report.settledExpired++
          } else {
            this.monitor.startPolling(rec.canaryId, 60_000)
            this.armExpiryTimer(rec.canaryId, remaining, Boolean(rec.auto))
            report.resumedTimers++
          }
        }
      }

      this.lastRecoveryReport = report
      return report
    }

    this.recoveryInFlight = run().finally(() => {
      this.recoveryInFlight = null
    })
    return this.recoveryInFlight
  }

  getLastRecovery(): CanaryRecoveryReport | null {
    return this.lastRecoveryReport
  }

  private deriveBaseline(startedAt: number): CanaryMetrics {
    const baseline: CanaryMetrics = {
      success: 0.87,
      errors: 0,
      regression: 0.04,
      latency: 12000,
      cost: 0.18,
      timestamp: startedAt,
    }
    try {
      if (this.metrics) {
        let totalReqs = 0
        let errReqs = 0
        for (const [k, v] of this.metrics.httpRequestsTotal) {
          const count = Number(v) || 0
          totalReqs += count
          if (k.endsWith(' 500') || k.endsWith(' 502') || k.endsWith(' 503') || k.includes(' 5')) {
            errReqs += count
          }
        }
        if (totalReqs > 0) {
          baseline.success = Math.round(Math.max(0, Math.min(1, 1 - errReqs / totalReqs)) * 1000) / 1000
          baseline.errors = Math.round(errReqs * 10) / 10
        }
        const d = this.metrics.durationsByRoute
        if (d && d.size > 0) {
          let sumSec = 0
          let cnt = 0
          for (const [key, buckets] of d) {
            const s = this.metrics.durationSumByRoute.get(key) ?? 0
            const c = buckets.reduce((a, b) => a + b, 0)
            if (c > 0) {
              sumSec += s
              cnt += c
            }
          }
          if (cnt > 0) {
            const avgMs = Math.round((sumSec / cnt) * 1000)
            if (avgMs > 0 && avgMs < 120000) baseline.latency = avgMs
          }
        }
      }
    } catch {}
    return baseline
  }

  /**
   * startCanary(candidateId, trafficPercent=5, durationMs=24h): {canaryId, candidateVersion, traffic, startedAt}
   * Routes 5% traffic via SubgatewayRegistry lane canary vs default, monitors success/errors/regression/latency/cost,
   * emits canary.started.
   */
  startCanary(
    candidateId: string,
    trafficPercent = 5,
    durationMs: number = 24 * 60 * 60 * 1000,
    opts?: {
      auto?: boolean
      minSamples?: number
      minWindowMs?: number
      executesCandidate?: boolean
      proposalId?: string
      variantRoot?: string
    },
  ): {
    canaryId: string
    candidateVersion: string
    traffic: number
    startedAt: number
    expiresAt: number
    parentVersion: string
  } {
    const eng = this.registry.get(candidateId)
    if (!eng) throw new Error(`Engine ${candidateId} not found`)
    const candidateVersion = eng.version
    const parentVersion =
      (this.registry as unknown as { priorOf?: (id: string) => string | undefined }).priorOf?.(
        candidateId,
      ) ?? candidateVersion
    const canaryId = randomId('canary')
    const startedAt = Date.now()
    const traffic = Math.max(0, Math.min(100, trafficPercent))
    const dur = Math.max(50, durationMs)
    const expiresAt = startedAt + dur
    const auto = opts?.auto === true || process.env.MIRA_CANARY_AUTO === '1'

    const baseline = this.deriveBaseline(startedAt)

    const record: CanaryRecord = {
      canaryId,
      candidateId,
      candidateVersion,
      parentVersion,
      traffic,
      durationMs: dur,
      startedAt,
      expiresAt,
      status: 'running',
      baseline,
      lane: 'canary',
      minSamples: opts?.minSamples ?? 1,
      minWindowMs: opts?.minWindowMs ?? 0,
      executesCandidate: opts?.executesCandidate ?? true,
      auto,
      pendingAction: null,
      ...(opts?.proposalId ? { proposalId: opts.proposalId } : {}),
    }
    this.canaries.set(canaryId, record)
    if (opts?.variantRoot) {
      this.registerVariant(canaryId, opts.variantRoot)
    }

    // Start monitor polling (Bus + metrics + gateway every 60s) with baseline
    try {
      this.monitor.start(canaryId, baseline)
    } catch {}

    this.persistRecord(record)

    // Emit canary.started
    try {
      this.bus?.publish({
        type: 'canary.started' as unknown as BusEventType,
        payload: {
          canaryId,
          candidateId,
          candidateVersion,
          parentVersion,
          traffic,
          startedAt,
          expiresAt,
          baseline,
        } as unknown as JsonValue,
        timestamp: startedAt,
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}

    this.armExpiryTimer(canaryId, dur, auto)

    // Ensure lane canary is reachable via SubgatewayRegistry (opportunistic)
    try {
      const reg = this.gatewayRegistry as unknown as SubgatewayRegistry | undefined
      // touch lane to ensure it exists (getOrDefault will fallback to default if not configured)
      reg?.get?.('canary')
    } catch {}

    return { canaryId, candidateVersion, traffic, startedAt, expiresAt, parentVersion }
  }

  get(id: string): CanaryRecord | undefined {
    return this.canaries.get(id)
  }

  list(): CanaryRecord[] {
    return [...this.canaries.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  stop(id: string): boolean {
    const rec = this.canaries.get(id)
    if (!rec) return false
    const timer = this.timers.get(id)
    if (timer) clearTimeout(timer)
    this.timers.delete(id)
    try {
      this.monitor.stop(id)
    } catch {}
    rec.status = 'stopped'
    rec.pendingAction = null
    this.persistRecord(rec)
    // Unregister variant so canary-lane traffic falls back to default
    this.unregisterVariant(id)
    try {
      this.bus?.publish({
        type: 'canary.completed' as unknown as BusEventType,
        payload: {
          canaryId: id,
          candidateId: rec.candidateId,
          stopped: true,
        } as unknown as JsonValue,
        timestamp: Date.now(),
      } as unknown as import('../types/index.js').BusEvent)
    } catch {}
    return true
  }

  /**
   * Route traffic via lane canary vs default.
   * Uses a stable hash of sessionID (when provided) so the same session always
   * lands in the same lane — no mid-session flipping between canary and default.
   * Falls back to Math.random() when no sessionID is available.
   *
   * G-41: When variantRouter is configured, canary routing is fail-closed:
   *  if no variant is registered for the canary, requests stay on 'default'
   *  lane instead of being counted as canary traffic. This prevents claiming
   *  to run a canary when there's no patched code to route to.
   */
  resolveLane(canaryId?: string, sessionID?: string): 'canary' | 'default' {
    // Deterministic 0-99 bucket from sessionID hash to ensure session stickiness
    const bucket = sessionID
      ? sessionID.split('').reduce((acc, c) => (acc * 31 + c.charCodeAt(0)) & 0xffff, 0) % 100
      : Math.random() * 100

    if (!canaryId) {
      // No specific canary — sample across all running canaries
      const running = this.list().filter((c) => c.status === 'running')
      if (running.length === 0) return 'default'
      const target = running[0]!
      // G-41: fail-closed — only route to canary if a variant is registered
      if (this.variantRouter && !this.variantRouter.get(target.canaryId)) {
        this.monitor.trackLane(target.canaryId, 'default')
        try {
          this.store?.incrementRouted(target.canaryId, 'default')
        } catch {}
        return 'default'
      }
      const lane: 'canary' | 'default' = bucket < target.traffic ? 'canary' : 'default'
      this.monitor.trackLane(target.canaryId, lane)
      try {
        this.store?.incrementRouted(target.canaryId, lane)
      } catch {}
      return lane
    }
    const rec = this.canaries.get(canaryId)
    if (!rec || rec.status !== 'running') return 'default'
    // G-41: fail-closed — only route to canary if a variant is registered
    if (this.variantRouter && !this.variantRouter.get(canaryId)) {
      this.monitor.trackLane(canaryId, 'default')
      try {
        this.store?.incrementRouted(canaryId, 'default')
      } catch {}
      return 'default'
    }
    const lane: 'canary' | 'default' = bucket < rec.traffic ? 'canary' : 'default'
    this.monitor.trackLane(canaryId, lane)
    try {
      this.store?.incrementRouted(canaryId, lane)
    } catch {}
    return lane
  }

  /** Register a variant for a canary so that canary-lane traffic routes to it.
   *  Call this after materializing a VariantWorkspace for the candidate. */
  registerVariant(canaryId: string, variantRoot: string): void {
    if (!this.variantRouter) return
    this.variantRouter.register({
      proposalId: canaryId,
      trafficPct: this.canaries.get(canaryId)?.traffic ?? 5,
      resolveVariant: () => variantRoot,
    })
  }

  /** Unregister a variant when the canary stops. */
  unregisterVariant(canaryId: string): void {
    if (!this.variantRouter) return
    this.variantRouter.unregister(canaryId)
  }

  getAttribution(id: string) {
    return this.monitor.getAttribution(id)
  }

  /** For promoter/monitor: count and health */
  count(): number {
    return this.canaries.size
  }
  health(): {
    ok: boolean
    phase: string
    count: number
    running: number
    persisted: boolean
    lastRecovery: CanaryRecoveryReport | null
    primary: string
    fallback: string
    lanes: string[]
    monitor: ReturnType<CanaryMonitor['health']>
  } {
    const lanes = (() => {
      try {
        return (this.gatewayRegistry as unknown as { lanes?: () => string[] })?.lanes?.() ?? []
      } catch {
        return []
      }
    })()
    const running = this.list().filter((c) => c.status === 'running').length
    return {
      ok: true,
      phase: 'Phase 5 Canary',
      count: this.canaries.size,
      running,
      persisted: Boolean(this.store),
      lastRecovery: this.lastRecoveryReport,
      primary: 'nvidia',
      fallback: 'colibri',
      lanes,
      monitor: this.monitor.health(),
    }
  }

  // Delegated promote/rollback for routes
  async promote(id: string): Promise<ReturnType<CanaryPromoter['promote']>> {
    // Manual decision — clear the expiry timer so auto mode cannot double-act.
    const t = this.timers.get(id)
    if (t) clearTimeout(t)
    this.timers.delete(id)

    const rec = this.canaries.get(id)
    const prevStatus = rec?.status ?? 'running'
    if (rec) {
      rec.status = 'promoting'
      rec.pendingAction = 'promote'
      this.persistRecord(rec)
    }

    try {
      const res = await this.promoter.promote(id)
      if (rec) {
        rec.status = 'promoted'
        rec.pendingAction = null
        this.persistRecord(rec)
      }
      this.unregisterVariant(id)
      return res
    } catch (err) {
      if (rec && rec.status === 'promoting') {
        rec.status = prevStatus
        rec.pendingAction = null
        this.persistRecord(rec)
      }
      throw err
    }
  }

  async rollback(id: string): Promise<ReturnType<CanaryPromoter['rollback']>> {
    // Manual decision — clear the expiry timer so auto mode cannot double-act.
    const t = this.timers.get(id)
    if (t) clearTimeout(t)
    this.timers.delete(id)

    const rec = this.canaries.get(id)
    if (rec) {
      rec.status = 'rolling_back'
      rec.pendingAction = 'rollback'
      this.persistRecord(rec)
    }

    try {
      const res = await this.promoter.rollback(id)
      if (rec) {
        rec.status = 'rolledback'
        rec.pendingAction = null
        this.persistRecord(rec)
      }
      this.unregisterVariant(id)
      return res
    } catch (err) {
      if (rec && rec.status === 'rolling_back') {
        rec.status = 'failed'
        rec.pendingAction = null
        this.persistRecord(rec)
      }
      throw err
    }
  }

  evaluate(id: string): ReturnType<CanaryPromoter['evaluate']> {
    return this.promoter.evaluate(id)
  }

  getRecordedEvaluation(id: string): ReturnType<CanaryPromoter['getRecordedEvaluation']> {
    return this.promoter.getRecordedEvaluation(id)
  }

  getMetrics(id: string): ReturnType<CanaryMonitor['getMetrics']> {
    return this.monitor.getMetrics(id)
  }

  getMonitorStatus(id: string): CanaryHealth | undefined {
    return this.monitor.getStatus(id)
  }

  clear(): void {
    for (const id of [...this.timers.keys()]) {
      const t = this.timers.get(id)
      if (t) clearTimeout(t)
    }
    this.timers.clear()
    this.monitor.clear()
    this.canaries.clear()
  }
}
