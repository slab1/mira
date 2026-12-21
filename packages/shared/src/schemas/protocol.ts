/**
 * Mira Shared — Protocol Schemas (Phase 5: Client Protocol Unification)
 *
 * Single typed protocol for session streams, diff previews, permission
 * approval requests, and canary statuses. All client interfaces (CLI, TUI,
 * Web, VS Code) consume these exact types without duplicate definitions.
 */
import { z } from 'zod'
import type { JsonValue } from '../types/index.js'
import { permissionActionSchema } from './config.js'

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
)

// ── Session Stream Events (SSE) ─────────────────────────────────────

export const streamEventTypeSchema = z.enum([
  'text_delta',
  'text-delta',
  'reasoning_delta',
  'step_start',
  'step_finish',
  'tool_call',
  'tool-call',
  'tool_execute',
  'tool_result',
  'tool-result',
  'permission_ask',
  'permission_timeout',
  'doom_loop',
  'doom_loop_adjusted',
  'compaction',
  'workspace_escalated',
  'verification_state',
  'completion_report',
  'stream_status',
  'stream_resync_required',
  'stream_overflow',
  'finish',
  'aborted',
  'error',
  'usage',
])
export type StreamEventType = z.infer<typeof streamEventTypeSchema>

export const streamResyncReasonSchema = z.enum([
  'server_restarted',
  'replay_window_expired',
  'stream_terminal',
  'stream_superseded',
  'idempotent_replay',
  'cursor_ahead_of_stream',
])
export type StreamResyncReason = z.infer<typeof streamResyncReasonSchema>

export const TERMINAL_STREAM_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const)

/** Canonical cross-client check for whether an SSE event denotes stream termination. */
export function isTerminalStreamEvent(event: string, payload?: JsonValue): boolean {
  if (event === 'finish' || event === 'aborted') return true
  if (
    event === 'error' &&
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    (payload as Record<string, JsonValue>).terminal === true
  ) {
    return true
  }
  if (
    event === 'stream_status' &&
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload)
  ) {
    const status = (payload as Record<string, JsonValue>).status
    return typeof status === 'string' && TERMINAL_STREAM_STATUSES.has(status as 'completed')
  }
  return false
}

export const durableStreamEnvelopeSchema = z.object({
  conversation_id: z.string().optional(),
  message_id: z.string().optional(),
  stream_id: z.string().optional(),
  event_id: z.string().optional(),
  event_sequence: z.number().int().optional(),
  created_at: z.number().int().optional(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']).optional(),
})
export type DurableStreamEnvelope = z.infer<typeof durableStreamEnvelopeSchema>

export const streamEventSchema = z.object({
  type: streamEventTypeSchema,
  sessionID: z.string().min(1),
  messageID: z.string().min(1),
  payload: jsonValueSchema.optional(),
  timestamp: z.number().int(),
})
export type StreamEvent = z.infer<typeof streamEventSchema>

export interface ParsedSseFrame {
  id?: string
  event: string
  data: JsonValue
  raw: string
}

/** Parse a single SSE frame with full support for id, event, comments, and multi-line data */
export function parseSseFrame(frame: string): ParsedSseFrame | null {
  const trimmed = frame.trim()
  if (!trimmed) return null
  let event = 'message'
  let id: string | undefined
  const dataLines: string[] = []

  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith(':')) continue
    if (line.startsWith('id:')) {
      id = line.slice(3).trim()
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      const data = line.slice(5)
      dataLines.push(data.startsWith(' ') ? data.slice(1) : data)
    }
  }

  if (dataLines.length === 0 && !id && event === 'message') return null
  const raw = dataLines.join('\n')
  if (raw === '[DONE]') {
    return { id, event: 'finish', data: { finishReason: 'done' }, raw }
  }

  let data: JsonValue = raw
  try {
    if (raw) {
      data = JSON.parse(raw) as JsonValue
    }
  } catch {
    data = raw
  }

  return { id, event, data, raw }
}

/** Create a chunk buffer parser for stream reading */
export function createSseBufferParser(onEvent: (event: ParsedSseFrame) => void) {
  let buffer = ''
  return {
    push(chunk: string) {
      buffer += chunk
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const parsed = parseSseFrame(frame)
        if (parsed) onEvent(parsed)
      }
    },
    flush() {
      if (buffer.trim()) {
        const parsed = parseSseFrame(buffer)
        if (parsed) onEvent(parsed)
        buffer = ''
      }
    },
  }
}

// ── Diff Preview ────────────────────────────────────────────────────

export const diffStatusSchema = z.enum(['added', 'removed', 'modified', 'renamed'])
export type DiffStatus = z.infer<typeof diffStatusSchema>

export const diffLineSchema = z.object({
  type: z.enum(['context', 'add', 'remove']),
  content: z.string(),
  oldLineNumber: z.number().int().optional(),
  newLineNumber: z.number().int().optional(),
})
export type DiffLine = z.infer<typeof diffLineSchema>

export const diffHunkSchema = z.object({
  oldStart: z.number().int(),
  oldCount: z.number().int(),
  newStart: z.number().int(),
  newCount: z.number().int(),
  lines: z.array(diffLineSchema),
})
export type DiffHunk = z.infer<typeof diffHunkSchema>

export const diffFileSchema = z.object({
  path: z.string().min(1),
  status: diffStatusSchema,
  oldPath: z.string().optional(),
  hunks: z.array(diffHunkSchema),
  additions: z.number().int(),
  deletions: z.number().int(),
})
export type DiffFile = z.infer<typeof diffFileSchema>

export const diffPreviewSchema = z.object({
  files: z.array(diffFileSchema),
  totalAdditions: z.number().int(),
  totalDeletions: z.number().int(),
  truncated: z.boolean().optional(),
})
export type DiffPreview = z.infer<typeof diffPreviewSchema>

// ── Permission Approval Request ─────────────────────────────────────

export const protocolPermissionRequestSchema = z.object({
  toolCallID: z.string().min(1),
  sessionID: z.string().min(1),
  tool: z.string().min(1),
  args: jsonValueSchema,
  reason: z.string().optional(),
  timestamp: z.number().int(),
})
export type ProtocolPermissionRequest = z.infer<typeof protocolPermissionRequestSchema>

export const protocolPermissionResponseSchema = z.object({
  toolCallID: z.string().min(1),
  action: permissionActionSchema,
  nonce: z.string().min(1),
})
export type ProtocolPermissionResponse = z.infer<typeof protocolPermissionResponseSchema>

// ── Canary Status ───────────────────────────────────────────────────

export const canaryStateSchema = z.enum([
  'PROPOSED',
  'BENCHMARKED',
  'SECURITY_AUDITED',
  'SHADOW_DEPLOYED',
  'CANARY_10%',
  'PROMOTED',
  'ROLLED_BACK',
  'REJECTED',
])
export type CanaryState = z.infer<typeof canaryStateSchema>

export const canaryStatusSchema = z.object({
  id: z.string().min(1),
  state: canaryStateSchema,
  patchId: z.string().min(1),
  baseline: z.object({
    successRate: z.number().min(0).max(1),
    latencyP95Ms: z.number().positive(),
    errorRate: z.number().min(0).max(1),
  }),
  candidate: z.object({
    successRate: z.number().min(0).max(1),
    latencyP95Ms: z.number().positive(),
    errorRate: z.number().min(0).max(1),
  }),
  trafficPercent: z.number().min(0).max(100),
  startedAt: z.number().int(),
  updatedAt: z.number().int(),
  promotedAt: z.number().int().optional(),
  rolledBackAt: z.number().int().optional(),
  reason: z.string().optional(),
})
export type CanaryStatus = z.infer<typeof canaryStatusSchema>

// ── Extended Bus Events ─────────────────────────────────────────────

export const extendedBusEventTypeSchema = z.enum([
  'tool.executed',
  'tool.denied',
  'agent.tool.denied',
  'gateway.fallback',
  'gateway.error',
  'evolution.proposed',
  'evolution.verified',
  'evolution.applied',
  'evolution.rejected',
  'governance.promoted',
  'governance.rolled_back',
  'sandbox.started',
  'sandbox.exited',
  'memory.evicted',
  'codegraph.built',
])
export type ExtendedBusEventType = z.infer<typeof extendedBusEventTypeSchema>

// ── WebSocket Wire Contracts (RT-1 / AUTH-1) ─────────────────────────

/** RFC 6455 policy-violation close code used for every WebSocket auth rejection. */
export const WS_CLOSE_UNAUTHORIZED = 1008

/** Maximum allowed inbound WebSocket message size (characters). */
export const MAX_WS_EVENT_BYTES = 1_000_000

/** Upper bound on individually enumerated missed sequence numbers per gap event. */
export const MAX_REPORTED_WS_GAPS = 1_000

export const wsServerEventSchema = z
  .object({
    type: z.string().min(1),
    payload: jsonValueSchema.optional(),
    sequence: z.number().int().nonnegative().finite().optional(),
    timestamp: z.number().finite().optional(),
    sessionID: z.string().optional(),
    id: z.string().optional(),
  })
  .passthrough()
export type WsServerEvent = z.infer<typeof wsServerEventSchema>

export const wsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth'), token: z.string().min(1) }),
  z.object({ type: z.literal('sync'), sinceSequence: z.number().int().nonnegative().finite() }),
  z.object({ type: z.literal('ping'), timestamp: z.number().finite() }),
  z.object({
    type: z.literal('terminal.resize'),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  z.object({ type: z.literal('terminal.signal') }),
])
export type WsClientMessage = z.infer<typeof wsClientMessageSchema>

export function safeParseWsServerEvent(
  raw: unknown,
): { ok: true; data: WsServerEvent } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'non-string frame' }
  }
  if (raw.length > MAX_WS_EVENT_BYTES) {
    return { ok: false, error: 'frame exceeds size limit' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'invalid JSON' }
  }
  const result = wsServerEventSchema.safeParse(parsed)
  if (!result.success) {
    return { ok: false, error: result.error.issues[0]?.message ?? 'invalid event shape' }
  }
  return { ok: true, data: result.data }
}

