/**
 * C-01: Multi-Host / Shared-Storage Coordination Provider Tests
 *
 * Verifies:
 * - Two independent coordinator hosts (`hostA`, `hostB`) sharing a transactional
 *   Postgres-compatible store enforce exclusive claims/locks, strictly monotonic
 *   fencing tokens, expired-lease recovery, and stale-holder write rejection.
 * - Cross-host transaction lifecycle (`beginTransaction` on hostA -> `abort` or `commit` on hostB).
 * - Retry handling on transient PostgreSQL serialization failures (`40001`).
 * - Parity with local SQLite provider via `createSharedCoordinationHub(sqliteDb)`.
 * - HTTP `/coordination/*` routes operating cleanly against `SharedCoordinationHub`.
 */
import { describe, test, expect, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { FencingTokenError } from './coordination.js'
import {
  SharedCoordinationHub,
  createPostgresCoordinationStore,
  createSharedCoordinationHub,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from './coordination-pg.js'
import { mountCoordinationRoutes } from '../routes/coordination.js'

interface MemoryPgState {
  sequences: Map<string, string>
  leases: Map<
    string,
    {
      resource_kind: 'claim' | 'lock'
      resource_key: string
      holder_id: string
      fencing_token: string
      task_id: string | null
      expires_at: string
      acquired_at: string
      payload: string | null
    }
  >
  writes: Map<
    string,
    {
      path: string
      hash: string
      holder_id: string
      fencing_token: string
      updated_at: string
    }
  >
  transactions: Map<
    string,
    {
      tx_id: string
      owner: string
      lock_paths: string
      lock_tokens: string
      task_ids: string
      created_at: string
      expires_at: string
    }
  >
}

function clonePgState(s: MemoryPgState): MemoryPgState {
  return {
    sequences: new Map(s.sequences),
    leases: new Map([...s.leases.entries()].map(([k, v]) => [k, { ...v }])),
    writes: new Map([...s.writes.entries()].map(([k, v]) => [k, { ...v }])),
    transactions: new Map([...s.transactions.entries()].map(([k, v]) => [k, { ...v }])),
  }
}

/**
 * In-process transactional PostgreSQL `PgPoolLike` simulator:
 * - Serializes BEGIN..COMMIT with snapshot rollback
 * - Returns BIGINT columns as strings (matching real `pg` driver behavior)
 * - Records all SQL statements to assert parameterized placeholders
 */
class FakePgPool implements PgPoolLike {
  state: MemoryPgState = {
    sequences: new Map(),
    leases: new Map(),
    writes: new Map(),
    transactions: new Map(),
  }
  recordedSql: string[] = []
  inject40001Once = false
  private mutex: Promise<void> = Promise.resolve()

  private async executeSql<R = Record<string, unknown>>(
    st: MemoryPgState,
    rawSql: string,
    params: unknown[] = [],
  ): Promise<PgQueryResult<R>> {
    const sql = rawSql.replace(/\s+/g, ' ').trim()
    this.recordedSql.push(sql)

    if (/^CREATE (TABLE|INDEX) IF NOT EXISTS/i.test(sql)) {
      return { rows: [], rowCount: 0 }
    }

    if (sql.startsWith('INSERT INTO coordination_sequences')) {
      const key = String(params[0])
      const next = Number(st.sequences.get(key) ?? '0') + 1
      st.sequences.set(key, String(next))
      return { rows: [{ next_token: String(next) } as R], rowCount: 1 }
    }

    if (sql.startsWith('SELECT next_token FROM coordination_sequences WHERE resource_key = $1')) {
      const key = String(params[0])
      const val = st.sequences.get(key)
      return { rows: val ? [{ next_token: val } as R] : [], rowCount: val ? 1 : 0 }
    }

    if (sql.startsWith('DELETE FROM coordination_transactions WHERE expires_at <= $1')) {
      const now = Number(params[0])
      let removed = 0
      for (const [k, v] of st.transactions) {
        if (Number(v.expires_at) <= now) {
          st.transactions.delete(k)
          removed++
        }
      }
      return { rows: [], rowCount: removed }
    }

    if (
      sql.includes("FROM coordination_leases WHERE resource_kind = 'claim' AND expires_at <= $1")
    ) {
      const now = Number(params[0])
      const rows = [...st.leases.values()]
        .filter((r) => r.resource_kind === 'claim' && Number(r.expires_at) <= now)
        .map((r) => ({ ...r }))
      return { rows: rows as R[], rowCount: rows.length }
    }

    if (
      sql.startsWith(
        "DELETE FROM coordination_leases WHERE resource_kind = 'lock' AND expires_at <= $1",
      )
    ) {
      const now = Number(params[0])
      let removed = 0
      for (const [k, v] of st.leases) {
        if (v.resource_kind === 'lock' && Number(v.expires_at) <= now) {
          st.leases.delete(k)
          removed++
        }
      }
      return { rows: [], rowCount: removed }
    }

    if (
      sql.startsWith(
        "DELETE FROM coordination_leases WHERE resource_kind = 'lock' AND resource_key = $1 AND holder_id = $2",
      )
    ) {
      const key = `lock:${String(params[0])}`
      const owner = String(params[1])
      const cur = st.leases.get(key)
      if (cur && cur.holder_id === owner) {
        st.leases.delete(key)
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }

    if (
      sql.startsWith(
        "DELETE FROM coordination_leases WHERE resource_kind = 'claim' AND resource_key = $1",
      )
    ) {
      const deleted = st.leases.delete(`claim:${String(params[0])}`)
      return { rows: [], rowCount: deleted ? 1 : 0 }
    }

    if (
      sql.startsWith(
        "DELETE FROM coordination_leases WHERE resource_kind = 'lock' AND resource_key = $1",
      )
    ) {
      const deleted = st.leases.delete(`lock:${String(params[0])}`)
      return { rows: [], rowCount: deleted ? 1 : 0 }
    }

    if (
      sql.includes(
        "FROM coordination_leases WHERE resource_kind = 'claim' AND resource_key = $1",
      ) &&
      sql.includes('expires_at > $2')
    ) {
      const row = st.leases.get(`claim:${String(params[0])}`)
      const now = Number(params[1])
      const hit = row && Number(row.expires_at) > now ? [{ ...row }] : []
      return { rows: hit as R[], rowCount: hit.length }
    }

    if (
      sql.includes("FROM coordination_leases WHERE resource_kind = 'lock' AND resource_key = $1") &&
      sql.includes('expires_at > $2')
    ) {
      const row = st.leases.get(`lock:${String(params[0])}`)
      const now = Number(params[1])
      const hit = row && Number(row.expires_at) > now ? [{ ...row }] : []
      return { rows: hit as R[], rowCount: hit.length }
    }

    if (
      sql.includes("FROM coordination_leases WHERE resource_kind = 'claim' AND resource_key = $1")
    ) {
      const row = st.leases.get(`claim:${String(params[0])}`)
      const hit = row ? [{ ...row }] : []
      return { rows: hit as R[], rowCount: hit.length }
    }

    if (
      sql.includes("FROM coordination_leases WHERE resource_kind = 'lock' AND resource_key = $1")
    ) {
      const row = st.leases.get(`lock:${String(params[0])}`)
      const hit = row ? [{ ...row }] : []
      return { rows: hit as R[], rowCount: hit.length }
    }

    if (
      sql.includes(
        "FROM coordination_leases WHERE resource_kind = 'claim' AND expires_at > $1 AND holder_id != $2",
      )
    ) {
      const now = Number(params[0])
      const owner = String(params[1])
      const rows = [...st.leases.values()]
        .filter(
          (r) => r.resource_kind === 'claim' && Number(r.expires_at) > now && r.holder_id !== owner,
        )
        .map((r) => ({ ...r }))
      return { rows: rows as R[], rowCount: rows.length }
    }

    if (
      sql.includes("FROM coordination_leases WHERE resource_kind = 'claim' AND expires_at > $1")
    ) {
      const now = Number(params[0])
      const rows = [...st.leases.values()]
        .filter((r) => r.resource_kind === 'claim' && Number(r.expires_at) > now)
        .map((r) => ({ ...r }))
      return { rows: rows as R[], rowCount: rows.length }
    }

    if (sql.includes("FROM coordination_leases WHERE resource_kind = 'lock' AND expires_at > $1")) {
      const now = Number(params[0])
      const rows = [...st.leases.values()]
        .filter((r) => r.resource_kind === 'lock' && Number(r.expires_at) > now)
        .map((r) => ({ ...r }))
      return { rows: rows as R[], rowCount: rows.length }
    }

    if (sql.startsWith('INSERT INTO coordination_leases')) {
      const [kind, key, owner, token, taskId, expiresAt, acquiredAt, payload] = params
      const k = `${String(kind)}:${String(key)}`
      st.leases.set(k, {
        resource_kind: kind as 'claim' | 'lock',
        resource_key: String(key),
        holder_id: String(owner),
        fencing_token: String(token),
        task_id: taskId ? String(taskId) : null,
        expires_at: String(expiresAt),
        acquired_at: String(acquiredAt),
        payload: payload ? String(payload) : null,
      })
      return { rows: [], rowCount: 1 }
    }

    if (sql.startsWith('UPDATE coordination_leases SET expires_at = $1, payload = $2')) {
      const kind = sql.includes("resource_kind = 'claim'") ? 'claim' : 'lock'
      const [expiresAt, payload, key, owner, token] = params
      const row = st.leases.get(`${kind}:${String(key)}`)
      if (row && row.holder_id === String(owner) && Number(row.fencing_token) === Number(token)) {
        row.expires_at = String(expiresAt)
        row.payload = String(payload)
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }

    if (sql.startsWith('SELECT * FROM coordination_writes WHERE path = $1')) {
      const row = st.writes.get(String(params[0]))
      return { rows: row ? [{ ...row } as R] : [], rowCount: row ? 1 : 0 }
    }

    if (sql.startsWith('SELECT * FROM coordination_writes ORDER BY updated_at DESC LIMIT 50')) {
      const rows = [...st.writes.values()]
        .sort((a, b) => Number(b.updated_at) - Number(a.updated_at))
        .slice(0, 50)
        .map((r) => ({ ...r }))
      return { rows: rows as R[], rowCount: rows.length }
    }

    if (sql.startsWith('INSERT INTO coordination_writes')) {
      const [p, hash, holder, token, updatedAt] = params
      const prev = st.writes.get(String(p))
      const maxToken = Math.max(Number(prev?.fencing_token ?? 0), Number(token))
      st.writes.set(String(p), {
        path: String(p),
        hash: String(hash),
        holder_id: String(holder),
        fencing_token: String(maxToken),
        updated_at: String(updatedAt),
      })
      return { rows: [], rowCount: 1 }
    }

    if (sql.startsWith('INSERT INTO coordination_transactions')) {
      const [txId, owner, lockPaths, lockTokens, taskIds, createdAt, expiresAt] = params
      st.transactions.set(String(txId), {
        tx_id: String(txId),
        owner: String(owner),
        lock_paths: String(lockPaths),
        lock_tokens: String(lockTokens),
        task_ids: String(taskIds),
        created_at: String(createdAt),
        expires_at: String(expiresAt),
      })
      return { rows: [], rowCount: 1 }
    }

    if (sql.startsWith('SELECT * FROM coordination_transactions WHERE tx_id = $1')) {
      const row = st.transactions.get(String(params[0]))
      return { rows: row ? [{ ...row } as R] : [], rowCount: row ? 1 : 0 }
    }

    if (sql.startsWith('DELETE FROM coordination_transactions WHERE tx_id = $1')) {
      const deleted = st.transactions.delete(String(params[0]))
      return { rows: [], rowCount: deleted ? 1 : 0 }
    }

    if (
      sql.startsWith('SELECT COUNT(*) AS cnt FROM coordination_transactions WHERE expires_at > $1')
    ) {
      const now = Number(params[0])
      const cnt = [...st.transactions.values()].filter((t) => Number(t.expires_at) > now).length
      return { rows: [{ cnt: String(cnt) } as R], rowCount: 1 }
    }

    throw new Error(`Unsupported SQL in FakePgPool: ${sql}`)
  }

  async connect(): Promise<PgClientLike> {
    let releaseLock!: () => void
    const prev = this.mutex
    this.mutex = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    await prev

    let txSnapshot: MemoryPgState | null = null
    let released = false

    const client: PgClientLike = {
      query: async <R = Record<string, unknown>>(
        rawSql: string,
        params: unknown[] = [],
      ): Promise<PgQueryResult<R>> => {
        const sql = rawSql.replace(/\s+/g, ' ').trim()
        if (sql.startsWith('BEGIN')) {
          txSnapshot = clonePgState(this.state)
          return { rows: [], rowCount: 0 }
        }
        if (sql === 'COMMIT') {
          if (this.inject40001Once) {
            this.inject40001Once = false
            const err = Object.assign(new Error('could not serialize access'), { code: '40001' })
            throw err
          }
          if (txSnapshot) {
            this.state = txSnapshot
            txSnapshot = null
          }
          return { rows: [], rowCount: 0 }
        }
        if (sql === 'ROLLBACK') {
          txSnapshot = null
          return { rows: [], rowCount: 0 }
        }
        const targetState = txSnapshot ?? this.state
        return this.executeSql<R>(targetState, rawSql, params)
      },
      release: () => {
        if (!released) {
          released = true
          txSnapshot = null
          releaseLock()
        }
      },
    }

    return client
  }

  async query<R = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<PgQueryResult<R>> {
    const client = await this.connect()
    try {
      return await client.query<R>(sql, params)
    } finally {
      client.release()
    }
  }
}

const tempDirs: string[] = []
function makeTempDb(name = 'coord.db'): string {
  const dir = mkdtempSync(join(tmpdir(), 'mira-c01-'))
  tempDirs.push(dir)
  return join(dir, name)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

describe('C-01: Multi-host shared coordination provider', () => {
  test('two independent Postgres hosts enforce fencing, exclusivity, expiry recovery, and cross-host transactions', async () => {
    const pool = new FakePgPool()
    const hostA = new SharedCoordinationHub({
      store: createPostgresCoordinationStore(pool),
      lockTtlMs: 2_000,
      claimTtlMs: 5_000,
    })
    const hostB = new SharedCoordinationHub({
      store: createPostgresCoordinationStore(pool),
      lockTtlMs: 2_000,
      claimTtlMs: 5_000,
    })

    expect(hostA.providerKind).toBe('postgres')
    const t0 = 10_000_000

    // Host A claims task + file lock -> token 1
    const claimA = await hostA.claimTask({
      taskId: 't-pg-1',
      owner: 'agent-alpha',
      files: ['src/shared.ts'],
      now: t0,
    })
    expect(claimA.ok).toBe(true)
    const token1 = claimA.lockTokens?.['src/shared.ts']
    expect(token1).toBe(1)

    // Host B sees live claim & lock immediately
    const claimB = await hostB.claimTask({
      taskId: 't-pg-1',
      owner: 'agent-beta',
      files: ['src/shared.ts'],
      now: t0 + 100,
    })
    expect(claimB.ok).toBe(false)
    expect(claimB.conflicts.some((c) => c.holder === 'agent-alpha')).toBe(true)

    // Lease renewal requires matching holder + fencingToken
    const renewBad = await hostB.renewLocks('agent-alpha', ['src/shared.ts'], 999, {
      now: t0 + 200,
    })
    expect(renewBad.renewed).toHaveLength(0)
    expect(renewBad.errors[0]).toContain('fencing token mismatch')

    const renewGood = await hostA.renewLocks('agent-alpha', ['src/shared.ts'], token1!, {
      ttlMs: 1_500,
      now: t0 + 200,
    })
    expect(renewGood.renewed).toEqual(['src/shared.ts'])
    expect(renewGood.expiresAt).toBe(t0 + 1_700)

    // Valid fenced write succeeds
    const w1 = await hostA.recordFencedWrite({
      path: 'src/shared.ts',
      hash: 'hash-v1',
      owner: 'agent-alpha',
      fencingToken: token1!,
      now: t0 + 300,
    })
    expect(w1.fencingToken).toBe(1)

    // Simulated clock advances past lease expiry -> Host B acquires with monotonic token 2
    const lockB = await hostB.lockFiles('agent-beta', ['src/shared.ts'], {
      ttlMs: 3_000,
      now: t0 + 6_000,
    })
    expect(lockB.locked).toEqual(['src/shared.ts'])
    const token2 = lockB.tokens['src/shared.ts']
    expect(token2).toBe(2)

    // Stale Host A write with token 1 is rejected across hosts
    await expect(
      hostA.recordFencedWrite({
        path: 'src/shared.ts',
        hash: 'hash-stale',
        owner: 'agent-alpha',
        fencingToken: token1!,
        now: t0 + 6_100,
      }),
    ).rejects.toThrow(FencingTokenError)

    // Serialization conflict (40001) on commit automatically retries cleanly
    pool.inject40001Once = true
    const w2 = await hostB.recordFencedWrite({
      path: 'src/shared.ts',
      hash: 'hash-v2',
      owner: 'agent-beta',
      fencingToken: token2,
      now: t0 + 6_200,
    })
    expect(w2.owner).toBe('agent-beta')
    expect(w2.fencingToken).toBe(2)

    // Cross-host transaction: begin on Host A, abort from Host B releases locks!
    const txBegin = await hostA.beginTransaction(
      'agent-alpha',
      ['src/a.ts', 'src/b.ts'],
      [],
      t0 + 6_300,
    )
    expect(txBegin.ok).toBe(true)
    expect(txBegin.txId).toBeTruthy()
    const stDuring = await hostB.status(t0 + 6_350)
    expect(stDuring.activeTransactions).toBe(1)

    const aborted = await hostB.abort(txBegin.txId!, 'agent-alpha', t0 + 6_400)
    expect(aborted.ok).toBe(true)
    const lockAfterAbort = await hostB.lockFiles('agent-beta', ['src/a.ts'], { now: t0 + 6_450 })
    expect(lockAfterAbort.locked).toEqual(['src/a.ts'])

    // Verify no interpolated user inputs leaked into SQL queries (parameterized only)
    expect(
      pool.recordedSql.some((s) => s.includes('agent-alpha') || s.includes('src/shared.ts')),
    ).toBe(false)
  })

  test('SQLite wrapper and Postgres backend share identical coordination contract + HTTP routes', async () => {
    const db = createDatabase(makeTempDb())
    await migrate(db)
    const sqliteShared = createSharedCoordinationHub(db)
    expect(sqliteShared.providerKind).toBe('sqlite')

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountCoordinationRoutes(app, {
      hub: sqliteShared,
      resolveOwner: (tok) => (tok === 'tok-alice' ? 'alice' : undefined),
    })

    const claimRes = await app.request('/coordination/tasks', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-alice',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ taskId: 'http-task-1', files: ['a.ts'] }),
    })
    expect(claimRes.status).toBe(200)
    const claimJson = (await claimRes.json()) as {
      ok: boolean
      lockTokens: Record<string, number>
    }
    expect(claimJson.ok).toBe(true)
    const tok = claimJson.lockTokens['a.ts']

    const badWrite = await app.request('/coordination/writes', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-alice',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        path: 'a.ts',
        hash: 'abc123',
        fencingToken: tok + 5,
        requireFencing: true,
      }),
    })
    expect(badWrite.status).toBe(409)

    const okWrite = await app.request('/coordination/writes', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-alice',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        path: 'a.ts',
        hash: 'abc123',
        fencingToken: tok,
        requireFencing: true,
      }),
    })
    expect(okWrite.status).toBe(200)

    const statusRes = await app.request('/coordination/status', {
      headers: { Authorization: 'Bearer tok-alice' },
    })
    expect(statusRes.status).toBe(200)
    const statusJson = (await statusRes.json()) as {
      ok: boolean
      claims: Array<{ taskId: string }>
      lastWrites: Array<{ path: string }>
    }
    expect(statusJson.ok).toBe(true)
    expect(statusJson.claims.map((c) => c.taskId)).toContain('http-task-1')
    expect(statusJson.lastWrites.map((w) => w.path)).toContain('a.ts')
  })
})
