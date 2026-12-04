import { createRoot } from 'solid-js'
import { describe, expect, mock, test } from 'bun:test'

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const streamCallbacks: Record<string, (event: string, data: any) => void> = {}
const streamDeferreds: Record<string, Deferred<void>> = {}

const mockRpc = {
  getMessages: async () => [],
  getTodos: async () => [],
  getQueue: async () => [],
  devHealth: async () => ({}),
  getConfig: async () => ({}),
  queuePrompt: async () => ({ ok: true }),
  abortPrompt: mock(async () => ({ ok: true })),
  streamPrompt: async (id: string, _prompt: string, opts: any) => {
    streamCallbacks[id] = opts.onEvent
    const d = deferred<void>()
    streamDeferreds[id] = d
    if (opts.signal) {
      opts.signal.addEventListener('abort', () => d.resolve())
    }
    return d.promise
  },
}

const mockSocket = { ws: undefined, connect: mock(() => {}), send: mock(() => {}) }
mock.module('../src/rpc/client', () => ({ rpc: mockRpc, createSocket: () => mockSocket }))
const { createSessionStore } = await import('../src/stores/session')

describe('CHT-03: TUI cross-session stream isolation', () => {
  test('streaming in session A does not leak or block session B', async () => {
    let store!: ReturnType<typeof createSessionStore>
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      store = createSessionStore()
    })

    try {
      // 1. Select session A and start streaming
      await store.selectSession('session-A')
      const promptPromise = store.sendPrompt('Hello from A')

      // Emit delta on session A
      expect(store.state.streaming).toBe(true)
      streamCallbacks['session-A']?.('text_delta', { delta: 'Hello' })
      expect(store.state.streamText).toBe('Hello')

      // 2. Switch to session B while A is still streaming in background
      await store.selectSession('session-B')
      expect(store.state.currentId).toBe('session-B')
      expect(store.state.streaming).toBe(false)
      expect(store.state.streamText).toBe('')

      // 3. Emit further delta for session A in background
      streamCallbacks['session-A']?.('text_delta', { delta: ' World' })
      // Session B should still remain unaffected
      expect(store.state.streaming).toBe(false)
      expect(store.state.streamText).toBe('')

      // 4. Switch back to session A — its live stream state should be restored
      await store.selectSession('session-A')
      expect(store.state.currentId).toBe('session-A')
      expect(store.state.streaming).toBe(true)
      expect(store.state.streamText).toBe('Hello World')

      // 5. Complete stream for session A
      streamDeferreds['session-A']?.resolve()
      await promptPromise
      expect(store.state.streaming).toBe(false)
    } finally {
      dispose()
    }
  })
})
