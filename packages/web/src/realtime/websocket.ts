/**
 * WebSocket Dedicated Layer — centralized realtime handling.
 *
 * Architecture:
 *   WebSocket Client → Event Decoder → Event Validation → Event Store → UI
 *
 * Handles: reconnect, backoff, authentication, heartbeat, stale connections,
 * event ordering, duplicate events, missed events, resynchronization, and
 * fail-closed 1008 unauthorized handling.
 */

import { deduplicate, detectGaps, createEvent, type ReconciledEvent } from '../state/reconciliation'
import { getWsUrl, getToken, ensureToken } from '../api/client'
import {
  MAX_REPORTED_WS_GAPS,
  WS_CLOSE_UNAUTHORIZED,
  boundedMissingSequences,
  safeParseWsServerEvent,
} from './ws-contract'

export interface GapInfo {
  expected: number
  received: number
  missing: number[]
  reset: boolean
}

export interface WebSocketConfig {
  url: string
  reconnectIntervalMs: number
  maxReconnectAttempts: number
  heartbeatIntervalMs: number
  heartbeatTimeoutMs: number
  onGap?: (info: GapInfo) => void
  onUnauthorized?: (reason?: string) => void
}

const DEFAULT_CONFIG: WebSocketConfig = {
  url: '',
  reconnectIntervalMs: 1000,
  maxReconnectAttempts: Infinity,
  heartbeatIntervalMs: 30000,
  heartbeatTimeoutMs: 10000,
}

export interface DecodedEvent<T = unknown> {
  type: string
  payload: T
  sequence: number
  timestamp: number
}

export type ConnectionState = 'connecting' | 'open' | 'closing' | 'closed' | 'error' | 'unauthorized'

type TimerHandle = ReturnType<typeof globalThis.setTimeout>

export class RealtimeLayer {
  private ws: WebSocket | null = null
  private config: WebSocketConfig
  private reconnectAttempts = 0
  private authRefreshAttempted = false
  /** Set by disconnect() or terminal 1008; suppresses auto-reconnect. */
  private intentionallyClosed = false
  private heartbeatTimer: TimerHandle | null = null
  private reconnectTimer: TimerHandle | null = null
  private eventStore: ReconciledEvent[] = []
  private sequenceCounter = 0
  private lastServerSequence = 0
  private lastReportedGapSeq = 0
  private listeners = new Map<string, Set<(event: DecodedEvent) => void>>()
  private gapListeners = new Set<(info: GapInfo) => void>()

  private _connectionState: ConnectionState = 'closed'
  private _lastEventAt = 0

  constructor(config: Partial<WebSocketConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    if (config.onGap) {
      this.gapListeners.add(config.onGap)
    }
  }

  connect(): void {
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return
    }
    this.intentionallyClosed = false
    this._connectionState = 'connecting'
    try {
      const targetUrl = this.config.url || getWsUrl()
      const sock = new WebSocket(targetUrl)
      this.ws = sock
      sock.onopen = () => {
        if (this.ws !== sock) return
        void this.handleOpen(sock)
      }
      sock.onmessage = (e: MessageEvent) => {
        if (this.ws !== sock) return
        this.handleMessage(e)
      }
      sock.onclose = (ev: CloseEvent) => {
        if (this.ws !== sock) return
        this.ws = null
        void this.handleClose(ev)
      }
      sock.onerror = () => {
        if (this.ws !== sock) return
        this.handleError()
      }
    } catch {
      this._connectionState = 'error'
      this.scheduleReconnect()
    }
  }

  disconnect(): void {
    this.intentionallyClosed = true
    this.authRefreshAttempted = false
    if (this.reconnectTimer !== null) {
      globalThis.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.stopHeartbeat()
    const old = this.ws
    this.ws = null
    if (old) {
      old.onopen = null
      old.onmessage = null
      old.onclose = null
      old.onerror = null
      try {
        old.close()
      } catch {}
    }
    this._connectionState = 'closed'
  }

  subscribe<T>(eventType: string, handler: (event: DecodedEvent<T>) => void): () => void {
    if (!this.listeners.has(eventType)) {
      this.listeners.set(eventType, new Set())
    }
    const castHandler = handler as (event: DecodedEvent) => void
    this.listeners.get(eventType)!.add(castHandler)
    return () => {
      this.listeners.get(eventType)?.delete(castHandler)
    }
  }

  onGap(handler: (info: GapInfo) => void): () => void {
    this.gapListeners.add(handler)
    return () => {
      this.gapListeners.delete(handler)
    }
  }

  getConnectionState(): ConnectionState {
    return this._connectionState
  }

  getLastEventAt(): number {
    return this._lastEventAt
  }

  getEventStore(): ReconciledEvent[] {
    return [...this.eventStore]
  }

  private emitGap(info: GapInfo): void {
    for (const h of this.gapListeners) {
      try {
        h(info)
      } catch (err) {
        console.error('[realtime] gap handler error:', err)
      }
    }
  }

  private async handleOpen(sock: WebSocket): Promise<void> {
    if (this.ws !== sock) return
    this._connectionState = 'open'
    this.reconnectAttempts = 0
    try {
      let token = getToken()
      if (!token) {
        token = await ensureToken().catch(() => '')
      }
      if (this.ws !== sock) return
      if (token && sock.readyState === WebSocket.OPEN) {
        sock.send(JSON.stringify({ type: 'auth', token }))
        if (this.lastServerSequence > 0) {
          sock.send(JSON.stringify({ type: 'sync', sinceSequence: this.lastServerSequence }))
        }
      }
    } catch {}
    if (this.ws === sock) this.startHeartbeat()
  }

  private handleMessage(e: MessageEvent): void {
    const parsed = safeParseWsServerEvent(e?.data)
    if (!parsed.ok) {
      return
    }
    const raw = parsed.data
    if (raw.type !== 'server.heartbeat') {
      this.authRefreshAttempted = false
    }

    const seq = raw.sequence
    const hasServerSeq = typeof seq === 'number' && Number.isFinite(seq)
    if (hasServerSeq && seq > 0 && seq < this.lastServerSequence) {
      // Server restarted and reset its monotonic sequence counter
      const prev = this.lastServerSequence
      this.eventStore = []
      this.sequenceCounter = seq
      this.lastServerSequence = seq
      this.lastReportedGapSeq = 0
      this.emitGap({
        expected: prev + 1,
        received: seq,
        missing: [],
        reset: true,
      })
    } else if (
      hasServerSeq &&
      raw.type === 'server.heartbeat' &&
      seq > this.lastServerSequence &&
      this.lastServerSequence > 0
    ) {
      const prev = this.lastServerSequence
      const missing = boundedMissingSequences(prev, seq, true, MAX_REPORTED_WS_GAPS)
      this.lastServerSequence = seq
      this.sequenceCounter = Math.max(this.sequenceCounter, seq)
      this.lastReportedGapSeq = Math.max(this.lastReportedGapSeq, seq)
      this.emitGap({
        expected: prev + 1,
        received: seq,
        missing,
        reset: false,
      })
    }

    const event: DecodedEvent = {
      type: raw.type,
      payload: raw.payload ?? {},
      sequence: hasServerSeq ? seq : ++this.sequenceCounter,
      timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
    }

    if (hasServerSeq && seq > this.lastServerSequence) {
      this.lastServerSequence = seq
    }
    this.sequenceCounter = Math.max(this.sequenceCounter, event.sequence)
    this._lastEventAt = event.timestamp

    if (event.sequence > 0 && raw.type !== 'server.heartbeat' && raw.type !== 'server.sync') {
      const reconciled = createEvent('websocket', event.payload, event.sequence, event.timestamp)
      // Cap the event store at 500 entries to prevent unbounded memory growth
      const merged = deduplicate([...this.eventStore, reconciled])
      this.eventStore = merged.length > 500 ? merged.slice(merged.length - 500) : merged

      const gaps = detectGaps(this.eventStore, MAX_REPORTED_WS_GAPS).filter(
        (missingSeq) => missingSeq > this.lastReportedGapSeq,
      )
      if (gaps.length > 0) {
        this.lastReportedGapSeq = gaps[gaps.length - 1]
        console.warn(`[realtime] detected ${gaps.length} missed events:`, gaps)
        if (this.ws?.readyState === WebSocket.OPEN) {
          try {
            this.ws.send(JSON.stringify({ type: 'sync', sinceSequence: gaps[0] - 1 }))
          } catch {}
        }
        this.emitGap({
          expected: gaps[0],
          received: event.sequence,
          missing: gaps,
          reset: false,
        })
      }
    }

    this.listeners.get(event.type)?.forEach((h) => h(event))
    this.listeners.get('*')?.forEach((h) => h(event))
  }

  private async handleClose(ev?: CloseEvent): Promise<void> {
    this.stopHeartbeat()
    if (this.intentionallyClosed) {
      this._connectionState = 'closed'
      return
    }
    if (ev?.code === WS_CLOSE_UNAUTHORIZED) {
      if (!this.authRefreshAttempted) {
        this.authRefreshAttempted = true
        const refreshed = await ensureToken().catch(() => '')
        if (this.intentionallyClosed) return
        if (refreshed) {
          this.scheduleReconnect()
          return
        }
      }
      this._connectionState = 'unauthorized'
      this.intentionallyClosed = true
      this.config.onUnauthorized?.(ev.reason)
      return
    }
    this._connectionState = 'closed'
    this.scheduleReconnect()
  }

  private handleError(): void {
    // Error is typically followed immediately by `close`, which owns reconnect
    // scheduling to avoid double-incrementing attempts or racing timers.
    this._connectionState = 'error'
    this.stopHeartbeat()
  }

  private scheduleReconnect(): void {
    if (this.intentionallyClosed) return
    if (this.reconnectTimer !== null) {
      globalThis.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.reconnectAttempts >= this.config.maxReconnectAttempts) {
      console.warn('[realtime] max reconnect attempts reached')
      return
    }
    this.reconnectAttempts++
    const backoff =
      this.config.reconnectIntervalMs * Math.pow(1.5, Math.min(this.reconnectAttempts - 1, 8))
    const delay = Math.min(backoff, 30000)
    this.reconnectTimer = globalThis.setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = globalThis.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }))
      }
    }, this.config.heartbeatIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      globalThis.clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }
}

export function createRealtimeLayer(config?: Partial<WebSocketConfig>): RealtimeLayer {
  return new RealtimeLayer(config)
}
