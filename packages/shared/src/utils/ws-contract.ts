/**
 * Shared zero-dependency WebSocket wire contract & HTTP auth helpers.
 *
 * Used by `@mira/web`, `@mira/tui`, and `@mira/cli` so frame validation,
 * 1008 unauthorized close classification, sequence gap bounding, and 401/403
 * error formatting stay uniform across every Mira client.
 */

export const WS_CLOSE_UNAUTHORIZED = 1008
export const MAX_WS_EVENT_BYTES = 1_000_000
export const MAX_REPORTED_WS_GAPS = 1_000

export interface ValidatedWsServerEvent {
  type: string
  payload?: unknown
  sequence?: number
  timestamp?: number
  sessionID?: string
  id?: string
  [key: string]: unknown
}

export type WsParseResult =
  | { ok: true; data: ValidatedWsServerEvent }
  | { ok: false; error: string }

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
  return text.length
}

export function safeParseWsServerEvent(
  raw: unknown,
  maxBytes: number = MAX_WS_EVENT_BYTES,
): WsParseResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'non-string frame' }
  }
  if (utf8ByteLength(raw) > maxBytes) {
    return { ok: false, error: 'frame exceeds size limit' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'invalid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'event must be a JSON object' }
  }
  const rec = parsed as Record<string, unknown>
  if (typeof rec.type !== 'string' || rec.type.length === 0 || rec.type.length > 128) {
    return { ok: false, error: 'event.type must be a non-empty string' }
  }
  if (
    rec.sequence !== undefined &&
    (typeof rec.sequence !== 'number' ||
      !Number.isInteger(rec.sequence) ||
      !Number.isFinite(rec.sequence) ||
      rec.sequence < 0)
  ) {
    return { ok: false, error: 'event.sequence must be a non-negative integer' }
  }
  if (
    rec.timestamp !== undefined &&
    (typeof rec.timestamp !== 'number' || !Number.isFinite(rec.timestamp))
  ) {
    return { ok: false, error: 'event.timestamp must be a finite number' }
  }
  if (rec.sessionID !== undefined && typeof rec.sessionID !== 'string') {
    return { ok: false, error: 'event.sessionID must be a string' }
  }
  if (rec.id !== undefined && typeof rec.id !== 'string') {
    return { ok: false, error: 'event.id must be a string' }
  }
  return { ok: true, data: rec as ValidatedWsServerEvent }
}

/**
 * Compute up to `maxGaps` missing sequence numbers strictly between `prev` and `curr`
 * (inclusive of `curr` when `includeTarget` is true, matching heartbeat gap semantics).
 */
export function boundedMissingSequences(
  prev: number,
  curr: number,
  includeTarget: boolean,
  maxGaps: number = MAX_REPORTED_WS_GAPS,
): number[] {
  if (!Number.isFinite(prev) || !Number.isFinite(curr) || maxGaps <= 0) return []
  const end = includeTarget ? curr : curr - 1
  if (end <= prev) return []
  const out: number[] = []
  const limit = Math.min(end, prev + maxGaps)
  for (let s = prev + 1; s <= limit; s++) out.push(s)
  return out
}

export function classifyWsClose(
  code?: number,
  reason?: string,
): { code: number; reason: string; unauthorized: boolean; message: string } {
  const normalizedCode = typeof code === 'number' && Number.isFinite(code) ? code : 1000
  const normalizedReason = typeof reason === 'string' ? reason.trim() : ''
  if (normalizedCode === WS_CLOSE_UNAUTHORIZED) {
    return {
      code: normalizedCode,
      reason: normalizedReason || 'unauthorized',
      unauthorized: true,
      message: `Authentication rejected (1008${normalizedReason ? `: ${normalizedReason}` : ''}) — update API token`,
    }
  }
  return {
    code: normalizedCode,
    reason: normalizedReason,
    unauthorized: false,
    message: normalizedReason ? `[closed ${normalizedCode}: ${normalizedReason}]` : '[closed]',
  }
}

export function formatHttpErrorMessage(
  status: number,
  statusText: string,
  bodyText: string,
): string {
  let detail = ''
  if (bodyText.trim()) {
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>
      const msg = parsed.error ?? parsed.reason ?? parsed.message
      if (typeof msg === 'string' && msg.trim()) detail = msg.trim()
    } catch {
      detail = bodyText.trim().slice(0, 240)
    }
  }
  const suffix = detail ? `: ${detail}` : ''
  if (status === 401) {
    return `401 Unauthorized — check or rotate API token${suffix}`
  }
  if (status === 403) {
    return `403 Forbidden — check RBAC role, origin allowlist, or active L5 lease${suffix}`
  }
  return `${status} ${statusText}${suffix}`.trim()
}
