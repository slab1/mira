import { describe, expect, test } from 'bun:test'
import {
  isTerminalStreamEvent,
  parseSseEventId,
  SSE_CONFORMANCE_VECTORS,
  TERMINAL_STREAM_STATUSES,
} from './sse'

describe('shared SSE contract', () => {
  test('parseSseEventId', () => {
    expect(parseSseEventId('')).toEqual({})
    expect(parseSseEventId('s1:5')).toEqual({ streamId: 's1', sequence: 5 })
    expect(parseSseEventId('a:b:7')).toEqual({ streamId: 'a:b', sequence: 7 })
    expect(parseSseEventId('s1:x')).toEqual({ streamId: 's1' })
    expect(parseSseEventId('s1:-1')).toEqual({ streamId: 's1' })
    expect(parseSseEventId('9')).toEqual({ sequence: 9 })
    expect(parseSseEventId('nope')).toEqual({})
  })

  test('isTerminalStreamEvent', () => {
    for (const s of TERMINAL_STREAM_STATUSES)
      expect(isTerminalStreamEvent('stream_status', { status: s })).toBe(true)
    expect(isTerminalStreamEvent('stream_status', { status: 'running' })).toBe(false)
    expect(isTerminalStreamEvent('finish', {})).toBe(true)
    expect(isTerminalStreamEvent('aborted', null)).toBe(true)
    expect(isTerminalStreamEvent('error', { terminal: true })).toBe(true)
    expect(isTerminalStreamEvent('error', { terminal: false })).toBe(false)
    expect(isTerminalStreamEvent('error', {})).toBe(false)
    expect(isTerminalStreamEvent('text_delta', {})).toBe(false)
  })

  test('vectors are well-formed and uniquely named', () => {
    const names = SSE_CONFORMANCE_VECTORS.map((v) => v.name)
    expect(new Set(names).size).toBe(names.length)
    for (const v of SSE_CONFORMANCE_VECTORS) {
      expect(v.frames.every((x) => x.endsWith('\n\n'))).toBe(true)
    }
  })
})
