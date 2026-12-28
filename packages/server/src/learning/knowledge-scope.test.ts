import { describe, expect, test } from 'bun:test'
import { KnowledgeBase, entryReadableBy } from './knowledge.js'
import { createOwnerMemoryScope, createSessionMemoryScope } from '../memory/scope.js'

const alice = createSessionMemoryScope({ id: 's1', ownerID: 'alice', projectID: 'p1', cwd: '/w/a' })
const bob = createSessionMemoryScope({ id: 's2', ownerID: 'bob', projectID: 'p1', cwd: '/w/a' })
const input = (title: string) => ({
  tier: 'semantic' as const,
  source: 'user' as const,
  title,
  content: `${title} about deployment keys`,
})

describe('KnowledgeBase scope enforcement', () => {
  test('owner-visible entries are private to their owner', async () => {
    const kb = new KnowledgeBase({})
    const e = await kb.store(input('alice secret plan'), alice)
    const q = { query: 'alice secret plan deployment keys', minScore: 0 }
    expect((await kb.retrieve(q, alice)).map((x) => x.id)).toContain(e.id)
    expect((await kb.retrieve(q, bob)).map((x) => x.id)).not.toContain(e.id)
  })

  test('unscoped (legacy/global) entries stay visible to everyone', async () => {
    const kb = new KnowledgeBase({})
    const e = await kb.store(input('shared convention'))
    const q = { query: 'shared convention deployment keys', minScore: 0 }
    expect((await kb.retrieve(q, bob)).map((x) => x.id)).toContain(e.id)
    expect((await kb.retrieve(q)).map((x) => x.id)).toContain(e.id)
  })

  test('another owner cannot remove, update or restore a private entry', async () => {
    const kb = new KnowledgeBase({})
    const e = await kb.store(input('alice only'), alice)
    expect(kb.remove(e.id, bob)).toBe(false)
    expect(await kb.update(e.id, { title: 'hijacked' }, bob)).toBeNull()
    expect(await kb.restore(e.id, bob)).toBeNull()
    expect(kb.get(e.id)?.title).toBe('alice only')
    expect(kb.remove(e.id, alice)).toBe(true)
  })

  test('project visibility is shared inside the project only', async () => {
    const kb = new KnowledgeBase({})
    const e = await kb.store({ ...input('project note'), visibility: 'project' }, alice)
    expect(entryReadableBy(e, bob)).toBe(false) // project reads still require the same owner
    const other = createOwnerMemoryScope('alice')
    expect(entryReadableBy(e, other)).toBe(false) // owner scope has no projectID
    expect(entryReadableBy(e, alice)).toBe(true)
  })

  test('invalid visibility and callers forging a stamp through metadata are rejected', async () => {
    const kb = new KnowledgeBase({})
    await expect(kb.store({ ...input('x'), visibility: 'public' }, alice)).rejects.toThrow()
    await expect(
      kb.store({ ...input('y'), visibility: 'project' }, createOwnerMemoryScope('alice')),
    ).rejects.toThrow()
    const forged = await kb.store({
      ...input('z'),
      metadata: { __scope: { scope: { ...bob }, visibility: 'owner' } as never },
    })
    expect(entryReadableBy(forged, alice)).toBe(true) // stamp stripped, stays unscoped
  })

  test('graph-neighbor and entity-neighbor expansion enforce reader visibility', async () => {
    const kb = new KnowledgeBase({})
    const sharedText = 'token rotation auth/token.ts TokenService safeguard'
    const sharedEntry = await kb.store({
      tier: 'semantic',
      source: 'system',
      title: 'Shared token baseline',
      content: sharedText,
      tags: ['auth', 'token'],
    })
    const alicePrivate = await kb.store(
      {
        tier: 'semantic',
        source: 'user',
        title: 'Alice secret TokenService key',
        content: `Alice confidential note ${sharedText}`,
        tags: ['auth', 'token'],
        links: [sharedEntry.id],
      },
      alice,
    )

    // Ensure shared entry links directly to Alice's private entry as well
    if (!sharedEntry.graphLinks.includes(alicePrivate.id)) {
      sharedEntry.graphLinks.push(alicePrivate.id)
    }

    const resBob = await kb.retrieve(
      { query: sharedText, limit: 10, minScore: 0, hybrid: true },
      bob,
    )
    expect(resBob.map((e) => e.id)).toContain(sharedEntry.id)
    expect(resBob.map((e) => e.id)).not.toContain(alicePrivate.id)

    const resAlice = await kb.retrieve(
      { query: sharedText, limit: 10, minScore: 0, hybrid: true },
      alice,
    )
    expect(resAlice.map((e) => e.id)).toContain(alicePrivate.id)

    // Cognitive packet helper forwards scope as well
    const bobPacket = await kb.buildCognitivePacket(sharedText, 6, bob)
    expect(bobPacket).not.toContain('Alice secret TokenService key')
    const alicePacket = await kb.buildCognitivePacket(sharedText, 6, alice)
    expect(alicePacket).toContain('Alice secret TokenService key')
  })

  test('SessionPrompt loadContext enforces session scope on sharedKnowledge fallback and doom-loop retrieval', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { createDatabase, migrate } = await import('../storage/db.js')
    const { Bus } = await import('../bus/index.js')
    const { PermissionManager } = await import('../permission/index.js')
    const { ToolRegistry } = await import('../tools/registry.js')
    const { SessionPrompt } = await import('../session/prompt.js')
    const { setSharedKnowledge, sharedKnowledge } = await import('./knowledge.js')

    const dir = mkdtempSync(join(tmpdir(), 'mira-prompt-scope-'))
    const db = createDatabase(join(dir, 'test.db'))
    const prevShared = sharedKnowledge()
    try {
      await migrate(db)
      const scopedSharedKb = new KnowledgeBase({ db })
      setSharedKnowledge(scopedSharedKb)

      await scopedSharedKb.store(
        {
          tier: 'semantic',
          source: 'user',
          title: 'Alice deployment secret',
          content: 'Alice private credential vault-alpha-9911 for project rollout',
          tags: ['deployment'],
        },
        alice,
      )
      await scopedSharedKb.store(
        {
          tier: 'semantic',
          source: 'system',
          title: 'Doom-loop repeated tool "read" on alice-secret-path',
          content: 'Avoid repeating doom-loop anti-pattern avoid repeat on alice-secret-path',
          tags: ['doom-loop', 'anti-pattern'],
        },
        alice,
      )

      const now = Date.now()
      const bobSessionId = 'bob-session-1'
      await db.insert(db.schema.sessions).values({
        id: bobSessionId,
        title: 'Bob workspace',
        ownerID: 'bob',
        model: 'openai/gpt-4o-mini',
        provider: 'openai',
        cwd: dir,
        createdAt: now,
        updatedAt: now,
      })

      let capturedMessages: Array<{ role: string; content: unknown }> = []
      const fakeGateway = {
        async stream(opts: { messages: Array<{ role: string; content: unknown }> }) {
          capturedMessages = opts.messages
          async function* gen() {
            yield { type: 'text', text: 'ok' }
            yield { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } }
          }
          return gen()
        },
        async complete() {
          return { text: 'ok' }
        },
        async summarize() {
          return 'ok'
        },
        async listModels() {
          return []
        },
        stats() {
          return { requests: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, avgLatencyMs: 0, byModel: {} }
        },
      }
      const bus = new Bus()
      const permissions = new PermissionManager({ read: { '*': 'allow' } })
      const tools = new ToolRegistry({ db, bus, permissions, gateway: fakeGateway as never })
      // Intentionally omit `knowledge` on deps so SessionPrompt exercises the sharedKnowledge() fallback path
      const sp = new SessionPrompt({
        db,
        bus,
        gateway: fakeGateway as never,
        tools,
        permissions,
      })

      const res = await sp.streamResponse(
        bobSessionId,
        'deployment credential rollout doom-loop anti-pattern avoid repeat',
      )
      await res.text()

      const promptBlob = JSON.stringify(capturedMessages)
      expect(promptBlob).not.toContain('vault-alpha-9911')
      expect(promptBlob).not.toContain('alice-secret-path')
    } finally {
      setSharedKnowledge(prevShared)
      try {
        db.sqlite.close()
      } catch {}
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
