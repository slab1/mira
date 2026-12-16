/**
 * Canonical chat-stream SSE contract shared by Web, TUI and VS Code.
 *
 * The three clients each carry their own frame consumer (they run in different runtimes and
 * ship separately; none of them depends on @mira/shared at runtime). This module is the
 * single written-down contract, plus conformance vectors every client test must satisfy, so
 * the copies cannot drift silently. See CHAT_RELIABILITY_AND_UX_SPEC.md section 3.3.
 */

/** `stream_status.status` values that end a turn. */
export const TERMINAL_STREAM_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
])

/** Control frames: unsequenced, never deduplicated, never advance the cursor. */
export const SSE_CONTROL_EVENTS: ReadonlySet<string> = new Set([
  'stream_resync_required',
  'stream_overflow',
])

/** `<streamId>:<seq>` (streamId may itself contain ':'), or a bare non-negative integer. */
export function parseSseEventId(eventId: string): { streamId?: string; sequence?: number } {
  if (!eventId) return {}
  const idx = eventId.lastIndexOf(':')
  if (idx > 0) {
    const streamId = eventId.slice(0, idx)
    const seq = Number(eventId.slice(idx + 1))
    return Number.isInteger(seq) && seq >= 0 ? { streamId, sequence: seq } : { streamId }
  }
  const seq = Number(eventId)
  return Number.isInteger(seq) && seq >= 0 ? { sequence: seq } : {}
}

/** Whether an event ends the turn (what clients record as `sawTerminal`). */
export function isTerminalStreamEvent(
  type: string,
  payload: Record<string, unknown> | null | undefined,
): boolean {
  if (type === 'finish' || type === 'aborted') return true
  if (type === 'error') return payload?.terminal === true
  if (type === 'stream_status') {
    const status = payload?.status
    return typeof status === 'string' && TERMINAL_STREAM_STATUSES.has(status)
  }
  return false
}

export interface SseConformanceVector {
  name: string
  /** Raw SSE frames, each ending in a blank line. */
  frames: string[]
  expected: {
    /** Event types delivered to the client, in order. */
    delivered: string[]
    lastEventId?: string
    streamId?: string
    sawTerminal: boolean
  }
}

const f = (id: string | null, event: string, data: unknown) =>
  `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

export const SSE_CONFORMANCE_VECTORS: SseConformanceVector[] = [
  {
    name: 'sequenced events apply in order and advance the cursor',
    frames: [
      f('s1:1', 'stream_status', { status: 'running', stream_id: 's1' }),
      f('s1:2', 'text_delta', { text: 'a', stream_id: 's1' }),
      f('s1:3', 'text_delta', { text: 'b', stream_id: 's1' }),
    ],
    expected: {
      delivered: ['stream_status', 'text_delta', 'text_delta'],
      lastEventId: 's1:3',
      streamId: 's1',
      sawTerminal: false,
    },
  },
  {
    name: 'replayed or out-of-order sequences are dropped',
    frames: [
      f('s1:1', 'text_delta', { text: 'a' }),
      f('s1:2', 'text_delta', { text: 'b' }),
      f('s1:2', 'text_delta', { text: 'b-dup' }),
      f('s1:1', 'text_delta', { text: 'a-dup' }),
      f('s1:3', 'text_delta', { text: 'c' }),
    ],
    expected: {
      delivered: ['text_delta', 'text_delta', 'text_delta'],
      lastEventId: 's1:3',
      streamId: 's1',
      sawTerminal: false,
    },
  },
  {
    name: 'stream_resync_required resets the watermark and does not move the cursor',
    frames: [
      f('s1:1', 'text_delta', { text: 'a' }),
      f('s1:2', 'text_delta', { text: 'b' }),
      f(null, 'stream_resync_required', { stream_id: 's1', reason: 'replay_window_expired' }),
      f('s1:2', 'text_delta', { text: 'b-replayed' }),
      f('s1:3', 'text_delta', { text: 'c' }),
    ],
    expected: {
      delivered: ['text_delta', 'text_delta', 'stream_resync_required', 'text_delta', 'text_delta'],
      lastEventId: 's1:3',
      streamId: 's1',
      sawTerminal: false,
    },
  },
  {
    name: 'stream_overflow is delivered, is not terminal, and keeps the last cursor',
    frames: [
      f('s1:1', 'text_delta', { text: 'a' }),
      f(null, 'stream_overflow', { code: 'SUBSCRIBER_QUEUE_OVERFLOW', stream_id: 's1' }),
    ],
    expected: {
      delivered: ['text_delta', 'stream_overflow'],
      lastEventId: 's1:1',
      streamId: 's1',
      sawTerminal: false,
    },
  },
  ...(['completed', 'failed', 'cancelled', 'interrupted'] as const).map(
    (status): SseConformanceVector => ({
      name: `stream_status ${status} is terminal`,
      frames: [f('s1:1', 'stream_status', { status, stream_id: 's1' })],
      expected: {
        delivered: ['stream_status'],
        lastEventId: 's1:1',
        streamId: 's1',
        sawTerminal: true,
      },
    }),
  ),
  {
    name: 'stream_status running is not terminal',
    frames: [f('s1:1', 'stream_status', { status: 'running', stream_id: 's1' })],
    expected: {
      delivered: ['stream_status'],
      lastEventId: 's1:1',
      streamId: 's1',
      sawTerminal: false,
    },
  },
  {
    name: 'finish is terminal',
    frames: [f('s1:1', 'finish', { stream_id: 's1' })],
    expected: { delivered: ['finish'], lastEventId: 's1:1', streamId: 's1', sawTerminal: true },
  },
  {
    name: 'aborted is terminal',
    frames: [f('s1:1', 'aborted', { stream_id: 's1' })],
    expected: { delivered: ['aborted'], lastEventId: 's1:1', streamId: 's1', sawTerminal: true },
  },
  {
    name: 'error is terminal only when terminal === true',
    frames: [
      f('s1:1', 'error', { message: 'transient', stream_id: 's1' }),
      f('s1:2', 'error', { message: 'retryable', terminal: false, stream_id: 's1' }),
    ],
    expected: {
      delivered: ['error', 'error'],
      lastEventId: 's1:2',
      streamId: 's1',
      sawTerminal: false,
    },
  },
  {
    name: 'terminal error ends the turn',
    frames: [f('s1:1', 'error', { message: 'fatal', terminal: true, stream_id: 's1' })],
    expected: { delivered: ['error'], lastEventId: 's1:1', streamId: 's1', sawTerminal: true },
  },
  {
    name: 'unknown future events do not break parsing or the cursor',
    frames: [
      f('s1:1', 'text_delta', { text: 'a' }),
      f('s1:2', 'some_future_event', { x: 1 }),
      f('s1:3', 'text_delta', { text: 'b' }),
    ],
    expected: {
      delivered: ['text_delta', 'some_future_event', 'text_delta'],
      lastEventId: 's1:3',
      streamId: 's1',
      sawTerminal: false,
    },
  },
]
