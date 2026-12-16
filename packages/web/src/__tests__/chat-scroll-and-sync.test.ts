// @ts-nocheck
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { resolveScrollPinState } from '../components/scrollHelpers'

mock.module('../components/Toast', () => ({
  toast: {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
  },
}))

const { createAppStore } = await import('../stores/app')

const originalWebSocket = globalThis.WebSocket
const originalWindow = globalThis.window
const originalDocument = globalThis.document

afterEach(() => {
  const iv = (globalThis.window as { __miraCostIv?: ReturnType<typeof setInterval> } | undefined)
    ?.__miraCostIv
  if (iv) clearInterval(iv)
  globalThis.WebSocket = originalWebSocket
  globalThis.window = originalWindow
  globalThis.document = originalDocument
})

describe('chat scroll pinning helper', () => {
  test('stays pinned when content grows or composer shrinks viewport without upward user scroll', () => {
    // Initially at bottom: scrollHeight=1000, clientHeight=400, scrollTop=600
    // Agent streams +300px of content before ResizeObserver snaps scrollTop
    const onStreamGrowth = resolveScrollPinState({
      currentlyPinned: true,
      isProgrammaticScroll: false,
      scrollTop: 600,
      lastScrollTop: 600,
      scrollHeight: 1300,
      clientHeight: 400,
    })
    expect(onStreamGrowth.pinned).toBe(true)

    // Composer panel expands (e.g. tool card), shrinking clientHeight to 260
    const onContainerShrink = resolveScrollPinState({
      currentlyPinned: true,
      isProgrammaticScroll: false,
      scrollTop: 600,
      lastScrollTop: 600,
      scrollHeight: 1000,
      clientHeight: 260,
    })
    expect(onContainerShrink.pinned).toBe(true)
  })

  test('ignores intermediate frames during programmatic scrollToBottom', () => {
    const midJump = resolveScrollPinState({
      currentlyPinned: true,
      isProgrammaticScroll: true,
      scrollTop: 120,
      lastScrollTop: 600,
      scrollHeight: 1200,
      clientHeight: 400,
    })
    expect(midJump.pinned).toBe(true)
  })

  test('unpins on genuine upward user scroll and re-pins when returning to bottom', () => {
    const scrolledUp = resolveScrollPinState({
      currentlyPinned: true,
      isProgrammaticScroll: false,
      scrollTop: 320,
      lastScrollTop: 600,
      scrollHeight: 1000,
      clientHeight: 400,
    })
    expect(scrolledUp.pinned).toBe(false)
    expect(scrolledUp.nextLastScrollTop).toBe(320)

    // Moving down slightly while still away from bottom stays unpinned
    const stillReading = resolveScrollPinState({
      currentlyPinned: false,
      isProgrammaticScroll: false,
      scrollTop: 420,
      lastScrollTop: 320,
      scrollHeight: 1000,
      clientHeight: 400,
    })
    expect(stillReading.pinned).toBe(false)

    // Reaching within 40px of bottom re-pins
    const backAtBottom = resolveScrollPinState({
      currentlyPinned: false,
      isProgrammaticScroll: false,
      scrollTop: 580,
      lastScrollTop: 420,
      scrollHeight: 1000,
      clientHeight: 400,
    })
    expect(backAtBottom.pinned).toBe(true)
  })
})

describe('chat message reconciliation & WS reconnect stability', () => {
  test('loadMessages reconciles existing message proxy references and avoids array replacement churn', async () => {
    let msgs = [
      { id: 'u1', sessionId: 's1', role: 'user', content: 'hello', createdAt: '1' },
      { id: 'a1', sessionId: 's1', role: 'assistant', content: 'part 1', createdAt: '2' },
    ]
    const mockApi = {
      getMessages: async () => msgs.map((m) => ({ ...m })),
      getTodos: async () => [],
      getQueue: async () => [],
      listPendingPermissions: async () => ({ pending: [] }),
      getSession: async () => null,
      listSessions: async () => [{ id: 's1', title: 'Chat', createdAt: '1', updatedAt: '1' }],
      devHealth: async () => ({}),
      getConfig: async () => ({}),
    }
    const store = createAppStore(
      mockApi as any,
      (() => ({ ws: null, connect() {}, disconnect() {}, send() {} })) as any,
    )

    await store.selectSession('s1')
    expect(store.state.messages.map((m) => m.id)).toEqual(['u1', 'a1'])

    // Server updates only assistant message content
    msgs = [
      { id: 'u1', sessionId: 's1', role: 'user', content: 'hello', createdAt: '1' },
      { id: 'a1', sessionId: 's1', role: 'assistant', content: 'part 1 + part 2', createdAt: '2' },
    ]
    await store.loadMessages('s1')

    expect(store.state.messages).toHaveLength(2)
    expect(store.state.messages[0]?.content).toBe('hello')
    expect(store.state.messages[1]?.content).toBe('part 1 + part 2')
    expect(store.state.queued).toEqual([])
  })

  test('concurrent loadMessages coalesce cleanly and silent reconcile avoids toggling loading skeleton', async () => {
    let fetchCount = 0
    let sessionsCalls = 0
    let releaseMessages!: () => void
    let handlers: any = null

    const mockApi = {
      listSessions: async () => {
        sessionsCalls++
        return [{ id: 's1', title: 'Chat', createdAt: '1', updatedAt: '1' }]
      },
      getMessages: async () => {
        fetchCount++
        if (fetchCount === 2) {
          await new Promise<void>((r) => {
            releaseMessages = r
          })
        }
        return [
          { id: 'u1', sessionId: 's1', role: 'user', content: `v${fetchCount}`, createdAt: '1' },
        ]
      },
      getTodos: async () => [],
      getQueue: async () => [],
      listPendingPermissions: async () => ({ pending: [] }),
      getSession: async () => null,
      devHealth: async () => ({}),
      getConfig: async () => ({}),
    }

    const store = createAppStore(
      mockApi as any,
      ((h: any) => {
        handlers = h
        return { ws: null, connect() {}, disconnect() {}, send() {} }
      }) as any,
    )

    await store.loadSessions()
    expect(store.state.loading).toBe(false)
    expect(sessionsCalls).toBe(1)

    // Burst of 3 loadMessages while fetch #2 is in-flight should coalesce into fetch #2 + 1 trailing #3
    const p1 = store.loadMessages('s1')
    const p2 = store.loadMessages('s1')
    const p3 = store.loadMessages('s1')
    releaseMessages()
    await Promise.all([p1, p2, p3])
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchCount).toBe(3)

    // WS gap triggers silent session reconcile without flipping loading=true
    handlers.gap({ expected: 2, received: 5, reset: false })
    expect(store.state.loading).toBe(false)
  })

  test('WS reconnect backs off exponentially on rapid open->close instead of looping every 1s', () => {
    const delays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    globalThis.setTimeout = ((fn: any, ms?: number) => {
      delays.push(ms ?? 0)
      return origSetTimeout(fn, 999999)
    }) as any
    globalThis.clearTimeout = ((id: any) => origClearTimeout(id)) as any

    try {
      let handlers: any = null
      const store = createAppStore(
        {
          listSessions: async () => [],
          getMessages: async () => [],
          getTodos: async () => [],
          getQueue: async () => [],
          listPendingPermissions: async () => ({ pending: [] }),
          getSession: async () => null,
          devHealth: async () => ({}),
          getConfig: async () => ({}),
        } as any,
        ((h: any) => {
          handlers = h
          return { ws: null, connect() {}, disconnect() {}, send() {} }
        }) as any,
      )

      // Rapid open->close 3 times before receiving any server frame
      for (let i = 0; i < 3; i++) {
        handlers.open()
        handlers.close()
      }

      // 5000ms stability timers are interleaved; reconnect delays must strictly grow: 1000, 2000, 4000
      const reconnectDelays = delays.filter((d) => d !== 5000)
      expect(reconnectDelays).toEqual([1000, 2000, 4000])

      // Receiving a real server frame resets backoff to 1000ms on next drop
      handlers.open()
      handlers.event({ type: 'server.heartbeat', payload: {}, sequence: 1, timestamp: Date.now() })
      handlers.close()
      const reconnectDelaysAfterHealthy = delays.filter((d) => d !== 5000)
      expect(reconnectDelaysAfterHealthy[reconnectDelaysAfterHealthy.length - 1]).toBe(1000)

      store.socket.disconnect()
    } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  })
})

describe('CHAT-UI-01: streaming must not force-scroll a reader who scrolled up', () => {
  test('after an upward scroll, streamed content growth keeps the reading position unpinned', () => {
    const up = resolveScrollPinState({
      currentlyPinned: true,
      isProgrammaticScroll: false,
      scrollTop: 300,
      lastScrollTop: 600,
      scrollHeight: 1000,
      clientHeight: 400,
    })
    expect(up.pinned).toBe(false)
    // each later delta grows the content; scrollTop is unchanged
    let pinned = up.pinned
    let last = up.nextLastScrollTop
    for (let h = 1100; h <= 2000; h += 100) {
      const r = resolveScrollPinState({
        currentlyPinned: pinned,
        isProgrammaticScroll: false,
        scrollTop: 300,
        lastScrollTop: last,
        scrollHeight: h,
        clientHeight: 400,
      })
      pinned = r.pinned
      last = r.nextLastScrollTop
    }
    expect(pinned).toBe(false)
  })

  test('the per-delta effect in ChatView never re-pins (source guard)', async () => {
    const src = await Bun.file(new URL('../components/ChatView.tsx', import.meta.url)).text()
    const start = src.indexOf('void s().streamText')
    expect(start).toBeGreaterThan(0)
    // the effect body runs until its closing "})" at the effect's indentation
    const body = src.slice(start, src.indexOf('\n  })', start))
    expect(body).not.toMatch(/setPinned\(\s*true\s*\)/)
    expect(body).toContain('followLatest()')
  })
})
