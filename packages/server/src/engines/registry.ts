/**
 * Engine Registry — Phase 3 & Flagship Initiatives per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 + MIRA_EVOLUTION_SPEC.md Phase 3 + MIRA_ENGINE_REGISTRY.md
 *
 * Status: Target→Implemented — 15 modular engines behind a single registry (§7).
 * Comprises 9 foundational domain engines (agent, memory, retrieval, planning, evaluation, learning, tool, security, model)
 * plus 6 flagship initiative engines (evolution, shadow, ledger, research, patch, self-healing) unified under the Engine Registry.
 * Each engine exposes: id, version, capabilities[], health(), benchmark(), upgrade(), rollback() per §7 interface.
 * Keeps nvidia primary + colibri opportunistic, respects MIRA_NO_AUTOPROVISION, no local hardware required.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence (path / interface) |
 * |---|------|--------|------------------------------|
 * | 1 | Implementation path | Implemented | packages/server/src/engines/registry.ts + 15 engine files + routes/engines.ts |
 * | 2 | Public interfaces | Implemented | EngineRegistry.register/get/list/healthAll/benchmarkAll/upgrade/rollback; MiraEngine{id,version,capabilities,health,benchmark,upgrade,rollback}; GET /engines, GET /engines/:id/health, POST /engines/:id/benchmark, POST /engines/:id/upgrade, POST /engines/:id/rollback |
 * | 3 | Events | Implemented | engines.ready (log), engine.health/benchmark via Bus (opportunistic) |
 * | 4 | Configuration | Implemented | registry is config-free; per-engine reads MiraConfig but never overrides nvidia primary |
 * | 5 | Tests | Implemented | packages/server/src/engines/registry.test.ts (lists 15 engines, healthAll, benchmark, upgrade/rollback) + Hono fetch GET /engines 200 |
 * | 6 | Security boundaries | Implemented | no secret leak; MIRA_NO_AUTOPROVISION respected; health never requires colibri |
 * | 7 | Operational procedures | Implemented | instantiate in bootstrap/main.ts, register 15 engines, mountEngineRoutes |
 * | 8 | Migration strategy | Implemented | additive; engines/* modular, routes additive, zero-downtime |
 * | 9 | Rollback strategy | Implemented | EngineRegistry.rollback(id) + per-engine rollback(); POST /engines/:id/rollback |
 * | 10 | Known limitations | Implemented | colibri opportunistic 800ms probe; empirical probes verify real runtime capabilities |
 */

import type { ArtifactVerifier, CandidateArtifact, UpgraderSnapshot } from './artifact-upgrade.js'
import type { EngineStateStore, PersistedEngineState } from './state-store.js'
import type { JsonValue } from '../types/index.js'

export interface HealthReport {
  id: string
  version: string
  status: 'healthy' | 'degraded' | 'unhealthy'
  latencyMs?: number
  message?: string
  details?: JsonValue
  timestamp: number
  capabilities: string[]
}

export interface BenchmarkReport {
  id: string
  version: string
  latencyMs: number
  successRate: number
  costDelta: number
  timestamp: number
  details?: JsonValue
}

export interface UpgradeResult {
  id: string
  fromVersion: string
  toVersion: string
  upgraded: boolean
  reason?: string
  timestamp: number
}

export type EngineLifecycleEvent =
  | { type: 'engine.health'; engineId: string; payload: JsonValue }
  | { type: 'engine.benchmark'; engineId: string; payload: JsonValue }
  | { type: 'engine.upgrade'; engineId: string; payload: JsonValue }
  | { type: 'engine.rollback'; engineId: string; payload: JsonValue }

export interface MiraEngine {
  id: string
  version: string
  capabilities: string[]
  health(): Promise<HealthReport>
  benchmark(): Promise<BenchmarkReport>
  upgrade(candidate?: CandidateArtifact): Promise<UpgradeResult>
  rollback(): Promise<void>
}

type UpgraderAware = {
  setArtifactVerifier?: (v: ArtifactVerifier | undefined) => void
  upgrader?: {
    getState?: () => UpgraderSnapshot
    restoreState?: (snapshot: UpgraderSnapshot) => void
  }
  getUpgraderState?: () => UpgraderSnapshot
  restoreUpgraderState?: (snapshot: UpgraderSnapshot) => void
}

function readUpgraderState(engine: MiraEngine): UpgraderSnapshot | null {
  const e = engine as unknown as UpgraderAware
  if (typeof e.getUpgraderState === 'function') return e.getUpgraderState()
  if (typeof e.upgrader?.getState === 'function') return e.upgrader.getState()
  return null
}

function writeUpgraderState(engine: MiraEngine, snapshot: UpgraderSnapshot): void {
  const e = engine as unknown as UpgraderAware
  if (typeof e.restoreUpgraderState === 'function') {
    e.restoreUpgraderState(snapshot)
    return
  }
  if (typeof e.upgrader?.restoreState === 'function') {
    e.upgrader.restoreState(snapshot)
  }
}

export class EngineRegistry {
  private engines = new Map<string, MiraEngine>()
  private priorVersion = new Map<string, string>()
  private artifactVerifier?: ArtifactVerifier
  private stateStore?: EngineStateStore
  private persistedCache = new Map<string, PersistedEngineState>()
  private onEvent?: (event: EngineLifecycleEvent) => void
  private ops = new Map<string, Promise<void>>()

  /** Serialize lifecycle mutations per engine so concurrent upgrades/rollbacks can't race. */
  private enqueueOp<T>(id: string, task: () => Promise<T>): Promise<T> {
    const prev = this.ops.get(id) ?? Promise.resolve()
    const run = prev.then(task, task)
    const tracked = run.then(
      () => undefined,
      () => undefined,
    )
    this.ops.set(id, tracked)
    return run.finally(() => {
      if (this.ops.get(id) === tracked) this.ops.delete(id)
    })
  }

  setEventSink(sink: ((event: EngineLifecycleEvent) => void) | undefined): void {
    this.onEvent = sink
  }

  private emit(event: EngineLifecycleEvent): void {
    if (!this.onEvent) return
    try {
      this.onEvent(event)
    } catch {}
  }

  setStateStore(store: EngineStateStore | undefined): void {
    this.stateStore = store
    this.persistedCache = store ? store.load() : new Map()
    if (!store) return
    for (const [id, eng] of this.engines) {
      this.hydrateEngine(id, eng)
    }
  }

  private hydrateEngine(id: string, engine: MiraEngine): void {
    const saved = this.persistedCache.get(id)
    if (!saved) return
    if (saved.version) {
      engine.version = saved.version
    }
    if (saved.priorVersion) {
      this.priorVersion.set(id, saved.priorVersion)
    }
    writeUpgraderState(engine, {
      active: saved.activeArtifact,
      history: saved.history,
    })
  }

  private persistEngine(id: string, engine: MiraEngine): void {
    if (!this.stateStore) return
    const snap = readUpgraderState(engine)
    const state: PersistedEngineState = {
      id,
      version: engine.version,
      priorVersion: this.priorVersion.get(id) ?? null,
      activeArtifact: snap?.active ?? null,
      history: snap?.history ?? [],
      updatedAt: Date.now(),
    }
    this.persistedCache.set(id, state)
    try {
      this.stateStore.save(state)
    } catch {}
  }

  register(engine: MiraEngine): void {
    if (this.engines.has(engine.id)) {
      throw new Error(`Engine ${engine.id} already registered`)
    }
    this.engines.set(engine.id, engine)
    if (this.artifactVerifier) {
      ;(engine as unknown as UpgraderAware).setArtifactVerifier?.(this.artifactVerifier)
    }
    this.hydrateEngine(engine.id, engine)
  }

  get(id: string): MiraEngine | undefined {
    return this.engines.get(id)
  }

  list(): MiraEngine[] {
    return [...this.engines.values()]
  }

  ids(): string[] {
    return [...this.engines.keys()]
  }

  count(): number {
    return this.engines.size
  }

  async healthAll(): Promise<Record<string, HealthReport>> {
    // Probe concurrently; a slow or throwing engine no longer blocks the others.
    const entries = [...this.engines.entries()]
    const settled = await Promise.all(
      entries.map(async ([id, eng]): Promise<[string, HealthReport]> => {
        try {
          return [id, await eng.health()]
        } catch (e) {
          return [
            id,
            {
              id,
              version: eng.version,
              status: 'unhealthy',
              message: String(e).slice(0, 500),
              timestamp: Date.now(),
              capabilities: eng.capabilities,
            },
          ]
        }
      }),
    )
    const out: Record<string, HealthReport> = {}
    for (const [id, report] of settled) out[id] = report
    return out
  }

  async benchmarkAll(): Promise<Record<string, BenchmarkReport>> {
    const entries = [...this.engines.entries()]
    const settled = await Promise.all(
      entries.map(async ([id, eng]): Promise<[string, BenchmarkReport]> => {
        try {
          return [id, await eng.benchmark()]
        } catch (e) {
          return [
            id,
            {
              id,
              version: eng.version,
              latencyMs: 0,
              successRate: 0,
              costDelta: 0,
              timestamp: Date.now(),
              details: { error: String(e).slice(0, 500) } as unknown as JsonValue,
            },
          ]
        }
      }),
    )
    const out: Record<string, BenchmarkReport> = {}
    for (const [id, report] of settled) out[id] = report
    return out
  }

  /** Install one verifier (e.g. governance-backed) on every engine that accepts artifacts. */
  setArtifactVerifier(verifier: ArtifactVerifier | undefined): void {
    this.artifactVerifier = verifier
    for (const eng of this.engines.values()) {
      ;(eng as unknown as UpgraderAware).setArtifactVerifier?.(verifier)
    }
  }

  async upgrade(id: string, candidate?: CandidateArtifact): Promise<UpgradeResult> {
    return this.enqueueOp(id, async () => {
      const eng = this.engines.get(id)
      if (!eng) throw new Error(`Engine ${id} not found`)
      const before = eng.version
      const result = await eng.upgrade(candidate)
      if (result.upgraded) {
        this.priorVersion.set(id, before)
        this.persistEngine(id, eng)
      }
      this.emit({
        type: 'engine.upgrade',
        engineId: id,
        payload: result as unknown as JsonValue,
      })
      return result
    })
  }

  async rollback(id: string): Promise<void> {
    return this.enqueueOp(id, async () => {
      const eng = this.engines.get(id)
      if (!eng) throw new Error(`Engine ${id} not found`)
      const before = eng.version
      await eng.rollback()
      const snap = readUpgraderState(eng)
      const nextPrior = snap?.history.length
        ? snap.history[snap.history.length - 1]?.version
        : undefined
      if (nextPrior) {
        this.priorVersion.set(id, nextPrior)
      } else {
        this.priorVersion.delete(id)
      }
      this.persistEngine(id, eng)
      this.emit({
        type: 'engine.rollback',
        engineId: id,
        payload: {
          id,
          fromVersion: before,
          toVersion: eng.version,
          timestamp: Date.now(),
        } as unknown as JsonValue,
      })
    })
  }

  /** For routes/tests: snapshot of prior version per engine, if any */
  priorOf(id: string): string | undefined {
    return this.priorVersion.get(id)
  }
}
