/**
 * Engine Registry — smoke test per Phase 3 spec and Vision engineering initiatives
 * Verifies: 15 engines listed (including 7 flagship engineering initiatives), healthAll, benchmark, upgrade/rollback, Hono GET /engines 200
 * Keeps nvidia primary + colibri opportunistic, MIRA_NO_AUTOPROVISION respected
 */

import { describe, it, expect } from 'bun:test'
import { Hono } from 'hono'
import { EngineRegistry } from './registry.js'
import { AgentEngine } from './agent.js'
import { MemoryEngine } from './memory.js'
import { RetrievalEngine } from './retrieval.js'
import { PlanningEngine } from './planning.js'
import { EvaluationEngine } from './evaluation.js'
import { LearningEngine } from './learning.js'
import { ToolEngine } from './tool.js'
import { SecurityEngine } from './security.js'
import { ModelEngine } from './model.js'
import { EvolutionEngine } from './evolution.js'
import { ShadowEngine } from './shadow.js'
import { LedgerEngine } from './ledger.js'
import { ResearchEngine } from './research.js'
import { PatchEngine } from './patch.js'
import { SelfHealingEngine } from './self-healing.js'
import { mountEngineRoutes } from '../routes/engines.js'

function buildRegistry(): EngineRegistry {
  const r = new EngineRegistry()
  r.register(new AgentEngine())
  r.register(new MemoryEngine())
  r.register(new RetrievalEngine())
  r.register(new PlanningEngine())
  r.register(new EvaluationEngine())
  r.register(new LearningEngine())
  r.register(new ToolEngine({ count: () => 22 }))
  r.register(new SecurityEngine())
  r.register(
    new ModelEngine({
      providerKeys: () => ['nvidia', 'colibri', 'anthropic'],
      hasKey: (k) => k === 'nvidia',
      primary: 'nvidia',
      fallback: 'colibri',
    }),
  )
  r.register(new EvolutionEngine())
  r.register(new ShadowEngine({ checkIsolation: () => true }))
  r.register(new LedgerEngine({ integrityOk: () => true }))
  r.register(new ResearchEngine())
  r.register(new PatchEngine())
  r.register(new SelfHealingEngine())
  return r
}

describe('AgentEngine capability probes', () => {
  function validTemplate(overrides: Record<string, unknown> = {}) {
    return {
      system: 'You are a valid agent for capability validation.',
      description: 'Valid test agent',
      tools: ['read', 'glob', 'grep'],
      permissions: 'readonly',
      ...overrides,
    }
  }

  function routingTemplates(): Record<string, unknown> {
    return {
      general: validTemplate({
        tools: ['read', 'glob', 'grep', 'task'],
        permissions: 'standard',
      }),
      coder: validTemplate({
        tools: ['read', 'write', 'edit', 'bash'],
        permissions: 'standard',
      }),
      reviewer: validTemplate(),
      researcher: validTemplate({ tools: ['read', 'websearch', 'webfetch'] }),
      explorer: validTemplate(),
      fixer: validTemplate({
        tools: ['read', 'edit', 'bash'],
        permissions: 'standard',
      }),
    }
  }

  it('reports malformed templates as degraded instead of counting keys', async () => {
    const templates = routingTemplates()
    templates.broken = null
    const engine = new AgentEngine({ templates: () => templates })

    const health = await engine.health()
    expect(health.status).toBe('degraded')
    expect(health.message).toContain('invalid=1')
    expect((health.details as Record<string, unknown>).invalidTemplates).toContain('broken')
  })

  it('validates routing, lane contracts, subagents, and readonly safety', async () => {
    const engine = new AgentEngine({ templates: routingTemplates })
    const health = await engine.health()
    expect(health.status).toBe('healthy')
    const details = health.details as Record<string, unknown>
    expect(details.templateCount).toBe(6)
    expect(details.validTemplateCount).toBe(6)
    expect(details.routingReady).toBe(true)
    expect(details.laneContractReady).toBe(true)
    expect(details.subagentsReady).toBe(true)
    expect(details.readonlySafetyReady).toBe(true)
  })

  it('flags readonly agents that expose mutating tools', async () => {
    const templates = routingTemplates()
    templates.researcher = validTemplate({ tools: ['read', 'edit'] })
    const engine = new AgentEngine({ templates: () => templates })

    const health = await engine.health()
    expect(health.status).toBe('degraded')
    expect((health.details as Record<string, unknown>).readonlySafetyReady).toBe(false)

    const bench = await engine.benchmark()
    const benchDetails = bench.details as Record<string, unknown>
    const checks = benchDetails.checks as Array<{ name: string; passed: boolean }>
    expect(checks.find((check) => check.name === 'readonly_safety')?.passed).toBe(false)
  })

  it('benchmarks all agent capability probes and reports measured results', async () => {
    const engine = new AgentEngine({ templates: routingTemplates })
    const bench = await engine.benchmark()
    expect(bench.successRate).toBe(1)
    expect((bench.details as Record<string, unknown>).measured).toBe(true)
  })
})

describe('Remaining engine lifecycle probes', () => {
  it('degrades ShadowEngine when isolation is unverified', async () => {
    const shadow = new ShadowEngine({ checkIsolation: () => false })
    expect((await shadow.health()).status).toBe('degraded')
  })

  it('degrades ModelEngine without a primary credential', async () => {
    const model = new ModelEngine({
      providerKeys: () => ['colibri'],
      hasKey: (key) => key === 'colibri',
      primary: 'nvidia',
      fallback: 'colibri',
    })
    expect((await model.health()).status).toBe('degraded')
  })

  it('LedgerEngine benchmark includes integrity checks', async () => {
    const ledger = new LedgerEngine({
      entryCount: () => 3,
      integrityOk: () => false,
    })
    const bench = await ledger.benchmark()
    expect(bench.successRate).toBe(0)
    expect((bench.details as Record<string, unknown>).integrityChecks).toBe(0)
  })

  it('refused upgrade and rollback responses do not claim success', async () => {
    const registry = new EngineRegistry()
    registry.register(new AgentEngine())
    const app = new Hono()
    mountEngineRoutes(app as unknown as Hono<{ Variables: { requestId: string } }>, { registry })

    const upgradeRes = await app.fetch(
      new Request('http://x/engines/agent/upgrade', { method: 'POST' }),
    )
    expect(upgradeRes.status).toBe(409)
    const upgradeJson = (await upgradeRes.json()) as { ok: boolean }
    expect(upgradeJson.ok).toBe(false)

    const rollbackRes = await app.fetch(
      new Request('http://x/engines/agent/rollback', { method: 'POST' }),
    )
    expect(rollbackRes.status).toBe(409)
    const rollbackJson = (await rollbackRes.json()) as { ok: boolean; rolledBack: boolean }
    expect(rollbackJson.ok).toBe(false)
    expect(rollbackJson.rolledBack).toBe(false)
  })

  it('EvolutionEngine upgrade route stages and accepts a verified candidate', async () => {
    const registry = new EngineRegistry()
    registry.register(new EvolutionEngine())
    registry.setArtifactVerifier(() => ({ ok: true }))
    const app = new Hono()
    mountEngineRoutes(app as unknown as Hono<{ Variables: { requestId: string } }>, { registry })

    const res = await app.fetch(
      new Request('http://x/engines/evolution/upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          candidate: {
            proposalId: 'proposal-1',
            patchHash: '0123456789abcdef',
            verification: {
              verified: true,
              provenance: 'ci-verified',
            },
            targetFiles: ['packages/server/src/evolution/candidate.ts'],
          },
        }),
      }),
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean; upgrade: { upgraded: boolean } }
    expect(json.ok).toBe(true)
    expect(json.upgrade.upgraded).toBe(true)
  })
})

describe('LearningEngine capability probes', () => {
  it('reports module availability and scheduler state as measured health', async () => {
    const engine = new LearningEngine({
      schedulerStatus: () => ({ started: true, running: [] }),
      skillSynthesizerAvailable: () => true,
    })
    const health = await engine.health()
    expect(['healthy', 'degraded']).toContain(health.status)
    const details = health.details as Record<string, unknown>
    expect(details.scheduler).toBe(true)
    expect(details.knowledge).toBe(true)
    expect(details.online).toBe(true)
    expect(details.usage).toBe(true)
    expect(details.improvement).toBe(true)
    expect(details.skillSynthesizer).toBe(true)
  })

  it('degrades when the scheduler status probe throws', async () => {
    const engine = new LearningEngine({
      schedulerStatus: () => {
        throw new Error('scheduler unavailable')
      },
      skillSynthesizerAvailable: () => true,
    })
    const health = await engine.health()
    expect(health.status).toBe('degraded')
    expect(health.message).toContain('scheduler unavailable')
  })

  it('degrades when the scheduler is stopped', async () => {
    const engine = new LearningEngine({
      schedulerStatus: () => ({ started: false, running: [] }),
      skillSynthesizerAvailable: () => true,
    })
    const health = await engine.health()
    expect(health.status).toBe('degraded')
    expect(health.message).toContain('scheduler=stopped')
  })

  it('benchmarks real learning capability probes', async () => {
    const engine = new LearningEngine({
      schedulerStatus: () => ({ started: true, running: [] }),
      skillSynthesizerAvailable: () => true,
    })
    const bench = await engine.benchmark()
    expect(bench.successRate).toBeGreaterThan(0)
    expect(bench.successRate).toBeLessThanOrEqual(1)
    const details = bench.details as Record<string, unknown>
    expect(details.measured).toBe(true)
    expect(Array.isArray(details.checks)).toBe(true)
  })
})

describe('engines registry', () => {
  it('lists 15 engines including flagship initiatives', () => {
    const r = buildRegistry()
    expect(r.count()).toBe(15)
    const ids = r.ids().sort()
    expect(ids).toEqual(
      [
        'agent',
        'evaluation',
        'evolution',
        'learning',
        'ledger',
        'memory',
        'model',
        'patch',
        'planning',
        'research',
        'retrieval',
        'security',
        'self-healing',
        'shadow',
        'tool',
      ].sort(),
    )
  })

  it('healthAll returns 15 reports', async () => {
    const r = buildRegistry()
    const health = await r.healthAll()
    expect(Object.keys(health).length).toBe(15)
    for (const id of r.ids()) {
      expect(health[id]).toBeDefined()
      expect(['healthy', 'degraded', 'unhealthy']).toContain(health[id].status)
      expect(health[id].id).toBe(id)
    }
    // model primary is nvidia
    expect(health['model'].details).toBeDefined()
    const det = health['model'].details as Record<string, unknown>
    expect(det.primary).toBe('nvidia')
    expect(det.fallback).toBe('colibri')

    // evolution, shadow, patch, self-healing engines are healthy
    expect(health['evolution'].status).toBe('healthy')
    expect(health['shadow'].status).toBe('healthy')
    expect(health['patch'].status).toBe('healthy')
    expect(health['self-healing'].status).toBe('healthy')
  })

  it('benchmarkAll + upgrade/rollback', async () => {
    const r = buildRegistry()
    const bench = await r.benchmarkAll()
    expect(Object.keys(bench).length).toBe(15)
    const before = r.get('agent')!.version
    const up = await r.upgrade('agent')
    expect(up.upgraded).toBe(false)
    expect(up.fromVersion).toBe(before)
    expect(up.toVersion).toBe(before)
    expect(r.get('agent')!.version).toBe(before)
    await r.rollback('agent')
    expect(r.get('agent')!.version).toBe(before)
  })

  it('GET /engines 200 via Hono fetch', async () => {
    const r = buildRegistry()
    const app = new Hono()
    mountEngineRoutes(app as unknown as Hono<{ Variables: { requestId: string } }>, { registry: r })
    let res = await app.fetch(new Request('http://x/engines'))
    expect(res.status).toBe(200)
    const j = (await res.json()) as {
      ok: boolean
      count: number
      engines: Array<{ id: string }>
      primary: string
    }
    expect(j.ok).toBe(true)
    expect(j.count).toBe(15)
    expect(j.engines.length).toBe(15)
    expect(j.primary).toBe('openrouter')
    // GET /engines/:id/health
    res = await app.fetch(new Request('http://x/engines/agent/health'))
    expect(res.status).toBe(200)
    const hj = (await res.json()) as { ok: boolean; health: { id: string } }
    expect(hj.ok).toBe(true)
    expect(hj.health.id).toBe('agent')

    // GET /engines/registry/health — rolls up honestly from governed member engines
    const memberHealth = await r.healthAll()
    const expectedRegistryStatus = Object.values(memberHealth).some(
      (h) => h.status === 'unhealthy' || h.status === 'degraded',
    )
      ? 'degraded'
      : 'healthy'
    res = await app.fetch(new Request('http://x/engines/registry/health'))
    expect(res.status).toBe(200)
    const rhj = (await res.json()) as {
      ok: boolean
      health: { id: string; status: string; capabilities: string[] }
    }
    expect(rhj.ok).toBe(true)
    expect(rhj.health.id).toBe('registry')
    expect(rhj.health.status).toBe(expectedRegistryStatus)
    expect(rhj.health.capabilities).toContain('registry-core')

    // GET /engines/health
    res = await app.fetch(new Request('http://x/engines/health'))
    expect(res.status).toBe(200)
    const allH = (await res.json()) as {
      ok: boolean
      count: number
      health: Record<string, { id: string; status: string }>
    }
    expect(allH.ok).toBe(true)
    expect(allH.count).toBe(15)
    expect(allH.health.registry).toBeDefined()
    const hasMemberIssue = Object.entries(allH.health).some(
      ([k, v]) => k !== 'registry' && (v.status === 'unhealthy' || v.status === 'degraded'),
    )
    expect(allH.health.registry.status).toBe(hasMemberIssue ? 'degraded' : 'healthy')

    // POST /engines/:id/benchmark
    res = await app.fetch(new Request('http://x/engines/model/benchmark', { method: 'POST' }))
    expect(res.status).toBe(200)
    // POST /engines/:id/upgrade refuses an unverified engine artifact
    res = await app.fetch(new Request('http://x/engines/agent/upgrade', { method: 'POST' }))
    expect(res.status).toBe(409)
    const upgradeJson = (await res.json()) as {
      upgrade: { upgraded: boolean; reason?: string }
    }
    expect(upgradeJson.upgrade.upgraded).toBe(false)
    expect(upgradeJson.upgrade.reason).toContain('no governance verifier')
    // POST /engines/:id/rollback
    const verBefore = r.get('tool')!.version
    res = await app.fetch(new Request('http://x/engines/tool/rollback', { method: 'POST' }))
    expect(res.status).toBe(409)
    expect(r.get('tool')!.version).toBe(verBefore)
  })
})

describe('PatchEngine rollback safety', () => {
  it('refuses cosmetic upgrades and does not restore snapshots without a prior upgrade', async () => {
    const shouldRestore = false
    const patch = new PatchEngine({
      rollbackLatestSnapshot: async () => shouldRestore,
    })
    const registry = new EngineRegistry()
    registry.register(patch)

    const app = new Hono()
    mountEngineRoutes(app as unknown as Hono<{ Variables: { requestId: string } }>, { registry })

    const initialVersion = patch.version
    const upgraded = await registry.upgrade('patch')
    expect(upgraded.upgraded).toBe(false)
    expect(upgraded.reason).toContain('no governance verifier')
    expect(patch.version).toBe(initialVersion)

    await registry.rollback('patch')
    expect(patch.version).toBe(initialVersion)
    expect(shouldRestore).toBe(false)

    const upgradeRes = await app.fetch(
      new Request('http://x/engines/patch/upgrade', { method: 'POST' }),
    )
    expect(upgradeRes.status).toBe(409)

    const rollbackRes = await app.fetch(
      new Request('http://x/engines/patch/rollback', { method: 'POST' }),
    )
    expect(rollbackRes.status).toBe(409)
    expect(patch.version).toBe(initialVersion)
  })

  it('removes temporary directories created by health() and benchmark()', async () => {
    const { readdirSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const dir = tmpdir()
    const beforeHealth = new Set(
      readdirSync(dir).filter((name) => name.startsWith('mira-patch-health-')),
    )
    const beforeBench = new Set(
      readdirSync(dir).filter((name) => name.startsWith('mira-patch-bench-')),
    )

    const patch = new PatchEngine({
      snapshotCount: () => {
        throw new Error('snapshot db unavailable')
      },
    })
    const health = await patch.health()
    expect(health.status).toBe('degraded')
    const bench = await patch.benchmark()
    expect(bench.successRate).toBe(1)

    const afterHealth = readdirSync(dir).filter(
      (name) => name.startsWith('mira-patch-health-') && !beforeHealth.has(name),
    )
    const afterBench = readdirSync(dir).filter(
      (name) => name.startsWith('mira-patch-bench-') && !beforeBench.has(name),
    )
    expect(afterHealth).toEqual([])
    expect(afterBench).toEqual([])
  })
})

describe('LedgerEngine integrity verification', () => {
  it('treats missing integrityOk callback as unverified and does not claim tamperEvident', async () => {
    const ledger = new LedgerEngine({ entryCount: () => 5 })
    const report = await ledger.health()
    expect(report.status).toBe('degraded')
    expect(report.message).toContain('unverified')
    expect(report.message).not.toContain('integrity=verified')
    const det = report.details as Record<string, unknown>
    expect(det.entries).toBe(5)
    expect(det.integrity).toBe('unverified')
    expect(det.tamperEvident).toBe(false)
  })

  it('reports healthy and tamperEvident=true only when integrityOk returns true', async () => {
    const ledger = new LedgerEngine({ entryCount: () => 3, integrityOk: () => true })
    const report = await ledger.health()
    expect(report.status).toBe('healthy')
    expect(report.message).toContain('integrity=verified')
    const det = report.details as Record<string, unknown>
    expect(det.integrity).toBe('verified')
    expect(det.tamperEvident).toBe(true)
  })

  it('reports degraded and tamperEvident=false when integrityOk returns false or throws', async () => {
    const failing = new LedgerEngine({ entryCount: () => 2, integrityOk: () => false })
    const failReport = await failing.health()
    expect(failReport.status).toBe('degraded')
    expect((failReport.details as Record<string, unknown>).integrity).toBe('failed')
    expect((failReport.details as Record<string, unknown>).tamperEvident).toBe(false)

    const throwing = new LedgerEngine({
      entryCount: () => 2,
      integrityOk: () => {
        throw new Error('corrupt hash chain')
      },
    })
    const throwReport = await throwing.health()
    expect(throwReport.status).toBe('degraded')
    expect(throwReport.message).toContain('corrupt hash chain')
    expect((throwReport.details as Record<string, unknown>).integrity).toBe('failed')
    expect((throwReport.details as Record<string, unknown>).tamperEvident).toBe(false)
  })

  it('integrates with ImprovementLedger.verifyIntegrity() and detects tampering', async () => {
    const { createDatabase } = await import('../storage/db.js')
    const { Bus } = await import('../bus/index.js')
    const { ImprovementLedger } = await import('../evolution/ledger.js')
    const db = createDatabase(':memory:')
    const bus = new Bus()
    const realLedger = new ImprovementLedger(
      db as unknown as import('../storage/db.js').MiraDB,
      bus,
    )
    realLedger.remember({
      id: 'prop_1',
      proposal: {
        id: 'prop_1',
        title: 'Test proposal',
        type: 'fix',
        risk: 'low',
        priority: 'P1',
        affectedEngine: 'patch',
        evidence: {},
        expectedImpact: 'none',
        cause: 'test',
        confidence: 0.9,
        createdAt: Date.now(),
        createdBy: 'test',
        rollbackPlan: { strategy: 'snapshot', steps: ['revert'], lossless: true },
      },
      verdict: 'verified',
      evidence: {},
    })

    const engine = new LedgerEngine({
      entryCount: () => realLedger.count(),
      integrityOk: () => realLedger.verifyIntegrity().valid,
    })

    const okReport = await engine.health()
    expect(okReport.status).toBe('healthy')
    expect((okReport.details as Record<string, unknown>).tamperEvident).toBe(true)

    db.sqlite.exec('DROP TRIGGER evolution_ledger_events_no_update')
    db.sqlite.prepare(`UPDATE evolution_ledger_events SET event_hash = 'tampered'`).run()
    const badReport = await engine.health()
    expect(badReport.status).toBe('degraded')
    expect((badReport.details as Record<string, unknown>).tamperEvident).toBe(false)
    expect((badReport.details as Record<string, unknown>).integrity).toBe('failed')
    db.sqlite.close()
  })
})

describe('MemoryEngine and RetrievalEngine non-mutating probes', () => {
  it('does not create fresh MIRA_MEMORY_DIR or files during health/benchmark and detects unreadable or non-regular paths', async () => {
    const {
      mkdtempSync,
      rmSync,
      existsSync,
      readdirSync,
      mkdirSync,
      writeFileSync,
      chmodSync,
      symlinkSync,
    } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')

    const prevDir = process.env.MIRA_MEMORY_DIR
    const sandbox = mkdtempSync(join(tmpdir(), 'mira-mem-probe-'))
    const memory = new MemoryEngine()
    const retrieval = new RetrievalEngine()

    try {
      // 1. Completely non-existent MIRA_MEMORY_DIR stays absent
      const absentDir = join(sandbox, 'nonexistent-store')
      process.env.MIRA_MEMORY_DIR = absentDir
      const memFresh = await memory.health()
      const retFresh = await retrieval.health()
      expect(existsSync(absentDir)).toBe(false)
      expect(memFresh.status).toBe('degraded')
      expect(memFresh.message).toContain('fresh')
      expect(retFresh.status).toBe('degraded')
      expect(retFresh.message).toContain('fresh')

      const memFreshBench = await memory.benchmark()
      const retFreshBench = await retrieval.benchmark()
      expect(existsSync(absentDir)).toBe(false)
      expect(memFreshBench.successRate).toBe(0)
      expect(retFreshBench.successRate).toBe(0)
      expect((memFreshBench.details as Record<string, unknown>).measured).toBe(false)
      expect((retFreshBench.details as Record<string, unknown>).measured).toBe(false)

      // 2. Empty existing MIRA_MEMORY_DIR remains empty
      const emptyDir = join(sandbox, 'empty-store')
      mkdirSync(emptyDir)
      process.env.MIRA_MEMORY_DIR = emptyDir
      expect((await memory.health()).status).toBe('degraded')
      expect((await retrieval.health()).status).toBe('degraded')
      expect(readdirSync(emptyDir)).toEqual([])

      // 3. MIRA_MEMORY_DIR pointing to a regular file (non-directory) is degraded
      const fileAsDir = join(sandbox, 'not-a-dir')
      writeFileSync(fileAsDir, 'oops', 'utf-8')
      process.env.MIRA_MEMORY_DIR = fileAsDir
      expect((await memory.health()).status).toBe('degraded')
      expect((await retrieval.health()).status).toBe('degraded')

      // 4. Non-regular store path (directory at episodic_memory.jsonl) is degraded
      const nonRegularStore = join(sandbox, 'non-regular-store')
      mkdirSync(nonRegularStore)
      mkdirSync(join(nonRegularStore, 'episodic_memory.jsonl'))
      process.env.MIRA_MEMORY_DIR = nonRegularStore
      const nonRegMem = await memory.health()
      const nonRegRet = await retrieval.health()
      expect(nonRegMem.status).toBe('degraded')
      expect(nonRegMem.message).toContain('not a regular file')
      expect(nonRegRet.status).toBe('degraded')
      expect(nonRegRet.message).toContain('not a regular file')

      // 5. Broken symlink at episodic_memory.jsonl is degraded
      const symlinkStore = join(sandbox, 'symlink-store')
      mkdirSync(symlinkStore)
      symlinkSync(join(sandbox, 'missing-target'), join(symlinkStore, 'episodic_memory.jsonl'))
      process.env.MIRA_MEMORY_DIR = symlinkStore
      expect((await memory.health()).status).toBe('degraded')
      expect((await retrieval.health()).status).toBe('degraded')

      // 6. Unreadable file (mode 000) is degraded. POSIX mode bits do not deny
      // access on Windows — chmodSync(0o000) still leaves the file readable — so
      // this probe is only meaningful on POSIX platforms and is skipped on win32.
      if (process.platform !== 'win32') {
        const unreadableStore = join(sandbox, 'unreadable-store')
        mkdirSync(unreadableStore)
        const unreadableEp = join(unreadableStore, 'episodic_memory.jsonl')
        writeFileSync(unreadableEp, '', 'utf-8')
        chmodSync(unreadableEp, 0o000)
        process.env.MIRA_MEMORY_DIR = unreadableStore
        try {
          const unrdMem = await memory.health()
          const unrdRet = await retrieval.health()
          expect(unrdMem.status).toBe('degraded')
          expect(unrdRet.status).toBe('degraded')
          expect((unrdMem.details as Record<string, unknown>).hasEpisodic).toBe(false)
        } finally {
          chmodSync(unreadableEp, 0o600)
        }
      }

      // 7. Valid populated store reports healthy and measures benchmark
      const validStore = join(sandbox, 'valid-store')
      const { MemoryController } = await import('../memory/memory_controller.js')
      const mc = new MemoryController({ memoryDir: validStore })
      const { SYSTEM_MEMORY_SCOPE } = await import('../memory/scope.js')
      await mc.store_experience('health probe', 'run check', 'ok', SYSTEM_MEMORY_SCOPE, 'system')
      process.env.MIRA_MEMORY_DIR = validStore
      expect((await memory.health()).status).toBe('healthy')
      expect((await retrieval.health()).status).toBe('healthy')
      const validMemBench = await memory.benchmark()
      const validRetBench = await retrieval.benchmark()
      expect(validMemBench.successRate).toBe(1)
      expect(validRetBench.successRate).toBe(1)
      expect((validMemBench.details as Record<string, unknown>).measured).toBe(true)
      expect((validRetBench.details as Record<string, unknown>).measured).toBe(true)
      // 8. ensureMemoryStorage initializes a fresh store cleanly without mutating probes directly
      const startupStore = join(sandbox, 'startup-store')
      process.env.MIRA_MEMORY_DIR = startupStore
      expect((await memory.health()).status).toBe('degraded')
      expect((await retrieval.health()).status).toBe('degraded')

      const { ensureMemoryStorage } = await import('../memory/memory_controller.js')
      const probe = ensureMemoryStorage()
      expect(probe.errors).toEqual([])
      expect(probe.hasEpisodic).toBe(true)
      expect(probe.hasSemantic).toBe(true)
      expect((await memory.health()).status).toBe('healthy')
      expect((await retrieval.health()).status).toBe('healthy')
      expect((await memory.benchmark()).successRate).toBe(1)
      expect((await retrieval.benchmark()).successRate).toBe(1)
    } finally {
      if (prevDir === undefined) delete process.env.MIRA_MEMORY_DIR
      else process.env.MIRA_MEMORY_DIR = prevDir
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})

describe('PlanningEngine and ShadowEngine benchmark measurement accuracy', () => {
  it('PlanningEngine does not infer success from a truthy stub export and ShadowBenchmark excludes unmeasured reports', async () => {
    const { ShadowBenchmark } = await import('../shadow/benchmark.js')
    const stubPlanning = new PlanningEngine({
      loadTodoModule: async () => ({
        tool: { name: 'truthy-stub' },
        default: { name: 'truthy-stub' },
      }),
    })
    const health = await stubPlanning.health()
    expect(health.status).toBe('degraded')

    const stubBench = await stubPlanning.benchmark()
    expect(stubBench.successRate).toBe(0)
    expect((stubBench.details as Record<string, unknown>).measured).toBe(false)
    expect((stubBench.details as Record<string, unknown>).unavailable).toBe(true)

    const reg = new EngineRegistry()
    reg.register(stubPlanning)
    reg.register(new ToolEngine({ count: () => 22 }))
    const sb = new ShadowBenchmark()
    const agg = await sb.benchmarkAll(reg, 'planning')
    // ToolEngine measured 1.0; unmeasured stubPlanning (0) must be excluded from aggregation
    expect(agg.aggregated.production.successRate).toBe(1)

    // Real PlanningEngine executes planning workload and reports measured=true
    const realPlanning = new PlanningEngine()
    const realBench = await realPlanning.benchmark()
    expect((realBench.details as Record<string, unknown>).measured).toBe(true)
    expect(realBench.successRate).toBe(1)
  })

  it('ShadowEngine reports unavailable when unmeasured and reflects changed/failed measurements', async () => {
    const { ShadowBenchmark } = await import('../shadow/benchmark.js')

    const unmeasured = new ShadowEngine()
    const unmBench = await unmeasured.benchmark()
    expect(unmBench.successRate).toBe(0)
    expect(unmBench.latencyMs).toBe(0)
    expect((unmBench.details as Record<string, unknown>).measured).toBe(false)
    expect((unmBench.details as Record<string, unknown>).unavailable).toBe(true)

    const reg = new EngineRegistry()
    reg.register(unmeasured)
    const sb = new ShadowBenchmark()
    const unmAgg = await sb.benchmarkAll(reg, 'shadow')
    expect(unmAgg.aggregated.production.successRate).toBe(0)

    let currentMeasurements = [
      {
        baseline: {
          latencyMs: 100,
          successRate: 0.9,
          costPerTask: 0.1,
          regressionRate: 0.02,
          securityViolations: 0,
          securityPassed: true,
        },
        candidate: {
          latencyMs: 80,
          successRate: 0.95,
          costPerTask: 0.09,
          regressionRate: 0.01,
          securityViolations: 0,
          securityPassed: true,
        },
        latencyMs: 80,
      },
    ]
    const measured = new ShadowEngine({
      getMeasurements: () => currentMeasurements,
    })
    const passBench = await measured.benchmark()
    expect((passBench.details as Record<string, unknown>).measured).toBe(true)
    expect(passBench.successRate).toBe(1)
    expect(passBench.latencyMs).toBe(80)

    // Failing measurement (regression + security violation + high latency) changes report
    currentMeasurements = [
      ...currentMeasurements,
      {
        baseline: {
          latencyMs: 100,
          successRate: 0.9,
          costPerTask: 0.1,
          regressionRate: 0.02,
          securityViolations: 0,
          securityPassed: true,
        },
        candidate: {
          latencyMs: 250,
          successRate: 0.6,
          costPerTask: 0.25,
          regressionRate: 0.15,
          securityViolations: 1,
          securityPassed: false,
        },
        latencyMs: 250,
      },
    ]
    const mixedBench = await measured.benchmark()
    expect((mixedBench.details as Record<string, unknown>).measured).toBe(true)
    expect(mixedBench.successRate).toBe(0.5)
    expect(mixedBench.latencyMs).toBe(165)
  })
})

describe('Engine hardening: auth/RBAC, bus events, persistence, and dynamic primary', () => {
  it('ModelEngine stays healthy with openrouter primary when credential exists', async () => {
    const model = new ModelEngine({
      providerKeys: () => ['openrouter', 'colibri'],
      hasKey: (k) => k === 'openrouter',
      primary: 'openrouter',
      fallback: 'colibri',
    })
    const health = await model.health()
    expect(health.status).toBe('healthy')
    expect((health.details as Record<string, unknown>).primary).toBe('openrouter')
    const bench = await model.benchmark()
    expect(bench.successRate).toBe(1)
    expect((bench.details as Record<string, unknown>).primary).toBe('openrouter')
  })

  it('persists verified upgrade and rollback state across EngineRegistry restarts', async () => {
    const { createDatabase } = await import('../storage/db.js')
    const { createSqliteEngineStateStore } = await import('./state-store.js')
    const db = createDatabase(':memory:')
    try {
      const store = createSqliteEngineStateStore(db as unknown as import('../storage/db.js').MiraDB)
      const reg1 = new EngineRegistry()
      reg1.setStateStore(store)
      reg1.register(new AgentEngine())
      reg1.setArtifactVerifier(() => ({ ok: true }))

      const up = await reg1.upgrade('agent', {
        proposalId: 'prop_persist_1',
        patchHash: '0123456789abcdef',
        verification: { verified: true, provenance: 'measured' },
        targetFiles: ['packages/server/src/agents/templates.ts'],
      })
      expect(up.upgraded).toBe(true)
      expect(reg1.get('agent')!.version).toBe('0.1.1')

      // Simulate restart with fresh registry and engine instance
      const reg2 = new EngineRegistry()
      reg2.setStateStore(store)
      reg2.register(new AgentEngine())
      expect(reg2.get('agent')!.version).toBe('0.1.1')
      expect(reg2.priorOf('agent')).toBe('0.1.0')

      await reg2.rollback('agent')
      expect(reg2.get('agent')!.version).toBe('0.1.0')
      expect(reg2.priorOf('agent')).toBeUndefined()
    } finally {
      db.sqlite.close()
    }
  })

  it('enforces auth/RBAC, emits Bus events, and serves dynamic routing info', async () => {
    const { Bus } = await import('../bus/index.js')
    const bus = new Bus()
    const seen: string[] = []
    bus.subscribeAll((ev) => seen.push(ev.type))

    const registry = new EngineRegistry()
    registry.register(new AgentEngine())
    registry.setArtifactVerifier(async () => ({ ok: true }))

    const tokens: Record<string, { owner: string; role: 'viewer' | 'operator' | 'admin' }> = {
      'tok-viewer': { owner: 'v', role: 'viewer' },
      'tok-op': { owner: 'o', role: 'operator' },
      'tok-admin': { owner: 'a', role: 'admin' },
    }
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountEngineRoutes(app, {
      registry,
      bus,
      requireAuth: true,
      resolveOwner: (tok) => tokens[tok]?.owner,
      resolveRole: (tok) => tokens[tok]?.role ?? 'viewer',
      getRoutingInfo: () => ({ primary: 'google', fallback: 'colibri' }),
    })

    // Unauthenticated rejected
    expect((await app.request('/engines')).status).toBe(401)

    // Viewer can read, cannot benchmark or upgrade
    const listRes = await app.request('/engines', {
      headers: { Authorization: 'Bearer tok-viewer' },
    })
    expect(listRes.status).toBe(200)
    expect(((await listRes.json()) as { primary: string }).primary).toBe('google')
    expect(
      (
        await app.request('/engines/agent/benchmark', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-viewer' },
        })
      ).status,
    ).toBe(403)

    // Operator can benchmark, cannot upgrade/rollback
    expect(
      (
        await app.request('/engines/agent/benchmark', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-op' },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request('/engines/agent/upgrade', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer tok-op',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            candidate: {
              proposalId: 'prop_auth',
              patchHash: '0123456789abcdef',
              verification: { verified: true, provenance: 'measured' },
              targetFiles: ['packages/server/src/agents/templates.ts'],
            },
          }),
        })
      ).status,
    ).toBe(403)

    // Admin can upgrade atomically and roll back
    expect(
      (
        await app.request('/engines/agent/upgrade', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer tok-admin',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            candidate: {
              proposalId: 'prop_auth',
              patchHash: '0123456789abcdef',
              verification: { verified: true, provenance: 'measured' },
              targetFiles: ['packages/server/src/agents/templates.ts'],
            },
          }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request('/engines/agent/rollback', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-admin' },
        })
      ).status,
    ).toBe(200)

    expect(seen).toContain('engine.benchmark')
    expect(seen).toContain('engine.upgrade')
    expect(seen).toContain('engine.rollback')
  })
})

describe('Intelligence engine benchmarks', () => {
  it('ResearchEngine benchmarks full injection-block and retention matrix', async () => {
    const engine = new ResearchEngine()
    const bench = await engine.benchmark()
    const details = bench.details as Record<string, unknown>
    expect(details.measured).toBe(true)
    expect(details.mode).toBe('sanitizer-matrix')
    expect(details.iterations).toBe(7)
    expect(bench.successRate).toBe(1)
  })
})

describe('Engine diagnostics & readonly bash allowlist', () => {
  it('marks AgentEngine healthy when plan uses PLAN_BASH_ALLOWLIST and returns empty failingChecks', async () => {
    const registry = new EngineRegistry()
    registry.register(new AgentEngine())
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountEngineRoutes(app, { registry, requireAuth: false })

    const singleRes = await app.request('/engines/agent/health')
    expect(singleRes.status).toBe(200)
    const single = (await singleRes.json()) as {
      ok: boolean
      health: {
        status: string
        checks: Array<{ name: string; passed: boolean }>
        failingChecks: Array<{ name: string; detail: string }>
        remediation: string[]
      }
    }
    expect(single.health.status).toBe('healthy')
    expect(single.health.failingChecks).toEqual([])
    expect(single.health.remediation).toEqual([])
    expect(single.health.checks.some((c) => c.name === 'readonly_safety' && c.passed)).toBe(true)

    const allRes = await app.request('/engines/health')
    expect(allRes.status).toBe(200)
    const all = (await allRes.json()) as {
      health: Record<
        string,
        {
          status: string
          checks: Array<{ name: string; passed: boolean }>
          failingChecks: Array<{ name: string; detail: string }>
          remediation: string[]
        }
      >
    }
    expect(all.health.agent?.status).toBe('healthy')
    expect(all.health.registry?.status).toBe('healthy')
    expect(all.health.registry?.failingChecks).toEqual([])
  })

  it('flags readonly agent with un-allowlisted bash command and surfaces failingChecks + remediation hints', async () => {
    const unsafeAgent = new AgentEngine({
      templates: () => ({
        general: {
          system: 'General assistant agent template for routing validation.',
          description: 'Generalist',
          tools: ['read', 'grep', 'glob'],
          permissions: 'standard',
        },
        coder: {
          system: 'Coder implementation agent template for routing validation.',
          description: 'Coder',
          tools: ['read', 'write', 'edit', 'bash'],
          permissions: 'standard',
        },
        reviewer: {
          system: 'Reviewer verification agent template for routing validation.',
          description: 'Reviewer',
          tools: ['read', 'grep', 'glob'],
          permissions: 'readonly',
        },
        researcher: {
          system: 'Researcher synthesis agent template for routing validation.',
          description: 'Researcher',
          tools: ['read', 'grep', 'glob'],
          permissions: 'readonly',
        },
        explorer: {
          system: 'Explorer codebase discovery subagent template.',
          description: 'Explorer',
          tools: ['read', 'grep', 'glob'],
          permissions: 'readonly',
        },
        fixer: {
          system: 'Fixer remediation subagent template.',
          description: 'Fixer',
          tools: ['read', 'write', 'edit'],
          permissions: 'standard',
        },
        plan: {
          system: 'Readonly planner attempting unsafe shell command.',
          description: 'Unsafe readonly planner',
          tools: ['read', 'bash'],
          permissions: 'readonly',
          bashAllowlist: ['rm -rf /'],
        },
      }),
    })

    const registry = new EngineRegistry()
    registry.register(unsafeAgent)
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountEngineRoutes(app, { registry, requireAuth: false })

    const res = await app.request('/engines/agent/health')
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      health: {
        status: string
        failingChecks: Array<{ name: string; detail: string }>
        remediation: string[]
      }
    }
    expect(json.health.status).toBe('degraded')
    expect(json.health.failingChecks.some((f) => f.name === 'readonly_safety')).toBe(true)
    expect(json.health.remediation.some((r) => r.includes('PLAN_BASH_ALLOWLIST'))).toBe(true)
  })
})
