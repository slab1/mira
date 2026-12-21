import { describe, expect, test } from 'bun:test'
import {
  WS_CLOSE_UNAUTHORIZED,
  boundedMissingSequences,
  classifyWsClose,
  formatHttpErrorMessage,
  safeParseWsServerEvent,
} from './ws-contract'

describe('shared ws-contract & auth helpers', () => {
  test('safeParseWsServerEvent validates size, JSON shape, type, and sequence', () => {
    expect(safeParseWsServerEvent(null).ok).toBe(false)
    expect(safeParseWsServerEvent('not json').ok).toBe(false)
    expect(safeParseWsServerEvent('[]').ok).toBe(false)
    expect(safeParseWsServerEvent(JSON.stringify({ type: '' })).ok).toBe(false)
    expect(safeParseWsServerEvent(JSON.stringify({ type: 'ok', sequence: -1 })).ok).toBe(false)
    expect(safeParseWsServerEvent(JSON.stringify({ type: 'ok', sequence: 1.5 })).ok).toBe(false)
    expect(safeParseWsServerEvent(JSON.stringify({ type: 'ok' }), 4).ok).toBe(false)

    const valid = safeParseWsServerEvent(
      JSON.stringify({ type: 'session.updated', sessionID: 's1', sequence: 4, timestamp: 100 }),
    )
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.data.type).toBe('session.updated')
      expect(valid.data.sessionID).toBe('s1')
      expect(valid.data.sequence).toBe(4)
    }
  })

  test('boundedMissingSequences caps gaps to avoid allocation spikes', () => {
    expect(boundedMissingSequences(2, 6, false)).toEqual([3, 4, 5])
    expect(boundedMissingSequences(2, 6, true)).toEqual([3, 4, 5, 6])
    expect(boundedMissingSequences(1, 100, false, 3)).toEqual([2, 3, 4])
  })

  test('classifyWsClose and formatHttpErrorMessage standardize 1008/401/403 reporting', () => {
    const unauth = classifyWsClose(WS_CLOSE_UNAUTHORIZED, 'expired')
    expect(unauth.unauthorized).toBe(true)
    expect(unauth.message).toContain('1008: expired')

    const closed = classifyWsClose(1000, '')
    expect(closed.unauthorized).toBe(false)
    expect(closed.message).toBe('[closed]')

    expect(formatHttpErrorMessage(401, 'Unauthorized', '{"error":"bad token"}')).toContain(
      '401 Unauthorized',
    )
    expect(formatHttpErrorMessage(403, 'Forbidden', '{"reason":"branch mismatch"}')).toContain(
      'L5 lease: branch mismatch',
    )
  })
})
