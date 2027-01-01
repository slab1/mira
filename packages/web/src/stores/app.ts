/**
 * Mira App Store — SolidJS reactive state for the web client.
 *
 * Single source of truth for sessions / messages / todos / streaming.
 * Server is source of truth; store mirrors it and drives optimistic UI.
 */

import { createSignal, createEffect, batch } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import {
  api,
  addPermissionRule,
  ApiError,
  createSocket,
  getMessagePageMeta,
  type Session,
  type Message,
  type Part,
  type AttachmentPayload,
  type Todo,
  type Job,
  type BusEvent,
  type PendingPermission,
  type StreamStatusSnapshot,
  type WorkspaceEntry,
} from '../api/client'
import { isStale } from '../state/reconciliation'
import { toast } from '../components/Toast'
import { normalizeMessages, reconcileLiveToolParts } from '../components/promptHelpers'
import { assignClientKeys, keyed } from './message-keys'

type AppState = {
  sessions: Session[]
  currentId: string | null
  messages: Message[]
  todos: Todo[]
  streaming: boolean
  /** True after the user pressed Stop on the current session; cleared on the next send or session switch. */
  stoppedByUser: boolean
  streamText: string
  connected: boolean
  error: string | null
  errorCode: string | null
  loading: boolean
  hasEarlierMessages: boolean
  loadingEarlierMessages: boolean
  loadingMessages: boolean
  totalMessageCount: number
  pendingQuestion: {
    questionID: string
    questions: Array<{
      question: string
      header: string
      options: Array<{ label: string; description: string }>
      multiple?: boolean
    }>
  } | null
  /** pending tool approval requests awaiting user allow/deny */
  pendingPermissions: PendingPermission[]
  /** messages queued while agent streams — mirrored from server */
  queued: string[]
  /** gateway spend for this server process */
  cost: {
    requests: number
    inputTokens: number
    outputTokens: number
    costUSD: number
    avgLatencyMs: number
  } | null
  /** doom-loop detection — set when server publishes server.error source doom-loop */
  doomLoop: {
    tool: string
    reason: string
    pattern?: string[]
    sessionID?: string
    messageID?: string
  } | null
  /** budget cap warning — set when spend exceeds configured cap */
  budgetWarning: string | null
  /** cost cap from config.costCap (perSession/perTask) — wired to gateway */
  costCap: { perSession?: number; perTask?: number } | null
  /** live streaming SSE events (step_start, tool_call, text_delta, etc.) for real-time activity panel */
  liveStreamEvents: Array<{
    type: string
    payload: Record<string, unknown>
    timestamp: number
  }>
  /** live job patches from BusEvent stream (job.created / job.updated / job.cancelled) */
  liveJobs: Record<string, Partial<Job>>
  /** active bound operational playbook for the current session */
  activePlaybook: {
    playbookId: string
    version: string
    hash: string
    category?: string
    permissionsCap?: string
    gateLevel?: number
  } | null
  /** pending Level 1 / Level 2 preflight clarification pause awaiting user reply */
  pendingPreflight: {
    playbookId: string
    version: string
    gateLevel: number
    originalPrompt: string
    stopExplanation: string | null
    missingFields: Array<{
      key: string
      prompt: string
      options?: string[]
      levelIfMissing?: number
    }>
    approvedPlan?: {
      scope?: string
      permissions?: string
      procedure?: string[]
      verificationCriteria?: string[]
    }
  } | null
  /** deterministic playbook proof verdict at end of turn */
  lastPlaybookProof: {
    proofId: string
    playbookId: string
    playbookVersion: string
    verdict: string
    checks: Record<string, boolean>
    unresolvedRisks: string[]
  } | null
}

function uid() {
  return Math.random().toString(36).slice(2, 9)
}

type StoredStreamCursor = {
  streamId: string
  lastEventId?: string
  messageId?: string
  updatedAt: number
}

const STREAM_CURSOR_PREFIX = 'mira.activeStream.'
const TOOL_LIFECYCLE_EVENT_TYPES = new Set([
  'tool_call',
  'permission_ask',
  'tool_execute',
  'tool_result',
])

function readStoredStreamCursor(sessionId: string): StoredStreamCursor | null {
  try {
    const raw = sessionStorage.getItem(`${STREAM_CURSOR_PREFIX}${sessionId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredStreamCursor
    if (!parsed?.streamId || Date.now() - (parsed.updatedAt ?? 0) > 30 * 60_000) {
      sessionStorage.removeItem(`${STREAM_CURSOR_PREFIX}${sessionId}`)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function saveStoredStreamCursor(sessionId: string, cursor: StoredStreamCursor) {
  try {
    sessionStorage.setItem(`${STREAM_CURSOR_PREFIX}${sessionId}`, JSON.stringify(cursor))
  } catch {}
}

function clearStoredStreamCursor(sessionId: string) {
  try {
    sessionStorage.removeItem(`${STREAM_CURSOR_PREFIX}${sessionId}`)
  } catch {}
}

function upsertLiveStreamEvent(
  events: AppState['liveStreamEvents'],
  next: AppState['liveStreamEvents'][number],
): AppState['liveStreamEvents'] {
  const nextSeq =
    typeof next.payload?.event_sequence === 'number' ? next.payload.event_sequence : null
  if (nextSeq !== null && next.type !== 'stream_resync_required') {
    const seqDupIdx = events.findIndex(
      (ev) =>
        ev.type === next.type &&
        typeof ev.payload?.event_sequence === 'number' &&
        ev.payload.event_sequence === nextSeq,
    )
    if (seqDupIdx >= 0) {
      return events.map((ev, i) => (i === seqDupIdx ? next : ev))
    }
  }
  if (TOOL_LIFECYCLE_EVENT_TYPES.has(next.type)) {
    const tcId = String(next.payload?.toolCallID ?? next.payload?.id ?? '')
    if (tcId) {
      const existingIdx = events.findIndex(
        (ev) =>
          ev.type === next.type && String(ev.payload?.toolCallID ?? ev.payload?.id ?? '') === tcId,
      )
      if (existingIdx >= 0) {
        return events.map((ev, i) => (i === existingIdx ? next : ev))
      }
    }
  }
  return [...events, next]
}

export function createAppStore(
  apiClient: typeof api = api,
  socketFactory: typeof createSocket = createSocket,
) {
  const [state, setState] = createStore<AppState>({
    sessions: [],
    currentId: null,
    messages: [],
    todos: [],
    streaming: false,
    stoppedByUser: false,
    streamText: '',
    connected: false,
    error: null,
    errorCode: null,
    loading: false,
    hasEarlierMessages: false,
    loadingEarlierMessages: false,
    loadingMessages: false,
    totalMessageCount: 0,
    pendingQuestion: null,
    pendingPermissions: [],
    queued: [],
    cost: null,
    doomLoop: null,
    budgetWarning: null,
    costCap: null,
    liveStreamEvents: [],
    liveJobs: {},
    activePlaybook: null,
    pendingPreflight: null,
    lastPlaybookProof: null,
  })

  const [input, setInput] = createSignal('')

  // ── Extra BusEvent listeners ──────────────────────────────────────
  // Pages that need events the store itself doesn't own (Mission Control
  // watches session.* / job.* for EVERY session, not just the current one)
  // subscribe here so they share this single authenticated + reconnecting
  // socket instead of opening a second WebSocket.
  const busListeners = new Set<(e: BusEvent) => void>()
  function subscribeBus(fn: (e: BusEvent) => void): () => void {
    busListeners.add(fn)
    return () => {
      busListeners.delete(fn)
    }
  }

  // Guard against concurrent session creates (race: user clicks "+" while
  // loadSessions auto-creates the first session, leading to two entries).
  let creating = false
  // Bounded per-session message cache (max 10) to avoid blank-frame flashing when
  // switching back and forth between sessions while background refresh runs.
  const MAX_CACHED_SESSIONS = 10
  const sessionMessagesCache = new Map<string, Message[]>()
  const cacheSessionMessages = (sid: string, msgs: Message[]) => {
    if (!sid) return
    if (sessionMessagesCache.has(sid)) sessionMessagesCache.delete(sid)
    sessionMessagesCache.set(sid, msgs.map((m) => ({ ...m })))
    if (sessionMessagesCache.size > MAX_CACHED_SESSIONS) {
      const oldest = sessionMessagesCache.keys().next().value
      if (oldest) sessionMessagesCache.delete(oldest)
    }
  }
  // Monotonic sequence counter for selectSession so stale async fetches
  // from a previously clicked session never overwrite a newer selection.
  let selectSeq = 0
  const CURRENT_SESSION_KEY = 'mira.currentSessionId'
  const persistCurrentId = (id: string | null) => {
    try {
      if (id) localStorage.setItem(CURRENT_SESSION_KEY, id)
      else localStorage.removeItem(CURRENT_SESSION_KEY)
    } catch {}
  }
  const savedCurrentId = (): string | null => {
    try {
      return localStorage.getItem(CURRENT_SESSION_KEY) || null
    } catch {
      return null
    }
  }

  const SELECTED_WORKSPACE_KEY = 'mira.selectedWorkspace'
  const SELECTED_PROJECT_ID_KEY = 'mira.selectedProjectId'
  const SELECTED_TARGET_FOLDER_KEY = 'mira.selectedTargetFolder'
  const readStorage = (key: string): string => {
    try {
      return localStorage.getItem(key) ?? ''
    } catch {
      return ''
    }
  }
  const writeStorage = (key: string, val: string) => {
    try {
      if (val) localStorage.setItem(key, val)
      else localStorage.removeItem(key)
    } catch {}
  }

  const [selectedWorkspacePath, setSelectedWorkspacePathSignal] = createSignal<string>(
    readStorage(SELECTED_WORKSPACE_KEY),
  )
  const [selectedProjectId, setSelectedProjectIdSignal] = createSignal<string>(
    readStorage(SELECTED_PROJECT_ID_KEY),
  )
  const [selectedTargetFolder, setSelectedTargetFolderSignal] = createSignal<string>(
    readStorage(SELECTED_TARGET_FOLDER_KEY),
  )
  const [draftAgent, setDraftAgentSignal] = createSignal<string>(readStorage('mira.draftAgent'))
  const [workspaces, setWorkspaces] = createSignal<WorkspaceEntry[]>([])
  const [workspacesLoading, setWorkspacesLoading] = createSignal(false)
  const [workspacesLoaded, setWorkspacesLoaded] = createSignal(false)
  let draftExplicit = false
  let loadWorkspacesSeq = 0
  let inFlightLoadWorkspaces: Promise<WorkspaceEntry[]> | null = null
  let inFlightLoadSessions: Promise<void> | null = null
  let inFlightLoadCost: Promise<void> | null = null
  const inFlightLoadMessages = new Map<string, Promise<void>>()
  const dirtyLoadMessages = new Set<string>()
  let inFlightReconcile: Promise<void> | null = null

  function setDraftAgent(agent: string) {
    const normalized = agent.trim()
    setDraftAgentSignal(normalized)
    writeStorage('mira.draftAgent', normalized)
  }

  function startDraft() {
    draftExplicit = true
    selectSeq += 1
    persistCurrentId(null)
    setState({
      currentId: null,
      messages: [],
      todos: [],
      queued: [],
      pendingQuestion: null,
      pendingPermissions: [],
      streaming: false,
      streamText: '',
      error: null,
      errorCode: null,
      hasEarlierMessages: false,
      loadingEarlierMessages: false,
      loadingMessages: false,
      totalMessageCount: 0,
      doomLoop: null,
      budgetWarning: null,
      liveJobs: {},
      liveStreamEvents: [],
      activePlaybook: null,
      pendingPreflight: null,
      lastPlaybookProof: null,
    })
  }

  function setSelectedTargetFolder(folder: string) {
    const normalized = folder.trim()
    setSelectedTargetFolderSignal(normalized)
    writeStorage(SELECTED_TARGET_FOLDER_KEY, normalized)
  }

  function setActiveProjectSelection(selection: {
    projectId?: string | null
    path?: string | null
    targetFolder?: string | null
  }) {
    if (selection.path !== undefined) {
      const nextPath = (selection.path ?? '').trim()
      setSelectedWorkspacePathSignal(nextPath)
      writeStorage(SELECTED_WORKSPACE_KEY, nextPath)
    }
    if (selection.projectId !== undefined) {
      const nextId = (selection.projectId ?? '').trim()
      setSelectedProjectIdSignal(nextId)
      writeStorage(SELECTED_PROJECT_ID_KEY, nextId)
    }
    if (selection.targetFolder !== undefined) {
      setSelectedTargetFolder(selection.targetFolder ?? '')
    }
  }

  function loadWorkspaces(): Promise<WorkspaceEntry[]> {
    if (typeof apiClient.listWorkspaces !== 'function') {
      return Promise.resolve(workspaces())
    }
    if (inFlightLoadWorkspaces) return inFlightLoadWorkspaces
    const seq = ++loadWorkspacesSeq
    setWorkspacesLoading(true)
    const run = (async () => {
      try {
        const [listOk, discovered] = await Promise.all([
          apiClient.listWorkspaces().then(
            (v) => ({ ok: true as const, data: v }),
            () => ({ ok: false as const, data: [] as WorkspaceEntry[] }),
          ),
          typeof apiClient.listProjects === 'function'
            ? apiClient.listProjects().catch(() => [])
            : Promise.resolve([]),
        ])
        if (seq !== loadWorkspacesSeq) return workspaces()
        if (!listOk.ok && discovered.length === 0) {
          return workspaces()
        }
        const merged: WorkspaceEntry[] = [...listOk.data]
        for (const proj of discovered) {
          if (proj.isMiraCore) continue
          if (
            !merged.some(
              (w) =>
                w.path === proj.canonicalPath ||
                w.path === proj.repositoryRoot ||
                (proj.projectId && w.projectId === proj.projectId),
            )
          ) {
            merged.push({
              id: proj.projectId ?? proj.canonicalPath,
              projectId: proj.projectId,
              path: proj.canonicalPath,
              name: proj.name,
              addedAt: 0,
              branch: proj.branch,
              isGitRepo: proj.isGitRepo,
              isMiraCore: proj.isMiraCore,
              manifestKind: proj.manifestKind,
              source: proj.source === 'discovered' ? 'env' : proj.source,
            })
          }
        }
        setWorkspaces(merged)
        setWorkspacesLoaded(true)

        const currentPath = selectedWorkspacePath()
        const currentPid = selectedProjectId()
        const matched =
          (currentPath ? merged.find((w) => w.path === currentPath) : undefined) ??
          (currentPid
            ? merged.find((w) => w.projectId === currentPid || w.id === currentPid)
            : undefined)
        if (matched) {
          setActiveProjectSelection({
            projectId: matched.projectId ?? matched.id,
            path: matched.path,
          })
        }
        return merged
      } catch {
        return workspaces()
      } finally {
        if (seq === loadWorkspacesSeq) {
          setWorkspacesLoading(false)
        }
      }
    })().finally(() => {
      if (inFlightLoadWorkspaces === run) inFlightLoadWorkspaces = null
    })
    inFlightLoadWorkspaces = run
    return run
  }

  async function registerWorkspace(rawPath: string) {
    let cleaned = rawPath.trim()
    if (
      (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'"))
    ) {
      cleaned = cleaned.slice(1, -1).trim()
    }
    if (!cleaned) {
      throw new Error('Enter a project directory path.')
    }
    let res: Awaited<ReturnType<typeof apiClient.addWorkspace>>
    try {
      res = await apiClient.addWorkspace(cleaned)
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        const msg = err.message.trim()
        const hasSpecificReason = /guardrails|viewer|allowed|blocked|role/i.test(msg)
        if (!hasSpecificReason) {
          throw new ApiError(
            403,
            `Access denied for "${cleaned}" (403 Forbidden). Choose a project directory outside blocked system roots (such as /, /etc, /root, /usr, or ~/.ssh).`,
            err.body,
            err.code,
          )
        }
      }
      throw err
    }
    const currentDiscovered = workspaces().filter(
      (existing) => !res.workspaces.some((w) => w.path === existing.path),
    )
    setWorkspaces([...res.workspaces, ...currentDiscovered])
    setWorkspacesLoaded(true)
    setActiveProjectSelection({
      projectId: res.workspace.projectId ?? res.workspace.id,
      path: res.workspace.path,
    })
    return res
  }

  type ActiveStream = {
    controller: AbortController
    text: string
    events: AppState['liveStreamEvents']
    assistantId: string
    streamId?: string
    lastEventId?: string
    replayingFromStart?: boolean
    snapshotTextLen?: number
    abortedByUser?: boolean
    abortPromise?: Promise<unknown>
  }
  const streams = new Map<string, ActiveStream>()

  // ── WebSocket: GlobalBus subscription ────────────────────────────
  let reconnectAttempts = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectStabilityTimer: ReturnType<typeof setTimeout> | null = null

  let socketIntentionallyClosed = false

  function clearReconnectStabilityTimer() {
    if (reconnectStabilityTimer) {
      clearTimeout(reconnectStabilityTimer)
      reconnectStabilityTimer = null
    }
  }

  // Exponential backoff reconnect (1s → 2s → 4s … capped at 30s) instead of a
  // fixed interval — only resets once the socket proves healthy (receives a
  // server frame or stays open >= 5s) so failed/unauthorized closes cannot spin at 1s.
  function scheduleReconnect() {
    if (socketIntentionallyClosed) return
    if (reconnectTimer) return
    if (
      socket.ws &&
      (socket.ws.readyState === WebSocket.OPEN || socket.ws.readyState === WebSocket.CONNECTING)
    ) {
      return
    }
    const delay = Math.min(1000 * 2 ** reconnectAttempts, 30_000)
    reconnectAttempts += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!socketIntentionallyClosed) socket.connect()
    }, delay)
  }

  function reconcileCurrentSession(reason?: {
    expected?: number
    received?: number
    reset?: boolean
  }): Promise<void> {
    if (inFlightReconcile) return inFlightReconcile
    const id = state.currentId
    if (reason?.reset) {
      console.warn('[realtime] server sequence reset detected — reconciling session state')
    } else if (reason) {
      console.warn(
        `[realtime] WebSocket sequence gap (expected ${reason.expected}, got ${reason.received}) — reconciling state`,
      )
    }
    const run = (async () => {
      try {
        await loadSessions?.({ silent: true })
      } catch {}
      if (id) {
        await Promise.all([loadMessages(id), loadTodos(id), loadPendingPermissions(id)])
      }
    })().finally(() => {
      if (inFlightReconcile === run) inFlightReconcile = null
    })
    inFlightReconcile = run
    return run
  }

  let wsAuthRefreshAttempted = false
  let wsHasOpenedOnce = false

  const rawSocket = socketFactory({
    open: () => {
      const isReconnect = wsHasOpenedOnce
      wsHasOpenedOnce = true
      setState('connected', true)
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      clearReconnectStabilityTimer()
      reconnectStabilityTimer = setTimeout(() => {
        reconnectStabilityTimer = null
        reconnectAttempts = 0
      }, 5000)
      if (isReconnect && (state.currentId || state.sessions.length > 0)) {
        void loadSessions({ silent: true })
      }
      if (state.currentId) void loadPendingPermissions(state.currentId)
    },
    close: (info) => {
      clearReconnectStabilityTimer()
      setState('connected', false)
      if (info?.code === 1008) {
        if (wsAuthRefreshAttempted) {
          socketIntentionallyClosed = true
          return
        }
        wsAuthRefreshAttempted = true
      }
      scheduleReconnect()
    },
    error: () => {
      clearReconnectStabilityTimer()
      setState('connected', false)
      scheduleReconnect()
    },
    gap: (info) => {
      if (!info.reset && info.expected > 0) {
        try {
          rawSocket.send({ type: 'sync', sinceSequence: info.expected - 1 } as never)
        } catch {}
      }
      void reconcileCurrentSession(info)
    },
    event: (e: BusEvent) => {
      // Server proved healthy by delivering a live frame — reset backoff & auth retry flag
      if (e.type !== 'server.heartbeat') wsAuthRefreshAttempted = false
      clearReconnectStabilityTimer()
      reconnectAttempts = 0
      handleBusEvent(e)
    },
  })

  const socket = {
    get ws() {
      return rawSocket.ws
    },
    connect() {
      socketIntentionallyClosed = false
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      return rawSocket.connect()
    },
    disconnect() {
      socketIntentionallyClosed = true
      clearReconnectStabilityTimer()
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      rawSocket.disconnect()
    },
    reconnect() {
      socketIntentionallyClosed = false
      clearReconnectStabilityTimer()
      reconnectAttempts = 0
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (typeof rawSocket.reconnect === 'function') {
        return rawSocket.reconnect()
      }
      rawSocket.disconnect()
      return rawSocket.connect()
    },
    send(msg: Parameters<typeof rawSocket.send>[0]) {
      rawSocket.send(msg)
    },
  }

  function upsertPendingPermission(perm: PendingPermission) {
    if (!perm?.toolCallID || !perm?.nonce) return
    setState('pendingPermissions', (prev) => {
      const filtered = prev.filter((p) => p.toolCallID !== perm.toolCallID)
      return [...filtered, perm]
    })
  }

  function removePendingPermission(toolCallID: string) {
    if (!toolCallID) return
    setState('pendingPermissions', (prev) => prev.filter((p) => p.toolCallID !== toolCallID))
  }

  async function loadPendingPermissions(sessionID?: string, expectedSeq?: number) {
    try {
      const res = await apiClient.listPendingPermissions?.(sessionID)
      if (expectedSeq !== undefined && expectedSeq !== selectSeq) return
      const list = Array.isArray(res?.pending) ? res.pending : []
      if (!sessionID || sessionID === state.currentId) {
        setState('pendingPermissions', list)
      }
    } catch {
      // Older servers or transient errors — non-fatal
    }
  }

  function handleBusEvent(e: BusEvent) {
    // Reconciliation guard — flag stale events that may have been
    // out-of-sync across REST/WebSocket/polling sources.
    if (isStale(e.timestamp)) {
      console.warn(`[realtime] stale event '${e.type}' detected at timestamp ${e.timestamp}`)
    }
    switch (e.type) {
      case 'server.sync': {
        const p = e.payload as { reset?: boolean } | null
        if (p?.reset) void reconcileCurrentSession({ reset: true })
        break
      }
      case 'question.ask': {
        if (e.sessionID && state.currentId && e.sessionID !== state.currentId) break
        const q = e.payload as AppState['pendingQuestion']
        if (q?.questionID) setState('pendingQuestion', q)
        break
      }
      case 'permission.ask': {
        const p = e.payload as Partial<PendingPermission> | null
        const sid = p?.sessionID ?? e.sessionID ?? state.currentId ?? ''
        if (p?.toolCallID && p?.nonce && (!state.currentId || !sid || sid === state.currentId)) {
          upsertPendingPermission({
            sessionID: sid,
            toolCallID: p.toolCallID,
            tool: p.tool ?? 'tool',
            args: p.args,
            nonce: p.nonce,
            reason: p.reason,
            risk: p.risk,
            blastRadius: p.blastRadius,
            canUndo: p.canUndo,
            timeoutMs: p.timeoutMs,
            expiresAt: p.expiresAt,
          })
        }
        break
      }
      case 'permission.reply': {
        const p = e.payload as { toolCallID?: string } | null
        if (p?.toolCallID) removePendingPermission(p.toolCallID)
        break
      }
      case 'permission.timeout': {
        const p = e.payload as { toolCallID?: string; tool?: string } | null
        if (p?.toolCallID) removePendingPermission(p.toolCallID)
        break
      }
      case 'session.created': {
        const s = e.payload as Session
        if (s?.id) setState('sessions', (prev) => [s, ...prev.filter((x) => x.id !== s.id)])
        break
      }
      case 'session.updated': {
        const s = e.payload as Session
        if (s?.id) {
          setState('sessions', (prev) =>
            prev.some((x) => x.id === s.id)
              ? prev.map((x) => (x.id === s.id ? { ...x, ...s } : x))
              : [s, ...prev],
          )
        }
        break
      }
      case 'session.deleted': {
        const { id } = e.payload as { id: string }
        sessionMessagesCache.delete(id)
        const remaining = state.sessions.filter((s) => s.id !== id)
        setState('sessions', remaining)
        if (state.currentId === id) {
          persistCurrentId(null)
          const next = remaining[0]?.id ?? null
          if (next) {
            void selectSession(next)
          } else {
            setState({
              currentId: null,
              messages: [],
              todos: [],
              queued: [],
              pendingQuestion: null,
              pendingPermissions: [],
              streamText: '',
              streaming: false,
              errorCode: null,
              hasEarlierMessages: false,
              loadingEarlierMessages: false,
              loadingMessages: false,
              totalMessageCount: 0,
              liveStreamEvents: [],
            })
          }
        }
        break
      }
      case 'todo.updated': {
        if (e.sessionID === state.currentId) setState('todos', e.payload as Todo[])
        break
      }
      case 'job.created': {
        if (e.sessionID !== state.currentId) break
        const p = e.payload as { jobID?: string; agent?: string; title?: string } | null
        if (p?.jobID) {
          setState('liveJobs', p.jobID, {
            id: p.jobID,
            agent: p.agent ?? null,
            prompt: p.title ?? '',
            status: 'running',
          })
        }
        break
      }
      case 'job.updated': {
        if (e.sessionID !== state.currentId) break
        const p = e.payload as {
          jobID?: string
          status?: string
          childSessionID?: string
          preview?: string
        } | null
        if (p?.jobID) {
          const existing = state.liveJobs[p.jobID] ?? {}
          const patch: Partial<Job> = { ...existing, id: p.jobID }
          if (p.status) patch.status = p.status as Job['status']
          if (p.childSessionID) patch.childSessionID = p.childSessionID
          if (p.preview) patch.result = p.preview
          setState('liveJobs', p.jobID, patch)
        }
        break
      }
      case 'job.cancelled': {
        if (e.sessionID !== state.currentId) break
        const p = e.payload as { jobID?: string } | null
        if (p?.jobID) {
          const existing = state.liveJobs[p.jobID] ?? {}
          setState('liveJobs', p.jobID, { ...existing, status: 'cancelled' as const })
        }
        break
      }
      case 'message.created':
      case 'message.updated': {
        // The active local stream already renders deltas live and reloads once on
        // completion, so skip per-event reloads for it. Otherwise coalesce bursts of
        // events into one trailing reload instead of refetching on every event.
        if (e.sessionID === state.currentId && !streams.get(e.sessionID)) {
          scheduleMessagesReload(e.sessionID)
        }
        break
      }
      case 'server.error': {
        const p = e.payload as {
          source?: string
          tool?: string
          error?: string
          pattern?: string[]
          messageID?: string
        } | null
        if (p?.source === 'doom-loop') {
          setState('doomLoop', {
            tool: p.tool ?? 'unknown',
            reason: p.error ?? 'repeating tool call',
            pattern: p.pattern,
            sessionID: e.sessionID,
            messageID: typeof p.messageID === 'string' ? p.messageID : undefined,
          })
        }
        break
      }
      case 'doom_loop': {
        const p = e.payload as {
          tool?: string
          reason?: string
          pattern?: string[]
          messageID?: string
        } | null
        setState('doomLoop', {
          tool: p?.tool ?? 'unknown',
          reason: p?.reason ?? 'repeating tool call',
          pattern: p?.pattern,
          sessionID: e.sessionID,
          messageID: typeof p?.messageID === 'string' ? p.messageID : undefined,
        })
        break
      }
      case 'cost.warning': {
        const p = e.payload as {
          currentUSD?: number
          capUSD?: number
          pct?: number
        } | null
        if (p && typeof p.currentUSD === 'number' && typeof p.capUSD === 'number') {
          const pct = p.pct ?? Math.round((p.currentUSD / p.capUSD) * 100)
          setState('budgetWarning', `Cost $${p.currentUSD.toFixed(4)} / $${p.capUSD} (${pct}%)`)
        }
        break
      }
    }
    // Fan out to page-level subscribers (Mission Control live cockpit) —
    // never let a listener's throw break the store's own handling.
    for (const fn of busListeners) {
      try {
        fn(e)
      } catch (err) {
        console.warn('[mira] bus listener error', err)
      }
    }
  }

  // ── REST actions ─────────────────────────────────────────────────
  function loadSessions(opts?: { silent?: boolean }): Promise<void> {
    if (inFlightLoadSessions) return inFlightLoadSessions
    const showLoading = !opts?.silent && state.sessions.length === 0
    const run = (async () => {
      if (showLoading) setState('loading', true)
      setState('error', null)
      try {
        const sessions: Session[] = await apiClient.listSessions()
        setState('sessions', reconcile(sessions, { key: 'id' }))
        // Restore previously selected session if still present; stay in lazy draft
        // mode when no sessions exist yet or when user explicitly opened a new draft.
        const currentValid = !!state.currentId && sessions.some((s) => s.id === state.currentId)
        if (!currentValid && sessions.length > 0 && !draftExplicit) {
          const saved = savedCurrentId()
          const target = saved && sessions.some((s) => s.id === saved) ? saved : sessions[0].id
          await selectSession(target)
        } else if (!currentValid && sessions.length === 0) {
          const staleId = state.currentId
          persistCurrentId(null)
          if (staleId) {
            sessionMessagesCache.delete(staleId)
            clearStoredStreamCursor(staleId)
          }
          if (!staleId || !streams.has(staleId)) {
            setState({
              currentId: null,
              messages: [],
              todos: [],
              queued: [],
              pendingQuestion: null,
              pendingPermissions: [],
              streaming: false,
              streamText: '',
              hasEarlierMessages: false,
              loadingEarlierMessages: false,
              loadingMessages: false,
              totalMessageCount: 0,
              liveJobs: {},
              liveStreamEvents: [],
            })
          } else {
            setState('currentId', null)
          }
        }
      } catch (e) {
        setState('error', (e as Error).message)
      } finally {
        if (showLoading || state.loading) setState('loading', false)
      }
    })().finally(() => {
      if (inFlightLoadSessions === run) inFlightLoadSessions = null
    })
    inFlightLoadSessions = run
    return run
  }

  async function createSession(
    title?: string,
    opts: {
      agent?: string
      model?: string
      cwd?: string
      projectId?: string
      projectName?: string
      targetFolder?: string
      workspaceId?: string
      parentID?: string
    } = {},
  ) {
    if (creating) return null
    creating = true
    try {
      setState('error', null)
      const body: Record<string, any> = {}
      if (title) body.title = title
      const effectiveAgent = opts.agent ?? (!opts.parentID ? draftAgent() : '')
      if (effectiveAgent) body.agent = effectiveAgent
      if (opts.model) body.model = opts.model
      if (opts.parentID) body.parentID = opts.parentID

      const hasExplicitTarget = Boolean(
        opts.cwd || opts.projectId || opts.projectName || opts.workspaceId,
      )
      const effectiveProjectId =
        opts.projectId ?? (!opts.parentID && !hasExplicitTarget ? selectedProjectId() : '')
      const effectiveCwd =
        opts.cwd ?? (!opts.parentID && !hasExplicitTarget ? selectedWorkspacePath() : '')
      const effectiveTargetFolder =
        opts.targetFolder ?? (!opts.parentID && !hasExplicitTarget ? selectedTargetFolder() : '')

      if (effectiveCwd) body.cwd = effectiveCwd
      if (effectiveProjectId) body.projectId = effectiveProjectId
      if (opts.projectName) body.projectName = opts.projectName
      if (opts.workspaceId) body.workspaceId = opts.workspaceId
      if (effectiveTargetFolder) body.targetFolder = effectiveTargetFolder
      if (body.projectId || body.cwd || body.projectName) {
        body.allocateWorkspace = true
      }

      let s: Session
      try {
        s = await apiClient.createSession(body)
      } catch (err) {
        if (!hasExplicitTarget && (effectiveProjectId || effectiveCwd)) {
          setActiveProjectSelection({ projectId: '', path: '', targetFolder: '' })
          const fallbackBody: Record<string, any> = {}
          if (title) fallbackBody.title = title
          if (effectiveAgent) fallbackBody.agent = effectiveAgent
          if (opts.model) fallbackBody.model = opts.model
          if (opts.parentID) fallbackBody.parentID = opts.parentID
          s = await apiClient.createSession(fallbackBody)
        } else {
          throw err
        }
      }
      draftExplicit = false
      setState('sessions', (prev) => [s, ...prev.filter((x) => x.id !== s.id)])
      await selectSession(s.id)
      return s
    } catch (e) {
      setState('error', (e as Error).message)
      throw e
    } finally {
      creating = false
    }
  }

  async function forkSession(
    messageID?: string,
    title?: string,
    opts?: { branchKind?: string; hypothesisLabel?: string },
  ) {
    const id = state.currentId
    if (!id) return null
    try {
      const res = await apiClient.forkSession(id, {
        messageID,
        title,
        branchKind: opts?.branchKind,
        hypothesisLabel: opts?.hypothesisLabel,
      })
      const forked = res.session
      if (forked?.id) {
        setState('sessions', (prev) => [forked, ...prev.filter((x) => x.id !== forked.id)])
        await selectSession(forked.id)
        return forked
      }
      await loadSessions()
      if (res.id) await selectSession(res.id)
      return null
    } catch (e) {
      setState('error', (e as Error).message)
      throw e
    }
  }

  async function selectSession(id: string) {
    if (!id) return
    draftExplicit = false
    if (state.currentId && state.currentId !== id && state.messages.length > 0 && !state.loadingMessages) {
      cacheSessionMessages(state.currentId, state.messages)
    }
    const seq = ++selectSeq
    persistCurrentId(id)
    const active = streams.get(id)
    const cachedMsgs = sessionMessagesCache.get(id)
    const hasCached = Boolean(cachedMsgs && cachedMsgs.length > 0)
    setState({
      currentId: id,
      messages: hasCached ? cachedMsgs! : [],
      todos: [],
      queued: [],
      pendingQuestion: null,
      streaming: Boolean(active),
      stoppedByUser: false,
      streamText: active?.text ?? '',
      error: null,
      errorCode: null,
      hasEarlierMessages: false,
      loadingEarlierMessages: false,
      loadingMessages: !hasCached,
      totalMessageCount: hasCached ? cachedMsgs!.length : 0,
      doomLoop: null,
      budgetWarning: null,
      liveJobs: {},
      liveStreamEvents: active?.events ?? [],
      pendingPermissions: [],
      activePlaybook: null,
      pendingPreflight: null,
      lastPlaybookProof: null,
    })
    const [, , , , statusRes] = await Promise.all([
      loadMessages(id, seq),
      loadTodos(id, seq),
      loadPendingPermissions(id, seq),
      apiClient
        .getSession?.(id)
        .then((fresh) => {
          if (!fresh?.id || state.currentId !== id || seq !== selectSeq) return
          setState('sessions', (prev) =>
            prev.some((s) => s.id === id)
              ? prev.map((s) => (s.id === id ? { ...s, ...fresh } : s))
              : [fresh, ...prev],
          )
        })
        .catch((err) => {
          const status = err instanceof ApiError ? err.status : (err as { status?: number })?.status
          if (
            status === 404 &&
            state.currentId === id &&
            seq === selectSeq &&
            !streams.has(id)
          ) {
            sessionMessagesCache.delete(id)
            clearStoredStreamCursor(id)
            persistCurrentId(null)
            setState('sessions', (prev) => prev.filter((s) => s.id !== id))
            setState({
              currentId: null,
              messages: [],
              todos: [],
              queued: [],
              pendingQuestion: null,
              pendingPermissions: [],
              loadingMessages: false,
              hasEarlierMessages: false,
              totalMessageCount: 0,
            })
          }
        }),
      apiClient.getStreamStatus?.(id).catch(() => null) ?? Promise.resolve(null),
    ])

    if (state.currentId !== id || seq !== selectSeq) return
    if (statusRes?.pendingQuestions && statusRes.pendingQuestions.length > 0) {
      const pq = statusRes.pendingQuestions[0]!
      setState('pendingQuestion', {
        questionID: pq.questionID,
        questions: pq.questions,
      })
    }
    if (
      statusRes?.activeStream?.status === 'running' &&
      !streams.has(id) &&
      typeof apiClient.attachStream === 'function'
    ) {
      void attachExistingStream(id, statusRes.activeStream)
    }
  }

  async function deleteSession(id: string) {
    clearStoredStreamCursor(id)
    sessionMessagesCache.delete(id)
    await apiClient.deleteSession(id)
    const remaining = state.sessions.filter((s) => s.id !== id)
    setState('sessions', remaining)
    if (state.currentId === id) {
      persistCurrentId(null)
      const next = remaining[0]?.id ?? null
      if (next) {
        await selectSession(next)
      } else {
        setState({
          currentId: null,
          messages: [],
          todos: [],
          queued: [],
          pendingQuestion: null,
          pendingPermissions: [],
          streamText: '',
          streaming: false,
          errorCode: null,
          hasEarlierMessages: false,
          loadingEarlierMessages: false,
          loadingMessages: false,
          totalMessageCount: 0,
          liveStreamEvents: [],
        })
      }
    }
  }

  const reloadTimers = new Map<string, ReturnType<typeof setTimeout>>()
  function scheduleMessagesReload(id: string) {
    if (reloadTimers.has(id)) return
    reloadTimers.set(
      id,
      setTimeout(() => {
        reloadTimers.delete(id)
        if (state.currentId === id) void loadMessages(id)
      }, 750),
    )
  }

  function loadMessages(id: string, expectedSeq?: number): Promise<void> {
    const existing = expectedSeq === undefined ? inFlightLoadMessages.get(id) : undefined
    if (existing) {
      dirtyLoadMessages.add(id)
      return existing
    }
    const run = (async () => {
      try {
        let msgs: Message[]
        let pageMeta: { hasMore: boolean; totalCount: number } | undefined
        if (typeof apiClient.getMessages === 'function') {
          msgs = await apiClient.getMessages(id, { limit: 100 })
          pageMeta = Array.isArray(msgs) ? getMessagePageMeta(msgs) : undefined
        } else if (typeof apiClient.getMessagesPage === 'function') {
          const page = await apiClient.getMessagesPage(id, { limit: 100 })
          msgs = page.messages
          pageMeta = { hasMore: page.hasMore, totalCount: page.totalCount }
        } else {
          msgs = []
        }
        if (state.currentId !== id || (expectedSeq !== undefined && expectedSeq !== selectSeq))
          return
        if (pageMeta) {
          setState('hasEarlierMessages', pageMeta.hasMore)
          setState('totalMessageCount', pageMeta.totalCount)
        }
        const active = streams.get(id)
        if (Array.isArray(msgs) && (msgs.length > 0 || state.messages.length === 0 || !active)) {
          let next = assignClientKeys(state.messages, normalizeMessages(msgs))
          if (active) {
            const lastIdx = next.length - 1
            const last = next[lastIdx]
            if (last && last.role === 'assistant') {
              active.assistantId = last.id
              const existingText =
                last.content ||
                (last.parts ?? [])
                  .filter((p) => p.type === 'text')
                  .map((p) => p.text || '')
                  .join('')
              if (active.text.length > existingText.length && !active.replayingFromStart) {
                next = next.map((m, idx) => (idx === lastIdx ? { ...m, content: active.text } : m))
              } else if (existingText.length > active.text.length && !active.replayingFromStart) {
                active.text = existingText
                setState('streamText', existingText)
              }
            } else if (next.length > 0) {
              next = [
                ...next,
                {
                  ...keyed(active.assistantId),
                  sessionId: id,
                  role: 'assistant',
                  content: active.text,
                  createdAt: new Date().toISOString(),
                },
              ]
            }
          }
          if (next.length > 0 || state.messages.length > 0) {
            setState('messages', reconcile(next, { key: 'clientKey' }))
          }
          if (!active) {
            cacheSessionMessages(id, next)
          }
        }
        // Reconcile queue with server truth (queued items drain as chained turns)
        try {
          const q = await apiClient.getQueue(id)
          if (state.currentId !== id || (expectedSeq !== undefined && expectedSeq !== selectSeq))
            return
          if (q.length !== state.queued.length || q.some((item, i) => item !== state.queued[i])) {
            setState('queued', q)
          }
        } catch {}
      } catch (e) {
        if (state.currentId !== id || (expectedSeq !== undefined && expectedSeq !== selectSeq))
          return
        // 404 = new session, ignore
        if (!String((e as Error).message).includes('404')) {
          setState('error', (e as Error).message)
        }
      }
    })().finally(() => {
      if (state.currentId === id && (expectedSeq === undefined || expectedSeq === selectSeq) && state.loadingMessages) {
        setState('loadingMessages', false)
      }
      if (inFlightLoadMessages.get(id) === run) {
        inFlightLoadMessages.delete(id)
      }
      if (dirtyLoadMessages.delete(id) && state.currentId === id && expectedSeq === undefined) {
        void loadMessages(id)
      }
    })
    if (expectedSeq === undefined) {
      inFlightLoadMessages.set(id, run)
    }
    return run
  }

  async function loadEarlierMessages(id?: string): Promise<void> {
    const sid = id ?? state.currentId
    if (!sid || state.loadingEarlierMessages || !state.hasEarlierMessages) return
    const oldest = state.messages[0]
    if (!oldest?.id || typeof apiClient.getMessagesPage !== 'function') return
    setState('loadingEarlierMessages', true)
    try {
      const page = await apiClient.getMessagesPage(sid, { limit: 100, before: oldest.id })
      if (state.currentId !== sid) return
      const normalized = assignClientKeys(state.messages, normalizeMessages(page.messages))
      const existingIds = new Set(state.messages.map((m) => m.id))
      const older = normalized.filter((m) => !existingIds.has(m.id))
      if (older.length > 0) {
        setState('messages', (prev) => [...older, ...prev])
      }
      setState('hasEarlierMessages', page.hasMore)
      setState('totalMessageCount', page.totalCount)
    } catch {
      // non-fatal
    } finally {
      setState('loadingEarlierMessages', false)
    }
  }

  /** Refresh live spend from the gateway (called on mount, after turns, + interval) */
  function loadCost(): Promise<void> {
    if (inFlightLoadCost) return inFlightLoadCost
    const run = (async () => {
      try {
        const dev = await apiClient.devHealth()
        if (dev.gateway) setState('cost', dev.gateway)
      } catch {}
      // Also refresh per-session cost for current session + costCap from config
      try {
        const cfg = await apiClient.getConfig()
        if (cfg.costCap) setState('costCap', cfg.costCap)
      } catch {}
      // Refresh current session's costUsd/tokens without full list reload
      if (state.currentId) {
        try {
          const sess = await apiClient.getSession?.(state.currentId)
          if (sess) {
            setState('sessions', (prev) => {
              let changed = false
              const next = prev.map((s) => {
                if (s.id !== sess.id) return s
                const nextTitle = sess.title ? sess.title : s.title
                const nextUpdatedAt = sess.updatedAt !== undefined ? sess.updatedAt : s.updatedAt
                if (
                  nextTitle === s.title &&
                  nextUpdatedAt === s.updatedAt &&
                  sess.costUsd === s.costUsd &&
                  sess.tokensIn === s.tokensIn &&
                  sess.tokensOut === s.tokensOut
                ) {
                  return s
                }
                changed = true
                return {
                  ...s,
                  title: nextTitle,
                  updatedAt: nextUpdatedAt,
                  costUsd: sess.costUsd,
                  tokensIn: sess.tokensIn,
                  tokensOut: sess.tokensOut,
                }
              })
              return changed ? next : prev
            })
          }
        } catch {}
      }
    })().finally(() => {
      if (inFlightLoadCost === run) inFlightLoadCost = null
    })
    inFlightLoadCost = run
    return run
  }
  // Pause the interval when the page is hidden to avoid wasted polls + HMR leaks.
  // Use sentinels that survive HMR via window-level tracking, and skip polling
  // while auth was explicitly invalidated (avoids 401 loops on AuthGate).
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    type MiraWindow = Window & {
      __miraCostIv?: ReturnType<typeof setInterval>
      __miraCostTick?: () => void
    }
    const w = window as MiraWindow
    if (w.__miraCostIv) clearInterval(w.__miraCostIv)
    if (w.__miraCostTick) document.removeEventListener('visibilitychange', w.__miraCostTick)
    const tick = () => {
      if (document.visibilityState !== 'visible') return
      try {
        if (
          sessionStorage.getItem('mira_token_cleared') === '1' ||
          localStorage.getItem('mira_token_cleared') === '1'
        ) {
          return
        }
      } catch {}
      void loadCost()
    }
    w.__miraCostTick = tick
    w.__miraCostIv = setInterval(tick, 15_000)
    document.addEventListener('visibilitychange', tick)
  }

  async function loadTodos(id: string, expectedSeq?: number) {
    try {
      const todos = await apiClient.getTodos(id)
      if (state.currentId !== id || (expectedSeq !== undefined && expectedSeq !== selectSeq)) return
      setState('todos', todos)
    } catch {
      // todos optional
    }
  }

  // Keep messages in sync when currentId changes via effect
  createEffect(() => {
    const id = state.currentId
    if (id) {
      // already loaded in selectSession; no-op to avoid double fetch
    }
  })

  function createStreamHandlers(sessionId: string, stream: ActiveStream) {
    let titleSyncChecked = false
    const syncTitleIfDefault = () => {
      if (titleSyncChecked) return
      titleSyncChecked = true
      const cur = state.sessions.find((s) => s.id === sessionId)
      const curTitle = (cur?.title ?? '').trim()
      if (
        curTitle &&
        !/^(new session|new chat|new mission|imported session|untitled( session)?)$/i.test(
          curTitle,
        ) &&
        !/^[A-Za-z0-9_-]{1,40} session$/i.test(curTitle)
      ) {
        return
      }
      void apiClient
        .getSession?.(sessionId)
        ?.then((sess) => {
          if (!sess?.id) return
          setState('sessions', (prev) =>
            prev.map((s) => (s.id === sess.id ? { ...s, ...sess } : s)),
          )
        })
        .catch(() => {})
    }

    return {
      onStreamId: (streamId: string) => {
        if (streams.get(sessionId) !== stream) return
        stream.streamId = streamId
        saveStoredStreamCursor(sessionId, {
          streamId,
          lastEventId: stream.lastEventId,
          messageId: stream.assistantId,
          updatedAt: Date.now(),
        })
      },
      onEventId: (eventId: string, streamId?: string) => {
        if (streams.get(sessionId) !== stream) return
        stream.lastEventId = eventId
        const sid = streamId ?? stream.streamId
        if (sid) {
          stream.streamId = sid
          saveStoredStreamCursor(sessionId, {
            streamId: sid,
            lastEventId: eventId,
            messageId: stream.assistantId,
            updatedAt: Date.now(),
          })
        }
      },
      onChunk: (chunk: string) => {
        if (streams.get(sessionId) !== stream) return
        syncTitleIfDefault()
        stream.text += chunk
        if (state.currentId !== sessionId) return
        if (stream.replayingFromStart) {
          if (stream.text.length < (stream.snapshotTextLen ?? 0)) {
            return
          }
          stream.replayingFromStart = false
        }
        setState('streamText', stream.text)
        const msgs = state.messages
        const idx = msgs.findIndex((m) => m.id === stream.assistantId)
        const targetIdx = idx >= 0 ? idx : msgs.length - 1
        const target = msgs[targetIdx]
        if (target && target.id === stream.assistantId) {
          setState('messages', targetIdx, 'content', stream.text)
        }
      },
      onEvent: (event: { type: string; payload: unknown }) => {
        if (streams.get(sessionId) !== stream) return
        syncTitleIfDefault()
        const payload = (
          event.payload && typeof event.payload === 'object' ? event.payload : {}
        ) as Record<string, unknown>
        const canonicalMsgId =
          typeof payload.message_id === 'string' && payload.message_id.trim()
            ? payload.message_id.trim()
            : ''
        if (
          canonicalMsgId &&
          stream.assistantId.startsWith('asst-') &&
          canonicalMsgId !== stream.assistantId
        ) {
          const prevAsstId = stream.assistantId
          stream.assistantId = canonicalMsgId
          if (stream.streamId) {
            saveStoredStreamCursor(sessionId, {
              streamId: stream.streamId,
              lastEventId: stream.lastEventId,
              messageId: canonicalMsgId,
              updatedAt: Date.now(),
            })
          }
          if (state.currentId === sessionId) {
            const idx = state.messages.findIndex((m) => m.id === prevAsstId)
            if (idx >= 0) {
              // Update message id in-place while preserving clientKey so Solid <For> does not remount
              setState('messages', idx, 'id', canonicalMsgId)
            }
          }
        }
        const streamEvent = {
          type: event.type,
          payload,
          timestamp: Date.now(),
        }
        stream.events = upsertLiveStreamEvent(stream.events, streamEvent)
        if (event.type === 'stream_resync_required') {
          stream.replayingFromStart = false
          if (state.currentId === sessionId) {
            void loadMessages(sessionId)
            void loadPendingPermissions(sessionId)
            void apiClient
              .getStreamStatus?.(sessionId)
              ?.then((st) => {
                if (state.currentId === sessionId && st?.pendingQuestions?.[0]) {
                  setState('pendingQuestion', {
                    questionID: st.pendingQuestions[0].questionID,
                    questions: st.pendingQuestions[0].questions,
                  })
                }
              })
              .catch(() => {})
          }
        }
        if (event.type === 'stream_status') {
          const st = typeof payload.status === 'string' ? payload.status : ''
          const sid = typeof payload.stream_id === 'string' ? payload.stream_id : stream.streamId
          if (sid) stream.streamId = sid
          if (st === 'completed' || st === 'failed' || st === 'cancelled' || st === 'interrupted') {
            clearStoredStreamCursor(sessionId)
            if (st === 'interrupted' && state.currentId === sessionId) {
              setState({
                errorCode: 'STREAM_INTERRUPTED',
                error: 'Generation interrupted due to server restart',
              })
            } else if (st === 'failed' && state.currentId === sessionId && !state.error) {
              const reason =
                typeof payload.error === 'string'
                  ? payload.error
                  : typeof payload.message === 'string'
                    ? payload.message
                    : 'Stream failed on server'
              setState({ errorCode: 'STREAM_FAILED', error: reason })
            }
          }
        }
        if (state.currentId !== sessionId) return
        setState('liveStreamEvents', stream.events)
        if (event.type === 'error') {
          const raw = event.payload as unknown
          let msg: string
          let code: string | null = null
          if (typeof raw === 'string') msg = raw
          else if (raw && typeof raw === 'object') {
            const p = raw as Record<string, unknown>
            if (typeof p.code === 'string' && p.code) code = p.code
            const cand = (p.error ?? p.message) as unknown
            if (typeof cand === 'string' && cand) msg = cand
            else {
              try {
                msg = JSON.stringify(raw)
              } catch {
                msg = String(raw)
              }
            }
          } else msg = String(raw ?? 'Unknown error')
          if (!msg) msg = 'Unknown error'
          setState({ error: msg, errorCode: code })
          const banner = `⚠️ ${msg}`
          setState('messages', (msgs) =>
            msgs.map((mm) => {
              if (mm.id !== stream.assistantId) return mm
              const cur = mm.content || ''
              if (cur.includes(banner)) return mm
              return { ...mm, content: cur ? `${cur}\n\n${banner}` : banner }
            }),
          )
        } else if (event.type === 'permission_ask') {
          const p = event.payload as Partial<PendingPermission> | null
          if (p?.toolCallID && p?.nonce) {
            upsertPendingPermission({
              sessionID: p.sessionID ?? sessionId,
              toolCallID: p.toolCallID,
              tool: p.tool ?? 'tool',
              args: p.args,
              nonce: p.nonce,
              reason: p.reason,
              risk: p.risk,
              blastRadius: p.blastRadius,
              canUndo: p.canUndo,
              timeoutMs: p.timeoutMs,
              expiresAt: p.expiresAt,
            })
          }
        } else if (event.type === 'permission_timeout') {
          const p = event.payload as { toolCallID?: string; tool?: string } | null
          if (p?.toolCallID) removePendingPermission(p.toolCallID)
          toast.warn(`Permission request for "${p?.tool ?? 'tool'}" timed out`)
        } else if (event.type === 'tool_result') {
          const p = event.payload as { toolCallID?: string } | null
          if (p?.toolCallID) removePendingPermission(p.toolCallID)
        } else if (event.type === 'doom_loop') {
          const p = event.payload as Record<string, unknown> | null
          if (!state.doomLoop) {
            setState('doomLoop', {
              tool: (p?.tool as string) ?? 'unknown',
              reason: (p?.reason as string) ?? 'repeating tool call',
              pattern: p?.pattern as string[] | undefined,
              sessionID: sessionId,
              messageID: typeof p?.messageID === 'string' ? (p?.messageID as string) : undefined,
            })
          }
          const reason = (p?.reason as string) ?? 'repeating tool call'
          const tool = (p?.tool as string) ?? 'unknown'
          const banner = `⚠️ Doom-loop detected: ${reason} — tool "${tool}"`
          setState('messages', (msgs) =>
            msgs.map((mm) => {
              if (mm.id !== stream.assistantId) return mm
              const cur = mm.content || ''
              if (cur.includes(banner)) return mm
              return { ...mm, content: cur ? `${cur}\n\n${banner}` : banner }
            }),
          )
        } else if (event.type === 'doom_loop_adjusted') {
          const p = event.payload as { tool?: string; reason?: string } | null
          const tool = p?.tool ?? 'tool'
          const reason = p?.reason ?? 'repeating pattern'
          toast.info(`Loop detected (${reason}) on "${tool}" — agent adjusting strategy`)
        } else if (event.type === 'playbook_bound') {
          const p = event.payload as AppState['activePlaybook'] | null
          if (p?.playbookId) {
            setState({ activePlaybook: p, lastPlaybookProof: null })
          }
        } else if (event.type === 'playbook_preflight_pause') {
          const p = event.payload as {
            playbookId?: string
            version?: string
            gateLevel?: number
            stopExplanation?: string | null
            missingFields?: Array<{
              key: string
              prompt: string
              options?: string[]
              levelIfMissing?: number
            }>
            approvedPlan?: {
              scope?: string
              permissions?: string
              procedure?: string[]
              verificationCriteria?: string[]
            }
          } | null
          if (p?.playbookId) {
            const lastUser = [...state.messages].reverse().find((m) => m.role === 'user')
            const origPrompt =
              lastUser?.content ||
              (lastUser?.parts ?? []).find((pt) => pt.type === 'text')?.text ||
              ''
            setState('pendingPreflight', {
              playbookId: p.playbookId,
              version: p.version ?? '1.0.0',
              gateLevel: p.gateLevel ?? 1,
              originalPrompt: origPrompt,
              stopExplanation: p.stopExplanation ?? null,
              missingFields: Array.isArray(p.missingFields) ? p.missingFields : [],
              approvedPlan: p.approvedPlan,
            })
          }
        } else if (event.type === 'playbook_proof') {
          const p = event.payload as AppState['lastPlaybookProof'] | null
          if (p?.playbookId) {
            setState('lastPlaybookProof', p)
          }
        }
      },
    }
  }

  async function finalizeStream(
    sessionId: string,
    stream: ActiveStream,
    opts?: { userMsgId?: string },
  ) {
    if (stream.abortPromise) {
      await stream.abortPromise.catch(() => {})
    }
    const currentStream = streams.get(sessionId)
    const supersededByNewStream = Boolean(currentStream && currentStream !== stream)
    if (!supersededByNewStream) {
      try {
        await loadMessages(sessionId)
      } catch (err) {
        console.warn('Failed to sync messages on stream end:', err)
      }
      if (stream.abortedByUser && stream.text && state.currentId === sessionId) {
        const msgs = state.messages
        const idx = msgs.length - 1
        const last = msgs[idx]
        if (last && last.role === 'assistant') {
          const existingText =
            last.content ||
            (last.parts ?? [])
              .filter((p) => p.type === 'text')
              .map((p) => p.text || '')
              .join('')
          if (stream.text.length > existingText.length) {
            setState('messages', idx, 'content', stream.text)
          }
        } else {
          setState('messages', (prev) => [
            ...prev,
            {
              ...keyed(stream.assistantId),
              sessionId,
              role: 'assistant',
              content: stream.text,
              createdAt: new Date().toISOString(),
            },
          ])
        }
      }
    }
    void loadCost()
    if (sessionId !== state.currentId) {
      void apiClient
        .getSession?.(sessionId)
        ?.then((sess) => {
          if (!sess?.id) return
          setState('sessions', (prev) =>
            prev.map((s) => (s.id === sess.id ? { ...s, ...sess } : s)),
          )
        })
        .catch(() => {})
    }
    if (streams.get(sessionId) === stream) {
      streams.delete(sessionId)
      if (state.currentId === sessionId) {
        batch(() => {
          if (stream.events.length > 0 && state.messages.length > 0) {
            const lastIdx = state.messages.findIndex((m) => m.id === stream.assistantId)
            const targetIdx =
              lastIdx >= 0
                ? lastIdx
                : state.messages[state.messages.length - 1]?.role === 'assistant'
                  ? state.messages.length - 1
                  : -1
            if (targetIdx >= 0) {
              const target = state.messages[targetIdx]!
              const mergedParts = reconcileLiveToolParts(target.parts ?? [], stream.events)
              if (mergedParts.length > (target.parts?.length ?? 0)) {
                setState('messages', targetIdx, 'parts', mergedParts)
              }
            }
          }
          cacheSessionMessages(sessionId, state.messages)
          setState({ streaming: false, streamText: '', liveStreamEvents: [] })
        })
      }
    }
    void opts?.userMsgId
  }

  async function attachExistingStream(sessionId: string, snapshot: StreamStatusSnapshot) {
    if (streams.has(sessionId) || typeof apiClient.attachStream !== 'function') return
    const stored = readStoredStreamCursor(sessionId)
    const hasMatchingCursor = Boolean(stored?.streamId === snapshot.streamId && stored?.lastEventId)
    const targetMsg = state.messages.find((m) => m.id === snapshot.messageId)
    const existingText = targetMsg
      ? targetMsg.content ||
        (targetMsg.parts ?? [])
          .filter((p) => p.type === 'text')
          .map((p) => p.text || '')
          .join('')
      : ''
    const controller = new AbortController()
    const stream: ActiveStream = {
      controller,
      text: hasMatchingCursor ? existingText : '',
      events: [],
      assistantId: snapshot.messageId,
      streamId: snapshot.streamId,
      lastEventId: hasMatchingCursor ? stored?.lastEventId : undefined,
      replayingFromStart:
        !hasMatchingCursor &&
        (snapshot.earliestRetainedSequence ?? snapshot.earliestRetainedSeq ?? 1) <= 1,
      snapshotTextLen: existingText.length,
    }
    streams.set(sessionId, stream)
    if (!targetMsg && state.currentId === sessionId) {
      setState('messages', (m) => [
        ...m,
        {
          ...keyed(snapshot.messageId),
          sessionId,
          role: 'assistant',
          content: existingText,
          createdAt: new Date().toISOString(),
        },
      ])
    }
    if (state.currentId === sessionId) {
      setState({
        streaming: true,
        streamText: existingText,
        error: null,
        errorCode: null,
        liveStreamEvents: [],
      })
    }
    const cursor = hasMatchingCursor ? stored!.lastEventId! : `${snapshot.streamId}:0`
    try {
      await apiClient.attachStream(sessionId, {
        streamId: snapshot.streamId,
        lastEventId: cursor,
        signal: controller.signal,
        ...createStreamHandlers(sessionId, stream),
      })
    } catch (e) {
      const isAbort =
        stream.abortedByUser || controller.signal.aborted || (e as Error)?.name === 'AbortError'
      if (streams.get(sessionId) === stream && !isAbort && state.currentId === sessionId) {
        const err = e as { code?: string; message?: string }
        setState({
          error: err?.message || String(e),
          errorCode: err?.code ?? 'STREAM_RECOVERY_EXHAUSTED',
        })
      }
    } finally {
      await finalizeStream(sessionId, stream)
    }
  }

  async function reconnectActiveStream(id?: string) {
    const sid = id ?? state.currentId
    if (!sid) return
    setState({ error: null, errorCode: null })
    let sessionMissing = false
    const statusRes = await apiClient.getStreamStatus?.(sid).catch((err) => {
      const status = err instanceof ApiError ? err.status : (err as { status?: number })?.status
      if (status === 404) {
        sessionMissing = true
      }
      return null
    })
    if (sessionMissing) {
      sessionMessagesCache.delete(sid)
      clearStoredStreamCursor(sid)
      persistCurrentId(null)
      setState('sessions', (prev) => prev.filter((s) => s.id !== sid))
      if (state.currentId === sid) {
        setState({
          currentId: null,
          messages: [],
          todos: [],
          queued: [],
          pendingQuestion: null,
          pendingPermissions: [],
          error: 'This chat session no longer exists on the server. Start a new chat to continue.',
          errorCode: 'SESSION_NOT_FOUND',
        })
      }
      void loadSessions({ silent: true })
      return
    }
    if (statusRes?.pendingQuestions?.[0] && state.currentId === sid) {
      setState('pendingQuestion', {
        questionID: statusRes.pendingQuestions[0].questionID,
        questions: statusRes.pendingQuestions[0].questions,
      })
    }
    await loadPendingPermissions(sid)
    if (statusRes?.activeStream?.status === 'running' && !streams.has(sid)) {
      await attachExistingStream(sid, statusRes.activeStream)
    } else {
      await loadMessages(sid)
    }
  }

  /** Send a prompt — `model` is a per-message override for this send only. */
  async function sendPrompt(
    text?: string,
    model?: string,
    attachments?: AttachmentPayload[],
    agent?: string,
    opts?: {
      idempotencyKey?: string
      playbookId?: string
      preflightAnswers?: Record<string, string>
      hitlConfirmed?: boolean
      reasoningEffort?: 'none' | 'low' | 'medium' | 'high'
      _recreatedSession?: boolean
    },
  ) {
    const prompt = (text ?? input()).trim()
    const cleanAttachments = (attachments ?? []).filter((a) => Boolean(a && a.name))
    if (!prompt && cleanAttachments.length === 0) return
    if (!state.currentId) {
      try {
        const newSess = await createSession('New Chat', {
          ...(agent || draftAgent() ? { agent: agent || draftAgent() } : {}),
          ...(model ? { model } : {}),
        })
        if (!newSess) return
      } catch (e) {
        toast.error(`Failed to create chat session: ${(e as Error).message}`)
        return
      }
    }
    const sessionId = state.currentId
    if (!sessionId) return
    setInput('')

    const displaySummary =
      prompt || `[Attachment: ${cleanAttachments.map((a) => a.name).join(', ')}]`
    const optimisticParts: Part[] = []
    if (prompt) {
      optimisticParts.push({ type: 'text', text: prompt })
    }
    for (const att of cleanAttachments) {
      optimisticParts.push({
        type: 'file',
        name: att.name,
        mimeType: att.mimeType,
        size: att.size,
        kind: att.kind,
        ...(att.dataUrl ? { dataUrl: att.dataUrl } : {}),
        ...(att.textContent !== undefined ? { text: att.textContent } : {}),
      })
    }

    // Agent busy → queue the message instead of dropping it (Mira-parity UX)
    if (streams.has(sessionId)) {
      const startSeq = selectSeq
      try {
        const result = await apiClient.queuePrompt(
          sessionId,
          prompt,
          cleanAttachments.length > 0 ? cleanAttachments : undefined,
        )
        if (state.currentId !== sessionId || selectSeq !== startSeq) return
        setState('queued', (q) => [...q, displaySummary])
        setState('messages', (m) => [
          ...m,
          {
            ...keyed(`tmp-${uid()}`),
            sessionId,
            role: 'user',
            content: displaySummary,
            parts: optimisticParts,
            createdAt: new Date().toISOString(),
            queued: true,
          },
        ])
        toast.info(`Queued (#${result.position})`)
        try {
          const serverQueue = await apiClient.getQueue(sessionId)
          if (state.currentId !== sessionId || selectSeq !== startSeq) return
          setState('queued', serverQueue)
          if (!serverQueue.includes(displaySummary)) {
            toast.warn('Queued message may not have been accepted by the server')
            if (prompt) setInput(prompt)
          }
        } catch {}
      } catch (e) {
        if (state.currentId === sessionId) {
          setState({
            error: (e as Error).message,
            errorCode: (e as { code?: string })?.code ?? null,
          })
          if (prompt) setInput(prompt)
        }
        toast.error(`Queue failed: ${(e as Error).message}`)
      }
      return
    }

    const userMsg: Message = {
      ...keyed(`tmp-${uid()}`),
      sessionId,
      role: 'user',
      content: prompt,
      parts: optimisticParts,
      createdAt: new Date().toISOString(),
    }
    const controller = new AbortController()
    const asstId = `asst-${uid()}`
    const stream: ActiveStream = { controller, text: '', events: [], assistantId: asstId }
    streams.set(sessionId, stream)
    // One reactive update: the user message, the assistant placeholder and the streaming
    // flag land together, so the UI never paints an intermediate "streaming with no
    // assistant message" frame (that used to flash a typing indicator and shift layout).
    batch(() => {
      setState('messages', (m) => [
        ...m,
        userMsg,
        {
          ...keyed(asstId),
          sessionId,
          role: 'assistant',
          content: '',
          createdAt: new Date().toISOString(),
        },
      ])
      setState({
        streaming: true,
        stoppedByUser: false,
        streamText: '',
        error: null,
        errorCode: null,
        liveStreamEvents: [],
      })
    })

    let recoveredInNewSession = false
    try {
      await apiClient.streamPrompt(sessionId, prompt, {
        model,
        attachments: cleanAttachments.length > 0 ? cleanAttachments : undefined,
        ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        ...(opts?.playbookId ? { playbookId: opts.playbookId } : {}),
        ...(opts?.preflightAnswers ? { preflightAnswers: opts.preflightAnswers } : {}),
        ...(opts?.hitlConfirmed !== undefined ? { hitlConfirmed: opts.hitlConfirmed } : {}),
        ...(opts?.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        signal: controller.signal,
        ...createStreamHandlers(sessionId, stream),
      })
    } catch (e) {
      const isAbort =
        stream.abortedByUser || controller.signal.aborted || (e as Error)?.name === 'AbortError'
      if (streams.get(sessionId) === stream && !isAbort) {
        const err = e as { status?: number; code?: string; message?: string }
        const message = err?.message || String(e)
        const isSessionMissing =
          err?.status === 404 ||
          err?.code === 'SESSION_NOT_FOUND' ||
          /\b404\b.*session not found/i.test(message)
        if (isSessionMissing && !stream.text) {
          streams.delete(sessionId)
          sessionMessagesCache.delete(sessionId)
          clearStoredStreamCursor(sessionId)
          persistCurrentId(null)
          setState('sessions', (prev) => prev.filter((s) => s.id !== sessionId))
          if (state.currentId === sessionId) {
            setState({
              currentId: null,
              messages: [],
              todos: [],
              queued: [],
              pendingQuestion: null,
              pendingPermissions: [],
              streaming: false,
              streamText: '',
              liveStreamEvents: [],
              error: null,
              errorCode: null,
            })
          }
          if (!opts?._recreatedSession && typeof apiClient.createSession === 'function') {
            recoveredInNewSession = true
            toast.info('Previous session was no longer on the server — started a new chat.')
            await sendPrompt(
              prompt,
              model,
              cleanAttachments.length > 0 ? cleanAttachments : undefined,
              agent,
              {
                playbookId: opts?.playbookId,
                preflightAnswers: opts?.preflightAnswers,
                hitlConfirmed: opts?.hitlConfirmed,
                reasoningEffort: opts?.reasoningEffort,
                _recreatedSession: true,
              },
            )
            return
          }
          if (prompt && !input()) {
            setInput(prompt)
          }
          setState({
            error: message,
            errorCode: err?.code ?? 'SESSION_NOT_FOUND',
          })
          toast.error('Session not found. Start a new chat to continue.')
          return
        }
        if (!stream.text && state.currentId === sessionId) {
          setState('messages', (msgs) =>
            msgs.filter((m) => m.id !== userMsg.id && m.id !== stream.assistantId),
          )
          if (prompt && !input() && err?.code !== 'STREAM_RECOVERY_EXHAUSTED') {
            setInput(prompt)
          }
        }
        if (state.currentId === sessionId) {
          setState({ error: message, errorCode: err?.code ?? null })
          if (
            err?.status === 409 ||
            err?.code === 'WORKSPACE_LIFECYCLE_ERROR' ||
            /WORKSPACE_LIFECYCLE_ERROR|Isolated working directory .* is missing/i.test(message)
          ) {
            if (/unavailable after restart|server restart/i.test(message)) {
              toast.warn(
                'Session workspace was reset after server restart. Started a fresh chat for you.',
              )
              startDraft()
            } else {
              toast.error(message)
            }
          } else if (
            err?.status === 403 ||
            err?.code === 'WORKSPACE_FORBIDDEN' ||
            err?.code === 'WORKSPACE_CONFINEMENT_VIOLATION'
          ) {
            toast.error(`Workspace access denied: ${message}`)
          } else if (err?.status === 404) {
            toast.error('Session not found. Start a new chat to continue.')
          } else if (err?.code === 'NO_API_KEY' || /no api key configured/i.test(message)) {
            // ErrorCard handles this
          } else {
            toast.error(message)
          }
        }
      }
    } finally {
      if (!recoveredInNewSession) {
        await finalizeStream(sessionId, stream, { userMsgId: userMsg.id })
      }
    }
  }

  function stopStream() {
    const id = state.currentId
    const abortPromise = id ? apiClient.abortPrompt?.(id)?.catch(() => {}) : undefined
    const stream = id ? streams.get(id) : undefined
    if (stream) {
      stream.abortedByUser = true
      stream.abortPromise = abortPromise
    }
    if (id) clearStoredStreamCursor(id)
    stream?.controller.abort()
    if (id && stream) streams.delete(id)
    setState({
      streaming: false,
      stoppedByUser: Boolean(stream),
      streamText: '',
      liveStreamEvents: [],
    })
  }

  /** Answer a pending HITL question (question.ask → question.reply over WS) */
  function answerQuestion(
    questionID: string,
    answers: Array<{ header: string; selections: string[] }>,
  ) {
    socket.send({ type: 'question.reply', payload: { questionID, answers }, timestamp: Date.now() })
    setState('pendingQuestion', null)
  }

  /** Submit clarification answers & HITL confirmation for a paused Playbook Preflight Gate */
  async function submitPreflightPause(
    answers: Record<string, string>,
    hitlConfirmed = true,
  ) {
    const pf = state.pendingPreflight
    if (!pf) return
    setState('pendingPreflight', null)
    const promptToRun = pf.originalPrompt.trim() || `/playbook ${pf.playbookId}`
    await sendPrompt(promptToRun, undefined, undefined, undefined, {
      playbookId: pf.playbookId,
      preflightAnswers: answers,
      hitlConfirmed,
    })
  }

  function dismissPreflightPause() {
    setState('pendingPreflight', null)
  }

  /** Answer a pending tool permission gate via WS + REST fallback */
  async function answerPermission(
    toolCallID: string,
    nonce: string,
    decision: 'allow' | 'deny',
    opts?: { alwaysAllowTool?: string; pattern?: string },
  ) {
    removePendingPermission(toolCallID)
    socket.send({
      type: 'permission.reply',
      payload: { toolCallID, nonce, decision },
      timestamp: Date.now(),
    })
    try {
      await apiClient.replyPermission({ toolCallID, nonce, decision })
    } catch {
      // WS reply may have already resolved and cleared the waiter
    }
    if (decision === 'allow' && opts?.alwaysAllowTool) {
      const pattern = opts.pattern?.trim() || opts.alwaysAllowTool
      try {
        await addPermissionRule(opts.alwaysAllowTool, pattern, 'allow')
        toast.success(`Always allowing "${opts.alwaysAllowTool}" (${pattern})`)
      } catch (e) {
        toast.warn(`Allowed once, but failed to persist rule: ${(e as Error).message}`)
      }
    }
  }

  /** Undo the agent's most recent file mutation (snapshot restore) */
  async function undoLastMutation(messageID?: string) {
    const id = state.currentId
    if (!id) return
    try {
      // NOTE: req() throws ApiError on non-2xx, so a returned `!ok` is unreachable —
      // server 400s (e.g. unknown messageID) surface via the catch branch below.
      const out = await apiClient.revertSession(id, messageID)
      if (out.ok && out.reverted > 0) {
        await loadMessages(id)
        const extra =
          typeof out.messagesDeleted === 'number' && out.messagesDeleted > 0
            ? ` (${out.messagesDeleted} message${out.messagesDeleted === 1 ? '' : 's'} deleted)`
            : ''
        toast.success(`Reverted ${out.reverted} change${out.reverted === 1 ? '' : 's'}${extra}`)
      } else if (out.ok) {
        toast.info('Nothing to undo')
      }
      return out
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        let detail = e.message
        try {
          const j = JSON.parse(e.body) as { error?: string }
          if (typeof j.error === 'string' && j.error) detail = j.error
        } catch {}
        toast.warn(detail)
        return
      }
      toast.error(`Undo failed: ${(e as Error).message}`)
    }
  }

  function clearDoomLoop() {
    setState('doomLoop', null)
  }

  async function rewindDoomLoop() {
    await undoLastMutation(state.doomLoop?.messageID)
    clearDoomLoop()
  }

  async function updateSession(
    id: string,
    patch: Partial<{ title: string; model: string; agent: string }>,
  ) {
    try {
      const updated = await apiClient.updateSession(id, patch)
      setState('sessions', (prev) => prev.map((s) => (s.id === id ? { ...s, ...updated } : s)))
      return updated
    } catch (e) {
      toast.error(`Failed to update session: ${(e as Error).message}`)
    }
  }

  return {
    state,
    input,
    setInput,
    socket,
    selectedWorkspacePath,
    selectedProjectId,
    selectedTargetFolder,
    draftAgent,
    setDraftAgent,
    startDraft,
    workspaces,
    workspacesLoading,
    workspacesLoaded,
    loadWorkspaces,
    registerWorkspace,
    setSelectedTargetFolder,
    setActiveProjectSelection,
    // state mutators
    setError: (msg: string | null, code: string | null = null) =>
      setState({ error: msg, errorCode: code }),
    clearError: () => setState({ error: null, errorCode: null }),
    setBudgetWarning: (msg: string | null) => setState('budgetWarning', msg),
    clearBudgetWarning: () => setState('budgetWarning', null),
    /** Subscribe to the shared WebSocket BusEvent stream (returns unsubscribe). */
    subscribeBus,
    // actions
    loadSessions,
    createSession,
    forkSession,
    selectSession,
    updateSession,
    deleteSession,
    loadMessages,
    loadEarlierMessages,
    reconnectActiveStream,
    loadTodos,
    loadCost,
    sendPrompt,
    stopStream,
    answerQuestion,
    submitPreflightPause,
    dismissPreflightPause,
    answerPermission,
    loadPendingPermissions,
    undoLastMutation,
    clearDoomLoop,
    rewindDoomLoop,
  }
}

export type AppStore = ReturnType<typeof createAppStore>
