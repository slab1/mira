import { describe, expect, test } from 'bun:test'
import { EMPTY_LIVE_SNAPSHOT as E, nextLiveStatus } from '../components/liveStatus'

describe('nextLiveStatus', () => {
  test('announces start, completion and stop', () => {
    expect(nextLiveStatus(E, { ...E, streaming: true })).toBe('Mira is responding')
    expect(nextLiveStatus({ ...E, streaming: true }, E)).toBe('Response complete')
    expect(nextLiveStatus({ ...E, streaming: true }, { ...E, stoppedByUser: true })).toBe(
      'Stopped by user',
    )
  })
  test('approval and question prompts are announced once', () => {
    const asked = { ...E, streaming: true, permissionTools: ['bash'] }
    expect(nextLiveStatus({ ...E, streaming: true }, asked)).toBe('Permission required for bash')
    expect(nextLiveStatus(asked, asked)).toBeNull()
    const q = { ...E, streaming: true, questionId: 'q1' }
    expect(nextLiveStatus({ ...E, streaming: true }, q)).toBe('Mira needs your input')
    expect(nextLiveStatus(q, q)).toBeNull()
  })
  test('a blocking prompt wins over simultaneous status changes', () => {
    const cur = { ...E, streaming: false, questionId: 'q1' }
    expect(nextLiveStatus({ ...E, streaming: true }, cur)).toBe('Mira needs your input')
  })
  test('stream loss is announced, other errors are not', () => {
    expect(nextLiveStatus(E, { ...E, errorCode: 'STREAM_RECOVERY_EXHAUSTED' })).toBe(
      'Stream connection lost',
    )
    expect(nextLiveStatus(E, { ...E, errorCode: 'NO_API_KEY' })).toBeNull()
  })
  test('no announcement for unchanged state (no per-delta chatter)', () => {
    const s = { ...E, streaming: true }
    expect(nextLiveStatus(s, { ...s })).toBeNull()
  })
})
