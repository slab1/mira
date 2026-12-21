/**
 * Zero-dependency WebSocket wire contract validator for `@mira/web`.
 *
 * Mirrors `wsServerEventSchema` / `safeParseWsServerEvent` in
 * `packages/shared/src/schemas/protocol.ts` without pulling Zod into the
 * minimal web bundle. Parity is locked down by `rt1-websocket-validation.test.ts`.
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

export function safeParseWsServerEvent(raw: unknown): WsParseResult {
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'event must be a JSON object' }
  }
  const rec = parsed as Record<string, unknown>
  if (typeof rec.type !== 'string' || rec.type.length === 0) {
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
