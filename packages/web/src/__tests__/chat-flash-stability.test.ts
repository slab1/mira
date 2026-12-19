// @ts-nocheck
import { describe, expect, test, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { groupIntoTurns } from '../components/turns'
import { keyed } from '../stores/message-keys'

mock.module('../components/Toast', () => ({
  toast: {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
  },
}))

const { createAppStore } = await import('../stores/app')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

describe('chat flash stability regressions', () => {
  test('prepending earlier messages preserves user-anchored turn IDs', () => {
    const recent = [
      { ...keyed('u-2'), sessionId: 's', role: 'user', content: 'second', createdAt: '' },
      { ...keyed('a-2'), sessionId: 's', role: 'assistant', content: 'reply 2', createdAt: '' },
    ]
    const withEarlier = [
      { ...keyed('u-1'), sessionId: 's', role: 'user', content: 'first', createdAt: '' },
      { ...keyed('a-1'), sessionId: 's', role: 'assistant', content: 'reply 1', createdAt: '' },
      ...recent,
    ]
    const beforeIds = groupIntoTurns(recent, false).map((t) => t.id)
    const afterIds = groupIntoTurns(withEarlier, false).map((t) => t.id)
    expect(afterIds.slice(1)).toEqual(beforeIds)
  })

  test('loadingMessages stays true during selectSession fetch and clears only for the active selection', async () => {
    const msgsA = deferred<any>()
    const msgsB = deferred<any>()
    const api = {
      getMessages: (id: string) => (id === 'A' ? msgsA.promise : msgsB.promise),
      getTodos: async () => [],
      getQueue: async () => [],
      listPendingPermissions: async () => ({ pending: [] }),
      getSession: async () => null,
      devHealth: async () => ({}),
      getConfig: async () => ({}),
    }
    const socketFactory = () => ({ ws: null, connect() {}, disconnect() {}, send() {} })
    const store = createAppStore(api as any, socketFactory as any)

    expect(store.state.loadingMessages).toBe(false)
    const pA = store.selectSession('A')
    expect(store.state.loadingMessages).toBe(true)

    const pB = store.selectSession('B')
    expect(store.state.loadingMessages).toBe(true)

    // Stale resolution for A must not turn off loadingMessages while B is still loading
    msgsA.resolve([{ id: 'm-a', sessionId: 'A', role: 'user', content: 'A', createdAt: '' }])
    await pA
    expect(store.state.loadingMessages).toBe(true)

    msgsB.resolve([{ id: 'm-b', sessionId: 'B', role: 'user', content: 'B', createdAt: '' }])
    await pB
    expect(store.state.loadingMessages).toBe(false)
    expect(store.state.messages.map((m) => m.id)).toEqual(['m-b'])

    store.startDraft()
    expect(store.state.loadingMessages).toBe(false)
  })

  test('loadCost does not replace sessions array when metadata is unchanged', async () => {
    const session = {
      id: 's1',
      title: 'Existing',
      updatedAt: 1000,
      costUsd: 0.01,
      tokensIn: 100,
      tokensOut: 50,
    }
    const api = {
      listSessions: async () => [session],
      getMessages: async () => [],
      getTodos: async () => [],
      getQueue: async () => [],
      listPendingPermissions: async () => ({ pending: [] }),
      getSession: async () => ({ ...session }),
      devHealth: async () => ({}),
      getConfig: async () => ({}),
    }
    const socketFactory = () => ({ ws: null, connect() {}, disconnect() {}, send() {} })
    const store = createAppStore(api as any, socketFactory as any)
    await store.loadSessions()
    const beforeRef = store.state.sessions[0]
    await store.loadCost()
    expect(store.state.sessions[0]).toBe(beforeRef)
  })

  test('ChatView suppresses empty-state splash during loadingMessages and guards refetchJobs equality', () => {
    const chatSrc = readFileSync(resolve(import.meta.dir, '../components/ChatView.tsx'), 'utf8')
    expect(chatSrc).toContain('s().loadingMessages')
    expect(chatSrc).toContain('prev.length === next.length && prev.every')
    expect(chatSrc).toContain("if (v === '/') void props.settings?.loadAll()")
  })
})
