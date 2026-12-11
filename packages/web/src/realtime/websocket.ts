// @ts-nocheck
/**
 * WebSocket Dedicated Layer — centralized realtime handling.
 *
 * Architecture:
 *   WebSocket Client → Event Decoder → Event Validation → Event Store → UI
 *
 * Handles: reconnect, backoff, authentication, heartbeat, stale connections,
 * event ordering, duplicate events, missed events, resynchronization.
 */

import { deduplicate, detectGaps, createEvent, type ReconciledEvent } from '../state/reconciliation'
import { getWsUrl, getToken, ensureToken } from '../api/client'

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

export type ConnectionState = 'connecting' | 'open' | 'closing' | 'closed' | 'error'

export class RealtimeLayer {
  private ws: WebSocket | null = null
  private config: WebSocketConfig
  private reconnectAttempts = 0
  /** Set by disconnect(); suppresses the auto-reconnect that ws.close() would otherwise arm. */
  private intentionallyClosed = false
  private heartbeatTimer: number | null = null
  private reconnectTimer: number | null = null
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
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return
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
      sock.onmessage = (e) => {
        if (this.ws !== sock) return
        this.handleMessage(e)
      }
      sock.onclose = () => {
        if (this.ws !== sock) return
        this.ws = null
        this.handleClose()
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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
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
    this.listeners.get(eventType)!.add(handler as (event: DecodedEvent) => void)
    return () => {
      this.listeners.get(eventType)?.delete(handler as (event: DecodedEvent) => void)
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
      if (!token || token === 'dev-local-token-not-secret') {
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
    try {
      const raw = JSON.parse(e.data as string) as {
        type?: string
        payload?: unknown
        sequence?: number
        timestamp?: number
      }
      if (!raw.type) return

      const hasServerSeq = typeof raw.sequence === 'number' && Number.isFinite(raw.sequence)
      if (hasServerSeq && raw.sequence > 0 && raw.sequence < this.lastServerSequence) {
        // Server restarted and reset its monotonic sequence counter
        const prev = this.lastServerSequence
        this.eventStore = []
        this.sequenceCounter = raw.sequence
        this.lastServerSequence = raw.sequence
        this.lastReportedGapSeq = 0
        this.emitGap({
          expected: prev + 1,
          received: raw.sequence,
          missing: [],
          reset: true,
        })
      } else if (
        hasServerSeq &&
        raw.type === 'server.heartbeat' &&
        raw.sequence > this.lastServerSequence &&
        this.lastServerSequence > 0
      ) {
        const prev = this.lastServerSequence
        const missing: number[] = []
        for (let s = prev + 1; s <= raw.sequence; s++) missing.push(s)
        this.lastServerSequence = raw.sequence
        this.sequenceCounter = Math.max(this.sequenceCounter, raw.sequence)
        this.lastReportedGapSeq = Math.max(this.lastReportedGapSeq, raw.sequence)
        this.emitGap({
          expected: prev + 1,
          received: raw.sequence,
          missing,
          reset: false,
        })
      }

      const event: DecodedEvent = {
        type: raw.type,
        payload: raw.payload ?? {},
        sequence: hasServerSeq ? raw.sequence : ++this.sequenceCounter,
        timestamp: raw.timestamp ?? Date.now(),
      }

      if (hasServerSeq && raw.sequence > this.lastServerSequence) {
        this.lastServerSequence = raw.sequence
      }
      this.sequenceCounter = Math.max(this.sequenceCounter, event.sequence)
      this._lastEventAt = event.timestamp

      if (event.sequence > 0 && raw.type !== 'server.heartbeat' && raw.type !== 'server.sync') {
        const reconciled = createEvent('websocket', event.payload, event.sequence, event.timestamp)
        // Cap the event store at 500 entries to prevent unbounded memory growth
        const merged = deduplicate([...this.eventStore, reconciled])
        this.eventStore = merged.length > 500 ? merged.slice(merged.length - 500) : merged

        const gaps = detectGaps(this.eventStore).filter((seq) => seq > this.lastReportedGapSeq)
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
    } catch (err) {
      console.error('[realtime] failed to decode event:', err)
    }
  }

  private handleClose(): void {
    this._connectionState = 'closed'
    this.stopHeartbeat()
    this.scheduleReconnect()
  }

  private handleError(): void {
    this._connectionState = 'error'
    this.stopHeartbeat()
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.intentionallyClosed) return
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.reconnectAttempts >= this.config.maxReconnectAttempts) {
      console.warn('[realtime] max reconnect attempts reached')
      return
    }
    this.reconnectAttempts++
    const backoff =
      this.config.reconnectIntervalMs * Math.pow(1.5, Math.min(this.reconnectAttempts - 1, 8))
    const delay = Math.min(backoff, 30000)
    this.reconnectTimer = window.setTimeout(() => this.connect(), delay)
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = window.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }))
      }
    }, this.config.heartbeatIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }
}

export function createRealtimeLayer(config?: Partial<WebSocketConfig>): RealtimeLayer {
  return new RealtimeLayer(config)
}
