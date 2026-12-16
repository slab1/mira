// @ts-nocheck
import { describe, expect, mock, test } from 'bun:test'

mock.module('../components/Toast', () => ({
  toast: { info: () => {}, warn: () => {}, error: () => {}, success: () => {} },
}))
const { createAppStore } = await import('../stores/app')

const socketFactory = () => ({ ws: null, connect() {}, disconnect() {}, send() {} })

function api(streamPrompt) {
  return {
    getMessages: async () => [
      { id: 'u1', sessionId: 's1', role: 'user', content: 'hi', createdAt: '1' },
    ],
    getTodos: async () => [],
    getQueue: async () => [],
    listPendingPermissions: async () => ({ pending: [] }),
    getSession: async () => null,
    devHealth: async () => ({}),
    getConfig: async () => ({}),
    getStreamStatus: async () => ({ sessionId: 's1', activeStream: null, pendingQuestions: [] }),
    abortPrompt: async () => ({}),
    streamPrompt,
  }
}

describe('stoppedByUser', () => {
  test('Stop marks the turn as stopped; the next send clears it', async () => {
    let release
    const streamPrompt = (_id, _p, o) =>
      new Promise((resolve) => {
        release = resolve
        o.signal?.addEventListener('abort', () => resolve())
      })
    const store = createAppStore(api(streamPrompt) as any, socketFactory as any)
    await store.selectSession('s1')
    expect(store.state.stoppedByUser).toBe(false)

    const sending = store.sendPrompt('work on it')
    await new Promise((r) => setTimeout(r, 0))
    expect(store.state.streaming).toBe(true)

    store.stopStream()
    await sending
    expect(store.state.streaming).toBe(false)
    expect(store.state.stoppedByUser).toBe(true)

    const next = store.sendPrompt('continue')
    await new Promise((r) => setTimeout(r, 0))
    expect(store.state.stoppedByUser).toBe(false)
    store.stopStream()
    await next
    release?.()
  })

  test('Stop with nothing running does not mark a stopped turn', async () => {
    const store = createAppStore(api(async () => {}) as any, socketFactory as any)
    await store.selectSession('s1')
    store.stopStream()
    expect(store.state.stoppedByUser).toBe(false)
  })
})
