/**
 * End-to-end governance lifecycle across process restarts:
 * create → advance (benchmark/security/canary) → human-approved promote → restart →
 * healthy monitoring keeps it → restart → regression monitoring rolls it back →
 * restart → the rollback is durable and cannot be promoted or rolled back twice.
 *
 * Each "restart" is a brand-new database handle and GovernanceGate on the same file,
 * so only persisted state can carry the lifecycle forward.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bus } from '../../bus/index.js'
import { createDatabase, migrate } from '../../storage/db.js'
import { createGovernanceGate, type GovernanceGateDeps } from './index.js'
import type { Patch } from '../patcher.js'
import type { VerifyResult } from '../verifier.js'

const PATCH: Patch = {
  id: 'patch_life',
  painPointId: 'latency',
  kind: 'latency',
  targetFile: 'src/a.ts',
  reason: 'p95 above budget',
  change: 'export const x = 1',
  verification: 'bun test',
  severity: 'medium',
  score: 0.5,
  createdAt: Date.now(),
}
const VERIFY: VerifyResult = { verified: true, reason: 'shadow ok' }

const STAGES: Partial<GovernanceGateDeps> = {
  benchmark: { run: async () => ({ passed: true, reason: 'ok', before: { p95Ms: 100 } }) },
  canary: { start: async () => ({ passed: true, reason: 'ok', metrics: { p95Ms: 100 } }) },
}

describe('governance lifecycle survives restarts', () => {
  let dir: string
  let dbPath: string
  let promoteCalls: number
  const opened: Array<{ sqlite: { close(): void } }> = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mira-life-'))
    dbPath = join(dir, 'mira.db')
    promoteCalls = 0
  })
  afterEach(() => {
    for (const d of opened.splice(0)) {
      try {
        d.sqlite.close()
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true })
  })

  async function boot() {
    const db = createDatabase(dbPath)
    opened.push(db)
    await migrate(db)
    const bus = new Bus()
    const events: Array<Record<string, unknown>> = []
    bus.subscribe('learning.updated', (e) => events.push(e.payload as Record<string, unknown>))
    const gate = createGovernanceGate({
      db,
      bus,
      rootDir: process.cwd(),
      ...STAGES,
      approvalCheck: () => ({ ok: true }),
      promoter: {
        promote: async () => {
          promoteCalls++
          return { applied: true, prUrl: 'https://example.test/pr/1' }
        },
      },
    })
    await gate.init()
    const close = () => {
      db.sqlite.close()
      opened.splice(opened.indexOf(db), 1)
    }
    return { gate, events, close }
  }

  test('promote → restart → healthy → restart → regression rollback → restart → durable', async () => {
    // Boot 1: reach PROMOTED
    const b1 = await boot()
    const created = await b1.gate.createProposal(PATCH, VERIFY)
    for (let i = 0; i < 3; i++) await b1.gate.advance(created.id)
    const promoted = await b1.gate.promote(created.id)
    expect(promoted.applied).toBe(true)
    expect(promoteCalls).toBe(1)
    expect((await b1.gate.get(created.id))?.state).toBe('PROMOTED')
    b1.close()

    // Boot 2: state survived; healthy post-promotion metrics keep it promoted
    const b2 = await boot()
    expect((await b2.gate.get(created.id))?.state).toBe('PROMOTED')
    const healthy = await b2.gate.monitorPostPromotion(
      created.id,
      { p95Ms: { value: 100, unit: 'ms' } },
      { p95Ms: { value: 101, unit: 'ms' } },
    )
    expect(healthy.rolledBack).toBe(false)
    expect((await b2.gate.get(created.id))?.state).toBe('PROMOTED')
    b2.close()

    // Boot 3: regression after promotion rolls back automatically
    const b3 = await boot()
    const regressed = await b3.gate.monitorPostPromotion(
      created.id,
      { p95Ms: { value: 100, unit: 'ms' } },
      { p95Ms: { value: 400, unit: 'ms' } },
    )
    expect(regressed.rolledBack).toBe(true)
    expect(regressed.reason).toContain('post_promotion_regression')
    const afterRollback = await b3.gate.get(created.id)
    expect(afterRollback?.state).toBe('ROLLED_BACK')
    expect(typeof afterRollback?.rolledBackAt).toBe('number')
    expect(b3.events.some((e) => e.kind === 'governance.rollback')).toBe(true)
    b3.close()

    // Boot 4: rollback is durable, monitoring is a no-op, re-promotion is refused
    const b4 = await boot()
    expect((await b4.gate.get(created.id))?.state).toBe('ROLLED_BACK')
    const again = await b4.gate.monitorPostPromotion(
      created.id,
      { p95Ms: { value: 100, unit: 'ms' } },
      { p95Ms: { value: 900, unit: 'ms' } },
    )
    expect(again).toMatchObject({ rolledBack: false, reason: 'not_promoted' })
    const repromote = await b4.gate.promote(created.id)
    expect(repromote.applied).toBe(false)
    expect(promoteCalls).toBe(1)
    b4.close()
  })

  test('a proposal interrupted mid-pipeline resumes from its persisted stage after restart', async () => {
    const b1 = await boot()
    const created = await b1.gate.createProposal(PATCH, VERIFY)
    await b1.gate.advance(created.id) // BENCHMARK_PASSED
    b1.close()

    const b2 = await boot()
    expect((await b2.gate.get(created.id))?.state).toBe('BENCHMARK_PASSED')
    expect((await b2.gate.advance(created.id))?.state).toBe('SECURITY_PASSED')
    expect((await b2.gate.advance(created.id))?.state).toBe('CANARY_PASSED')
    expect((await b2.gate.promote(created.id)).applied).toBe(true)
    b2.close()
  })
})
