/**
 * Mira Session Store — SolidJS reactive store for TUI
 *
 * Single source of truth for sessions / messages / todos / streaming / permissions.
 * Server is source of truth; store mirrors it + drives optimistic UI.
 * Event-driven via WebSocket (GlobalBus), no polling.
 *
 * P1-8 Streaming Telemetry:
 *  - streamStartAt + elapsed + tokens/sec (port from web ChatView)
 *  - debounced loadMessages + incremental patch for part.created/updated
 */

import { createSignal, onCleanup } from 'solid-js'
import { createStore } from 'solid-js/store'
import {
  rpc as defaultRpc,
  createSocket as defaultCreateSocket,
  type Session,
  type Message,
  type Todo,
  type BusEvent,
  type Part,
  type JsonValue,
  type StreamStatusSnapshot,
} from '../rpc/client'

export type PendingPermission = {
  toolCallID: string
  tool: string
  args: Record<string, JsonValue>
  sessionID: string
}

export type PendingQuestion = {
  questionID: string
  sessionID?: string
  questions: Array<{
    question: string
    header: string
    options: Array<{ label: string; description: string }>
    multiple?: boolean
  }>
}

export type StreamEvent = {
  type: string
  data: JsonValue
  at: number
}

type SessionState = {
  sessions: Session[]
  currentId: string | null
  messages: Message[]
  todos: Todo[]
  streaming: boolean
  streamText: string
  streamStartAt: number | null
  streamEvents: StreamEvent[]
  connected: boolean
  loading: boolean
  error: string | null
  pendingPermission: PendingPermission | null
  pendingQuestion: PendingQuestion | null
  queued: string[]
  cost: {
    requests: number
    inputTokens: number
    outputTokens: number
    costUSD: number
    avgLatencyMs: number
  } | null
  costCap: { perSession?: number; perTask?: number } | null
  budgetWarning: string | null
  doomLoop: { tool: string; reason: string; pattern?: string[]; sessionID?: string } | null
}

function uid() {
  return Math.random().toString(36).slice(2, 9)
}

export function createSessionStore(
  rpc: typeof defaultRpc = defaultRpc,
  createSocket: typeof defaultCreateSocket = defaultCreateSocket,
) {
  const [state, setState] = createStore<SessionState>({
    sessions: [],
    currentId: null,
    messages: [],
    todos: [],
    streaming: false,
    streamText: '',
    streamStartAt: null,
    streamEvents: [],
    connected: false,
    loading: false,
    error: null,
    pendingPermission: null,
    pendingQuestion: null,
    queued: [],
    cost: null,
    costCap: null,
    budgetWarning: null,
    doomLoop: null,
  })

  const [input, setInput] = createSignal('')

  // ── WebSocket: GlobalBus subscription ────────────────────────────
  let authBlocked = false
  const socket = createSocket({
    open: () => {
      authBlocked = false
      setState('connected', true)
      if (state.error?.startsWith('Authentication rejected')) setState('error', null)
    },
    close: () => setState('connected', false),
    unauthorized: (info) => {
      authBlocked = true
      setState('connected', false)
      setState(
        'error',
        info?.reason
          ? `Authentication rejected (1008): ${info.reason}`
          : 'Authentication rejected (1008) — update API token to reconnect',
      )
    },
    error: () => setState('connected', false),
    gap: (info) => {
      if (!info.reset && info.expected > 0) {
        try {
          socket.send({ type: 'sync', sinceSequence: info.expected - 1 } as JsonValue)
        } catch {}
      }
      if (state.currentId) {
        scheduleLoadMessages(state.currentId, true)
        void loadTodos(state.currentId)
      }
    },
    event: (e: BusEvent) => handleBusEvent(e),
  })

  // Auto-connect in browser/Bun with WebSocket support; reconnect loop
  if (typeof window !== 'undefined' || typeof WebSocket !== 'undefined') {
    try {
      socket.connect()
    } catch {}
    const iv = setInterval(() => {
      if (authBlocked) return
      if (!socket.ws || socket.ws.readyState === WebSocket.CLOSED) {
        try {
          socket.connect()
        } catch {}
      }
    }, 3000)
    const onTokenChanged = (ev: Event) => {
      const token = (ev as CustomEvent<{ token?: string }>)?.detail?.token ?? ''
      if (token) {
        authBlocked = false
        if (state.error?.startsWith('Authentication rejected')) setState('error', null)
        if (!socket.ws || socket.ws.readyState === WebSocket.CLOSED) {
          try {
            socket.connect()
          } catch {}
        }
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('mira:token-change', onTokenChanged)
    }
    // solid onCleanup only works inside a reactive root; guard
    try {
      onCleanup(() => {
        clearInterval(iv)
        if (typeof window !== 'undefined') {
          window.removeEventListener('mira:token-change', onTokenChanged)
        }
      })
    } catch {
      // ignore outside root
    }
  }

  // ── Debounced loadMessages + incremental patch (P1-8) ────────────
  let loadMessagesTimer: ReturnType<typeof setTimeout> | null = null
  let pendingLoadId: string | null = null
  // Each selection starts a new generation, including A → B → A. A response
  // from an earlier visit to the same session must not overwrite current data.
  let selectionGeneration = 0

  function isCurrentSelection(id: string, generation: number): boolean {
    return state.currentId === id && selectionGeneration === generation
  }

  function scheduleLoadMessages(id: string, immediate = false) {
    if (immediate) {
      if (loadMessagesTimer) {
        clearTimeout(loadMessagesTimer)
        loadMessagesTimer = null
      }
      void loadMessages(id)
      return
    }
    pendingLoadId = id
    if (loadMessagesTimer) return
    loadMessagesTimer = setTimeout(() => {
      loadMessagesTimer = null
      const target = pendingLoadId
      pendingLoadId = null
      if (target) void loadMessages(target)
    }, 250)
  }

  function tryIncrementalPatch(e: BusEvent): boolean {
    const payload = e.payload as Record<string, JsonValue> | null
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
    // part.created / part.updated payload is a Part
    if (e.type === 'part.created' || e.type === 'part.updated') {
      const part = payload as unknown as Part
      if (!part.id || !part.messageID) return false
      // Find message and patch part incrementally
      const msgIdx = state.messages.findIndex((m) => m.id === part.messageID)
      if (msgIdx === -1) return false
      if (e.type === 'part.created') {
        // avoid duplicates
        const exists = state.messages[msgIdx].parts?.some((p) => p.id === part.id)
        if (exists) return true
        setState('messages', msgIdx, 'parts', (prev) => [...(prev ?? []), part])
        return true
      }
      if (e.type === 'part.updated') {
        const partIdx = state.messages[msgIdx].parts?.findIndex((p) => p.id === part.id) ?? -1
        if (partIdx === -1) {
          setState('messages', msgIdx, 'parts', (prev) => [...(prev ?? []), part])
          return true
        }
        setState('messages', msgIdx, 'parts', partIdx, part)
        return true
      }
    }
    if (e.type === 'message.created') {
      const msg = payload as unknown as Message
      if (!msg.id) return false
      const exists = state.messages.some((m) => m.id === msg.id)
      if (exists) return true
      setState('messages', (prev) => [...prev, msg])
      return true
    }
    if (e.type === 'message.updated') {
      const msg = payload as unknown as Message
      if (!msg.id) return false
      const idx = state.messages.findIndex((m) => m.id === msg.id)
      if (idx === -1) return false
      setState('messages', idx, msg)
      return true
    }
    return false
  }

  function handleBusEvent(e: BusEvent) {
    const payload = e.payload as Record<string, JsonValue> | JsonValue[] | null
    switch (e.type) {
      case 'session.created': {
        const s = payload as Session
        if (s?.id) setState('sessions', (prev) => [s, ...prev.filter((x) => x.id !== s.id)])
        break
      }
      case 'session.deleted': {
        const p = payload as Record<string, JsonValue>
        const id = p?.id as string | undefined
        if (!id) break
        setState('sessions', (prev) => prev.filter((s) => s.id !== id))
        if (state.currentId === id) {
          const next = state.sessions[0]?.id ?? null
          setState({ currentId: next, messages: [], todos: [] })
        }
        break
      }
      case 'todo.updated': {
        if (e.sessionID === state.currentId) setState('todos', payload as Todo[])
        break
      }
      case 'message.created':
      case 'message.updated':
      case 'part.created':
      case 'part.updated': {
        if (e.sessionID !== state.currentId) break
        // Try incremental patch first; fall back to debounced full refetch
        if (!tryIncrementalPatch(e)) {
          scheduleLoadMessages(state.currentId!)
        }
        break
      }
      case 'permission.ask': {
        const p = payload as Record<string, JsonValue>
        setState('pendingPermission', {
          toolCallID: (p.toolCallID as string) ?? (p.id as string) ?? uid(),
          tool: (p.tool as string) ?? 'unknown',
          args: (p.args as Record<string, JsonValue>) ?? {},
          sessionID: e.sessionID ?? (p.sessionID as string) ?? state.currentId ?? '',
        })
        break
      }
      case 'question.ask': {
        const q = payload as PendingQuestion
        if (q?.questionID) setState('pendingQuestion', { ...q, sessionID: e.sessionID })
        break
      }
      case 'job.created':
      case 'job.updated':
      case 'job.cancelled': {
        // Refresh queue/jobs view when background task changes
        if (e.sessionID === state.currentId) {
          // Trigger a lightweight refresh — TUI doesn't have job list yet, but keep connected
          setState('error', null)
        }
        break
      }
      case 'learning.updated': {
        // Scheduler patching/online events — surface as transient status
        break
      }
      case 'server.heartbeat': {
        // Keepalive — ensure connected stays true
        setState('connected', true)
        break
      }
      case 'server.sync': {
        const p = payload as { reset?: boolean } | null
        if (p?.reset && state.currentId) {
          scheduleLoadMessages(state.currentId, true)
          void loadTodos(state.currentId)
        }
        break
      }
      case 'server.error': {
        const p = payload as {
          source?: string
          tool?: string
          error?: string
          pattern?: string[]
        } | null
        if (p?.source === 'doom-loop') {
          setState('doomLoop', {
            tool: p.tool ?? 'unknown',
            reason: p.error ?? 'repeating tool call',
            pattern: p.pattern,
            sessionID: e.sessionID,
          })
        }
        break
      }
      case 'doom_loop': {
        const p = payload as { tool?: string; reason?: string; pattern?: string[] } | null
        setState('doomLoop', {
          tool: p?.tool ?? 'unknown',
          reason: p?.reason ?? 'repeating tool call',
          pattern: p?.pattern,
          sessionID: e.sessionID,
        })
        break
      }
      default:
        break
    }
  }

  // ── REST actions ─────────────────────────────────────────────────

  async function loadSessions() {
    setState({ loading: true, error: null })
    try {
      const sessions = await rpc.listSessions()
      setState('sessions', sessions)
      if (!state.currentId && sessions.length > 0) {
        await selectSession(sessions[0].id)
      }
    } catch (e) {
      setState('error', (e as Error).message)
    } finally {
      setState('loading', false)
    }
  }

  async function createSession(
    title?: string,
    model?: string,
    agent?: string,
    opts?: {
      cwd?: string
      projectId?: string
      projectName?: string
      targetFolder?: string
      workspaceId?: string
    },
  ) {
    setState('error', null)
    try {
      const body: Parameters<typeof defaultRpc.createSession>[0] = {}
      if (title) body.title = title
      if (model) body.model = model
      if (agent) body.agent = agent
      if (opts?.cwd) body.cwd = opts.cwd
      if (opts?.projectId) body.projectId = opts.projectId
      if (opts?.projectName) body.projectName = opts.projectName
      if (opts?.targetFolder) body.targetFolder = opts.targetFolder
      if (opts?.workspaceId) body.workspaceId = opts.workspaceId
      const s = await rpc.createSession(body)
      setState('sessions', (prev) => [s, ...prev])
      await selectSession(s.id)
      return s
    } catch (e) {
      setState('error', (e as Error).message)
      throw e
    }
  }

  async function createSessionWithAgent(
    opts: {
      title?: string
      model?: string
      agent?: string
      cwd?: string
      projectId?: string
      projectName?: string
      targetFolder?: string
      workspaceId?: string
    } = {},
  ) {
    return createSession(opts.title, opts.model, opts.agent, {
      cwd: opts.cwd,
      projectId: opts.projectId,
      projectName: opts.projectName,
      targetFolder: opts.targetFolder,
      workspaceId: opts.workspaceId,
    })
  }

  async function selectSession(id: string) {
    const generation = ++selectionGeneration
    // cancel any pending debounced load for previous session
    if (loadMessagesTimer) {
      clearTimeout(loadMessagesTimer)
      loadMessagesTimer = null
      pendingLoadId = null
    }
    const active = activeStreams.get(id)
    setState({
      currentId: id,
      messages: [],
      todos: [],
      streaming: Boolean(active),
      streamText: active?.streamText ?? '',
      streamStartAt: active?.streamStartAt ?? null,
      streamEvents: active ? [...active.streamEvents] : [],
      error: null,
      doomLoop: null,
    })
    const [, , statusRes] = await Promise.all([
      loadMessages(id, generation),
      loadTodos(id, generation),
      rpc.getStreamStatus?.(id).catch(() => null) ?? Promise.resolve(null),
    ])
    if (!isCurrentSelection(id, generation)) return
    if (statusRes?.pendingQuestions && statusRes.pendingQuestions.length > 0) {
      const pq = statusRes.pendingQuestions[0]!
      setState('pendingQuestion', {
        questionID: pq.questionID,
        sessionID: id,
        questions: pq.questions,
      })
    }
    if (
      statusRes?.activeStream?.status === 'running' &&
      !activeStreams.has(id) &&
      typeof rpc.attachStream === 'function'
    ) {
      void attachExistingStream(id, statusRes.activeStream)
    }
  }

  async function deleteSession(id: string) {
    const active = activeStreams.get(id)
    if (active) {
      active.abort.abort()
      activeStreams.delete(id)
      void rpc.abortPrompt(id).catch(() => {})
    }
    await rpc.deleteSession(id)
    setState('sessions', (prev) => prev.filter((s) => s.id !== id))
    if (state.currentId === id) {
      const next = state.sessions[0]?.id ?? null
      setState({ currentId: next, messages: [], todos: [] })
      if (next) await selectSession(next)
    }
  }

  async function loadMessages(id: string, generation = selectionGeneration) {
    try {
      const msgs = await rpc.getMessages(id)
      if (!isCurrentSelection(id, generation)) return
      setState('messages', msgs)
      // Reconcile queue with server truth
      try {
        const queue = await rpc.getQueue(id)
        if (isCurrentSelection(id, generation)) setState('queued', queue)
      } catch {}
    } catch (e) {
      if (isCurrentSelection(id, generation) && !String((e as Error).message).includes('404'))
        setState('error', (e as Error).message)
    }
  }

  /** Undo the agent's most recent file mutation — pass messageID to rewind to that message */
  async function undoLast(messageID?: string) {
    if (!state.currentId) return
    try {
      const out = await rpc.revertSession(state.currentId, messageID)
      await loadMessages(state.currentId)
      return out
    } catch (e) {
      setState('error', (e as Error).message)
    }
  }

  async function loadTodos(id: string, generation = selectionGeneration) {
    try {
      const todos = await rpc.getTodos(id)
      if (isCurrentSelection(id, generation)) setState('todos', todos)
    } catch {
      // todos optional
    }
  }

  /** Refresh live spend from the gateway (called on mount, after turns, + interval) */
  async function loadCost() {
    try {
      const dev = await rpc.devHealth()
      if (dev.gateway) setState('cost', dev.gateway)
    } catch {}
    try {
      const cfg = await rpc.getConfig()
      const cap = (cfg as unknown as { costCap?: { perSession?: number; perTask?: number } })
        .costCap
      if (cap) setState('costCap', cap)
    } catch {}
    if (state.currentId) {
      try {
        const sess = await rpc.getSession(state.currentId)
        if (sess) {
          setState('sessions', (prev) =>
            prev.map((s) =>
              s.id === sess.id
                ? {
                    ...s,
                    costUsd: sess.costUsd,
                    tokensIn: sess.tokensIn,
                    tokensOut: sess.tokensOut,
                  }
                : s,
            ),
          )
        }
      } catch {}
    }
  }
  loadCost()
  if (typeof window !== 'undefined') {
    type MiraWindow = Window & { __miraCostIv?: ReturnType<typeof setInterval> }
    const w = window as MiraWindow
    if (w.__miraCostIv) clearInterval(w.__miraCostIv)
    const tick = () => {
      if (document.visibilityState === 'visible') void loadCost()
    }
    w.__miraCostIv = setInterval(tick, 15_000)
    document.addEventListener('visibilitychange', tick)
    try {
      onCleanup(() => {
        clearInterval(w.__miraCostIv)
        document.removeEventListener('visibilitychange', tick)
      })
    } catch {}
  }

  // ── Streaming prompt (SSE) ───────────────────────────────────────

  type ActiveStreamSession = {
    sessionId: string
    asstId: string
    streamId?: string
    streamText: string
    streamStartAt: number
    streamEvents: StreamEvent[]
    abort: AbortController
  }

  const activeStreams = new Map<string, ActiveStreamSession>()

  function upsertTuiToolPart(
    parts: Part[],
    nextPart: Part,
  ): Part[] {
    const callId = nextPart.toolCallID
    if (callId) {
      const idx = parts.findIndex(
        (p) => p.type === nextPart.type && p.toolCallID === callId,
      )
      if (idx !== -1) {
        const prev = parts[idx]!
        const copy = [...parts]
        copy[idx] = {
          ...prev,
          ...nextPart,
          id: prev.id || nextPart.id,
        }
        return copy
      }
    }
    return [...parts, nextPart]
  }

  function handleStreamEvent(
    targetSessionId: string,
    streamSession: ActiveStreamSession,
    event: string,
    data: JsonValue,
  ) {
    const d = (typeof data === 'object' && data !== null && !Array.isArray(data)
      ? data
      : {}) as Record<string, JsonValue>
    const eventItem: StreamEvent = { type: event, data, at: Date.now() }
    streamSession.streamEvents.push(eventItem)

    if (state.currentId === targetSessionId) {
      setState('streamEvents', (ev) => [...ev, eventItem])
    }

    if (event === 'text_delta') {
      const delta = (d.delta as string) ?? (d.text as string) ?? (d.content as string) ?? ''
      if (delta) {
        streamSession.streamText += String(delta)
        if (state.currentId === targetSessionId) {
          setState('streamText', streamSession.streamText)
          setState('messages', (msgs) =>
            msgs.map((mm) =>
              mm.id === streamSession.asstId
                ? {
                    ...mm,
                    parts: (mm.parts ?? []).map((p) =>
                      p.type === 'text' ? { ...p, text: (p.text ?? '') + String(delta) } : p,
                    ),
                  }
                : mm,
            ),
          )
        }
      }
    } else if (event === 'tool_call' || event === 'tool_execute') {
      const tool = (d.tool as string) ?? (d.name as string) ?? 'tool'
      const toolCallID = (d.toolCallID as string) ?? (d.id as string) ?? uid()
      if (state.currentId === targetSessionId) {
        setState('messages', (msgs) =>
          msgs.map((mm) =>
            mm.id === streamSession.asstId
              ? {
                  ...mm,
                  parts: upsertTuiToolPart(mm.parts ?? [], {
                    id: `p-${uid()}`,
                    messageID: streamSession.asstId,
                    sessionID: targetSessionId,
                    type: 'tool-call',
                    tool,
                    toolCallID,
                    args:
                      (d.args as Record<string, JsonValue>) ??
                      (d.input as Record<string, JsonValue>) ??
                      {},
                    createdAt: Date.now(),
                  } as Part),
                }
              : mm,
          ),
        )
      }
    } else if (event === 'tool_result') {
      const tool = (d.tool as string) ?? (d.name as string) ?? 'tool'
      const toolCallID = (d.toolCallID as string) ?? (d.id as string) ?? ''
      if (state.currentId === targetSessionId) {
        setState('messages', (msgs) =>
          msgs.map((mm) =>
            mm.id === streamSession.asstId
              ? {
                  ...mm,
                  parts: upsertTuiToolPart(mm.parts ?? [], {
                    id: `p-${uid()}`,
                    messageID: streamSession.asstId,
                    sessionID: targetSessionId,
                    type: 'tool-result',
                    tool,
                    toolCallID,
                    result: (d.result as JsonValue) ?? (d.output as JsonValue) ?? data,
                    isError: Boolean(d.isError),
                    createdAt: Date.now(),
                  } as Part),
                }
              : mm,
          ),
        )
      }
    } else if (event === 'permission_ask') {
      if (state.currentId === targetSessionId) {
        setState('pendingPermission', {
          toolCallID: (d.toolCallID as string) ?? (d.id as string) ?? uid(),
          tool: (d.tool as string) ?? 'unknown',
          args: (d.args as Record<string, JsonValue>) ?? {},
          sessionID: targetSessionId,
        })
      }
    } else if (event === 'stream_resync_required') {
      scheduleLoadMessages(targetSessionId, true)
      if (
        state.currentId === targetSessionId &&
        (d.reason === 'server_restarted' || d.current_status === 'interrupted')
      ) {
        setState('error', 'Stream interrupted by server restart — synced partial transcript.')
      }
    } else if (event === 'stream_status') {
      const status = typeof d.status === 'string' ? d.status : ''
      if (status === 'failed' || status === 'interrupted') {
        const msg =
          typeof d.error === 'string' && d.error
            ? d.error
            : status === 'interrupted'
              ? 'Stream interrupted before completion.'
              : 'Stream failed before completion.'
        if (state.currentId === targetSessionId && !state.error) {
          setState('error', msg)
        }
      }
    }
  }

  async function attachExistingStream(
    targetSessionId: string,
    activeInfo: NonNullable<StreamStatusSnapshot['activeStream']>,
  ) {
    if (!targetSessionId || activeStreams.has(targetSessionId)) return
    if (typeof rpc.attachStream !== 'function') return

    const sessionAbort = new AbortController()
    const asstId = activeInfo.messageId || `asst-${uid()}`
    const streamSession: ActiveStreamSession = {
      sessionId: targetSessionId,
      asstId,
      streamId: activeInfo.streamId,
      streamText: '',
      streamStartAt: activeInfo.startedAt || Date.now(),
      streamEvents: [],
      abort: sessionAbort,
    }
    activeStreams.set(targetSessionId, streamSession)
    if (state.currentId === targetSessionId) {
      setState({
        streaming: true,
        streamStartAt: streamSession.streamStartAt,
        error: null,
      })
    }

    try {
      await rpc.attachStream(targetSessionId, {
        streamId: activeInfo.streamId,
        lastEventId: `${activeInfo.streamId}:0`,
        signal: sessionAbort.signal,
        onStreamId: (sid) => {
          streamSession.streamId = sid
        },
        onEvent: (event, data) =>
          handleStreamEvent(targetSessionId, streamSession, event, data),
      })
    } catch (e) {
      if ((e as Error).name !== 'AbortError' && state.currentId === targetSessionId) {
        setState('error', (e as Error).message)
      }
    } finally {
      if (activeStreams.get(targetSessionId) === streamSession) {
        activeStreams.delete(targetSessionId)
      }
      if (state.currentId === targetSessionId) {
        setState({ streaming: false, streamText: '', streamStartAt: null })
        await loadMessages(targetSessionId)
      }
      void loadCost()
    }
  }

  async function sendPrompt(text?: string, model?: string) {
    const prompt = (text ?? input()).trim()
    if (!prompt || !state.currentId) return
    const targetSessionId = state.currentId
    setInput('')

    // Agent busy in this session → queue for chained-turn processing (Mira-parity UX)
    if (activeStreams.has(targetSessionId)) {
      try {
        await rpc.queuePrompt(targetSessionId, prompt)
        if (state.currentId === targetSessionId) {
          setState('queued', (q) => [...q, prompt])
        }
      } catch (e) {
        if (state.currentId === targetSessionId) {
          setState('error', (e as Error).message)
          setInput(prompt)
        }
      }
      return
    }

    const asstId = `asst-${uid()}`
    const sessionAbort = new AbortController()
    const streamSession: ActiveStreamSession = {
      sessionId: targetSessionId,
      asstId,
      streamText: '',
      streamStartAt: Date.now(),
      streamEvents: [],
      abort: sessionAbort,
    }
    activeStreams.set(targetSessionId, streamSession)

    const userMsg: Message = {
      id: `tmp-${uid()}`,
      sessionID: targetSessionId,
      role: 'user',
      createdAt: Date.now(),
      parts: [
        {
          id: `p-${uid()}`,
          messageID: '',
          sessionID: targetSessionId,
          type: 'text',
          text: prompt,
          createdAt: Date.now(),
        } as Part,
      ],
    }
    const asstMsg: Message = {
      id: asstId,
      sessionID: targetSessionId,
      role: 'assistant',
      createdAt: Date.now(),
      parts: [
        {
          id: `p-${uid()}`,
          messageID: asstId,
          sessionID: targetSessionId,
          type: 'text',
          text: '',
          createdAt: Date.now(),
        } as Part,
      ],
    }

    if (state.currentId === targetSessionId) {
      setState('messages', (m) => [...m, userMsg, asstMsg])
      setState({
        streaming: true,
        streamText: '',
        streamStartAt: streamSession.streamStartAt,
        streamEvents: [],
        error: null,
      })
    }

    try {
      await rpc.streamPrompt(targetSessionId, prompt, {
        model,
        signal: sessionAbort.signal,
        onStreamId: (sid) => {
          streamSession.streamId = sid
        },
        onEvent: (event, data) =>
          handleStreamEvent(targetSessionId, streamSession, event, data),
      })
    } catch (e) {
      if ((e as Error).name !== 'AbortError' && state.currentId === targetSessionId) {
        setState('error', (e as Error).message)
      }
    } finally {
      activeStreams.delete(targetSessionId)
      if (state.currentId === targetSessionId) {
        setState({ streaming: false, streamText: '', streamStartAt: null })
        await loadMessages(targetSessionId)
      }
      void loadCost()
    }
  }

  function stopStream() {
    const id = state.currentId
    if (id) {
      const active = activeStreams.get(id)
      if (active) {
        active.abort.abort()
        activeStreams.delete(id)
      }
      void rpc.abortPrompt(id).catch(() => {})
      setState({ streaming: false, streamStartAt: null })
    }
  }

  // ── Permission reply (WS → GlobalBus) ────────────────────────────

  function replyPermission(decision: 'allow' | 'deny') {
    const p = state.pendingPermission
    if (!p) return
    socket.send({
      type: 'permission.reply',
      sessionID: p.sessionID,
      payload: { toolCallID: p.toolCallID, decision, action: decision },
      timestamp: Date.now(),
    })
    setState('pendingPermission', null)
  }

  function dismissPermission() {
    replyPermission('deny')
  }

  function clearError() {
    setState('error', null)
  }

  function setBudgetWarning(msg: string | null) {
    setState('budgetWarning', msg)
  }
  function clearBudgetWarning() {
    setState('budgetWarning', null)
  }
  function clearDoomLoop() {
    setState('doomLoop', null)
  }
  async function rewindDoomLoop() {
    await undoLast()
    clearDoomLoop()
  }

  // ── Question reply (WS → GlobalBus) ───────────────────────────────

  function answerQuestion(answers: Array<{ header: string; selections: string[] }>) {
    const q = state.pendingQuestion
    if (!q) return
    const payload: Record<string, JsonValue> = {
      questionID: q.questionID,
      answers: answers as JsonValue,
    }
    const msg: Record<string, JsonValue> = {
      type: 'question.reply',
      payload,
      timestamp: Date.now(),
    }
    const sid = q.sessionID ?? state.currentId
    if (sid) msg.sessionID = sid
    socket.send(msg as JsonValue)
    setState('pendingQuestion', null)
  }

  return {
    state,
    input,
    setInput,
    socket,
    // state mutators
    setBudgetWarning,
    clearBudgetWarning,
    clearDoomLoop,
    rewindDoomLoop,
    // actions
    loadSessions,
    createSession,
    createSessionWithAgent,
    selectSession,
    deleteSession,
    loadMessages,
    loadTodos,
    loadCost,
    sendPrompt,
    stopStream,
    replyPermission,
    dismissPermission,
    answerQuestion,
    undoLast,
    clearError,
  }
}

export type SessionStore = ReturnType<typeof createSessionStore>
