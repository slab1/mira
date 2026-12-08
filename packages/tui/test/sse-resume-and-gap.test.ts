import { createRoot } from 'solid-js'
import { describe, expect, mock, test } from 'bun:test'

let msgLoads = 0
let todoLoads = 0
let capturedHandlers: Record<string, (arg?: any) => void> = {}

const mockRpc = {
  getMessages: async () => {
    msgLoads++
    return []
  },
  getTodos: async () => {
    todoLoads++
    return []
  },
  getQueue: async () => [],
  devHealth: async () => ({}),
  getConfig: async () => ({}),
}

const mockSocket = {
  ws: undefined,
  connect: mock(() => {}),
  send: mock(() => {}),
}

mock.module('../src/rpc/client', () => ({
  rpc: mockRpc,
  createSocket: (handlers: Record<string, (arg?: any) => void>) => {
    capturedHandlers = handlers
    return mockSocket
  },
}))

const { createSessionStore } = await import('../src/stores/session')

describe('CHT-06: TUI WebSocket gap and reset reconciliation', () => {
  test('reconciles messages and todos on WebSocket sequence gap and server.sync reset', async () => {
    msgLoads = 0
    todoLoads = 0
    mockSocket.send.mockClear()

    let store!: ReturnType<typeof createSessionStore>
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      store = createSessionStore()
    })

    try {
      await store.selectSession('sess-gap')
      const baseMsgs = msgLoads
      const baseTodos = todoLoads

      // Trigger WS sequence gap
      capturedHandlers.gap?.({ expected: 4, received: 7, reset: false })
      await new Promise((r) => setTimeout(r, 20))

      expect(mockSocket.send).toHaveBeenCalledWith({ type: 'sync', sinceSequence: 3 })
      expect(msgLoads).toBeGreaterThan(baseMsgs)
      expect(todoLoads).toBeGreaterThan(baseTodos)

      // Trigger server.sync reset
      const afterGapMsgs = msgLoads
      capturedHandlers.event?.({
        type: 'server.sync',
        payload: { reset: true, currentSequence: 0, replayed: 0 },
        sequence: 0,
        timestamp: Date.now(),
      })
      await new Promise((r) => setTimeout(r, 20))
      expect(msgLoads).toBeGreaterThan(afterGapMsgs)
    } finally {
      dispose()
    }
  })
})
