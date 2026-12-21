import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test'
import { createRoot } from 'solid-js'

mock.module('../components/Toast', () => ({
  toast: {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
  },
}))

import {
  api,
  ApiError,
  parseHttpErrorBody,
  type Session,
  type Message,
  type Todo,
} from '../api/client'
const { createAppStore } = await import('./app')

function deferred<T>() {
  let resolve!: (val: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('AppStore session selection integrity', () => {
  const storageMap = new Map<string, string>()
  const prevStorage = globalThis.localStorage
  const spies: Array<{ mockRestore: () => void }> = []

  beforeEach(() => {
    storageMap.clear()
    globalThis.localStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v)
      },
      removeItem: (k: string) => {
        storageMap.delete(k)
      },
      clear: () => storageMap.clear(),
      key: (i: number) => [...storageMap.keys()][i] ?? null,
      get length() {
        return storageMap.size
      },
    } as Storage

    spies.push(
      spyOn(api, 'devHealth').mockResolvedValue({ ok: true } as never),
      spyOn(api, 'getStreamStatus').mockResolvedValue({
        sessionId: 's',
        activeStream: null,
        pendingQuestions: [],
      } as never),
      spyOn(api, 'getConfig').mockResolvedValue({} as never),
      spyOn(api, 'getSession').mockResolvedValue(null as never),
      spyOn(api, 'getQueue').mockResolvedValue([]),
      spyOn(api, 'listPendingPermissions').mockResolvedValue({ pending: [] }),
    )
  })

  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore()
    globalThis.localStorage = prevStorage
  })

  test('stale loadMessages/loadTodos from an earlier session never overwrite a newer selection', async () => {
    const slowMsgsA = deferred<Message[]>()
    const slowTodosA = deferred<Todo[]>()

    spies.push(
      spyOn(api, 'getMessages').mockImplementation((id: string) => {
        if (id === 'sess-a') return slowMsgsA.promise
        return Promise.resolve([
          {
            id: 'msg-b1',
            sessionId: 'sess-b',
            role: 'assistant',
            content: 'Session B reply',
            createdAt: '2026-11-15T00:00:00Z',
          },
        ])
      }),
      spyOn(api, 'getTodos').mockImplementation((id: string) => {
        if (id === 'sess-a') return slowTodosA.promise
        return Promise.resolve([
          { id: 'tb', content: 'Todo B', status: 'pending', priority: 'high' },
        ])
      }),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      const pA = store.selectSession('sess-a')
      const pB = store.selectSession('sess-b')
      await pB

      // Resolve slow Session A fetches AFTER Session B is active
      slowMsgsA.resolve([
        {
          id: 'msg-a1',
          sessionId: 'sess-a',
          role: 'assistant',
          content: 'STALE A MESSAGE',
          createdAt: '2026-11-15T00:00:00Z',
        },
      ])
      slowTodosA.resolve([
        { id: 'ta', content: 'STALE TODO A', status: 'pending', priority: 'low' },
      ])
      await pA

      expect(store.state.currentId).toBe('sess-b')
      expect(store.state.messages.map((m) => m.content)).toEqual(['Session B reply'])
      expect(store.state.todos.map((t) => t.content)).toEqual(['Todo B'])
      dispose()
    })
  })

  test('loadSessions restores persisted currentSessionId instead of jumping to sessions[0]', async () => {
    storageMap.set('mira.currentSessionId', 'sess-2')
    const sessions: Session[] = [
      {
        id: 'sess-1',
        title: 'First',
        createdAt: '2026-11-15T01:00:00Z',
        updatedAt: '2026-11-15T01:00:00Z',
      },
      {
        id: 'sess-2',
        title: 'Second',
        createdAt: '2026-11-15T00:00:00Z',
        updatedAt: '2026-11-15T00:00:00Z',
      },
    ]
    spies.push(
      spyOn(api, 'listSessions').mockResolvedValue(sessions),
      spyOn(api, 'getMessages').mockResolvedValue([]),
      spyOn(api, 'getTodos').mockResolvedValue([]),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await store.loadSessions()
      expect(store.state.currentId).toBe('sess-2')
      dispose()
    })
  })

  test('loadSessions recovers cleanly when currentId disappears from server list', async () => {
    const sessions: Session[] = [
      {
        id: 'sess-fresh',
        title: 'Fresh',
        createdAt: '2026-11-15T01:00:00Z',
        updatedAt: '2026-11-15T01:00:00Z',
      },
    ]
    spies.push(
      spyOn(api, 'listSessions').mockResolvedValue(sessions),
      spyOn(api, 'getMessages').mockResolvedValue([]),
      spyOn(api, 'getTodos').mockResolvedValue([]),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await store.selectSession('sess-deleted')
      expect(store.state.currentId).toBe('sess-deleted')

      await store.loadSessions()
      expect(store.state.currentId).toBe('sess-fresh')
      dispose()
    })
  })

  test('loadSessions on an empty session list enters lazy draft mode without creating a session', async () => {
    const createSpy = spyOn(api, 'createSession').mockResolvedValue({
      id: 'unexpected',
      title: 'New chat',
      createdAt: '2026-11-15T00:00:00Z',
      updatedAt: '2026-11-15T00:00:00Z',
    })
    spies.push(
      createSpy,
      spyOn(api, 'listSessions').mockResolvedValue([]),
      spyOn(api, 'getMessages').mockResolvedValue([]),
      spyOn(api, 'getTodos').mockResolvedValue([]),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await store.loadSessions()
      expect(store.state.currentId).toBeNull()
      expect(createSpy).not.toHaveBeenCalled()
      dispose()
    })
  })

  test('startDraft preserves workspace/agent setup, stays in draft across loadSessions, and lazily binds them on first prompt', async () => {
    const sessions: Session[] = [
      {
        id: 'sess-1',
        title: 'Existing',
        createdAt: '2026-11-15T01:00:00Z',
        updatedAt: '2026-11-15T01:00:00Z',
      },
    ]
    const createdBodies: Array<Record<string, unknown>> = []
    const streamedCalls: Array<{ id: string; prompt: string; model?: string }> = []

    spies.push(
      spyOn(api, 'listSessions').mockResolvedValue(sessions),
      spyOn(api, 'getMessages').mockResolvedValue([]),
      spyOn(api, 'getTodos').mockResolvedValue([]),
      spyOn(api, 'createSession').mockImplementation(async (body) => {
        createdBodies.push((body ?? {}) as Record<string, unknown>)
        return {
          id: 'sess-lazy-1',
          title: body?.title ?? 'New Chat',
          cwd: body?.cwd,
          projectId: body?.projectId,
          targetFolder: body?.targetFolder,
          agent: body?.agent,
          model: body?.model,
          createdAt: '2026-11-15T02:00:00Z',
          updatedAt: '2026-11-15T02:00:00Z',
        }
      }),
      spyOn(api, 'streamPrompt').mockImplementation(async (id, prompt, opts) => {
        streamedCalls.push({ id, prompt, model: opts?.model })
        opts?.onChunk?.('Ready')
      }),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await store.loadSessions()
      expect(store.state.currentId).toBe('sess-1')

      store.setActiveProjectSelection({
        projectId: 'proj-alpha',
        path: '/tmp/repo-alpha',
        targetFolder: 'packages/web',
      })
      store.setDraftAgent('reviewer')
      store.startDraft()

      expect(store.state.currentId).toBeNull()
      expect(store.selectedWorkspacePath()).toBe('/tmp/repo-alpha')
      expect(store.selectedProjectId()).toBe('proj-alpha')
      expect(store.selectedTargetFolder()).toBe('packages/web')
      expect(store.draftAgent()).toBe('reviewer')

      // Background refresh must not override an explicit draft
      await store.loadSessions()
      expect(store.state.currentId).toBeNull()

      await store.sendPrompt('Audit router config', 'anthropic/claude-sonnet-4-5')
      expect(createdBodies.length).toBe(1)
      expect(createdBodies[0]).toMatchObject({
        title: 'New Chat',
        projectId: 'proj-alpha',
        cwd: '/tmp/repo-alpha',
        targetFolder: 'packages/web',
        agent: 'reviewer',
        model: 'anthropic/claude-sonnet-4-5',
      })
      expect(store.state.currentId).toBe('sess-lazy-1')
      expect(streamedCalls).toEqual([
        {
          id: 'sess-lazy-1',
          prompt: 'Audit router config',
          model: 'anthropic/claude-sonnet-4-5',
        },
      ])
      dispose()
    })
  })

  test('parseHttpErrorBody strips raw HTML error pages and preserves JSON error fields', () => {
    const htmlParsed = parseHttpErrorBody(
      403,
      '',
      '<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1></body></html>',
      'text/html',
    )
    expect(htmlParsed.message).toBe('403 Forbidden')
    expect(htmlParsed.message).not.toContain('<html>')

    const jsonParsed = parseHttpErrorBody(
      403,
      'Forbidden',
      JSON.stringify({ error: 'path not allowed by guardrails: /', code: 'WORKSPACE_FORBIDDEN' }),
      'application/json',
    )
    expect(jsonParsed.message).toBe('403 path not allowed by guardrails: /')
    expect(jsonParsed.code).toBe('WORKSPACE_FORBIDDEN')
  })

  test('registerWorkspace trims surrounding quotes and converts proxy 403 HTML into an actionable error', async () => {
    const calls: string[] = []
    spies.push(
      spyOn(api, 'addWorkspace').mockImplementation(async (p: string) => {
        calls.push(p)
        if (p === '/') {
          throw new ApiError(
            403,
            '403 Forbidden',
            '<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1></body></html>',
          )
        }
        return {
          workspace: { id: 'ws-1', path: p, name: 'my-repo', addedAt: 1, projectId: 'proj-1' },
          workspaces: [{ id: 'ws-1', path: p, name: 'my-repo', addedAt: 1, projectId: 'proj-1' }],
        }
      }),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await expect(store.registerWorkspace(' "/" ')).rejects.toThrow(/blocked system roots/i)
      expect(calls).toEqual(['/'])

      const ok = await store.registerWorkspace(' "/tmp/my-repo" ')
      expect(calls).toEqual(['/', '/tmp/my-repo'])
      expect(ok.workspace.path).toBe('/tmp/my-repo')
      expect(store.selectedWorkspacePath()).toBe('/tmp/my-repo')
      dispose()
    })
  })

  test('adopts canonical assistant message_id early while preserving clientKey across stream completion', async () => {
    let clientKeyBeforeFinalize = ''
    let streamStarted = false
    const streamGate = deferred<void>()
    spies.push(
      spyOn(api, 'getMessages').mockImplementation(async () => {
        if (!streamStarted) return []
        return [
          {
            id: 'usr-real-1',
            sessionId: 'sess-reconcile',
            role: 'user',
            content: 'hello',
            createdAt: '2026-12-20T00:00:00Z',
          },
          {
            id: 'msg-real-asst-99',
            sessionId: 'sess-reconcile',
            role: 'assistant',
            content: 'done',
            createdAt: '2026-12-20T00:00:01Z',
          },
        ]
      }),
      spyOn(api, 'getTodos').mockResolvedValue([]),
      spyOn(api, 'streamPrompt').mockImplementation(async (_id, _prompt, opts) => {
        streamStarted = true
        opts.onEvent?.({
          type: 'stream_status',
          payload: { status: 'running', stream_id: 'str-1', message_id: 'msg-real-asst-99' },
        })
        opts.onChunk?.('done')
        await streamGate.promise
      }),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await store.selectSession('sess-reconcile')
      const p = store.sendPrompt('hello')
      await Promise.resolve()
      const asstDuringStream = store.state.messages.find((m) => m.id === 'msg-real-asst-99')
      expect(asstDuringStream).toBeDefined()
      clientKeyBeforeFinalize = asstDuringStream!.clientKey ?? ''
      expect(clientKeyBeforeFinalize).toMatch(/^asst-/)
      streamGate.resolve()
      await p
      const asstAfterFinalize = store.state.messages.find((m) => m.id === 'msg-real-asst-99')
      expect(asstAfterFinalize?.clientKey).toBe(clientKeyBeforeFinalize)
      dispose()
    })
  })

  test('caches visited session messages to avoid blank flash when switching back', async () => {
    const slowSecondLoad = deferred<Message[]>()
    let aCalls = 0
    spies.push(
      spyOn(api, 'getMessages').mockImplementation(async (id: string) => {
        if (id === 'sess-cache-a') {
          aCalls++
          if (aCalls === 1) {
            return [
              {
                id: 'm-a1',
                sessionId: 'sess-cache-a',
                role: 'assistant',
                content: 'Cached reply A',
                createdAt: '2026-12-20T00:00:00Z',
              },
            ]
          }
          return slowSecondLoad.promise
        }
        return [
          {
            id: 'm-b1',
            sessionId: 'sess-cache-b',
            role: 'assistant',
            content: 'Reply B',
            createdAt: '2026-12-20T00:00:00Z',
          },
        ]
      }),
      spyOn(api, 'getTodos').mockResolvedValue([]),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await store.selectSession('sess-cache-a')
      expect(store.state.messages.map((m) => m.content)).toEqual(['Cached reply A'])
      await store.selectSession('sess-cache-b')
      expect(store.state.messages.map((m) => m.content)).toEqual(['Reply B'])

      const switchBackPromise = store.selectSession('sess-cache-a')
      // Immediately shows cached message before slow network refresh resolves
      expect(store.state.messages.map((m) => m.content)).toEqual(['Cached reply A'])
      expect(store.state.loadingMessages).toBe(false)

      slowSecondLoad.resolve([
        {
          id: 'm-a1',
          sessionId: 'sess-cache-a',
          role: 'assistant',
          content: 'Cached reply A',
          createdAt: '2026-12-20T00:00:00Z',
        },
      ])
      await switchBackPromise
      dispose()
    })
  })
})

