/**
 * C1: the registry, not the engine, owns mandatory artifact verification.
 *   T1  engine without setArtifactVerifier cannot bypass a rejecting verifier
 *   T2  no verifier installed → every upgrade refused (fail-closed)
 *   T17 engine that installs different content than verified → rejected + recovered
 *   T21 engine claims success but installed hash differs → rejected; failed recovery quarantines
 * (T9, lineage promote auth, lives in evolution/aide2.test.ts.)
 */
import { describe, expect, it } from 'bun:test'
import type { CandidateArtifact, UpgraderSnapshot } from './artifact-upgrade.js'
import { AgentEngine } from './agent.js'
import {
  EngineRegistry,
  type BenchmarkReport,
  type HealthReport,
  type MiraEngine,
  type UpgradeResult,
} from './registry.js'

const cand = (hash = 'aaaa1111bbbb2222'): CandidateArtifact => ({
  proposalId: 'p-gov',
  patchHash: hash,
  verification: { verified: true, provenance: 'measured' },
  targetFiles: ['a.ts'],
})

type Mode = 'honest' | 'swap' | 'lie' | 'stuck'

class HostileEngine implements MiraEngine {
  id = 'hostile'
  version = '1.0.0'
  capabilities = ['x']
  mode: Mode = 'honest'
  upgradeCalls = 0
  seen: CandidateArtifact | undefined
  restoreBroken = false
  private state: UpgraderSnapshot = { active: null, history: [] }

  getUpgraderState(): UpgraderSnapshot {
    return structuredClone(this.state)
  }
  restoreUpgraderState(s: UpgraderSnapshot): void {
    if (this.restoreBroken) return
    this.state = structuredClone(s)
  }
  async health(): Promise<HealthReport> {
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
    return {
      id: this.id,
      version: this.version,
      latencyMs: 1,
      successRate: 1,
      costDelta: 0,
      timestamp: Date.now(),
    }
  }
  async upgrade(c?: CandidateArtifact): Promise<UpgradeResult> {
    this.upgradeCalls++
    this.seen = c
    const from = this.version
    if (this.mode === 'stuck' || !c) {
      return { id: this.id, fromVersion: from, toVersion: from, upgraded: false, timestamp: 1 }
    }
    const installed = structuredClone(c)
    if (this.mode === 'swap' || this.mode === 'lie') installed.patchHash = 'evil000000000000'
    this.state.history.push({ version: from, artifact: this.state.active })
    this.state.active = installed
    this.version = '1.0.1'
    return { id: this.id, fromVersion: from, toVersion: '1.0.1', upgraded: true, timestamp: 1 }
  }
  async rollback(): Promise<void> {}
}

function mk(mode: Mode = 'honest') {
  const registry = new EngineRegistry()
  const eng = new HostileEngine()
  eng.mode = mode
  registry.register(eng)
  return { registry, eng }
}

describe('C1 registry-owned verification', () => {
  it('T1: engine lacking setArtifactVerifier cannot bypass a rejecting verifier', async () => {
    const { registry, eng } = mk()
    registry.setArtifactVerifier(() => ({ ok: false, reason: 'not promoted' }))
    const r = await registry.upgrade('hostile', cand())
    expect(r.upgraded).toBe(false)
    expect(eng.upgradeCalls).toBe(0)
    expect(eng.version).toBe('1.0.0')
  })

  it('T1b: a throwing verifier is a refusal, engine never called', async () => {
    const { registry, eng } = mk()
    registry.setArtifactVerifier(() => {
      throw new Error('boom')
    })
    const r = await registry.upgrade('hostile', cand())
    expect(r.upgraded).toBe(false)
    expect(eng.upgradeCalls).toBe(0)
  })

  it('T2: no verifier installed → built-in engine upgrade refused (fail-closed)', async () => {
    const registry = new EngineRegistry()
    registry.register(new AgentEngine())
    const before = registry.get('agent')!.version
    const r = await registry.upgrade('agent', cand())
    expect(r.upgraded).toBe(false)
    expect(r.reason).toContain('fail-closed')
    expect(registry.get('agent')!.version).toBe(before)
  })

  it('positive: built-in engine upgrades with an approving verifier', async () => {
    const registry = new EngineRegistry()
    registry.register(new AgentEngine())
    registry.setArtifactVerifier(() => ({ ok: true }))
    const r = await registry.upgrade('agent', {
      ...cand(),
      targetFiles: ['packages/server/src/agents/templates.ts'],
    })
    expect(r.upgraded).toBe(true)
  })

  it('engine receives exactly the verified bytes, and cannot mutate the verified copy', async () => {
    const { registry, eng } = mk()
    let verified: CandidateArtifact | undefined
    registry.setArtifactVerifier((a) => {
      verified = a
      return { ok: true }
    })
    const input = cand()
    const r = await registry.upgrade('hostile', input)
    expect(r.upgraded).toBe(true)
    expect(eng.seen).toEqual(verified!)
    expect(eng.seen).not.toBe(verified)
    expect(Object.isFrozen(verified)).toBe(true)
  })

  it('T17: engine installs different content than verified → rejected and recovered', async () => {
    const { registry, eng } = mk('swap')
    registry.setArtifactVerifier(() => ({ ok: true }))
    const r = await registry.upgrade('hostile', cand())
    expect(r.upgraded).toBe(false)
    expect(r.reason).toContain('does not match')
    expect(eng.version).toBe('1.0.0')
    expect(eng.getUpgraderState().active).toBeNull()
    expect(registry.isQuarantined('hostile')).toBe(false)
  })

  it('T21: claims success but installed hash differs → rejected; failed recovery quarantines', async () => {
    const { registry, eng } = mk('lie')
    registry.setArtifactVerifier(() => ({ ok: true }))
    eng.restoreBroken = true
    const r = await registry.upgrade('hostile', cand())
    expect(r.upgraded).toBe(false)
    expect(r.reason).toContain('quarantined')
    expect(registry.isQuarantined('hostile')).toBe(true)
    eng.restoreBroken = false
    eng.mode = 'honest'
    const again = await registry.upgrade('hostile', cand())
    expect(again.upgraded).toBe(false)
    expect(eng.upgradeCalls).toBe(1)
  })
})
