import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { CandidateArtifact, UpgraderSnapshot } from '../engines/artifact-upgrade.js'
import {
  EngineRegistry,
  type BenchmarkReport,
  type HealthReport,
  type MiraEngine,
  type UpgradeResult,
} from '../engines/registry.js'
import { mountEngineRoutes } from './engines.js'

class WireEngine implements MiraEngine {
  id = 'wire'
  version = '1.0.0'
  capabilities = ['probe-a', 'probe-b']
  throwHealth = false
  throwBenchmark = false
  delayMs = 0
  private state: UpgraderSnapshot = { active: null, history: [] }

  getUpgraderState(): UpgraderSnapshot {
    return structuredClone(this.state)
  }
  restoreUpgraderState(s: UpgraderSnapshot): void {
    this.state = structuredClone(s)
  }

  async health(): Promise<HealthReport> {
    if (this.throwHealth) throw new Error('health exploded')
    return {
      id: this.id,
      version: this.version,
      status: 'healthy',
      latencyMs: 1,
      message: 'ok',
      timestamp: Date.now(),
      capabilities: this.capabilities,
    }
  }

  async benchmark(): Promise<BenchmarkReport> {
    if (this.throwBenchmark) throw new Error('bench exploded')
    return {
      id: this.id,
      version: this.version,
      latencyMs: 1,
      successRate: 1,
      costDelta: 0,
      timestamp: Date.now(),
    }
  }

  async upgrade(candidate?: CandidateArtifact): Promise<UpgradeResult> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs))
    if (!candidate?.proposalId) {
      return {
        id: this.id,
        fromVersion: this.version,
        toVersion: this.version,
        upgraded: false,
        reason: 'candidate required',
        timestamp: Date.now(),
      }
    }
    const from = this.version
    const parts = from.split('.').map(Number)
    parts[2] = (parts[2] ?? 0) + 1
    this.state.history.push({ version: from, artifact: this.state.active })
    this.state.active = structuredClone(candidate)
    this.version = parts.join('.')
    return {
      id: this.id,
      fromVersion: from,
      toVersion: this.version,
      upgraded: true,
      timestamp: Date.now(),
    }
  }

  async rollback(): Promise<void> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs))
    const parts = this.version.split('.').map(Number)
    if ((parts[2] ?? 0) > 0) {
      parts[2] = parts[2]! - 1
      this.version = parts.join('.')
      const prev = this.state.history.pop()
      this.state.active = prev?.artifact ?? null
    }
  }
}

function mkWire() {
  const registry = new EngineRegistry()
  const engine = new WireEngine()
  registry.register(engine)
  registry.setArtifactVerifier(() => ({ ok: true }))
  const app = new Hono()
  mountEngineRoutes(app as unknown as Hono<{ Variables: { requestId: string } }>, { registry })
  return { registry, engine, app }
}

const candidate = {
  proposalId: 'p-1',
  patchHash: 'abcdef123456',
  verification: { verified: true, provenance: 'measured' },
}

describe('Engine routes upgrade surface', () => {
  it('lists rollback metadata, exposes /engines/:id, and upgrades + rolls back over HTTP', async () => {
    const { app } = mkWire()

    let res = await app.fetch(new Request('http://x/engines'))
    expect(res.status).toBe(200)
    let body = (await res.json()) as {
      engines: Array<{ id: string; priorVersion: string | null; canRollback: boolean }>
    }
    expect(body.engines[0]).toMatchObject({
      id: 'wire',
      priorVersion: null,
      canRollback: false,
    })

    // /engines/health must stay the aggregate route, not be shadowed by /engines/:id
    res = await app.fetch(new Request('http://x/engines/health'))
    expect(res.status).toBe(200)
    const agg = (await res.json()) as { ok: boolean; health: Record<string, { status: string }> }
    expect(agg.ok).toBe(true)
    expect(agg.health.wire?.status).toBe('healthy')

    res = await app.fetch(
      new Request('http://x/engines/wire/upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ candidate }),
      }),
    )
    expect(res.status).toBe(200)
    const up = (await res.json()) as { ok: boolean; upgrade: { toVersion: string } }
    expect(up.ok).toBe(true)
    expect(up.upgrade.toVersion).toBe('1.0.1')

    res = await app.fetch(new Request('http://x/engines'))
    body = (await res.json()) as typeof body
    expect(body.engines[0]).toMatchObject({ priorVersion: '1.0.0', canRollback: true })

    res = await app.fetch(new Request('http://x/engines/wire'))
    expect(res.status).toBe(200)
    const detail = (await res.json()) as {
      ok: boolean
      engine: { version: string; canRollback: boolean; capabilities: string[] }
    }
    expect(detail.engine).toMatchObject({
      version: '1.0.1',
      canRollback: true,
      capabilities: ['probe-a', 'probe-b'],
    })

    res = await app.fetch(new Request('http://x/engines/nope'))
    expect(res.status).toBe(404)

    res = await app.fetch(new Request('http://x/engines/wire/rollback', { method: 'POST' }))
    expect(res.status).toBe(200)
    const rb = (await res.json()) as { rolledBack: boolean; version: string }
    expect(rb.rolledBack).toBe(true)
    expect(rb.version).toBe('1.0.0')

    res = await app.fetch(new Request('http://x/engines/wire'))
    const after = (await res.json()) as { engine: { canRollback: boolean } }
    expect(after.engine.canRollback).toBe(false)
  })
})

describe('Engine routes error containment', () => {
  it('returns a structured unhealthy health report when an engine health probe throws', async () => {
    const { engine, app } = mkWire()
    engine.throwHealth = true

    const res = await app.fetch(new Request('http://x/engines/wire/health'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      health: {
        id: string
        status: string
        message: string
        checks?: Array<{ name: string; passed: boolean }>
        remediation?: string[]
      }
    }
    expect(body.ok).toBe(true)
    expect(body.health.status).toBe('unhealthy')
    expect(body.health.message).toContain('health exploded')
    expect(body.health.checks?.some((c) => !c.passed)).toBe(true)
    expect((body.health.remediation?.length ?? 0) > 0).toBe(true)
  })

  it('returns JSON 500 when a benchmark throws instead of an unhandled HTML error', async () => {
    const { engine, app } = mkWire()
    engine.throwBenchmark = true

    const res = await app.fetch(new Request('http://x/engines/wire/benchmark', { method: 'POST' }))
    expect(res.status).toBe(500)
    const body = (await res.json()) as { ok: boolean; id: string; error: string }
    expect(body.ok).toBe(false)
    expect(body.id).toBe('wire')
    expect(body.error).toContain('bench exploded')
  })
})

describe('EngineRegistry concurrency + aggregate isolation', () => {
  it('serializes concurrent upgrades for the same engine instead of losing a bump', async () => {
    const { registry, engine } = mkWire()
    engine.delayMs = 15
    const results = await Promise.all([
      registry.upgrade('wire', candidate),
      registry.upgrade('wire', candidate),
    ])
    expect(results.map((r) => r.upgraded)).toEqual([true, true])
    expect(results.map((r) => r.toVersion).sort()).toEqual(['1.0.1', '1.0.2'])
    expect(engine.version).toBe('1.0.2')
  })

  it('contains throwing engines in healthAll without hiding healthy members', async () => {
    const registry = new EngineRegistry()
    const healthy = new WireEngine()
    healthy.id = 'healthy'
    const broken = new WireEngine()
    broken.id = 'broken'
    broken.throwHealth = true
    registry.register(healthy)
    registry.register(broken)

    const health = await registry.healthAll()
    expect(health.healthy?.status).toBe('healthy')
    expect(health.broken?.status).toBe('unhealthy')
  })
})
