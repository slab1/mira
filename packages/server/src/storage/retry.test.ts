import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  isSqliteBusyError,
  withSqliteRetry,
  withSqliteRetrySync,
  withSqliteTransaction,
} from './retry.js'

describe('SQLite WAL retry middleware', () => {
  test('classifies busy/locked errors accurately', () => {
    expect(isSqliteBusyError({ code: 'SQLITE_BUSY', message: 'busy' })).toBe(true)
    expect(isSqliteBusyError({ code: 'SQLITE_LOCKED_SHAREDCACHE' })).toBe(true)
    expect(isSqliteBusyError(new Error('database is locked'))).toBe(true)
    expect(isSqliteBusyError({ cause: new Error('database table is locked') })).toBe(true)
    expect(isSqliteBusyError(new Error('UNIQUE constraint failed'))).toBe(false)
    expect(isSqliteBusyError(null)).toBe(false)
  })

  test('retries async busy errors with exponential backoff and succeeds', async () => {
    let attempts = 0
    const delays: number[] = []
    const result = await withSqliteRetry(
      async () => {
        attempts += 1
        if (attempts < 3) {
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
        }
        return 'ok'
      },
      {
        maxRetries: 4,
        baseDelayMs: 10,
        maxDelayMs: 100,
        jitter: false,
        sleep: async (ms) => {
          delays.push(ms)
        },
      },
    )
    expect(result).toBe('ok')
    expect(attempts).toBe(3)
    expect(delays).toEqual([10, 20])
  })

  test('rethrows non-busy errors immediately without retrying', async () => {
    let attempts = 0
    await expect(
      withSqliteRetry(
        async () => {
          attempts += 1
          throw new Error('syntax error')
        },
        { maxRetries: 3, sleep: async () => {} },
      ),
    ).rejects.toThrow('syntax error')
    expect(attempts).toBe(1)
  })

  test('exhausts maxRetries on persistent contention', async () => {
    let attempts = 0
    await expect(
      withSqliteRetry(
        async () => {
          attempts += 1
          throw new Error('SQLITE_BUSY: database is locked')
        },
        { maxRetries: 2, baseDelayMs: 1, jitter: false, sleep: async () => {} },
      ),
    ).rejects.toThrow(/SQLITE_BUSY/)
    expect(attempts).toBe(3)
  })

  test('supports sync retry and BEGIN IMMEDIATE transactions with rollback on error', () => {
    const db = new Database(':memory:')
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);')
      const inserted = withSqliteTransaction(
        db,
        () => {
          db.prepare('INSERT INTO items (name) VALUES (?)').run('alpha')
          return 1
        },
        { maxRetries: 2, baseDelayMs: 1 },
      )
      expect(inserted).toBe(1)

      let syncAttempts = 0
      const value = withSqliteRetrySync(
        () => {
          syncAttempts += 1
          if (syncAttempts === 1) throw new Error('database is locked')
          return 'recovered'
        },
        { maxRetries: 2, baseDelayMs: 1, jitter: false },
      )
      expect(value).toBe('recovered')
      expect(syncAttempts).toBe(2)

      expect(() =>
        withSqliteTransaction(db, () => {
          db.prepare('INSERT INTO items (name) VALUES (?)').run('rolled-back')
          throw new Error('boom')
        }),
      ).toThrow('boom')
      const rows = db.prepare('SELECT name FROM items').all() as Array<{ name: string }>
      expect(rows).toEqual([{ name: 'alpha' }])
    } finally {
      db.close()
    }
  })
})
