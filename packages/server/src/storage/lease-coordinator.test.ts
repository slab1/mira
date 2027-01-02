import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import type { MiraDB } from './db.js'
import {
  advisoryLockKey64,
  PostgresLeaseCoordinator,
  RedisLeaseCoordinator,
  resolveStorageConfig,
  SqliteLeaseCoordinator,
  type RedisLockClient,
} from './lease-coordinator.js'

function makeSqliteDb(): MiraDB {
  return { sqlite: new Database(':memory:') } as unknown as MiraDB
}

describe('lease-coordinator (Gap 17)', () => {
  test('resolveStorageConfig enforces split-brain guard for multi-node SQLite', () => {
    expect(() =>
      resolveStorageConfig({ MIRA_MULTI_NODE: '1', MIRA_DB_PROVIDER: 'sqlite' }),
    ).toThrow(/Split-brain guard/)

    const pg = resolveStorageConfig({
      MIRA_MULTI_NODE: '1',
      MIRA_DB_PROVIDER: 'postgres',
      MIRA_DB: 'postgres://user:pass@localhost:5432/mira',
    })
    expect(pg.provider).toBe('postgres')
    expect(pg.multiNode).toBe(true)
  })

  test('advisoryLockKey64 derives deterministic signed 64-bit keys', () => {
    const k1 = advisoryLockKey64('session:abc')
    const k2 = advisoryLockKey64('session:abc')
    const k3 = advisoryLockKey64('session:xyz')
    expect(k1).toBe(k2)
    expect(k1).not.toBe(k3)
  })

  test('SqliteLeaseCoordinator enforces mutual exclusion, owner checks, renewal, and fencing takeover', async () => {
    const coord = new SqliteLeaseCoordinator(makeSqliteDb(), 'node-a')
    const leaseA = await coord.tryAcquire('sess-1', { ttlMs: 150 })
    expect(leaseA).not.toBeNull()
    expect(leaseA!.fencingToken).toBe(1)

    // Second node blocked while lease is live
    const blocked = await coord.tryAcquire('sess-1', { holderId: 'node-b', ttlMs: 150 })
    expect(blocked).toBeNull()

    // Non-owner cannot release node-a's lease
    expect(await coord.release({ ...leaseA!, holderId: 'node-b' })).toBe(false)

    // Renewal succeeds for owner
    const renewed = await coord.renew(leaseA!, 200)
    expect(renewed).not.toBeNull()

    // Release frees lock immediately
    expect(await coord.release(renewed!)).toBe(true)

    const leaseB = await coord.tryAcquire('sess-1', { holderId: 'node-b', ttlMs: 100 })
    expect(leaseB).not.toBeNull()
    await new Promise((r) => setTimeout(r, 120))

    // Expired lease takeover increments fencing token
    const leaseC = await coord.tryAcquire('sess-1', { holderId: 'node-c', ttlMs: 500 })
    expect(leaseC).not.toBeNull()
    expect(leaseC!.fencingToken).toBeGreaterThan(leaseB!.fencingToken)
  })

  test('PostgresLeaseCoordinator calls pg_try_advisory_lock and pg_advisory_unlock with deterministic key', async () => {
    const locked = new Set<string>()
    const coord = new PostgresLeaseCoordinator(
      {
        async query(sql, params) {
          const id = String(params?.[0] ?? '')
          if (sql.includes('pg_try_advisory_lock')) {
            if (locked.has(id)) return { rows: [{ locked: false }] }
            locked.add(id)
            return { rows: [{ locked: true }] }
          }
          const had = locked.delete(id)
          return { rows: [{ unlocked: had }] }
        },
      },
      'pg-node-1',
    )

    const l1 = await coord.tryAcquire('mission:42')
    expect(l1).not.toBeNull()
    expect(await coord.tryAcquire('mission:42', { holderId: 'pg-node-2' })).toBeNull()
    expect(await coord.release(l1!)).toBe(true)
    expect(await coord.tryAcquire('mission:42', { holderId: 'pg-node-2' })).not.toBeNull()
  })

  test('RedisLeaseCoordinator performs atomic compare-and-expire / compare-and-delete', async () => {
    const store = new Map<string, string>()
    const client: RedisLockClient = {
      async setNxPx(key, value) {
        if (store.has(key)) return false
        store.set(key, value)
        return true
      },
      async compareAndExpire(key, expectedValue) {
        return store.get(key) === expectedValue
      },
      async compareAndDelete(key, expectedValue) {
        if (store.get(key) !== expectedValue) return false
        store.delete(key)
        return true
      },
    }
    const coord = new RedisLeaseCoordinator(client, { holderId: 'r-node-1' })
    const out = await coord.withLease('job:99', { ttlMs: 500 }, async (lease) => {
      expect(await coord.tryAcquire('job:99', { holderId: 'r-node-2' })).toBeNull()
      expect(await coord.renew(lease, 1000)).not.toBeNull()
      return 'done'
    })
    expect(out).toBe('done')
    expect(store.size).toBe(0)
  })
})
