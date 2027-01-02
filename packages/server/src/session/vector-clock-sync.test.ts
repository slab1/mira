import { describe, expect, test } from 'bun:test'
import { VectorClockSyncManager } from './vector-clock-sync.js'

describe('Vector-Clock Versioned State Rehydration (Gap 41)', () => {
  test('assigns monotonic sequences and replays missing events causally on client reconnect', () => {
    const sync = new VectorClockSyncManager()
    const sessionID = 'sess-sync'

    sync.appendEvent(sessionID, 'tool_start', { tool: 'edit' })
    sync.appendEvent(sessionID, 'tool_result', { status: 'success' })
    sync.appendEvent(sessionID, 'agent_thought', { text: 'Done' })

    expect(sync.getHeadSequence(sessionID)).toBe(3)

    // Client reconnects with last known sequence 1
    const missed = sync.rehydrateSince(sessionID, 1)
    expect(missed.length).toBe(2)
    expect(missed[0]?.sequence).toBe(2)
    expect(missed[1]?.sequence).toBe(3)
    expect(missed[0]?.type).toBe('tool_result')
  })
})
