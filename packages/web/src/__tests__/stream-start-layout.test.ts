// @ts-nocheck
import { describe, expect, mock, test } from 'bun:test'

mock.module('../components/Toast', () => ({
  toast: { info: () => {}, warn: () => {}, error: () => {}, success: () => {} },
}))
const { createAppStore } = await import('../stores/app')
const socketFactory = () => ({ ws: null, connect() {}, disconnect() {}, send() {} })

describe('stream start is a single atomic update', () => {
  test('streaming is never true without the user message and assistant placeholder', async () => {
    let release
    const api = {
      getMessages: async () => [],
      getTodos: async () => [],
      getQueue: async () => [],
      listPendingPermissions: async () => ({ pending: [] }),
      getSession: async () => null,
      devHealth: async () => ({}),
      getConfig: async () => ({}),
      getStreamStatus: async () => ({ sessionId: 's1', activeStream: null, pendingQuestions: [] }),
      abortPrompt: async () => ({}),
      streamPrompt: (_i, _p, o) =>
        new Promise((r) => {
          release = r
          o.signal?.addEventListener('abort', () => r())
        }),
    }
    const store = createAppStore(api as any, socketFactory as any)
    await store.selectSession('s1')
    const sending = store.sendPrompt('hello')
    await new Promise((r) => setTimeout(r, 0))
    const m = store.state.messages
    expect(store.state.streaming).toBe(true)
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant'])
    expect(m.every((x) => x.clientKey === x.id)).toBe(true)
    store.stopStream()
    await sending
    release?.()
  })
})

describe('layout stability guards (source level)', () => {
  const read = (p: string) => Bun.file(new URL(p, import.meta.url)).text()

  test('only one working indicator: ChatView no longer mounts its own frame', async () => {
    expect(await read('../components/ChatView.tsx')).not.toContain('mira-silent-sse')
  })

  test('assistant action row is reserved (hidden) while streaming instead of mounted late', async () => {
    const src = await read('../components/SessionTurn.tsx')
    expect(src).toContain("visibility: props.isStreamingLatest ? 'hidden' : 'visible'")
  })

  test('Queue/Stop collapse to icons on narrow screens so the composer toolbar does not re-wrap', async () => {
    const tsx = await read('../components/PromptInput.tsx')
    expect(tsx).toContain('prompt-btn-label')
    expect(tsx).toContain('aria-label="Queue message"')
    expect(tsx).toContain('aria-label="Stop response"')
    const css = await read('../index.css')
    expect(css).toMatch(/@media \(max-width: 480px\)[\s\S]*prompt-btn-label/)
  })
})
