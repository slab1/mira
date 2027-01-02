import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../storage/db.js'
import {
  deriveToolIdempotencyKey,
  InMemoryJournalStore,
  SideEffectReplayJournal,
} from './idempotency-journal.js'

const tempDirs: string[] = []
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'mira-idem-'))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('SideEffectReplayJournal (Gap 21)', () => {
  test('derives deterministic idempotency keys independent of JSON key order', () => {
    const a = deriveToolIdempotencyKey({
      sessionID: 's1',
      tool: 'write',
      args: { path: 'a.ts', content: 'hi' },
      explicitKey: 'tok-1',
    })
    const b = deriveToolIdempotencyKey({
      sessionID: 's1',
      tool: 'write',
      args: { content: 'hi', path: 'a.ts' },
      explicitKey: 'tok-1',
    })
    expect(a.idempotencyKey).toBe(b.idempotencyKey)
    expect(a.argsHash).toBe(b.argsHash)
  })

  test('executes once on initial call and replays stored result without re-triggering side effect', async () => {
    const dir = makeTmp()
    const db = createDatabase(join(dir, 'journal.db'))
    const journal = new SideEffectReplayJournal({ db })

    let executions = 0
    const r1 = await journal.runIdempotent(
      { sessionID: 's1', tool: 'bash', args: { command: 'echo deploy' }, explicitKey: 'k-1' },
      async () => {
        executions++
        return { exitCode: 0, receipt: `run-${executions}` }
      },
    )
    expect(r1.replayed).toBe(false)
    expect(r1.result).toEqual({ exitCode: 0, receipt: 'run-1' })

    const r2 = await journal.runIdempotent(
      { sessionID: 's1', tool: 'bash', args: { command: 'echo deploy' }, explicitKey: 'k-1' },
      async () => {
        executions++
        return { exitCode: 0, receipt: `run-${executions}` }
      },
    )
    expect(r2.replayed).toBe(true)
    expect(r2.result).toEqual({ exitCode: 0, receipt: 'run-1' })
    expect(executions).toBe(1)

    // Re-opening journal on same DB recovers persisted WAL result
    const journal2 = new SideEffectReplayJournal({ db })
    const replay = journal2.getReplay({
      sessionID: 's1',
      tool: 'bash',
      args: { command: 'echo deploy' },
      explicitKey: 'k-1',
    })
    expect(replay.hit).toBe(true)
    expect(replay.result).toEqual({ exitCode: 0, receipt: 'run-1' })
  })

  test('coalesces concurrent identical in-flight calls and supports passthrough miss errors', async () => {
    const journal = new SideEffectReplayJournal({ store: new InMemoryJournalStore() })
    let calls = 0
    const p1 = journal.runIdempotent(
      { sessionID: 's2', tool: 'write', args: { path: 'x.ts' }, explicitKey: 'k-2' },
      async () => {
        calls++
        await new Promise((r) => setTimeout(r, 20))
        return { written: true }
      },
    )
    const p2 = journal.runIdempotent(
      { sessionID: 's2', tool: 'write', args: { path: 'x.ts' }, explicitKey: 'k-2' },
      async () => {
        calls++
        return { written: false }
      },
    )
    const [a, b] = await Promise.all([p1, p2])
    expect(calls).toBe(1)
    expect(a.result).toEqual({ written: true })
    expect(b.replayed).toBe(true)

    await expect(
      journal.runIdempotent(
        { sessionID: 's2', tool: 'write', args: { path: 'missing.ts' }, passthroughOnly: true },
        async () => ({ ok: true }),
      ),
    ).rejects.toThrow(/Passthrough replay miss/)
  })

  test('seeds forked session ledger and prunes expired records', async () => {
    let now = 1_000
    const dir = makeTmp()
    const db = createDatabase(join(dir, 'fork.db'))
    const journal = new SideEffectReplayJournal({ db, ttlMs: 5_000, now: () => now })

    await journal.runIdempotent(
      { sessionID: 'parent', tool: 'patch', args: { n: 1 }, explicitKey: 'p1' },
      async () => ({ patched: 1 }),
    )
    const seeded = journal.seedFork('parent', 'child')
    expect(seeded).toBe(1)
    expect(journal.listSessionRecords('child')).toHaveLength(1)

    now = 10_000
    const pruned = journal.pruneExpired()
    expect(pruned).toBe(2)
  })
})
