// @ts-nocheck
import { describe, expect, mock, test } from 'bun:test'

mock.module('../components/Toast', () => ({
  toast: { info: () => {}, warn: () => {}, error: () => {}, success: () => {} },
}))
const { createAppStore } = await import('../stores/app')

const socketFactory = () => ({ ws: null, connect() {}, disconnect() {}, send() {} })

const api = (streamPrompt) => ({
  getMessages: async () => [
    { id: 'u1', sessionId: 's1', role: 'user', content: 'hi', createdAt: '1' },
  ],
  getTodos: async () => [],
  getQueue: async () => [],
  listPendingPermissions: async () => ({ pending: [] }),
  getSession: async () => null,
  devHealth: async () => ({}),
  getConfig: async () => ({}),
  abortPrompt: async () => ({}),
  streamPrompt,
})

describe('REG-05: server restart mid-stream', () => {
  test('an interrupted stream_status surfaces STREAM_INTERRUPTED and ends the spinner, not a clean success', async () => {
    let onEvent
    let finish
    const a = {
      ...api(async () => {}),
      getStreamStatus: async () => ({
        sessionId: 's1',
        activeStream: {
          streamId: 'st-1',
          sessionID: 's1',
          messageId: 'm-asst',
          status: 'running',
          currentSequence: 3,
          earliestRetainedSequence: 1,
          inMemoryReplayAvailable: true,
          updatedAt: Date.now(),
        },
        pendingQuestions: [],
      }),
      attachStream: async (_id, o) => {
        onEvent = o.onEvent
        await new Promise((r) => {
          finish = r
        })
      },
    }
    const store = createAppStore(a as any, socketFactory as any)
    await store.selectSession('s1')
    await Promise.resolve()
    expect(store.state.streaming).toBe(true)

    onEvent({ type: 'stream_status', payload: { status: 'interrupted', stream_id: 'st-1' } })
    finish()
    await new Promise((r) => setTimeout(r, 0))

    expect(store.state.streaming).toBe(false)
    expect(store.state.errorCode).toBe('STREAM_INTERRUPTED')
  })
})
