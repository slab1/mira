// @ts-nocheck
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { api, ApiError } from '../api/client'
import { reconcileLiveToolParts } from '../components/promptHelpers'

mock.module('../components/Toast', () => ({
  toast: {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
  },
}))

const { createAppStore } = await import('../stores/app')

const originalFetch = globalThis.fetch
const originalWindow = globalThis.window
const originalSessionStorage = globalThis.sessionStorage

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v)
    },
    removeItem: (k: string) => {
      map.delete(k)
    },
    clear: () => {
      map.clear()
    },
  }
}

const socketFactory = () => ({ ws: null, connect() {}, disconnect() {}, send() {} })

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.window = originalWindow
  globalThis.sessionStorage = originalSessionStorage
})

describe('Chat Reliability & UX Spec regressions (REG-04..REG-11)', () => {
  test('REG-04: selectSession discovers running server stream, auto-attaches, and restores pendingQuestion', async () => {
    const attachCalls: Array<{ id: string; streamId: string }> = []
    let onChunkCb: ((c: string) => void) | undefined
    let onEventCb: ((ev: { type: string; payload: unknown }) => void) | undefined
    let resolveAttach!: () => void

    const mockApi = {
      getMessages: async () => [{ id: 'u1', sessionId: 's-refresh', role: 'user', content: 'hi', createdAt: '1' }],
      getTodos: async () => [],
      getQueue: async () => [],
      listPendingPermissions: async () => ({ pending: [] }),
      getSession: async () => null,
      devHealth: async () => ({}),
      getConfig: async () => ({}),
      getStreamStatus: async () => ({
        sessionId: 's-refresh',
        activeStream: {
          streamId: 'st-running-1',
          sessionID: 's-refresh',
          messageId: 'm-asst-1',
          status: 'running',
          currentSequence: 4,
          earliestRetainedSequence: 1,
          inMemoryReplayAvailable: true,
          updatedAt: Date.now(),
        },
        pendingQuestions: [
          {
            questionID: 'q-1',
            questions: [
              {
                header: 'Choice',
                question: 'Continue?',
                options: [{ label: 'Yes', description: 'Proceed' }],
              },
            ],
          },
        ],
      }),
      attachStream: async (id: string, opts: any) => {
        attachCalls.push({ id, streamId: opts.streamId })
        onChunkCb = opts.onChunk
        onEventCb = opts.onEvent
        await new Promise<void>((r) => {
          resolveAttach = r
        })
      },
    }

    const store = createAppStore(mockApi as any, socketFactory as any)
    await store.selectSession('s-refresh')
    await Promise.resolve()

    expect(attachCalls).toEqual([{ id: 's-refresh', streamId: 'st-running-1' }])
    expect(store.state.streaming).toBe(true)
    expect(store.state.pendingQuestion?.questionID).toBe('q-1')

    onChunkCb?.('Reattached token')
    expect(store.state.streamText).toBe('Reattached token')

    onEventCb?.({ type: 'stream_status', payload: { status: 'completed' } })
    resolveAttach()
    await new Promise((r) => setTimeout(r, 0))
    expect(store.state.streaming).toBe(false)
  })

  test('REG-06: stream_resync_required clears sequence watermark so retained replay tail applies without duplicates', async () => {
    const encoder = new TextEncoder()
    let streamCalls = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/stream/status')) {
        return new Response(JSON.stringify({ sessionId: 's1', activeStream: null, pendingQuestions: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/stream')) {
        streamCalls++
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            // Note: resync carries current_sequence (id: st1:5) BEFORE replaying retained seq 3..5
            c.enqueue(
              encoder.encode(
                'id: st1:5\nevent: stream_resync_required\ndata: {"stream_id":"st1","reason":"replay_window_expired","last_sequence":5}\n\n',
              ),
            )
            c.enqueue(encoder.encode('id: st1:3\nevent: text_delta\ndata: {"delta":"A"}\n\n'))
            c.enqueue(encoder.encode('id: st1:4\nevent: text_delta\ndata: {"delta":"B"}\n\n'))
            // Duplicate seq 4 should be ignored
            c.enqueue(encoder.encode('id: st1:4\nevent: text_delta\ndata: {"delta":"DUP"}\n\n'))
            c.enqueue(encoder.encode('id: st1:5\nevent: stream_status\ndata: {"stream_id":"st1","status":"completed"}\n\n'))
            c.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let chunks = ''
    const events: string[] = []
    await api.attachStream('s1', {
      streamId: 'st1',
      lastEventId: 'st1:1',
      onChunk: (d) => {
        chunks += d
      },
      onEvent: (e) => {
        events.push(e.type)
      },
    })

    expect(streamCalls).toBe(1)
    expect(chunks).toBe('AB')
    expect(events).toEqual(['stream_resync_required', 'text_delta', 'text_delta', 'stream_status'])
  })

  test('REG-08: 404 on resume without terminal event verifies /stream/status and fails loudly with STREAM_RECOVERY_EXHAUSTED', async () => {
    const encoder = new TextEncoder()
    let statusCalls = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/prompt')) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('id: st-lost:1\nevent: text_delta\ndata: {"delta":"partial"}\n\n'))
            c.close() // Drop without terminal event
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.includes('/stream/status')) {
        statusCalls++
        return new Response(JSON.stringify({ sessionId: 's-lost', activeStream: null, pendingQuestions: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/stream')) {
        return new Response('missing', { status: 404 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let caught: unknown
    try {
      await api.streamPrompt('s-lost', 'hello', { onChunk: () => {} })
    } catch (err) {
      caught = err
    }

    expect(statusCalls).toBe(1)
    expect(caught).toBeInstanceOf(ApiError)
    expect((caught as ApiError).code).toBe('STREAM_RECOVERY_EXHAUSTED')
  })

  test('REG-09: pre-first-event POST drop checks /stream/status and retries once with identical Idempotency-Key', async () => {
    const encoder = new TextEncoder()
    const seenKeys: string[] = []
    let postAttempt = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url.includes('/prompt')) {
        seenKeys.push(headers.get('Idempotency-Key') ?? '')
        postAttempt++
        if (postAttempt === 1) {
          throw new TypeError('Failed to fetch')
        }
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('id: st-idem:1\nevent: text_delta\ndata: {"delta":"ok"}\n\n'))
            c.enqueue(encoder.encode('id: st-idem:2\nevent: stream_status\ndata: {"stream_id":"st-idem","status":"completed"}\n\n'))
            c.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.includes('/stream/status')) {
        return new Response(JSON.stringify({ sessionId: 's-idem', activeStream: null, pendingQuestions: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let output = ''
    await api.streamPrompt('s-idem', 'retry safely', {
      idempotencyKey: 'fixed-idem-key-123',
      onChunk: (d) => {
        output += d
      },
    })

    expect(postAttempt).toBe(2)
    expect(seenKeys).toEqual(['fixed-idem-key-123', 'fixed-idem-key-123'])
    expect(output).toBe('ok')
  })

  test('REG-10 & pagination: sessionStorage active cursor is cleaned on completion and loadEarlierMessages prepends without duplicates', async () => {
    const storage = createMemoryStorage()
    globalThis.sessionStorage = storage as unknown as Storage
    globalThis.window = {
      location: { origin: 'http://127.0.0.1:4096', host: '127.0.0.1:4096', protocol: 'http:' },
      localStorage: storage,
      sessionStorage: storage,
      addEventListener: () => {},
      dispatchEvent: () => true,
    } as unknown as Window & typeof globalThis

    const mockApi = {
      getMessagesPage: async (_id: string, opts?: { before?: string }) => {
        if (opts?.before === 'm3') {
          return {
            messages: [
              { id: 'm1', sessionId: 's-page', role: 'user', content: 'old 1', createdAt: '1' },
              { id: 'm2', sessionId: 's-page', role: 'assistant', content: 'old 2', createdAt: '2' },
              { id: 'm3', sessionId: 's-page', role: 'user', content: 'dup boundary', createdAt: '3' },
            ],
            hasMore: false,
            totalCount: 4,
          }
        }
        return {
          messages: [
            { id: 'm3', sessionId: 's-page', role: 'user', content: 'latest 1', createdAt: '3' },
            { id: 'm4', sessionId: 's-page', role: 'assistant', content: 'latest 2', createdAt: '4' },
          ],
          hasMore: true,
          totalCount: 4,
        }
      },
      getTodos: async () => [],
      getQueue: async () => [],
      getStreamStatus: async () => null,
      listPendingPermissions: async () => ({ pending: [] }),
      getSession: async () => null,
      devHealth: async () => ({}),
      getConfig: async () => ({}),
      streamPrompt: async (_id: string, _p: string, opts: any) => {
        opts.onStreamId?.('st-cur-1')
        opts.onEventId?.('st-cur-1:1', 'st-cur-1')
        expect(storage.getItem('mira.activeStream.s-page')).toContain('st-cur-1:1')
        opts.onEvent?.({ type: 'stream_status', payload: { status: 'completed' } })
      },
    }

    const store = createAppStore(mockApi as any, socketFactory as any)
    await store.selectSession('s-page')
    expect(store.state.messages.map((m) => m.id)).toEqual(['m3', 'm4'])
    expect(store.state.hasEarlierMessages).toBe(true)

    await store.loadEarlierMessages()
    expect(store.state.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(store.state.hasEarlierMessages).toBe(false)

    await store.sendPrompt('trigger cursor persist and cleanup')
    expect(storage.getItem('mira.activeStream.s-page')).toBeNull()
  })

  test('REG-11: reconcileLiveToolParts updates tool calls in place by toolCallID with zero duplicates', () => {
    const persisted = [
      { type: 'tool_call' as const, tool: 'read', toolCallID: 'tc-1', input: { path: 'a.ts' } },
    ]
    const live = [
      { type: 'tool_call', payload: { tool: 'read', toolCallID: 'tc-1', input: { path: 'a.ts' } }, timestamp: 1 },
      { type: 'tool_execute', payload: { tool: 'read', toolCallID: 'tc-1' }, timestamp: 2 },
      { type: 'tool_result', payload: { tool: 'read', toolCallID: 'tc-1', output: 'file body' }, timestamp: 3 },
      { type: 'tool_result', payload: { tool: 'read', toolCallID: 'tc-1', output: 'file body updated' }, timestamp: 4 },
    ]

    const merged = reconcileLiveToolParts(persisted, live)
    const calls = merged.filter((p) => p.type === 'tool_call')
    const results = merged.filter((p) => p.type === 'tool_result')

    expect(calls).toHaveLength(1)
    expect(results).toHaveLength(1)
    expect(results[0]?.output).toBe('file body updated')
  })

  test('reconcileLiveToolParts accumulates live reasoning_delta per step without duplicating persisted rows', () => {
    const persisted = [
      { type: 'reasoning' as const, tool: 'reasoning', toolCallID: 'reasoning-step-1', text: 'Persisted step 1.' },
    ]
    const live = [
      { type: 'reasoning_delta', payload: { step: 1, delta: 'Should not duplicate.' }, timestamp: 1 },
      { type: 'reasoning_delta', payload: { step: 2, delta: 'Thinking ' }, timestamp: 2 },
      { type: 'reasoning_delta', payload: { step: 2, delta: 'live...' }, timestamp: 3 },
    ]

    const merged = reconcileLiveToolParts(persisted, live)
    const reasoning = merged.filter((p) => p.type === 'reasoning')

    expect(reasoning).toHaveLength(2)
    expect(reasoning[0]?.text).toBe('Persisted step 1.')
    expect(reasoning[1]?.toolCallID).toBe('reasoning-step-2')
    expect(reasoning[1]?.text).toBe('Thinking live...')
  })

  test('REG-12: transient 502 Bad Gateway on initial POST checks /stream/status and retries once with identical Idempotency-Key', async () => {
    const encoder = new TextEncoder()
    const seenKeys: string[] = []
    let postAttempt = 0
    let statusCalls = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url.includes('/prompt')) {
        seenKeys.push(headers.get('Idempotency-Key') ?? '')
        postAttempt++
        if (postAttempt === 1) {
          return new Response('502 Bad Gateway', { status: 502, statusText: 'Bad Gateway' })
        }
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('id: st-502:1\nevent: text_delta\ndata: {"delta":"recovered"}\n\n'))
            c.enqueue(encoder.encode('id: st-502:2\nevent: stream_status\ndata: {"status":"completed"}\n\n'))
            c.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.includes('/stream/status')) {
        statusCalls++
        return new Response(JSON.stringify({ sessionId: 's-502', activeStream: null, pendingQuestions: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let chunks = ''
    await api.streamPrompt('s-502', 'hello', {
      onChunk: (c) => {
        chunks += c
      },
    })

    expect(statusCalls).toBe(1)
    expect(postAttempt).toBe(2)
    expect(seenKeys[0]).toBeTruthy()
    expect(seenKeys[0]).toBe(seenKeys[1])
    expect(chunks).toBe('recovered')
  })

  test('REG-13: idempotent GET retries transient 502/503 responses while non-GET req() does not double-submit', async () => {
    let getCalls = 0
    let postCalls = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url.includes('/stream/status') && method === 'GET') {
        getCalls++
        if (getCalls <= 2) {
          return new Response('502 Bad Gateway', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'Retry-After': '0.01' },
          })
        }
        return new Response(
          JSON.stringify({ sessionId: 's-get-502', activeStream: null, pendingQuestions: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/session') && method === 'POST') {
        postCalls++
        return new Response('502 Bad Gateway', { status: 502, statusText: 'Bad Gateway' })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const res = await api.getStreamStatus('s-get-502')
    expect(getCalls).toBe(3)
    expect(res.sessionId).toBe('s-get-502')

    await expect(api.createSession({ title: 'no-retry-post' })).rejects.toThrow(ApiError)
    expect(postCalls).toBe(1)
  })

  test('REG-14: repeated initial 502/503 gateway errors on POST /prompt recover with identical Idempotency-Key', async () => {
    const encoder = new TextEncoder()
    const seenKeys: string[] = []
    let postAttempt = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url.includes('/prompt')) {
        seenKeys.push(headers.get('Idempotency-Key') ?? '')
        postAttempt++
        if (postAttempt <= 2) {
          return new Response('502 Bad Gateway', { status: 502, statusText: 'Bad Gateway' })
        }
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('id: st-multi-502:1\nevent: text_delta\ndata: {"delta":"ok-after-2"}\n\n'))
            c.enqueue(encoder.encode('id: st-multi-502:2\nevent: stream_status\ndata: {"stream_id":"st-multi-502","status":"completed"}\n\n'))
            c.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.includes('/stream/status')) {
        return new Response(
          JSON.stringify({ sessionId: 's-multi-502', activeStream: null, pendingQuestions: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let output = ''
    await api.streamPrompt('s-multi-502', 'recover after multiple 502s', {
      idempotencyKey: 'fixed-multi-502-key',
      onChunk: (c) => {
        output += c
      },
    })

    expect(postAttempt).toBe(3)
    expect(seenKeys).toEqual(['fixed-multi-502-key', 'fixed-multi-502-key', 'fixed-multi-502-key'])
    expect(output).toBe('ok-after-2')
  }, 10000)

  test('REG-15: mid-stream drop survives >3 consecutive 502 Bad Gateway responses and resumes to completion', async () => {
    const encoder = new TextEncoder()
    let resumeAttempts = 0
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/prompt')) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('id: st-mid-502:1\nevent: text_delta\ndata: {"delta":"hello "}\n\n'))
            c.close() // Drop without terminal event
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.includes('/stream/status')) {
        return new Response(
          JSON.stringify({ sessionId: 's-mid-502', activeStream: null, pendingQuestions: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/stream')) {
        resumeAttempts++
        if (resumeAttempts <= 4) {
          return new Response('502 Bad Gateway', { status: 502, statusText: 'Bad Gateway' })
        }
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('id: st-mid-502:2\nevent: text_delta\ndata: {"delta":"world"}\n\n'))
            c.enqueue(encoder.encode('id: st-mid-502:3\nevent: stream_status\ndata: {"stream_id":"st-mid-502","status":"completed"}\n\n'))
            c.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    let chunks = ''
    await api.streamPrompt('s-mid-502', 'mid stream 502 test', {
      onChunk: (c) => {
        chunks += c
      },
    })

    expect(resumeAttempts).toBe(5)
    expect(chunks).toBe('hello world')
  }, 15000)
})

