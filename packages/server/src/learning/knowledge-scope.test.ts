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
})
