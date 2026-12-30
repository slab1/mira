import { describe, test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { EvolutionObserver } from './observer.js'
import { ImprovementLedger } from './ledger.js'
import { SystemRollbackManager } from './system-rollback.js'
import { EvolutionCoordinator } from './coordinator.js'
import { mountEvolutionRoutes } from '../routes/evolution.js'
import { measureVariant } from '../shadow/variant-benchmark.js'
import { diagnoseWithCapability } from './diagnosis.js'
import { summarizeEvidenceWithCapability } from './observer.js'
import { computeEvolutionRoiFromRows, findPruningCandidates } from './roi-analytics.js'
import { computeDriftFingerprint, FailureReplayRegistry } from './drift-replay.js'
import { compareGoldenReports, loadGoldenSuite, runGoldenSuite } from '../shadow/golden-suite.js'
import {
  buildEvolutionPreferencePairs,
  deduplicateTrainingRecords,
  pseudonymizeSessionId,
  type TrainingRecord,
} from '../learning/training-export.js'

describe('evolution capability slot wiring', () => {
  test('diagnoseWithCapability invokes classify slot when heuristic confidence is low and fails soft', async () => {
    let seenSlot: string | undefined
    const res = await diagnoseWithCapability(
      {
        failure: 'intermittent anomaly in pipeline stage',
        evidence: { detail: 'unexpected empty response' },
        timestamp: Date.now(),
      },
      {
        gateway: {
          complete: async (opts) => {
            seenSlot = opts.slot
            return {
              text: JSON.stringify({
                cause: 'gateway timeout during retry',
                affectedEngine: 'gateway',
                confidence: 0.88,
              }),
            }
          },
        },
      },
    )
    expect(seenSlot).toBe('classify')
    expect(res.affectedEngine).toBe('gateway')
    expect(res.confidence).toBeCloseTo(0.88, 2)

    const fallback = await diagnoseWithCapability(
      {
        failure: 'obscure failure',
        evidence: {},
        timestamp: Date.now(),
      },
      {
        gateway: {
          complete: async () => {
            throw new Error('offline')
          },
        },
      },
    )
    expect(fallback.affectedEngine).toBe('unknown')
  })

  test('summarizeEvidenceWithCapability compacts oversized JSON via compact slot', async () => {
    let seenSlot: string | undefined
    const bigEvidence = { logs: 'error line\n'.repeat(600) }
    const compacted = (await summarizeEvidenceWithCapability(
      bigEvidence,
      {
        complete: async (opts) => {
          seenSlot = opts.slot
          return { text: '600 repeated error lines in worker log' }
        },
      },
      500,
    )) as { compacted?: boolean; summary?: string }
    expect(seenSlot).toBe('compact')
    expect(compacted.compacted).toBe(true)
    expect(compacted.summary).toContain('600 repeated')
  })
})

describe('training export deduplication & DPO preference pairs', () => {
  test('deduplicates identical normalized message records', () => {
    const rec: TrainingRecord = {
      session_id: 's1',
      approved: true,
      messages: [
        { role: 'user', content: 'Fix the failing test' },
        { role: 'assistant', content: 'Updated assertion' },
      ],
    }
    const { records, duplicatesRemoved } = deduplicateTrainingRecords([
      rec,
      { ...rec, session_id: 's2' },
      {
        session_id: 's3',
        approved: true,
        messages: [{ role: 'user', content: 'Different prompt' }],
      },
    ])
    expect(records).toHaveLength(2)
    expect(duplicatesRemoved).toBe(1)
  })

  test('builds redacted DPO pairs matching PROMOTED vs REJECTED/ROLLED_BACK cycles', () => {
    const pairs = buildEvolutionPreferencePairs([
      {
        cycleId: 'c_win',
        failure: 'TypeError in auth handler',
        targetFile: 'packages/server/src/auth.ts',
        patch: '+ safe check',
        state: 'PROMOTED',
      },
      {
        cycleId: 'c_lose',
        failure: 'TypeError in auth handler',
        targetFile: 'packages/server/src/auth.ts',
        patch: '+ broken check with sk-12345678901234567890123456',
        state: 'ROLLED_BACK',
      },
    ])
    expect(pairs).toHaveLength(1)
    expect(pairs[0].chosen_cycle).toBe(pseudonymizeSessionId('c_win'))
    expect(pairs[0].rejected_cycle).toBe(pseudonymizeSessionId('c_lose'))
    expect(pairs[0].rejected).not.toContain('sk-12345678901234567890123456')
  })
})

describe('ROI analytics, pruning recommendations & drift replay', () => {
  test('computes evolution ROI metrics and pruning recommendations', () => {
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const roi = computeEvolutionRoiFromRows(
      [
        { state: 'PROMOTED', created_at: now - 5 * day, updated_at: now - 5 * day + 2_000 },
        { state: 'PROMOTED', created_at: now - 2 * day, updated_at: now - 2 * day + 4_000 },
        { state: 'ROLLED_BACK', created_at: now - 1 * day, updated_at: now - 1 * day + 1_000 },
        { state: 'REJECTED', created_at: now - 40 * day, updated_at: now - 40 * day + 1_000 },
      ],
      { windowDays: 30, now },
    )
    expect(roi.totalCycles).toBe(4)
    expect(roi.promoted).toBe(2)
    expect(roi.rolledBack).toBe(1)
    expect(roi.recentCycles).toBe(3)
    expect(roi.successRate).toBe(0.5)
    expect(roi.avgTimeToPromoteMs).toBe(3_000)

    const candidates = findPruningCandidates(
      [
        { id: 'bad-skill', kind: 'skill', uses: 4, failures: 3, lastUsedAt: now - day },
        { id: 'old-pb', kind: 'playbook', uses: 2, failures: 0, lastUsedAt: now - 60 * day },
        { id: 'unused-skill', kind: 'skill', uses: 0, failures: 0, lastUsedAt: null },
        { id: 'good-skill', kind: 'skill', uses: 10, failures: 1, lastUsedAt: now - day },
      ],
      { now },
    )
    expect(candidates.map((c) => c.id)).toEqual(['bad-skill', 'old-pb', 'unused-skill'])
  })

  test('replays only drifted failure signatures and records regressions', async () => {
    const db = createDatabase(':memory:')
    const registry = new FailureReplayRegistry(db)
    const fpA = computeDriftFingerprint({ model: 'model-a', version: '1.0.0' })
    const fpB = computeDriftFingerprint({ model: 'model-b', version: '1.1.0' })

    registry.recordResolved({
      failure: 'timeout calling provider',
      targetFile: 'gateway.ts',
      baselineFingerprint: fpA,
    })

    const sameReport = await registry.replayDrifted(fpA, async () => ({ ok: false }))
    expect(sameReport.drifted).toBe(0)

    const driftReport = await registry.replayDrifted(fpB, async () => ({
      ok: false,
      detail: 'still timing out',
    }))
    expect(driftReport.drifted).toBe(1)
    expect(driftReport.regressed).toBe(1)
    expect(registry.list()[0].lastStatus).toBe('regressed')
  })
})

describe('shadow golden regression suite', () => {
  test('loads allowlisted cases, runs deterministically, and compares deltas', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-golden-'))
    try {
      mkdirSync(join(dir, '.mira'), { recursive: true })
      writeFileSync(
        join(dir, '.mira', 'golden-suite.json'),
        JSON.stringify({
          version: '2',
          cases: [
            { id: 'unit-a', cmd: 'bun', args: ['test'] },
            { id: 'blocked-sh', cmd: 'bash', args: ['-c', 'echo nope'] },
            { id: 'unit-b', cmd: 'node', args: ['-v'] },
          ],
        }),
      )

      const suite = loadGoldenSuite(dir)
      expect(suite).not.toBeNull()
      expect(suite!.cases.map((c) => c.id)).toEqual(['unit-a', 'unit-b'])

      const base = runGoldenSuite(suite!, dir, (c) => ({
        id: c.id,
        passed: c.id === 'unit-a',
        exitCode: c.id === 'unit-a' ? 0 : 1,
        durationMs: 100,
      }))
      const cand = runGoldenSuite(suite!, dir, (c) => ({
        id: c.id,
        passed: c.id === 'unit-b',
        exitCode: c.id === 'unit-b' ? 0 : 1,
        durationMs: 80,
      }))
      const delta = compareGoldenReports(base, cand)
      expect(delta.regressedCases).toEqual(['unit-a'])
      expect(delta.fixedCases).toEqual(['unit-b'])
      expect(delta.latencyDeltaMs).toBe(-40)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('measureVariant runs .mira/golden-suite.json and fails on regressed baseline cases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-variant-golden-'))
    try {
      mkdirSync(join(dir, '.mira'), { recursive: true })
      writeFileSync(
        join(dir, '.mira', 'golden-suite.json'),
        JSON.stringify({
          version: '1',
          cases: [{ id: 'node-ok', cmd: 'node', args: ['-e', 'process.exit(0)'] }],
        }),
      )
      const measured = await measureVariant({ dir, version: 'cand-1', checks: [] })
      expect(measured).not.toBeNull()
      expect(measured!.goldenReport?.passed).toBe(1)
      expect(measured!.checks.some((c) => c.name === 'golden' && c.outcome === 'pass')).toBe(true)

      writeFileSync(
        join(dir, '.mira', 'golden-suite.json'),
        JSON.stringify({
          version: '1',
          cases: [{ id: 'node-ok', cmd: 'node', args: ['-e', 'process.exit(1)'] }],
        }),
      )
      const regressed = await measureVariant({
        dir,
        version: 'cand-2',
        checks: [],
        baselineGoldenReport: {
          version: '1',
          timestamp: Date.now(),
          total: 1,
          passed: 1,
          failed: 0,
          passRate: 1,
          totalDurationMs: 20,
          cases: [{ id: 'node-ok', passed: true, exitCode: 0, durationMs: 20 }],
        },
      })
      expect(regressed!.goldenDelta?.regressedCases).toEqual(['node-ok'])
      expect(regressed!.checks.some((c) => c.name === 'golden' && c.outcome === 'fail')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('live coordinator & evolution route wiring', () => {
  test('EvolutionCoordinator uses compact+classify slots and markPromoted matches drift replay fingerprint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-coord-wiring-'))
    const db = createDatabase(join(dir, 'coord.db'))
    try {
      await migrate(db)
      const bus = new Bus()
      const slotsSeen: string[] = []
      const app = new Hono<{ Variables: { requestId: string } }>()
      const { coordinator } = mountEvolutionRoutes(app, {
        db,
        bus,
        repoRoot: dir,
        observer: new EvolutionObserver({ bus }),
        ledger: new ImprovementLedger(db),
        systemRollback: new SystemRollbackManager(),
        requireAuth: true,
        resolveOwner: (tok) => (tok === 'op-tok' ? 'alice' : tok === 'view-tok' ? 'bob' : undefined),
        resolveRole: (tok) => (tok === 'op-tok' ? 'operator' : 'viewer'),
        gateway: {
          complete: async (opts) => {
            if (opts.slot) slotsSeen.push(opts.slot)
            if (opts.slot === 'compact') return { text: 'compacted failure evidence' }
            return {
              text: JSON.stringify({
                cause: 'gateway timeout spike',
                affectedEngine: 'gateway',
                confidence: 0.85,
              }),
            }
          },
        },
      })

      expect(coordinator).toBeInstanceOf(EvolutionCoordinator)
      const cycle = await coordinator.runCycle({
        failure: 'intermittent anomaly in pipeline stage',
        evidence: { detail: 'x'.repeat(5000) },
      })
      expect(slotsSeen).toContain('compact')
      expect(slotsSeen).toContain('classify')
      expect(cycle.diagnosis?.affectedEngine).toBe('gateway')

      const promoted = coordinator.markPromoted(cycle.cycleId, { approver: 'alice' })
      expect(promoted?.state).toBe('PROMOTED')

      // Unchanged model/config/version must not report spurious drift
      const unchanged = await app.request('/evolution/drift/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer op-tok' },
        body: JSON.stringify({}),
      })
      expect(unchanged.status).toBe(200)
      const unchangedJson = (await unchanged.json()) as { report: { drifted: number } }
      expect(unchangedJson.report.drifted).toBe(0)

      // Viewer role denied, unauthenticated denied
      expect((await app.request('/evolution/drift/replay', { method: 'POST' })).status).toBe(401)
      expect(
        (
          await app.request('/evolution/drift/replay', {
            method: 'POST',
            headers: { authorization: 'Bearer view-tok' },
          })
        ).status,
      ).toBe(403)

      // Pruning endpoint returns ok shape
      const pruning = await app.request('/evolution/pruning')
      expect(pruning.status).toBe(200)
      const pruningJson = (await pruning.json()) as { ok: boolean; count: number }
      expect(pruningJson.ok).toBe(true)

      // Explicit model/version drift triggers replay
      const drifted = await app.request('/evolution/drift/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer op-tok' },
        body: JSON.stringify({ model: 'new-model', version: '2.0.0' }),
      })
      expect(drifted.status).toBe(200)
      const driftedJson = (await drifted.json()) as { report: { drifted: number; clean: number } }
      expect(driftedJson.report.drifted).toBe(1)
      expect(driftedJson.report.clean).toBe(1)
    } finally {
      db.sqlite.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
