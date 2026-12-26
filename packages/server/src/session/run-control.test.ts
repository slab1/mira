/**
 * Phase C-4: Mika-inspired Task Interruption, Redirection (`RunInbox`),
 * and Durable Follow-Up Queue (`FollowUpQueue`) tests.
 */
import { describe, test, expect, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase, migrate } from '../storage/db.js'
import { SessionPrompt } from './prompt.js'
import { RunInbox } from './run-inbox.js'
import { FollowUpQueue } from './follow-up-queue.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import type { Gateway, GatewayChunk } from '../gateway/index.js'

const stubGateway: Gateway = {
  stream: () => Promise.resolve((async function* () {})()),
  complete: async () => ({ text: '' }),
  summarize: async () => '',
  listModels: async () => [],
  stats: () => ({
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUSD: 0,
    avgLatencyMs: 0,
    byModel: {},
  }),
}

describe('RunInbox and FollowUpQueue (Phase C-4)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-run-control-'))

  afterAll(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  test('RunInbox interrupts & redirects an active SessionPrompt run between steps without aborting', async () => {
    const db = createDatabase(join(dir, 'inbox-redirect.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({
      read: { '*': 'allow' },
      external_directory: 'allow',
    })
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })
    const sampleFile = join(dir, 'sample.txt')
    writeFileSync(sampleFile, 'hello sample\n')

    const capturedPrompts: string[][] = []
    let streamCalls = 0
    // Assigned after `gateway` is built; the stub's closure reads it first.
    // eslint-disable-next-line prefer-const
    let sp!: SessionPrompt
    let assistantMessageID = ''
    let sessionID = ''

    const gateway: Gateway = {
      ...stubGateway,
      stream: ({ messages }) => {
        streamCalls++
        capturedPrompts.push(
          messages.map((m) =>
            typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
          ),
        )
        if (streamCalls === 1) {
          // Deliver a live redirection while step 1 is executing before step 2 begins
          sp.redirectRun(sessionID, 'Focus exclusively on unit tests instead', {
            runID: assistantMessageID,
            sender: 'operator-1',
            reason: 'scope change',
          })
          const chunks: GatewayChunk[] = [
            {
              type: 'tool-call',
              toolCall: {
                id: 'tc-1',
                name: 'read',
                args: { filePath: sampleFile },
              },
            },
            { type: 'finish', finishReason: 'tool-calls' },
          ]
          return Promise.resolve(
            (async function* () {
              yield* chunks
            })(),
          )
        }
        const chunks: GatewayChunk[] = [
          { type: 'text-delta', text: 'Redirected to unit tests cleanly.' },
          { type: 'finish', finishReason: 'stop' },
        ]
        return Promise.resolve(
          (async function* () {
            yield* chunks
          })(),
        )
      },
    }

    sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'RunInbox Redirect Test', cwd: dir })
    sessionID = sess.id
    assistantMessageID = crypto.randomUUID()
    await db.insert(db.schema.messages).values([
      { id: crypto.randomUUID(), sessionID: sess.id, role: 'user', createdAt: Date.now() },
      { id: assistantMessageID, sessionID: sess.id, role: 'assistant', createdAt: Date.now() },
    ])

    const busEvents: Array<{ type: string; payload: unknown }> = []
    bus.subscribe('session.updated', (ev) => {
      busEvents.push({ type: ev.type, payload: ev.payload })
    })

    const writer = {
      write: () => {},
      close: async () => {},
    } as unknown as WritableStreamDefaultWriter<Uint8Array>

    await (sp as unknown as { runLoop: (o: Record<string, unknown>) => Promise<void> }).runLoop({
      sessionID: sess.id,
      assistantMessageID,
      userText: 'Audit the repository',
      model: 'openai/gpt-4o',
      systemPrompt: 'test prompt',
      send: () => {},
      writer,
    })

    expect(streamCalls).toBe(2)
    expect(
      capturedPrompts[1].some((m) =>
        m.includes('[LIVE RUN REDIRECT] Focus exclusively on unit tests instead'),
      ),
    ).toBe(true)
    expect(
      busEvents.some(
        (e) =>
          (e.payload as { kind?: string; signalKind?: string })?.kind === 'run.redirected' &&
          (e.payload as { signalKind?: string })?.signalKind === 'redirect',
      ),
    ).toBe(true)

    const hist = sp.runInbox.history(sessionID)
    expect(hist).toHaveLength(1)
    expect(hist[0].status).toBe('delivered')
  })

  test('RunInbox targeted cancellation aborts only matching active run and preserves audit trail', async () => {
    const db = createDatabase(join(dir, 'inbox-cancel.db'))
    await migrate(db)
    const bus = new Bus()
    const inbox = new RunInbox({ db, bus })

    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const unreg1 = inbox.registerRun('sess-cancel', 'run-1', ac1)
    const unreg2 = inbox.registerRun('sess-cancel', 'run-2', ac2)

    expect(inbox.activeRunIDs('sess-cancel').sort()).toEqual(['run-1', 'run-2'])

    inbox.send({
      sessionID: 'sess-cancel',
      runID: 'run-1',
      kind: 'cancel',
      reason: 'superseded by user',
    })

    expect(ac1.signal.aborted).toBe(true)
    expect(ac2.signal.aborted).toBe(false)

    const directivesRun1 = inbox.consumeControlDirectives('sess-cancel', 'run-1')
    expect(directivesRun1.cancelled).toBe(true)
    expect(directivesRun1.cancelReason).toBe('superseded by user')

    unreg1()
    unreg2()
    expect(inbox.activeRunIDs('sess-cancel')).toEqual([])
  })

  test('FollowUpQueue persists across restarts, respects priority/schedule, and recovers expired leases', async () => {
    const dbFile = join(dir, 'followup.db')
    const db1 = createDatabase(dbFile)
    await migrate(db1)
    const q1 = new FollowUpQueue({ db: db1, bus: new Bus(), defaultLeaseTtlMs: 1_000 })

    const t0 = 20_000_000
    const low = q1.enqueue({
      sessionID: 'sess-fu',
      prompt: 'Low priority cleanup',
      priority: 1,
      now: t0,
    })
    const high = q1.enqueue({
      sessionID: 'sess-fu',
      prompt: 'High priority follow-up verification',
      priority: 10,
      maxAttempts: 2,
      now: t0 + 10,
    })
    const future = q1.enqueue({
      sessionID: 'sess-fu',
      prompt: 'Deferred nightly check',
      priority: 100,
      runAfter: t0 + 5_000,
      now: t0 + 20,
    })

    // Boot 1 claims high priority item then simulates crash before completion
    const claimed1 = q1.claimNext({ owner: 'worker-1', leaseTtlMs: 1_000, now: t0 + 100 })
    expect(claimed1?.id).toBe(high.id)
    expect(claimed1?.attempts).toBe(1)
    expect(claimed1?.status).toBe('claimed')

    // Simulated server restart — fresh DB handle + queue instance over same SQLite file
    const db2 = createDatabase(dbFile)
    await migrate(db2)
    const q2 = new FollowUpQueue({ db: db2, bus: new Bus(), defaultLeaseTtlMs: 1_000 })

    // Before lease expiry, worker-2 gets the low priority item (deferred future item not ready yet)
    const claimedLow = q2.claimNext({ owner: 'worker-2', leaseTtlMs: 2_000, now: t0 + 500 })
    expect(claimedLow?.id).toBe(low.id)
    expect(q2.complete(low.id, 'cleaned', 'worker-2', t0 + 600)?.status).toBe('completed')

    // After lease expires at t0 + 1_100, claiming recovers `high` automatically (attempt #2)
    const recovered = q2.claimNext({ owner: 'worker-2', leaseTtlMs: 2_000, now: t0 + 1_500 })
    expect(recovered?.id).toBe(high.id)
    expect(recovered?.attempts).toBe(2)

    // Exceeding maxAttempts (2) marks failed rather than looping forever
    const failed = q2.fail(high.id, 'transient crash', { owner: 'worker-2', now: t0 + 1_600 })
    expect(failed?.status).toBe('failed')
    expect(failed?.lastError).toBe('transient crash')

    // Once t0 + 5_000 arrives, deferred item becomes claimable and completes cleanly
    const claimedFuture = q2.claimNext({ owner: 'worker-2', now: t0 + 5_100 })
    expect(claimedFuture?.id).toBe(future.id)
    expect(q2.complete(future.id, 'done', 'worker-2', t0 + 5_200)?.status).toBe('completed')
  })

  test('SessionPrompt auto-dispatches FollowUpQueue items after successful turn completion', async () => {
    const db = createDatabase(join(dir, 'auto-dispatch.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({})
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    const seenTexts: string[] = []
    const gateway: Gateway = {
      ...stubGateway,
      stream: ({ messages }) => {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')
        if (lastUser && typeof lastUser.content === 'string') {
          seenTexts.push(lastUser.content)
        }
        const chunks: GatewayChunk[] = [
          { type: 'text-delta', text: 'Turn completed.' },
          { type: 'finish', finishReason: 'stop' },
        ]
        return Promise.resolve(
          (async function* () {
            yield* chunks
          })(),
        )
      },
    }

    const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess = await sp.createSession({ title: 'Auto Dispatch Test' })
    const fu = sp.enqueueFollowUp({
      sessionID: sess.id,
      prompt: 'Run post-edit regression suite',
      autoDispatch: true,
    })

    const resp = await sp.streamResponse(sess.id, 'Implement feature X')
    await resp.text()

    // Give detached follow-up turn a moment to settle
    for (let i = 0; i < 40; i++) {
      const cur = sp.followUpQueue.get(fu.id)
      if (cur?.status === 'completed') break
      await new Promise((r) => setTimeout(r, 25))
    }

    expect(sp.followUpQueue.get(fu.id)?.status).toBe('completed')
    expect(seenTexts).toContain('Implement feature X')
    expect(seenTexts).toContain('Run post-edit regression suite')
  })

  test('closing SQLite immediately after response.text() logs no closed-database loop error', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({})
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })
    const gateway: Gateway = {
      ...stubGateway,
      stream: () =>
        Promise.resolve(
          (async function* () {
            yield { type: 'text-delta', text: 'Done.' } as GatewayChunk
            yield { type: 'finish', finishReason: 'stop' } as GatewayChunk
          })(),
        ),
    }

    const errors: string[] = []
    const origError = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }

    try {
      const sp = new SessionPrompt({ db, bus, gateway, tools, permissions })
      const sess = await sp.createSession({ title: 'Immediate Close Test' })
      const resp = await sp.streamResponse(sess.id, 'Quick check')
      await resp.text()
      db.sqlite.close()

      // Allow any remaining microtasks in runLoop to settle
      await new Promise((r) => setTimeout(r, 25))
    } finally {
      console.error = origError
    }

    expect(errors.filter((e) => e.includes('Cannot use a closed database'))).toEqual([])
    expect(errors.filter((e) => e.includes('[mira] loop error'))).toEqual([])
  })

  test('durable FollowUpQueue worker recovers stale claims on startup and dispatches only autoDispatch items', async () => {
    const db = createDatabase(join(dir, 'worker-recovery.db'))
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({})
    const tools = new ToolRegistry({ db, bus, permissions, gateway: stubGateway })

    const seenTexts: string[] = []
    const gateway: Gateway = {
      ...stubGateway,
      stream: ({ messages }) => {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')
        if (lastUser && typeof lastUser.content === 'string') {
          seenTexts.push(lastUser.content)
        }
        const chunks: GatewayChunk[] = [
          { type: 'text-delta', text: 'Recovered and completed.' },
          { type: 'finish', finishReason: 'stop' },
        ]
        return Promise.resolve(
          (async function* () {
            yield* chunks
          })(),
        )
      },
    }

    const sp1 = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const sess1 = await sp1.createSession({ title: 'Stale Recovery Session 1' })
    const sess2 = await sp1.createSession({ title: 'Same-Session Serialized' })

    // Simulate a follow-up that was mid-flight when the previous server crashed (lease not yet expired)
    const stale = sp1.enqueueFollowUp({
      sessionID: sess1.id,
      prompt: 'Finish interrupted follow-up',
      autoDispatch: true,
      maxAttempts: 3,
    })
    const crashedClaim = sp1.followUpQueue.claimNext({
      owner: 'dead-worker',
      sessionID: sess1.id,
      leaseTtlMs: 60_000,
    })
    expect(crashedClaim?.id).toBe(stale.id)
    expect(sp1.followUpQueue.get(stale.id)?.status).toBe('claimed')

    // Manual (autoDispatch: false) item must NOT be auto-claimed by background worker
    const manual = sp1.enqueueFollowUp({
      sessionID: sess2.id,
      prompt: 'Wait for manual trigger',
      autoDispatch: false,
    })

    // Fresh SessionPrompt simulating restart
    const sp2 = new SessionPrompt({ db, bus, gateway, tools, permissions })
    const recovered = sp2.startFollowUpWorker({
      pollIntervalMs: 500,
      maxConcurrency: 2,
      leaseTtlMs: 5_000,
      ownerPrefix: 'boot-2',
    })
    expect(recovered.requeued).toBe(1)

    try {
      for (let i = 0; i < 40; i++) {
        if (sp2.followUpQueue.get(stale.id)?.status === 'completed') break
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(sp2.followUpQueue.get(stale.id)?.status).toBe('completed')
      expect(seenTexts).toContain('Finish interrupted follow-up')
      expect(sp2.followUpQueue.get(manual.id)?.status).toBe('pending')
      expect(seenTexts).not.toContain('Wait for manual trigger')
    } finally {
      await sp2.stopFollowUpWorker()
    }
  })
})
