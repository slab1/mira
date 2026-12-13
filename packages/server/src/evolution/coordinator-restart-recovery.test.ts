import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bus } from '../bus/index.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { SystemRollbackManager } from './system-rollback.js'
import { ImprovementLedger } from './ledger.js'
import { EvolutionObserver } from './observer.js'
import { EvolutionCoordinator, type EvolutionCycleRecord } from './coordinator.js'
import type { RollbackManager } from './rollback.js'

/**
 * A process that dies between "rollback requested" and "rollback finished" leaves a cycle in
 * ROLLBACK_PENDING. After restart, recoverOnStartup() must finish the rollback (ROLLED_BACK) or
 * surface the failure (RECOVERY_REQUIRED) — never leave the cycle pending or call it promoted.
 */
describe('coordinator: restart recovery of an interrupted rollback', () => {
  const dirs: string[] = []
  const opened: MiraDB[] = []
  afterEach(() => {
    for (const d of opened.splice(0)) {
      try {
        d.sqlite.close()
      } catch {}
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  async function boot(dbPath: string, rollbackManager?: Partial<RollbackManager>) {
    const db = createDatabase(dbPath)
    opened.push(db)
    await migrate(db)
    const bus = new Bus()
    const coordinator = new EvolutionCoordinator({
      db,
      bus,
      observer: new EvolutionObserver({ bus }),
      ledger: new ImprovementLedger(db, bus),
      systemRollback: new SystemRollbackManager({}),
      rollbackManager: rollbackManager as RollbackManager | undefined,
    })
    return { coordinator, db }
  }

  function seedPendingRollback(coordinator: EvolutionCoordinator, id: string) {
    const rec: EvolutionCycleRecord = {
      cycleId: id,
      proposalId: `prop_${id}`,
      governanceProposalId: null,
      generationId: null,
      shadowId: null,
      canaryId: null,
      rollbackPointId: null,
      candidateId: 'tool',
      targetFile: 'src/widget.ts',
      patch: null,
      artifactHash: null,
      state: 'PROMOTED',
      verdict: 'promoted',
      failure: 'widget add is slow',
      approvedBy: 'operator',
      failureReason: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    ;(coordinator as unknown as { saveCycle(r: EvolutionCycleRecord): void }).saveCycle(rec)
    coordinator.markRollingBack(id)
    expect(coordinator.getCycle(id)?.state).toBe('ROLLBACK_PENDING')
  }

  async function crashAndRestart(rb: Partial<RollbackManager>) {
    const dir = mkdtempSync(join(tmpdir(), 'mira-coord-restart-'))
    dirs.push(dir)
    const dbPath = join(dir, 't.db')
    const first = await boot(dbPath)
    seedPendingRollback(first.coordinator, 'cycle_1')
    first.db.sqlite.close() // "crash"
    opened.splice(opened.indexOf(first.db), 1)
    const second = await boot(dbPath, rb)
    const report = await second.coordinator.recoverOnStartup()
    return { report, rec: second.coordinator.getCycle('cycle_1') }
  }

  test('pending rollback is completed after restart', async () => {
    let called = 0
    const { report, rec } = await crashAndRestart({
      rollback: async () => {
        called++
        return { success: true, verification: { errors: [] } }
      },
    } as unknown as Partial<RollbackManager>)
    expect(called).toBe(1)
    expect(report.reconciledCount).toBe(1)
    expect(rec?.state).toBe('ROLLED_BACK')
    expect(rec?.verdict).toBe('rolledback')
  })

  test('a rollback that fails after restart is flagged RECOVERY_REQUIRED with the reason', async () => {
    const { rec } = await crashAndRestart({
      rollback: async () => ({ success: false, verification: { errors: ['git revert conflict'] } }),
    } as unknown as Partial<RollbackManager>)
    expect(rec?.state).toBe('RECOVERY_REQUIRED')
    expect(rec?.failureReason).toContain('git revert conflict')
  })

  test('a rollback that throws after restart is flagged RECOVERY_REQUIRED', async () => {
    const { rec } = await crashAndRestart({
      rollback: async () => {
        throw new Error('disk full')
      },
    } as unknown as Partial<RollbackManager>)
    expect(rec?.state).toBe('RECOVERY_REQUIRED')
    expect(rec?.failureReason).toContain('disk full')
  })
})
