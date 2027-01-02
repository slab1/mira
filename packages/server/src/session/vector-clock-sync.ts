/**
 * Vector-Clock Versioned State Rehydration & Event Sequence Ordering (Gap 41)
 *
 * Resolves asynchronous client-server sync race conditions:
 *  1. Assigns monotonically increasing sequence numbers (vector clocks) to all state mutations.
 *  2. Buffers incoming delta events and replays them strictly in causal order on client reconnect.
 */

export interface VersionedEvent {
  sequence: number
  sessionId: string
  type: string
  payload: unknown
  timestamp: number
}

export class VectorClockSyncManager {
  private readonly eventLog = new Map<string, VersionedEvent[]>() // sessionId -> events
  private readonly headSequences = new Map<string, number>() // sessionId -> current seq

  appendEvent(sessionId: string, type: string, payload: unknown): VersionedEvent {
    const seq = (this.headSequences.get(sessionId) ?? 0) + 1
    this.headSequences.set(sessionId, seq)

    const ev: VersionedEvent = {
      sequence: seq,
      sessionId,
      type,
      payload,
      timestamp: Date.now(),
    }

    let log = this.eventLog.get(sessionId)
    if (!log) {
      log = []
      this.eventLog.set(sessionId, log)
    }
    log.push(ev)
    return ev
  }

  /**
   * Replay missing events strictly in causal order since client's last known sequence.
   */
  rehydrateSince(sessionId: string, clientLastSeq: number): VersionedEvent[] {
    const log = this.eventLog.get(sessionId) ?? []
    return log.filter((e) => e.sequence > clientLastSeq).sort((a, b) => a.sequence - b.sequence)
  }

  getHeadSequence(sessionId: string): number {
    return this.headSequences.get(sessionId) ?? 0
  }
}
