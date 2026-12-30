/**
 * System Rollback (§6) — system-state snapshots, diffs, and per-candidate
 * rollback metadata (Candidate/Parent Version, Changed Components, Deps,
 * Configuration, Rollback Metadata).
 */
import { describe, test, expect } from 'bun:test'
import {
  SystemRollbackManager,
  diffSnapshots,
  type SystemStateSnapshot,
  type SystemRollbackMetadata,
} from './system-rollback.js'

const snap = (overrides: Partial<SystemStateSnapshot> = {}): SystemStateSnapshot => ({
  components: { model: { version: '1.0.0' }, tool: { version: '0.9.0' } },
  dependencies: { hono: '4.0.0' },
  configHashes: { 'mira.json': 'abc123' },
  timestamp: Date.now(),
  ...overrides,
})

describe('diffSnapshots', () => {
  test('detects changed components, dependencies, config', () => {
    const before = snap()
    const after = snap({
      components: { model: { version: '2.0.0' }, tool: { version: '0.9.0' } },
      dependencies: { hono: '5.0.0', zod: '3.0.0' },
      configHashes: { 'mira.json': 'def456' },
    })
    const d = diffSnapshots(before, after)
    expect(d.changedComponents).toEqual(['model'])
    expect(d.changedDependencies.sort()).toEqual(['hono', 'zod'])
    expect(d.changedConfig).toEqual(['mira.json'])
  })

  test('null after → no changes', () => {
    const d = diffSnapshots(snap(), null)
    expect(d.changedComponents).toEqual([])
  })
})

describe('SystemRollbackManager — §6 metadata', () => {
  test('capture reads collectors, hashes config (content never stored)', () => {
    const m = new SystemRollbackManager({
      componentVersions: () => ({ model: '1.0.0', agent: '3.2.1' }),
      dependencyVersions: () => ({ hono: '4.0.0' }),
      configPaths: ['/definitely/does/not/exist.json'],
    })
    const s = m.capture()
    expect(s.components.model.version).toBe('1.0.0')
    expect(s.dependencies.hono).toBe('4.0.0')
    // missing config file is skipped, not an error
    expect(Object.keys(s.configHashes)).toHaveLength(0)
  })

  test('§6 Migration State: collector markers land in the snapshot + metadata', () => {
    let calls = 0
    const m = new SystemRollbackManager({
      migrationState: () => {
        calls++
        return { tables: '42', schema: 'abc123def4567890' }
      },
    })
    const s = m.capture()
    expect(calls).toBe(1)
    expect(s.migrationState).toEqual({ tables: '42', schema: 'abc123def4567890' })
    // metadata carries the migration state too
    const meta = m.recordCandidate('p_mig', s, null)
    expect(meta.migrationState?.schema).toBe('abc123def4567890')
  })

  test('§6 Migration State: collector failures are fail-soft (snapshot omits it)', () => {
    const m = new SystemRollbackManager({
      migrationState: () => {
        throw new Error('sqlite_master unavailable')
      },
    })
    const s = m.capture()
    expect(s.migrationState).toBeUndefined()
  })

  test('recordCandidate produces full §6 metadata with rollback steps', () => {
    const m = new SystemRollbackManager()
    const before = snap()
    const after = snap({
      components: { model: { version: '2.0.0' }, tool: { version: '0.9.0' } },
      configHashes: { 'mira.json': 'xyz789' },
    })
    const meta = m.recordCandidate('proposal_1', before, after)
    expect(meta.proposalId).toBe('proposal_1')
    expect(meta.parentVersion.model).toBe('1.0.0')
    expect(meta.candidateVersion!.model).toBe('2.0.0')
    expect(meta.changedComponents).toEqual(['model'])
    expect(meta.changedConfig).toEqual(['mira.json'])
    expect(meta.rollback.strategy).toBe('engine-rollback')
    expect(meta.rollback.steps.some((s) => s.includes('EngineRegistry.rollback'))).toBe(true)
    // retrievable
    expect(m.metadata('proposal_1')?.changedComponents).toEqual(['model'])
    expect(m.list()).toHaveLength(1)
  })

  test('no system changes → manual strategy, file-suffices step', () => {
    const m = new SystemRollbackManager()
    const before = snap()
    const meta = m.recordCandidate('proposal_2', before, null)
    expect(meta.rollback.strategy).toBe('manual')
    expect(meta.rollback.steps[0]).toContain('file snapshots suffice')
    expect(meta.candidateVersion).toBeNull()
  })

  test('entry cap prunes oldest', () => {
    const m = new SystemRollbackManager({}, { maxEntries: 2 })
    const before = snap()
    m.recordCandidate('p1', before)
    m.recordCandidate('p2', before)
    m.recordCandidate('p3', before)
    expect(m.count()).toBe(2)
    expect(m.metadata('p1')).toBeUndefined()
    expect(m.metadata('p3')).toBeDefined()
  })
})

describe('SystemRollbackManager — durable store (§6 restart survival)', () => {
  const fakeStore = () => {
    const rows = new Map<
      string,
      {
        before: SystemStateSnapshot
        after: SystemStateSnapshot | null
        metadata: SystemRollbackMetadata
      }
    >()
    return {
      rows,
      load: () => [...rows.entries()].map(([proposalId, r]) => ({ proposalId, ...r })),
      save: (
        e: { proposalId: string } & {
          before: SystemStateSnapshot
          after: SystemStateSnapshot | null
          metadata: SystemRollbackMetadata
        },
      ) => {
        rows.set(e.proposalId, { before: e.before, after: e.after, metadata: e.metadata })
      },
      clear: (id: string) => rows.delete(id),
    }
  }

  test('metadata survives a restart: fresh manager loads from the store', () => {
    const store = fakeStore()
    const m1 = new SystemRollbackManager({}, { store })
    const before = snap()
    m1.recordCandidate('proposal_x', before, snap({ components: { model: { version: '2.0.0' } } }))

    // "restart": brand-new manager over the same store
    const m2 = new SystemRollbackManager({}, { store })
    const meta = m2.metadata('proposal_x')
    expect(meta).toBeDefined()
    expect(meta!.parentVersion.model).toBe('1.0.0')
    expect(meta!.candidateVersion!.model).toBe('2.0.0')
    expect(meta!.changedComponents).toEqual(['model'])
  })

  test('cap pruning clears durable rows too', () => {
    const store = fakeStore()
    const m = new SystemRollbackManager({}, { maxEntries: 1, store })
    m.recordCandidate('p1', snap())
    m.recordCandidate('p2', snap())
    expect(m.count()).toBe(1)
    expect(store.rows.has('p2')).toBe(true)
    expect(store.rows.has('p1')).toBe(false)
  })

  test('store failures never block recordCandidate (fail-soft)', () => {
    const throwing = {
      load: () => {
        throw new Error('db gone')
      },
      save: () => {
        throw new Error('db gone')
      },
      clear: () => {
        throw new Error('db gone')
      },
    }
    const m = new SystemRollbackManager({}, { store: throwing })
    const meta = m.recordCandidate('p1', snap())
    expect(meta.proposalId).toBe('p1')
    expect(m.metadata('p1')).toBeDefined() // in-memory still works
  })
})

describe('SystemRollbackManager — executeRollback adapters & fail-closed checks (R-01/R-02)', () => {
  test('executes engine, config, dependency, and migration adapters when state changed', async () => {
    let rolledBackEngine: string | undefined
    let restoredConfig: string | undefined
    let restoredDep: string | undefined
    let migrationRecovered = false

    const m = new SystemRollbackManager(
      {},
      {
        adapters: {
          engineRollback: (id) => {
            rolledBackEngine = id
          },
          configRestore: (path) => {
            restoredConfig = path
            return true
          },
          dependencyRestore: (dep) => {
            restoredDep = dep
            return true
          },
          migrationRecover: () => {
            migrationRecovered = true
            return { ok: true, detail: 'reconciled' }
          },
        },
      },
    )

    const before = snap({ migrationState: { tables: '10', schema: 'v1' } })
    const after = snap({
      components: { model: { version: '2.0.0' }, tool: { version: '0.9.0' } },
      dependencies: { hono: '5.0.0' },
      configHashes: { 'mira.json': 'changed' },
      migrationState: { tables: '11', schema: 'v2' },
    })
    m.recordCandidate('p_exec_ok', before, after)

    const exec = await m.executeRollback('p_exec_ok')
    expect(exec.recorded).toBe(true)
    expect(exec.success).toBe(true)
    expect(exec.errors).toEqual([])
    expect(rolledBackEngine).toBe('model')
    expect(restoredConfig).toBe('mira.json')
    expect(restoredDep).toBe('hono')
    expect(migrationRecovered).toBe(true)
    expect(exec.steps.some((s) => s.kind === 'engine' && s.status === 'restored')).toBe(true)
    expect(exec.steps.some((s) => s.kind === 'migration' && s.status === 'restored')).toBe(true)
  })

  test('fails closed when migration state diverged and no migrationRecover adapter exists', async () => {
    const m = new SystemRollbackManager()
    const before = snap({ migrationState: { tables: '10', schema: 'v1' } })
    const after = snap({ migrationState: { tables: '12', schema: 'v2' } })
    m.recordCandidate('p_mig_fail', before, after)

    const exec = await m.executeRollback('p_mig_fail')
    expect(exec.success).toBe(false)
    expect(exec.steps.some((s) => s.kind === 'migration' && s.status === 'unrecoverable')).toBe(
      true,
    )
    expect(exec.errors.some((e) => e.includes('migration'))).toBe(true)
  })

  test('fails closed when changed component/dependency lacks restoration adapters', async () => {
    const m = new SystemRollbackManager()
    const before = snap()
    const after = snap({
      components: { model: { version: '2.0.0' }, tool: { version: '0.9.0' } },
      dependencies: { hono: '5.0.0' },
    })
    m.recordCandidate('p_no_adapters', before, after)

    const exec = await m.executeRollback('p_no_adapters')
    expect(exec.success).toBe(false)
    expect(exec.errors.some((e) => e.includes('engineRollback'))).toBe(true)
    expect(exec.errors.some((e) => e.includes('dependencyRestore'))).toBe(true)
  })

  test('a missing rollback record is a failure, never a success', async () => {
    const m = new SystemRollbackManager()
    const exec = await m.executeRollback('p_unknown')
    expect(exec.recorded).toBe(false)
    expect(exec.success).toBe(false)
    expect(exec.errors.some((e) => e.includes('p_unknown'))).toBe(true)
    expect(exec.steps).toEqual([])
  })
})

describe('SystemRollbackStore — SQLite optimistic CAS & captureSchemaState', () => {
  test('enforces optimistic CAS version increments and detects schema drift', async () => {
    const { createDatabase } = await import('../storage/db.js')
    const { createSqliteSystemRollbackStore, captureSchemaState } = await import('./system-rollback.js')

    const db = createDatabase(':memory:')
    const store = createSqliteSystemRollbackStore(db)
    const entry = {
      proposalId: 'p_cas',
      before: snap(),
      after: null,
      metadata: {
        proposalId: 'p_cas',
        candidateVersion: null,
        parentVersion: { model: '1.0.0' },
        changedComponents: [],
        changedDependencies: [],
        changedConfig: [],
        rollback: { strategy: 'manual' as const, steps: [], capturedAt: Date.now() },
      },
    }

    const r1 = store.saveWithCas!(entry, 0)
    expect(r1).toEqual({ ok: true, version: 1 })
    // Duplicate initial insert must fail CAS and return current version
    const rDup = store.saveWithCas!(entry, 0)
    expect(rDup).toEqual({ ok: false, version: 1 })
    // Correct version advances to 2
    const r2 = store.saveWithCas!(entry, 1)
    expect(r2).toEqual({ ok: true, version: 2 })
    // Stale version fails
    const rStale = store.saveWithCas!(entry, 1)
    expect(rStale).toEqual({ ok: false, version: 2 })

    const s1 = captureSchemaState(db)
    expect(Number(s1.tables)).toBeGreaterThanOrEqual(1)
    expect(s1.schema).toMatch(/^[a-f0-9]{16}$/)

    db.sqlite.exec('CREATE TABLE schema_probe_extra (id INTEGER PRIMARY KEY)')
    const s2 = captureSchemaState(db)
    expect(Number(s2.tables)).toBe(Number(s1.tables) + 1)
    expect(s2.schema).not.toBe(s1.schema)
  })
})

