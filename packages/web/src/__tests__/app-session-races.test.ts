// @ts-nocheck
import { afterEach, describe, expect, test, mock } from 'bun:test'

mock.module('../components/Toast', () => ({
  toast: {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
  },
}))

const { createAppStore } = await import('../stores/app')

const api = {
  getMessages: async (id: string) => messageLoads.get(id)?.() ?? [],
  getTodos: async (id: string) => todoLoads.get(id)?.() ?? [],
  getQueue: async (id: string) => [`queue-${id}`],
  queuePrompt: async (id: string, prompt: string) => {
    queuedRequests.push({ id, prompt })
    return { position: 1 }
  },
  streamPrompt: (id: string, prompt: string, options: unknown) => {
    streamedRequests.push({ id, prompt, options })
    return new Promise<void>((resolve) => streamResolvers.set(id, resolve))
  },
  abortPrompt: async () => {},
  devHealth: async () => ({}),
  getConfig: async () => ({}),
  getSession: async () => null,
}

const messageLoads = new Map<string, () => Promise<unknown> | unknown>()
const todoLoads = new Map<string, () => Promise<unknown> | unknown>()
const streamedRequests: Array<{ id: string; prompt: string; options: any }> = []
const streamResolvers = new Map<string, () => void>()
const queuedRequests: Array<{ id: string; prompt: string }> = []
const socketFactory = () => ({ ws: null, connect() {}, disconnect() {}, send() {} })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

function message(id: string) {
  return [{ id: `message-${id}`, sessionId: id, role: 'user', content: id, createdAt: 'now' }]
}

function todo(id: string) {
  return [{ id: `todo-${id}`, content: id, status: 'pending' }]
}

function reset() {
  messageLoads.clear()
  todoLoads.clear()
  streamedRequests.length = 0
  streamResolvers.clear()
  queuedRequests.length = 0
  api.getQueue = async (id: string) => [`queue-${id}`]
}

afterEach(reset)

describe('app store session race regressions', () => {
  test('late messages, todos, and queue results from a previous selection are ignored', async () => {
    const messagesA = deferred<any>()
    const todosA = deferred<any>()
    const queueA = deferred<any>()
    const messagesB = deferred<any>()
    const todosB = deferred<any>()

    messageLoads.set('A', () => messagesA.promise)
    todoLoads.set('A', () => todosA.promise)
    messageLoads.set('B', () => messagesB.promise)
    todoLoads.set('B', () => todosB.promise)
    api.getQueue = async (id: string) => (id === 'A' ? queueA.promise : [`queue-${id}`])

    const store = createAppStore(api as any, socketFactory as any)
    const selectA = store.selectSession('A')
    const selectB = store.selectSession('B')

    messagesB.resolve(message('B'))
    todosB.resolve(todo('B'))
    await selectB
    expect(store.state.messages.map((m) => m.sessionId)).toEqual(['B'])
    expect(store.state.todos.map((t) => t.id)).toEqual(['todo-B'])
    expect(store.state.queued).toEqual(['queue-B'])

    messagesA.resolve(message('A'))
    todosA.resolve(todo('A'))
    await Promise.resolve()
    queueA.resolve(['queue-A'])
    await selectA
    expect(store.state.currentId).toBe('B')
    expect(store.state.messages.map((m) => m.sessionId)).toEqual(['B'])
    expect(store.state.todos.map((t) => t.id)).toEqual(['todo-B'])
    expect(store.state.queued).toEqual(['queue-B'])
  })

  test('a stream remains scoped to its starting session when switching and sending elsewhere', async () => {
    const store = createAppStore(api as any, socketFactory as any)
    await store.selectSession('A')

    const sendA = store.sendPrompt('prompt A')
    expect(store.state.streaming).toBe(true)
    const streamA = streamedRequests.find((request) => request.id === 'A')!
    streamA.options.onChunk('A output')

    await store.selectSession('B')
    expect(store.state.streaming).toBe(false)
    expect(store.state.streamText).toBe('')

    const sendB = store.sendPrompt('prompt B')
    expect(streamedRequests.map((request) => request.id)).toEqual(['A', 'B'])
    expect(queuedRequests).toEqual([])
    expect(store.state.streaming).toBe(true)

    streamA.options.onChunk(' ignored while B is selected')
    streamA.options.onEvent({ type: 'error', payload: 'A failed' })
    expect(store.state.streamText).toBe('')
    expect(store.state.error).toBeNull()

    streamResolvers.get('A')!()
    await sendA
    expect(store.state.currentId).toBe('B')
    expect(store.state.streaming).toBe(true)

    const streamB = streamedRequests.find((request) => request.id === 'B')!
    streamB.options.onChunk('B output')
    expect(store.state.streamText).toBe('B output')
    streamResolvers.get('B')!()
    await sendB
    expect(store.state.streaming).toBe(false)
  })

  test('queueing is limited to the selected session that is actively streaming', async () => {
    const store = createAppStore(api as any, socketFactory as any)
    await store.selectSession('A')
    const sendA = store.sendPrompt('first')
    await store.selectSession('B')

    const sendB = store.sendPrompt('second')
    expect(queuedRequests).toEqual([])
    expect(streamedRequests.map((request) => request.id)).toEqual(['A', 'B'])

    await store.selectSession('A')
    await store.sendPrompt('queue for A')
    expect(queuedRequests).toEqual([{ id: 'A', prompt: 'queue for A' }])

    streamResolvers.get('A')!()
    streamResolvers.get('B')!()
    await Promise.all([sendA, sendB])
  })

  test('stopping a stream aborts its request and clears transient stream state', async () => {
    const store = createAppStore(api as any, socketFactory as any)
    await store.selectSession('A')
    const sendA = store.sendPrompt('stop this stream')
    const stream = streamedRequests.find((request) => request.id === 'A')!
    stream.options.onChunk('partial output')
    stream.options.onEvent({ type: 'status', payload: { text: 'working' } })

    store.stopStream()

    expect(stream.options.signal.aborted).toBe(true)
    expect(store.state.streaming).toBe(false)
    expect(store.state.streamText).toBe('')
    expect(store.state.liveStreamEvents).toEqual([])
    streamResolvers.get('A')!()
    await sendA
  })

  test('pre-stream workspace error restores prompt input and clears optimistic placeholders', async () => {
    const store = createAppStore(
      {
        ...api,
        streamPrompt: async () => {
          const err = new Error('prompt failed 409: workspace missing') as Error & {
            status?: number
            code?: string
          }
          err.status = 409
          err.code = 'WORKSPACE_LIFECYCLE_ERROR'
          throw err
        },
      } as any,
      socketFactory as any,
    )
    await store.selectSession('empty-session')
    store.setInput('restore my unsent prompt')
    await store.sendPrompt()

    expect(store.state.messages).toEqual([])
    expect(store.input()).toBe('restore my unsent prompt')
    expect(store.state.error).toContain('409')
    expect(store.state.streaming).toBe(false)
  })

  test('workspaces catalog and active project selection persist across reloads and empty responses', async () => {
    let returnEmpty = false
    const store = createAppStore(
      {
        ...api,
        listWorkspaces: async () =>
          returnEmpty
            ? []
            : [
                {
                  id: 'ws_1',
                  projectId: 'proj_1',
                  path: '/tmp/repo-alpha',
                  name: 'repo-alpha',
                  addedAt: 1,
                },
              ],
        listProjects: async () => [],
      } as any,
      socketFactory as any,
    )

    store.setActiveProjectSelection({
      projectId: '',
      path: '/tmp/repo-alpha',
      targetFolder: 'src',
    })

    await store.loadWorkspaces()
    expect(store.workspacesLoaded()).toBe(true)
    expect(store.workspaces().length).toBe(1)
    expect(store.selectedWorkspacePath()).toBe('/tmp/repo-alpha')
    expect(store.selectedProjectId()).toBe('proj_1')
    expect(store.selectedTargetFolder()).toBe('src')

    // Even if a subsequent workspace fetch returns empty, active project selection is preserved
    returnEmpty = true
    await store.loadWorkspaces()
    expect(store.selectedWorkspacePath()).toBe('/tmp/repo-alpha')
    expect(store.selectedProjectId()).toBe('proj_1')
    expect(store.selectedTargetFolder()).toBe('src')
  })

  test('sending a prompt in a newly created chat updates its placeholder title via getSession fallback', async () => {
    let createdCount = 0
    let syncedTitle = 'New Chat'
    const store = createAppStore(
      {
        ...api,
        createSession: async (body: { title?: string }) => {
          createdCount += 1
          return {
            id: `sess-${createdCount}`,
            title: body.title ?? 'New Session',
            model: 'm',
            provider: 'p',
            createdAt: 1,
            updatedAt: 1,
          }
        },
        getSession: async (id: string) => ({
          id,
          title: syncedTitle,
          model: 'm',
          provider: 'p',
          createdAt: 1,
          updatedAt: 2,
        }),
        streamPrompt: async (id: string, _prompt: string, options: any) => {
          syncedTitle = 'fix the checkout bug'
          options?.onChunk?.('Working on it')
        },
      } as any,
      socketFactory as any,
    )

    await store.sendPrompt('fix the checkout bug')
    await Promise.resolve()
    const cur = store.state.sessions.find((s) => s.id === store.state.currentId)
    expect(cur?.title).toBe('fix the checkout bug')
  })

  test('stopStream waits for abortPrompt before reconciling messages and preserves partial text without errors', async () => {
    const abortGate = deferred<{ ok: boolean }>()
    const callOrder: string[] = []
    messageLoads.set('A', () => {
      callOrder.push('loadMessages')
      return [
        { id: 'u1', sessionId: 'A', role: 'user', content: 'stop cleanly', createdAt: '1' },
        { id: 'a1', sessionId: 'A', role: 'assistant', content: '', createdAt: '2' },
      ]
    })

    const store = createAppStore(
      {
        ...api,
        abortPrompt: async () => {
          callOrder.push('abortPrompt:start')
          const res = await abortGate.promise
          callOrder.push('abortPrompt:done')
          return res
        },
        streamPrompt: async (_id: string, _prompt: string, options: any) => {
          options.onChunk('Partial response')
          await new Promise<void>((_, reject) => {
            options.signal.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              { once: true },
            )
          })
        },
      } as any,
      socketFactory as any,
    )

    await store.selectSession('A')
    callOrder.length = 0

    const sendPromise = store.sendPrompt('stop cleanly')
    await Promise.resolve()
    store.stopStream()

    expect(store.state.streaming).toBe(false)
    expect(store.state.error).toBeNull()
    expect(callOrder).toEqual(['abortPrompt:start'])

    abortGate.resolve({ ok: true })
    await sendPromise

    expect(callOrder).toEqual(['abortPrompt:start', 'abortPrompt:done', 'loadMessages'])
    expect(store.state.error).toBeNull()
    const last = store.state.messages[store.state.messages.length - 1]
    expect(last?.role).toBe('assistant')
    expect(last?.content).toBe('Partial response')
  })

  test('mid-stream loadMessages preserves buffered chunks and rebinds live assistant message id', async () => {
    messageLoads.set('A', () => [
      { id: 'u1', sessionId: 'A', role: 'user', content: 'hi', createdAt: '1' },
      { id: 'srv-asst-1', sessionId: 'A', role: 'assistant', content: '', createdAt: '2' },
    ])

    const store = createAppStore(api as any, socketFactory as any)
    await store.selectSession('A')

    const sendA = store.sendPrompt('hi')
    const reqA = streamedRequests.find((r) => r.id === 'A')!
    reqA.options.onChunk('Hello')

    // Simulate WS message.created / message.updated triggering loadMessages mid-stream
    await store.loadMessages('A')
    reqA.options.onChunk(' world')

    const last = store.state.messages[store.state.messages.length - 1]
    expect(last?.id).toBe('srv-asst-1')
    expect(last?.content).toBe('Hello world')

    streamResolvers.get('A')!()
    await sendA
  })

  test('concurrent loadSessions calls coalesce to a single listSessions and selectSession', async () => {
    const listGate = deferred<any[]>()
    let listCalls = 0
    let getMessagesCalls = 0
    const store = createAppStore(
      {
        ...api,
        listSessions: async () => {
          listCalls += 1
          return listGate.promise
        },
        getMessages: async () => {
          getMessagesCalls += 1
          return []
        },
      } as any,
      socketFactory as any,
    )

    const p1 = store.loadSessions()
    const p2 = store.loadSessions()
    const p3 = store.loadSessions()

    listGate.resolve([
      { id: 'sess-1', title: 'First', model: 'm', provider: 'p', createdAt: 1, updatedAt: 1 },
    ])
    await Promise.all([p1, p2, p3])

    expect(listCalls).toBe(1)
    expect(getMessagesCalls).toBe(1)
    expect(store.state.currentId).toBe('sess-1')
  })

  test('concurrent loadWorkspaces and loadCost calls coalesce while in flight', async () => {
    const wsGate = deferred<any[]>()
    const healthGate = deferred<any>()
    let wsCalls = 0
    let healthCalls = 0

    const store = createAppStore(
      {
        ...api,
        listWorkspaces: async () => {
          wsCalls += 1
          return wsGate.promise
        },
        listProjects: async () => [],
        devHealth: async () => {
          healthCalls += 1
          return healthGate.promise
        },
      } as any,
      socketFactory as any,
    )

    const w1 = store.loadWorkspaces()
    const w2 = store.loadWorkspaces()
    const c1 = store.loadCost()
    const c2 = store.loadCost()

    wsGate.resolve([{ id: 'w1', path: '/tmp/w1', name: 'w1', addedAt: 1 }])
    healthGate.resolve({ gateway: { spentUsd: 1.25 } })
    await Promise.all([w1, w2, c1, c2])

    expect(wsCalls).toBe(1)
    expect(healthCalls).toBe(1)
    expect(store.workspaces().length).toBe(1)
  })

  test('sendPrompt auto-recovers once when server returns 404 session not found for a stale session', async () => {
    const promptCalls: Array<{ id: string; prompt: string }> = []
    let createdCount = 0
    const store = createAppStore(
      {
        ...api,
        listSessions: async () => [
          { id: 'stale-sess', title: 'Old', model: 'm', provider: 'p', createdAt: 1, updatedAt: 1 },
        ],
        createSession: async (body: { title?: string }) => {
          createdCount += 1
          return {
            id: `fresh-sess-${createdCount}`,
            title: body.title ?? 'New Chat',
            model: 'm',
            provider: 'p',
            createdAt: 2,
            updatedAt: 2,
          }
        },
        streamPrompt: async (id: string, prompt: string, options: any) => {
          promptCalls.push({ id, prompt })
          if (id === 'stale-sess') {
            const err = new Error('session not found') as Error & { status?: number; code?: string }
            err.status = 404
            err.code = 'SESSION_NOT_FOUND'
            throw err
          }
          options.onChunk('Recovered reply')
          options.onEvent({ type: 'stream_status', payload: { status: 'completed' } })
        },
      } as any,
      socketFactory as any,
    )

    await store.loadSessions()
    expect(store.state.currentId).toBe('stale-sess')

    await store.sendPrompt('hello after restart')

    expect(createdCount).toBe(1)
    expect(promptCalls).toEqual([
      { id: 'stale-sess', prompt: 'hello after restart' },
      { id: 'fresh-sess-1', prompt: 'hello after restart' },
    ])
    expect(store.state.currentId).toBe('fresh-sess-1')
    expect(store.state.sessions.some((s) => s.id === 'stale-sess')).toBe(false)
    expect(store.state.sessions.some((s) => s.id === 'fresh-sess-1')).toBe(true)
    expect(store.state.error).toBeNull()
    expect(store.state.streaming).toBe(false)
  })

  test('sendPrompt stops after one recreated session retry if 404 persists and restores input with SESSION_NOT_FOUND', async () => {
    let createdCount = 0
    const store = createAppStore(
      {
        ...api,
        createSession: async () => {
          createdCount += 1
          return {
            id: `ephemeral-${createdCount}`,
            title: 'New Chat',
            model: 'm',
            provider: 'p',
            createdAt: 1,
            updatedAt: 1,
          }
        },
        streamPrompt: async () => {
          const err = new Error('session not found') as Error & { status?: number; code?: string }
          err.status = 404
          err.code = 'SESSION_NOT_FOUND'
          throw err
        },
      } as any,
      socketFactory as any,
    )

    await store.selectSession('dead-sess')
    store.setInput('keep my prompt')
    await store.sendPrompt()

    expect(createdCount).toBe(1)
    expect(store.state.currentId).toBeNull()
    expect(store.state.messages).toEqual([])
    expect(store.input()).toBe('keep my prompt')
    expect(store.state.errorCode).toBe('SESSION_NOT_FOUND')
  })

  test('selectSession and reconnectActiveStream clear stale session when server returns 404', async () => {
    let listCalls = 0
    const store = createAppStore(
      {
        ...api,
        listSessions: async () => {
          listCalls += 1
          return listCalls === 1
            ? [{ id: 'gone-1', title: 'Gone', model: 'm', provider: 'p', createdAt: 1, updatedAt: 1 }]
            : []
        },
        getSession: async (id: string) => {
          if (id === 'gone-1') {
            const err = new Error('session not found') as Error & { status?: number }
            err.status = 404
            throw err
          }
          return { id, title: 'Ok', model: 'm', provider: 'p', createdAt: 1, updatedAt: 1 }
        },
        getStreamStatus: async (id: string) => {
          if (id === 'gone-2') {
            const err = new Error('session not found') as Error & { status?: number }
            err.status = 404
            throw err
          }
          return { sessionId: id, activeStream: null, pendingQuestions: [] }
        },
      } as any,
      socketFactory as any,
    )

    await store.loadSessions()
    expect(store.state.currentId).toBeNull()
    expect(store.state.sessions).toEqual([])

    await store.selectSession('gone-2')
    expect(store.state.currentId).toBe('gone-2')
    await store.reconnectActiveStream('gone-2')
    expect(store.state.currentId).toBeNull()
    expect(store.state.errorCode).toBe('SESSION_NOT_FOUND')
  })
})


