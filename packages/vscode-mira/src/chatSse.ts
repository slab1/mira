export type ChatSseEventType =
  | 'delta'
  | 'reasoning_delta'
  | 'tool_call'
  | 'tool_execute'
  | 'tool_result'
  | 'permission_ask'
  | 'permission_timeout'
  | 'doom_loop'
  | 'doom_loop_adjusted'
  | 'compaction'
  | 'workspace_escalated'
  | 'stream_status'
  | 'stream_resync_required'
  | 'stream_overflow'
  | 'finish'
  | 'aborted'
  | 'error'

export type ChatSseEvent = {
  id?: string
  type: ChatSseEventType
  text: string
  payload?: Record<string, unknown>
}

export type ChatSseProgress = {
  lastEventId?: string
  streamId?: string
  sawTerminal: boolean
  lastAppliedSeqByStream?: Map<string, number>
}

export function parseChatSseEventId(eventId: string): { streamId?: string; sequence?: number } {
  if (!eventId) return {}
  const colonIdx = eventId.lastIndexOf(':')
  if (colonIdx > 0) {
    const streamId = eventId.slice(0, colonIdx)
    const seq = Number(eventId.slice(colonIdx + 1))
    return {
      streamId,
      ...(Number.isInteger(seq) && seq >= 0 ? { sequence: seq } : {}),
    }
  }
  const seq = Number(eventId)
  return Number.isInteger(seq) && seq >= 0 ? { sequence: seq } : {}
}

function summarizeValue(value: unknown, maxLen = 160): string {
  if (value === undefined || value === null) return ''
  let str: string
  if (typeof value === 'string') {
    str = value
  } else {
    try {
      str = JSON.stringify(value)
    } catch {
      str = String(value)
    }
  }
  const compact = str.replace(/\s+/g, ' ').trim()
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact
}

/** Parse one complete server-sent event frame used by the Mira prompt and stream endpoints. */
export function parseChatSseFrame(frame: string): ChatSseEvent | null {
  let id: string | undefined
  let event = ''
  const dataLines: string[] = []
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith(':')) continue
    if (line.startsWith('id:')) {
      const parsedId = line.slice(3).trim()
      if (parsedId) id = parsedId
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      const data = line.slice(5)
      dataLines.push(data.startsWith(' ') ? data.slice(1) : data)
    }
  }
  if (dataLines.length === 0) return null
  const raw = dataLines.join('\n')
  if (raw === '[DONE]') {
    return {
      ...(id ? { id } : {}),
      type: 'finish',
      text: 'Done',
      payload: { finishReason: 'done' },
    }
  }

  let payload: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    payload = parsed as Record<string, unknown>
  } catch {
    return null
  }

  const withId = id ? { id } : {}

  if (
    (event === 'text_delta' || event === 'text-delta') &&
    (typeof payload.delta === 'string' ||
      typeof payload.text === 'string' ||
      typeof payload.content === 'string' ||
      typeof payload.textDelta === 'string')
  ) {
    return {
      ...withId,
      type: 'delta',
      text: String(payload.delta ?? payload.text ?? payload.content ?? payload.textDelta),
    }
  }

  if (event === 'reasoning_delta') {
    const delta = payload.delta ?? payload.text ?? payload.content
    if (typeof delta === 'string' && delta.length > 0) {
      return { ...withId, type: 'reasoning_delta', text: delta, payload }
    }
    return null
  }

  if (event === 'tool_call' || event === 'tool-call') {
    const tool = String(payload.name ?? payload.tool ?? 'tool')
    const argsSummary = summarizeValue(payload.args ?? payload.input, 120)
    return {
      ...withId,
      type: 'tool_call',
      text: argsSummary ? `${tool}(${argsSummary})` : tool,
      payload,
    }
  }

  if (event === 'tool_execute') {
    const tool = String(payload.name ?? payload.tool ?? 'tool')
    return { ...withId, type: 'tool_execute', text: `Running ${tool}…`, payload }
  }

  if (event === 'tool_result' || event === 'tool-result') {
    const tool = String(payload.name ?? payload.tool ?? 'tool')
    const isError = Boolean(payload.isError ?? payload.error)
    const detail = summarizeValue(payload.error ?? payload.result ?? payload.output, 160)
    return {
      ...withId,
      type: 'tool_result',
      text: detail
        ? `${tool} ${isError ? 'failed' : 'completed'}: ${detail}`
        : `${tool} ${isError ? 'failed' : 'completed'}`,
      payload,
    }
  }

  if (event === 'permission_ask') {
    const tool = String(payload.tool ?? payload.name ?? 'tool')
    const reason =
      typeof payload.reason === 'string' && payload.reason ? ` — ${payload.reason}` : ''
    return {
      ...withId,
      type: 'permission_ask',
      text: `Permission required for ${tool}${reason}`,
      payload,
    }
  }

  if (event === 'permission_timeout') {
    const tool = String(payload.tool ?? payload.name ?? 'tool')
    return {
      ...withId,
      type: 'permission_timeout',
      text: `Permission request for ${tool} timed out`,
      payload,
    }
  }

  if (event === 'doom_loop') {
    const tool = String(payload.tool ?? 'tool')
    const reason = String(payload.reason ?? 'repeating tool call')
    return {
      ...withId,
      type: 'doom_loop',
      text: `Doom-loop detected on ${tool}: ${reason}`,
      payload,
    }
  }

  if (event === 'doom_loop_adjusted') {
    const tool = String(payload.tool ?? 'tool')
    const reason = String(payload.reason ?? 'repeating pattern')
    return {
      ...withId,
      type: 'doom_loop_adjusted',
      text: `Loop adjusted on ${tool}: ${reason}`,
      payload,
    }
  }

  if (event === 'compaction') {
    const step = payload.step !== undefined ? `step ${String(payload.step)}` : 'context trimmed'
    return { ...withId, type: 'compaction', text: `Context compacted (${step})`, payload }
  }

  if (event === 'workspace_escalated') {
    return {
      ...withId,
      type: 'workspace_escalated',
      text: String(payload.reason ?? payload.message ?? 'Workspace permissions escalated'),
      payload,
    }
  }

  if (event === 'stream_status') {
    const status = String(payload.status ?? 'updated')
    return { ...withId, type: 'stream_status', text: status, payload }
  }

  if (event === 'stream_resync_required') {
    const reason = typeof payload.reason === 'string' ? payload.reason : 'resync'
    return {
      ...withId,
      type: 'stream_resync_required',
      text: `Stream resync required (${reason})`,
      payload,
    }
  }

  if (event === 'stream_overflow') {
    return {
      ...withId,
      type: 'stream_overflow',
      text: 'Stream subscriber queue overflowed — reconnecting',
      payload,
    }
  }

  if (event === 'finish') {
    return { ...withId, type: 'finish', text: 'Done', payload }
  }

  if (event === 'aborted') {
    const reason = typeof payload.reason === 'string' && payload.reason ? `: ${payload.reason}` : ''
    return { ...withId, type: 'aborted', text: `Aborted${reason}`, payload }
  }

  if (event === 'error') {
    return {
      ...withId,
      type: 'error',
      text: String(payload.error ?? payload.message ?? 'Mira request failed'),
      payload,
    }
  }

  return null
}

export const TERMINAL_CHAT_STREAM_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
])

export function isTerminalChatSseEvent(event: ChatSseEvent): boolean {
  if (event.type === 'finish' || event.type === 'aborted') return true
  if (event.type === 'error' && event.payload?.terminal === true) return true
  if (event.type === 'stream_status') {
    const status = typeof event.payload?.status === 'string' ? event.payload.status : ''
    return TERMINAL_CHAT_STREAM_STATUSES.has(status)
  }
  return false
}

const seqTrackerByProgress = new WeakMap<ChatSseProgress, Map<string, number>>()

export async function consumeChatSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ChatSseEvent) => void,
  state?: ChatSseProgress,
): Promise<ChatSseProgress> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const progress: ChatSseProgress = state ?? {
    lastEventId: undefined,
    sawTerminal: false,
  }
  let seqByStream = progress.lastAppliedSeqByStream ?? seqTrackerByProgress.get(progress)
  if (!seqByStream) {
    seqByStream = new Map<string, number>()
    seqTrackerByProgress.set(progress, seqByStream)
  }
  let activeStreamId = progress.streamId

  const handleFrame = (frame: string) => {
    const ev = parseChatSseFrame(frame)
    if (!ev) return
    const parsedId = ev.id ? parseChatSseEventId(ev.id) : {}
    const payloadStreamId =
      typeof ev.payload?.stream_id === 'string' ? ev.payload.stream_id : undefined
    const frameStreamId = payloadStreamId || parsedId.streamId || activeStreamId
    if (frameStreamId && activeStreamId !== frameStreamId) {
      activeStreamId = frameStreamId
      if (state) progress.streamId = frameStreamId
    }

    const isControlResync = ev.type === 'stream_resync_required' || ev.type === 'stream_overflow'
    if (isControlResync) {
      if (ev.type === 'stream_resync_required' && frameStreamId) {
        seqByStream.delete(frameStreamId)
      }
    } else if (ev.id) {
      if (parsedId.sequence !== undefined) {
        const key = frameStreamId || '_default'
        const prevSeq = seqByStream.get(key) ?? -1
        if (parsedId.sequence <= prevSeq) return
        seqByStream.set(key, parsedId.sequence)
      }
      progress.lastEventId = ev.id
    }

    if (isTerminalChatSseEvent(ev)) progress.sawTerminal = true
    onEvent(ev)
  }

  while (true) {
    const { done, value } = await reader.read()
    buffer += decoder.decode(value, { stream: !done })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop() ?? ''
    for (const frame of frames) handleFrame(frame)
    if (done) break
  }
  if (buffer.trim()) handleFrame(buffer)

  return progress
}

export interface ChatResumeLoopOptions {
  progress: ChatSseProgress
  signal: AbortSignal
  /** Issue one resume request for the given cursor/stream. */
  resume: (
    cursor: string,
    streamId?: string,
  ) => Promise<{
    ok: boolean
    status: number
    statusText: string
    body: ReadableStream<Uint8Array> | null
  }>
  onEvent: (event: ChatSseEvent) => void
  /** Authoritative stream status lookup used when retries end without a terminal event. */
  fetchStatus: () => Promise<{ activeStream?: { status: string } | null } | null>
  /** Called with the verified terminal status when recovery reconciles it from the server. */
  onVerifiedTerminal: (status: string) => void
  sleep?: (ms: number) => Promise<void>
  maxAttempts?: number
}

/**
 * Resume a dropped chat stream. Resolves only when a terminal event was seen or the server
 * verified a terminal status; otherwise throws (STREAM_RECOVERY_EXHAUSTED) so the caller
 * never reports a quiet success (spec CHAT-05).
 */
export async function runChatResumeLoop(opts: ChatResumeLoopOptions): Promise<void> {
  const { progress, signal } = opts
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const max = opts.maxAttempts ?? 3
  let attempt = 0
  let lastErr: unknown = null
  while (
    !progress.sawTerminal &&
    !signal.aborted &&
    (progress.lastEventId || progress.streamId) &&
    attempt < max
  ) {
    attempt++
    await sleep(400 * 2 ** (attempt - 1))
    if (signal.aborted) break
    const cursor = progress.lastEventId ?? `${progress.streamId}:0`
    try {
      const res = await opts.resume(cursor, progress.streamId)
      if (res.status === 404 || res.status === 409) break
      if (!res.ok || !res.body) {
        lastErr = new Error(`Resume failed ${res.status} ${res.statusText}`)
        continue
      }
      await consumeChatSseStream(res.body, opts.onEvent, progress)
      lastErr = null
    } catch (err) {
      if (signal.aborted || (err as Error)?.name === 'AbortError') break
      lastErr = err
    }
  }

  if (!progress.sawTerminal && !signal.aborted) {
    const status = await opts.fetchStatus()
    const active = status?.activeStream
    if (active && TERMINAL_CHAT_STREAM_STATUSES.has(active.status)) {
      opts.onVerifiedTerminal(active.status)
      progress.sawTerminal = true
      return
    }
    throw new Error(
      lastErr instanceof Error
        ? lastErr.message
        : 'STREAM_RECOVERY_EXHAUSTED: stream disconnected before completion',
    )
  }
}
