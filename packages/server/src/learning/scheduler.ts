/**
 * Mira Learning Scheduler — Periodic Orchestration
 *
 * Wires the four pillars together on a schedule:
 *   - Online search   → hourly (configurable) + on demand
 *   - Usage analysis  → after each session (event-driven) + nightly rollup
 *   - Improvement     → daily (consumes online + usage)
 *   - Knowledge sync  → continuous (each store() persists)
 *
 * Event-driven (no polling for session triggers):
 *   BusEvent "message.created" / "session.deleted" → usage analysis
 *   Manual `trigger("online" | "usage" | "improvement" | "all")` for TUI/API
 *
 * Cron-like intervals use setInterval + jitter to avoid thundering herd.
 * All jobs are serialized per-kind (no overlapping runs) and log to the bus.
 *
 * Usage:
 *   const scheduler = new LearningScheduler({ online, usage, improvement, knowledge, bus, db })
 *   scheduler.start()  // begin periodic jobs
 *   scheduler.stop()   // graceful shutdown (clears intervals)
 *   await scheduler.trigger("all") // manual run
 */

import type { MemoryEntry } from './knowledge.js'
import type { Insight, InsightCategory } from './online.js'
import { DEFAULT_TOPICS } from './online.js'
import { buildDynamicTopicsFromAnalysis } from './online.js'
import { writeFinding } from '../tools/findings.js'
import { draftSkillScaffold } from './improvement.js'
import type { Bus } from '../bus/index.js'
import type { OnlineLearner } from './online.js'
import type { UsageLearner } from './usage.js'
import type { ImprovementEngine } from './improvement.js'
import type { KnowledgeBase } from './knowledge.js'
import type { MiraDB } from '../storage/db.js'
import type { JsonValue } from '../types/index.js'
import type { PatchingEngine } from '../patching/index.js'
import { FailureReplayRegistry } from '../evolution/drift-replay.js'
import { findPruningCandidates, type AssetUsageRecord } from '../evolution/roi-analytics.js'

/** Phase 5 ops hygiene: consecutive zero-insight cycles before one HIGH finding. */
const ZERO_RESULT_STREAK_THRESHOLD = 3

// ── Types ────────────────────────────────────────────────────────────

export interface SchedulerConfig {
  /** online search interval (default 60min) */
  onlineIntervalMs?: number
  /** improvement cycle interval (default 24h) */
  improvementIntervalMs?: number
  /** patching cycle interval (default 12h, 0 = disabled) */
  patchingIntervalMs?: number
  /** whether to run online on start (default false — wait for interval) */
  runOnStart?: boolean
  /** jitter fraction 0..1 to randomize intervals (default 0.15) */
  jitter?: number
  /** enable bus-driven usage analysis after each session (default true) */
  busDrivenUsage?: boolean
}

export interface SchedulerDeps {
  online: OnlineLearner
  usage: UsageLearner
  improvement: ImprovementEngine
  knowledge: KnowledgeBase
  bus?: Bus
  db?: MiraDB
  /** optional 9-pain-point patching engine — wired when available, runs every patchingIntervalMs */
  patching?: PatchingEngine
  /** optional gateway for token-cost/latency signals (feeds patching latency detector
   *  + per-cycle telemetry: duration, requests, token/cost counts when available) */
  gateway?: {
    stats: () => {
      avgLatencyMs: number
      requests: number
      inputTokens?: number
      outputTokens?: number
      costUSD?: number
    }
  }
}

export type JobKind = 'online' | 'usage' | 'improvement' | 'patching' | 'all'

export interface AutopilotCycleRecord {
  id: string
  kind: JobKind
  status: 'completed' | 'failed' | 'skipped'
  startedAt: number
  completedAt: number
  durationMs: number
  count: number
  summary: string
  error?: string
}

// ── Scheduler ────────────────────────────────────────────────────────

export class LearningScheduler {
  private config: Required<SchedulerConfig>
  private timers: Array<Timer> = []
  private running = new Set<JobKind>()
  private started = false
  private paused = false
  private unsubs: Array<() => void> = []
  private cycleHistory: AutopilotCycleRecord[] = []

  // Last-run timestamps (for /health + TUI)
  public lastRun: Record<JobKind, number | null> = {
    online: null,
    usage: null,
    improvement: null,
    patching: null,
    all: null,
  }
  public lastResult: Record<string, JsonValue> = {}

  constructor(
    private deps: SchedulerDeps,
    config: SchedulerConfig = {},
  ) {
    this.config = {
      onlineIntervalMs: config.onlineIntervalMs ?? 60 * 60 * 1000, // 1h
      improvementIntervalMs: config.improvementIntervalMs ?? 24 * 60 * 60 * 1000, // 24h
      patchingIntervalMs: config.patchingIntervalMs ?? 12 * 60 * 60 * 1000, // 12h, 0 = disabled
      runOnStart: config.runOnStart ?? false,
      jitter: config.jitter ?? 0.15,
      busDrivenUsage: config.busDrivenUsage ?? true,
    } as Required<SchedulerConfig>
    this.loadCycleHistoryFromDb()
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  start(): void {
    if (this.started) return
    this.started = true
    this.paused = false
    console.log(
      '[learning:scheduler] starting — online every ' +
        `${Math.round(this.config.onlineIntervalMs / 60000)}m, improvement every ${Math.round(this.config.improvementIntervalMs / 3600000)}h`,
    )

    // Periodic online search
    this.schedule('online', this.config.onlineIntervalMs, () => this.runOnline())

    // Periodic improvement cycle (daily) — consumes online + usage
    this.schedule('improvement', this.config.improvementIntervalMs, () => this.runImprovement())

    // Periodic patching cycle (9 pain points) — only if engine wired
    if (this.deps.patching && this.config.patchingIntervalMs > 0) {
      this.schedule('patching', this.config.patchingIntervalMs, () => this.runPatching())
    }

    // Bus-driven usage analysis (after each session)
    if (this.config.busDrivenUsage && this.deps.bus) {
      const bus = this.deps.bus
      // Session finish signals: message.updated with done:true, or session.deleted
      const unsub1 = bus.subscribe('message.updated', async (event) => {
        if (this.paused) return
        const payload = event.payload as { done?: boolean } | undefined
        if (payload?.done) {
          await this.runUsage().catch((err) =>
            console.warn('[learning:scheduler] usage (bus) failed:', String(err)),
          )
        }
      })
      // Fallback: any part.created burst settling → also trigger lightweight usage check
      // (debounced — only if not already running)
      this.unsubs.push(unsub1)
    }

    if (this.config.runOnStart) {
      // Fire and forget — don't block start()
      this.runOnline().catch(() => {})
    }
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    for (const u of this.unsubs)
      try {
        u()
      } catch {}
    this.unsubs = []
    this.started = false
    this.paused = false
    console.log('[learning:scheduler] stopped')
  }

  pause(): Record<string, JsonValue> {
    this.paused = true
    this.deps.bus?.publish({
      type: 'learning.updated',
      payload: { kind: 'learning.scheduler.paused', paused: true },
      timestamp: Date.now(),
    })
    return this.status()
  }

  resume(): Record<string, JsonValue> {
    this.paused = false
    this.deps.bus?.publish({
      type: 'learning.updated',
      payload: { kind: 'learning.scheduler.resumed', paused: false },
      timestamp: Date.now(),
    })
    return this.status()
  }

  getCycleHistory(limit = 25): AutopilotCycleRecord[] {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit) || 25))
    return this.cycleHistory.slice(0, safeLimit).map((c) => ({ ...c }))
  }

  // ── Manual trigger (for TUI / API / tests) ─────────────────────────

  async trigger(kind: JobKind): Promise<JsonValue> {
    switch (kind) {
      case 'online':
        return this.runOnline()
      case 'usage':
        return this.runUsage()
      case 'improvement':
        return this.runImprovement()
      case 'patching':
        return this.runPatching()
      case 'all':
        return this.runAll()
    }
  }

  // ── Jobs ───────────────────────────────────────────────────────────

  private async runOnline(): Promise<JsonValue> {
    if (this.running.has('online')) {
      console.log('[learning:scheduler] online already running — skip')
      return null as JsonValue
    }
    this.running.add('online')
    const startedAt = Date.now()
    let insightCount = 0
    try {
      console.log('[learning:scheduler] → online search')
      // Dynamic topics: default rotation + failure-driven queries the learner needs now
      const topics = await this.buildDynamicTopics()
      const insights = await this.deps.online.learnOnce(topics)
      insightCount = insights.length
      // Store each insight into knowledge base
      for (const ins of insights) {
        await this.deps.knowledge.storeInsight(ins).catch(() => {})
      }
      this.lastRun.online = Date.now()
      this.lastResult['online'] = toJsonValue({ count: insights.length, at: this.lastRun.online })
      this.publish('online', toJsonValue({ count: insights.length }))
      // Phase 5 ops hygiene: 3 consecutive empty cycles → one HIGH finding
      await this.trackZeroResultStreak(insights.length)

      // Phase-4 follow-through: fresh insights should feed Mira's self-improvement
      // (gap/patch synthesis) — but throttled so hourly online doesn't spam the LLM.
      if (insights.length > 0 && this.shouldRunImprovementAfterOnline()) {
        try {
          await this.runImprovement()
          await this.stageSkillDraftsFromKnowledge()
          await this.writeKnowledgeChangelog()
        } catch (e) {
          console.warn('[learning:scheduler] post-online improvement failed:', String(e))
        }
      }
      return toJsonValue(insights)
    } finally {
      // Phase 5 telemetry: duration + insight count (+ gateway token/cost stats)
      this.recordCycleTelemetry('online', startedAt, insightCount)
      this.running.delete('online')
    }
  }

  /** Merge DEFAULT_TOPICS with queries derived from recent failure patterns —
   *  the learner now asks for help on its own observed errors (Psand q— backwards directions). */
  private async buildDynamicTopics() {
    const base = [...DEFAULT_TOPICS]
    try {
      const analysis = await this.deps.usage.analyze()
      const driven = buildDynamicTopicsFromAnalysis(analysis)
      return [...driven, ...base]
    } catch {
      return base
    }
  }

  /** Improvement throttle — don't burn the LLM on every hour of online learning. */
  private lastImprovementAt = 0
  private shouldRunImprovementAfterOnline(): boolean {
    const now = Date.now()
    const minGapMs = 4 * 60 * 60 * 1000 // at most every 4h from online triggers
    if (now - this.lastImprovementAt < minGapMs) return false
    this.lastImprovementAt = now
    return true
  }

  // ── Phase 5 ops hygiene ─────────────────────────────────────────────

  /** Zero-result streak state — 3 consecutive empty online cycles raise one
   *  HIGH (schema `major`) finding through the shared findings store; any
   *  non-empty cycle resets the streak. Fires once per streak only. */
  private zeroResultStreak = 0
  private zeroResultFindingFired = false
  private async trackZeroResultStreak(insightCount: number): Promise<void> {
    if (insightCount > 0) {
      if (this.zeroResultStreak > 0) {
        console.log(
          `[learning:scheduler] zero-result streak reset after ${this.zeroResultStreak} empty cycle(s)`,
        )
      }
      this.zeroResultStreak = 0
      this.zeroResultFindingFired = false
      return
    }
    this.zeroResultStreak++
    if (this.zeroResultStreak < ZERO_RESULT_STREAK_THRESHOLD) return
    if (this.zeroResultFindingFired) return // fire once per streak
    this.zeroResultFindingFired = true
    const title = `Online learning zero-result streak: ${this.zeroResultStreak} consecutive cycles returned no insights`
    console.log(`[learning:scheduler] ${title} — raising finding`)
    try {
      await writeFinding(this.deps.db, {
        title,
        // Schema enum is info/minor/major/critical — `major` is the HIGH tier
        severity: 'major',
        evidence:
          'LearningScheduler tracked 3+ consecutive online cycles with 0 insights. Check search-tier reachability (network/keys), topic rotation, or extraction thresholds.',
        source: 'agent',
      })
    } catch (e) {
      console.warn('[learning:scheduler] zero-result finding write failed:', String(e))
    }
    this.deps.bus?.publish({
      type: 'learning.updated',
      payload: {
        kind: 'learning.online.zeroResultStreak',
        streak: this.zeroResultStreak,
        severity: 'major',
      } as JsonValue,
      timestamp: Date.now(),
    })
  }

  /** Per-cycle telemetry — duration + item count (+ gateway token/cost stats
   *  when wired). Follows the failure-stats pattern: `lastResult` + bus + log. */
  private recordCycleTelemetry(
    cycle: 'online' | 'usage' | 'improvement' | 'patching',
    startedAt: number,
    count: number,
    opts?: { status?: 'completed' | 'failed' | 'skipped'; summary?: string; error?: string },
  ): JsonValue {
    const completedAt = Date.now()
    const durationMs = Math.max(0, completedAt - startedAt)
    const payload: Record<string, JsonValue> = { cycle, durationMs, count, at: completedAt }
    try {
      const s = this.deps.gateway?.stats?.()
      if (s) {
        if (typeof s.requests === 'number') payload.requests = s.requests
        if (typeof s.inputTokens === 'number') payload.inputTokens = s.inputTokens
        if (typeof s.outputTokens === 'number') payload.outputTokens = s.outputTokens
        if (typeof s.costUSD === 'number') payload.costUSD = s.costUSD
      }
    } catch {}
    const json = toJsonValue(payload)
    this.lastResult[`${cycle}Telemetry`] = json
    this.appendCycleHistory({
      id: `cyc_${cycle}_${completedAt.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      kind: cycle,
      status: opts?.status ?? 'completed',
      startedAt,
      completedAt,
      durationMs,
      count,
      summary: opts?.summary ?? `${cycle}: ${count} item(s) in ${durationMs}ms`,
      ...(opts?.error ? { error: opts.error } : {}),
    })
    this.publish(cycle, json)
    console.log(
      `[learning:scheduler] ${cycle} telemetry: ${durationMs}ms, ${count} items` +
        (payload.inputTokens !== undefined
          ? `, ${String(payload.inputTokens)} in / ${String(payload.outputTokens)} out tokens`
          : ''),
    )
    return json
  }

  private loadCycleHistoryFromDb(): void {
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return
    try {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS autopilot_cycles (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          completed_at INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          count INTEGER NOT NULL,
          summary TEXT NOT NULL,
          error TEXT
        );
      `)
      const rows = sqlite
        .prepare(
          `SELECT id, kind, status, started_at, completed_at, duration_ms, count, summary, error
           FROM autopilot_cycles
           ORDER BY completed_at DESC
           LIMIT 25`,
        )
        .all() as Array<{
        id: string
        kind: string
        status: string
        started_at: number
        completed_at: number
        duration_ms: number
        count: number
        summary: string
        error: string | null
      }>
      this.cycleHistory = rows.map((r) => ({
        id: r.id,
        kind: (r.kind as JobKind) ?? 'all',
        status:
          r.status === 'failed' || r.status === 'skipped' ? r.status : 'completed',
        startedAt: Number(r.started_at) || 0,
        completedAt: Number(r.completed_at) || 0,
        durationMs: Number(r.duration_ms) || 0,
        count: Number(r.count) || 0,
        summary: String(r.summary ?? ''),
        ...(r.error ? { error: r.error } : {}),
      }))
    } catch {}
  }

  private appendCycleHistory(entry: AutopilotCycleRecord): void {
    this.cycleHistory.unshift(entry)
    if (this.cycleHistory.length > 25) {
      this.cycleHistory.length = 25
    }
    const sqlite = this.deps.db?.sqlite
    if (!sqlite) return
    try {
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO autopilot_cycles
            (id, kind, status, started_at, completed_at, duration_ms, count, summary, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.kind,
          entry.status,
          entry.startedAt,
          entry.completedAt,
          entry.durationMs,
          entry.count,
          entry.summary,
          entry.error ?? null,
        )
    } catch {}
  }

  /**
   * Stage high-utility online knowledge entries through the fail-closed
   * `draftSkillScaffold()` + shadow-eval gate workflow rather than writing
   * unverified executable skills directly into `.mira/skills/`.
   */
  private async stageSkillDraftsFromKnowledge(): Promise<void> {
    const threshold = Number(process.env.MIRA_SKILL_PROMOTE_UTILITY ?? '8')
    const all = this.deps.knowledge.list({ source: 'online', limit: 100 })
    if (!all.length) return

    const staged: Array<{
      name: string
      status: string
      evalGate: { required: boolean; status: string; command: string; detail?: string }
    }> = []

    for (const e of all) {
      const utility = (e.metadata.utility as number) ?? 0
      if (utility < threshold) continue

      const draft = draftSkillScaffold(
        `${e.title}: ${e.content.slice(0, 600)}`,
        `Draft skill candidate from online learning (utility=${utility})`,
      )

      let evalGate: { required: boolean; status: string; command: string; detail?: string } = {
        ...draft.evalGate,
      }
      try {
        const vr = await this.deps.improvement.verify({
          id: `skill_learn_${Date.now().toString(36)}`,
          targetFile: null,
          reason: `online knowledge candidate → skill draft ${draft.name} (utility ${utility})`,
          proposedChange: draft.scaffold.slice(0, 500),
          kind: 'skill',
          source: 'online',
          verification: 'shadow eval gate (MIRA_EVAL_GATE=1)',
          createdAt: Date.now(),
        })
        evalGate = {
          required: true,
          status: vr.verified ? 'verified' : 'pending-shadow-eval',
          command: draft.evalGate.command,
          detail: vr.reason.slice(0, 300),
        }
      } catch (err) {
        evalGate = {
          required: true,
          status: 'pending-shadow-eval',
          command: draft.evalGate.command,
          detail: `gate error (fail-closed): ${String(err).slice(0, 200)}`,
        }
      }

      try {
        await writeFinding(this.deps.db, {
          title: `Staged skill draft candidate: ${draft.name}`,
          severity: 'info',
          evidence:
            `${draft.status} [${draft.name}] (utility=${utility}, source=${String(e.metadata.url ?? 'internal')})\n` +
            `--- scaffold ---\n${draft.scaffold.slice(0, 1500)}\n` +
            `--- miraPatch (STAGED ONLY, never applied) ---\n${JSON.stringify(draft.miraPatch).slice(0, 800)}\n` +
            `--- evalGate ---\n${evalGate.status}: ${evalGate.detail ?? evalGate.command}`.slice(
              0,
              4000,
            ),
          source: 'agent',
        })
      } catch (err) {
        console.warn('[learning:scheduler] skill draft finding write failed:', String(err))
      }

      staged.push({ name: draft.name, status: draft.status, evalGate })
    }

    if (staged.length > 0) {
      this.deps.bus?.publish({
        type: 'learning.updated',
        payload: {
          kind: 'learning.skills.staged',
          count: staged.length,
          slugs: staged.slice(0, 5).map((s) => s.name),
          status: 'UNVERIFIED-DO-NOT-USE',
        } as JsonValue,
        timestamp: Date.now(),
      })
    }
  }

  /** Persist a human-reviewable changelog for the current top-of-the-rank learnings. */
  private async writeKnowledgeChangelog(): Promise<void> {
    try {
      const { mkdir, writeFile } = await import('node:fs/promises')
      const top = this.deps.knowledge
        .list({ source: 'online', limit: 40 })
        .sort(
          (a, b) => ((b.metadata.utility as number) ?? 0) - ((a.metadata.utility as number) ?? 0),
        )
      const dir = `${process.cwd()}/.mira`
      await mkdir(dir, { recursive: true })
      const lines = [
        `# Mira Knowledge Changelog`,
        ``,
        `_Generated ${new Date().toISOString()} — top ${top.length} learnings ranked by utility._`,
        ``,
        ...top.map((e) => {
          const u = (e.metadata.utility as number) ?? 0
          const cat = (e.metadata.category as string) ?? 'other'
          return `- **(${u >= 0 ? '+' : ''}${u})** [${cat}] ${e.title}`
        }),
      ]
      await writeFile(`${dir}/KNOWLEDGE.md`, lines.join('\n'), 'utf-8')
    } catch {}
  }

  private async runUsage(): Promise<JsonValue> {
    if (this.running.has('usage')) return null as JsonValue
    this.running.add('usage')
    const startedAt = Date.now()
    try {
      console.log('[learning:scheduler] → usage analysis')
      const analysis = await this.deps.usage.analyze()
      if (analysis.window.sessions >= 2) {
        await this.deps.knowledge.storeUsageAnalysis(analysis).catch(() => {})
      }
      this.lastRun.usage = Date.now()
      this.lastResult['usage'] = {
        sessions: analysis.window.sessions,
        failures: analysis.failurePatterns.length,
        at: this.lastRun.usage,
      } as JsonValue
      this.publish('usage', this.lastResult['usage'])
      // Phase 5 telemetry: duration + session count (+ gateway token stats)
      this.recordCycleTelemetry('usage', startedAt, analysis.window.sessions)
      return toJsonValue(analysis)
    } finally {
      this.running.delete('usage')
    }
  }

  private async runImprovement(): Promise<JsonValue> {
    if (this.running.has('improvement')) {
      console.log('[learning:scheduler] improvement already running — skip')
      return null as JsonValue
    }
    this.running.add('improvement')
    const startedAt = Date.now()
    try {
      console.log('[learning:scheduler] → improvement cycle')
      // Phase 3 lifecycle: tombstone knowledge entries unseen for >60 days
      const swept = this.deps.knowledge.sweepExpired()
      if (swept > 0) console.log(`[learning:scheduler] expiry sweep tombstoned ${swept} entries`)
      // Gather inputs: recent online insights from knowledge + current usage analysis
      const recentInsights = await this.collectRecentInsights()
      const analysis = await this.deps.usage.analyze().catch(() => null)
      const result = await this.deps.improvement.runCycle(recentInsights, analysis)
      let driftSummary: { tracked: number; regressed: number } | undefined
      let pruningCount = 0
      if (this.deps.db?.sqlite) {
        try {
          const replays = new FailureReplayRegistry(this.deps.db).list(200)
          driftSummary = {
            tracked: replays.length,
            regressed: replays.filter((r) => r.lastStatus === 'regressed').length,
          }
          const rows = this.deps.db.sqlite
            .prepare(
              `SELECT candidate_id, COUNT(*) AS uses,
                 SUM(CASE WHEN state IN ('REJECTED','ROLLED_BACK','BLOCKED') THEN 1 ELSE 0 END) AS failures,
                 MAX(updated_at) AS last_used
               FROM evolution_cycles
               GROUP BY candidate_id`,
            )
            .all() as Array<{ candidate_id: string; uses: number; failures: number; last_used: number | null }>
          const assets: AssetUsageRecord[] = rows.map((r) => ({
            id: r.candidate_id,
            kind: r.candidate_id === 'playbook' ? 'playbook' : 'skill',
            uses: Number(r.uses) || 0,
            failures: Number(r.failures) || 0,
            lastUsedAt: r.last_used ?? null,
          }))
          pruningCount = findPruningCandidates(assets).length
        } catch {}
      }
      this.lastRun.improvement = Date.now()
      this.lastResult['improvement'] = toJsonValue({
        ...result,
        ...(driftSummary ? { driftSummary } : {}),
        pruningCandidates: pruningCount,
        at: this.lastRun.improvement,
      })
      this.publish('improvement', toJsonValue(result))
      // Phase 5 telemetry: duration + input-insight count (+ gateway token stats)
      this.recordCycleTelemetry('improvement', startedAt, recentInsights.length)
      // Also trigger patching when improvement succeeds and engine is wired (9 pain points)
      if (this.deps.patching) {
        try {
          await this.runPatching()
        } catch (e) {
          console.warn('[learning:scheduler] patching after improvement failed:', String(e))
        }
      }
      return toJsonValue(result)
    } finally {
      this.running.delete('improvement')
    }
  }

  private async runPatching(): Promise<JsonValue> {
    if (!this.deps.patching) {
      this.appendCycleHistory({
        id: `cyc_patching_${Date.now().toString(36)}`,
        kind: 'patching',
        status: 'skipped',
        startedAt: Date.now(),
        completedAt: Date.now(),
        durationMs: 0,
        count: 0,
        summary: 'patching skipped (patching engine unavailable)',
      })
      return null as JsonValue
    }
    if (this.running.has('patching')) {
      console.log('[learning:scheduler] patching already running — skip')
      return null as JsonValue
    }
    this.running.add('patching')
    const startedAt = Date.now()
    let patchCount = 0
    let patchStatus: 'completed' | 'failed' = 'completed'
    let patchSummary = 'patching cycle completed'
    let patchError: string | undefined
    try {
      console.log('[learning:scheduler] → patching cycle (9 pain points)')
      // Feed current signals: usage + latency + eval (if gate enabled)
      const analysis = await this.deps.usage.analyze().catch(() => null)
      const latencySamples = this.deps.gateway
        ? [{ durationMs: this.deps.gateway.stats().avgLatencyMs }]
        : undefined
      // Eval gate: only run pr tier if MIRA_EVAL_GATE=1 (expensive)
      let evalReport: null | Awaited<ReturnType<typeof import('../eval/index.js').runEval>> = null
      if (process.env.MIRA_EVAL_GATE === '1') {
        try {
          const { runEval } = await import('../eval/index.js')
          evalReport = await runEval('pr')
        } catch {}
      }
      const result = await this.deps.patching.runCycle({
        analysis,
        evalReport,
        latencySamples,
      })
      this.lastRun.patching = Date.now()
      this.lastResult['patching'] = toJsonValue({ ...result, at: this.lastRun.patching })
      const resRec = result as unknown as {
        applied?: unknown[]
        pending?: unknown[]
        skipped?: unknown[]
        detected?: unknown[]
      }
      const appliedN = Array.isArray(resRec.applied) ? resRec.applied.length : 0
      const pendingN = Array.isArray(resRec.pending) ? resRec.pending.length : 0
      const detectedN = Array.isArray(resRec.detected) ? resRec.detected.length : appliedN + pendingN
      patchCount = appliedN + pendingN
      patchSummary = `detected ${detectedN}, applied ${appliedN}, pending ${pendingN}`
      this.publish('patching', toJsonValue(result))
      return toJsonValue(result)
    } catch (err) {
      patchStatus = 'failed'
      patchError = String(err).slice(0, 300)
      patchSummary = `patching failed: ${patchError}`
      throw err
    } finally {
      this.recordCycleTelemetry('patching', startedAt, patchCount, {
        status: patchStatus,
        summary: patchSummary,
        error: patchError,
      })
      this.running.delete('patching')
    }
  }

  private async runAll(): Promise<JsonValue> {
    const startedAt = Date.now()
    const online = await this.runOnline().catch((err) => ({ error: String(err) }))
    const usage = await this.runUsage().catch((err) => ({ error: String(err) }))
    const improvement = await this.runImprovement().catch((err) => ({ error: String(err) }))
    const patching = this.deps.patching
      ? await this.runPatching().catch((err) => ({ error: String(err) }))
      : null
    this.lastRun.all = Date.now()
    this.appendCycleHistory({
      id: `cyc_all_${this.lastRun.all.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      kind: 'all',
      status: 'completed',
      startedAt,
      completedAt: this.lastRun.all,
      durationMs: Math.max(0, this.lastRun.all - startedAt),
      count: 4,
      summary: 'full learning & patching cycle completed',
    })
    return toJsonValue({ online, usage, improvement, patching, at: this.lastRun.all })
  }

  // ── Helpers ────────────────────────────────────────────────────────

  private schedule(kind: JobKind, intervalMs: number, fn: () => Promise<JsonValue>): void {
    const jittered = applyJitter(intervalMs, this.config.jitter)
    const timer = setInterval(() => {
      if (this.paused) return
      fn().catch((err) => console.warn(`[learning:scheduler] ${kind} failed:`, String(err)))
    }, jittered)
    // Don't prevent process exit in tests
    timer.unref?.()
    this.timers.push(timer)
  }

  private publish(kind: JobKind, payload: JsonValue): void {
    this.deps.bus?.publish({
      type: 'learning.updated',
      payload: { kind: `learning.scheduler.${kind}`, result: payload },
      timestamp: Date.now(),
    })
  }

  private async collectRecentInsights(): Promise<Insight[]> {
    // Pull recent semantic memories that came from online learning — preserve full pattern
    try {
      const entries = this.deps.knowledge.list({ source: 'online', limit: 12 })
      // Map back to Insight-like shape for the improvement engine
      return entries.map((e: MemoryEntry) => {
        const meta = e.metadata as Record<string, JsonValue>
        return {
          id: e.id,
          source: (meta.url as string | undefined) ?? e.title,
          sourceTitle: e.title,
          category: ((meta.category as string | undefined) ?? 'other') as InsightCategory,
          summary: e.title,
          pattern: e.content ?? '',
          relevance: typeof meta.relevance === 'number' ? (meta.relevance as number) : 0.6,
          tags: e.tags ?? [],
          rawExcerpt: e.content?.slice(0, 800) ?? '',
          createdAt: e.createdAt,
        }
      })
    } catch {
      return []
    }
  }

  /** For health checks / TUI status */
  status(): Record<string, JsonValue> {
    return {
      started: this.started as JsonValue,
      paused: this.paused as JsonValue,
      running: [...this.running] as JsonValue,
      lastRun: toJsonValue(this.lastRun),
      lastResult: toJsonValue(this.lastResult),
      cycleHistory: toJsonValue(this.cycleHistory.slice(0, 15)),
      intervals: {
        onlineMs: this.config.onlineIntervalMs,
        improvementMs: this.config.improvementIntervalMs,
        patchingMs: this.config.patchingIntervalMs,
      } as JsonValue,
    } as Record<string, JsonValue>
  }
}

function toJsonValue(value: object): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

function applyJitter(intervalMs: number, jitter: number): number {
  const delta = intervalMs * jitter * (Math.random() * 2 - 1)
  return Math.max(5_000, Math.round(intervalMs + delta))
}
