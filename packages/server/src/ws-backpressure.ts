/**
 * Mira WebSocket fan-out backpressure / resilience.
 *
 * Bun server WS sockets expose getBufferedAmount() = bytes queued by send()
 * but not yet transmitted. A slow consumer (e.g. a phone on a flaky tunnel)
 * behind a fast producer can accumulate unbounded buffered bytes and OOM the
 * shared process, so we bound what a single socket may queue and let callers
 * evict any socket that falls too far behind. Mirrors the 1MB inbound frame cap.
 */

/** Largest single outbound frame we'll hand to a WS socket (matches 1MB inbound cap). */
export const WS_SEND_MAX_MESSAGE = 1_000_000

/** A socket whose unsent backlog exceeds this is judged too slow and evicted. */
export const WS_SEND_MAX_BUFFERED = 8_000_000

/** RFC 6455 application close code 1013 "try again later". */
export const WS_CLOSE_TOO_SLOW = 1013

/** Minimal structural view of a server-side WebSocket this module depends on. */
export interface BoundedSink {
  __active: boolean
  getBufferedAmount?(): number
  send(data: string): void
}

/**
 * Bounded send: returns false (instead of queueing unboundedly) when the
 * message is oversized OR the socket is too far behind. Call sites use a false
 * return as the signal to stop publishing to (and eventually evict) this socket.
 */
export function boundSend(ws: BoundedSink, data: string): boolean {
  if (!ws.__active) return false
  if (data.length > WS_SEND_MAX_MESSAGE) return false
  const buffered = ws.getBufferedAmount ? ws.getBufferedAmount() : 0
  if (buffered > WS_SEND_MAX_BUFFERED) return false
  try {
    ws.send(data)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Reactive Stream Backpressure, Token Bucket & Sampling (Gap 13)
// ---------------------------------------------------------------------------

/** Delivery priority used to shed load safely when a downstream client lags. */
export type StreamPriority = 'critical' | 'normal' | 'droppable'

/** Socket backpressure state derived from buffered bytes + token bucket level. */
export type BackpressureLevel = 'normal' | 'congested' | 'critical' | 'evict'

/** Result returned by `ReactiveBackpressureController.publish()`. */
export type BackpressureAction = 'sent' | 'batched' | 'sampled_drop' | 'dropped' | 'evict'

export interface BackpressureDecision {
  action: BackpressureAction
  level: BackpressureLevel
  priority: StreamPriority
  bufferedBytes: number
  droppedTotal: number
  sampledTotal: number
}

export interface ReactiveBackpressureConfig {
  /** Buffered bytes threshold where congestion sampling begins (default: 256KB). */
  highWaterMark?: number
  /** Buffered bytes threshold where all droppable events are shed (default: 2MB). */
  criticalWaterMark?: number
  /** Buffered bytes threshold triggering socket eviction (default: WS_SEND_MAX_BUFFERED = 8MB). */
  evictWaterMark?: number
  /** Per-socket token bucket refill rate in bytes/sec (default: 2MB/s). */
  maxBytesPerSec?: number
  /** Per-socket token bucket burst capacity in bytes (default: 1MB). */
  burstBytes?: number
  /** Under congestion, emit 1 of every N droppable chunks (default: 4). */
  sampleEveryN?: number
  /** Maximum bytes allowed in a coalesced batch frame (default: 64KB). */
  maxBatchBytes?: number
  /** Optional clock override for deterministic tests. */
  now?: () => number
  /** Optional callback fired when a congestion burst ends with dropped/sampled frames. */
  onBackpressureSummary?: (summary: {
    dropped: number
    sampled: number
    level: BackpressureLevel
    bufferedBytes: number
  }) => void
}

const DEFAULT_HIGH_WATER = 256_000
const DEFAULT_CRITICAL_WATER = 2_000_000
const DEFAULT_MAX_BYTES_PER_SEC = 2_000_000
const DEFAULT_BURST_BYTES = 1_000_000
const DEFAULT_SAMPLE_EVERY_N = 4
const DEFAULT_MAX_BATCH_BYTES = 64_000

const CRITICAL_EVENT_PATTERNS = [
  /^server\.error$/i,
  /^session\.(?:created|deleted|completed|failed|status|error|aborted)$/i,
  /^permission\./i,
  /^question\./i,
  /^circuit_breaker/i,
  /^hitl_/i,
  /^stream\.backpressure$/i,
  /^auth\./i,
]

const DROPPABLE_EVENT_PATTERNS = [
  /thought/i,
  /reasoning/i,
  /\.delta$/i,
  /part\.delta/i,
  /text\.chunk/i,
  /stream\.chunk/i,
  /ast\.update/i,
  /terminal\.output/i,
]

/**
 * Classify an event type so shedding policies preserve control/error/permission
 * events while safely sampling or dropping high-frequency thought/output chunks.
 */
export function classifyEventPriority(eventType?: string | null): StreamPriority {
  if (!eventType) return 'normal'
  for (const re of CRITICAL_EVENT_PATTERNS) {
    if (re.test(eventType)) return 'critical'
  }
  for (const re of DROPPABLE_EVENT_PATTERNS) {
    if (re.test(eventType)) return 'droppable'
  }
  return 'normal'
}

export interface BackpressureStats {
  level: BackpressureLevel
  bufferedBytes: number
  availableTokens: number
  sentCount: number
  droppedCount: number
  sampledCount: number
  batchedCount: number
  pendingBatchFrames: number
}

/**
 * Per-socket reactive backpressure wrapper combining:
 *  - High/critical/evict TCP send-buffer watermarks (`getBufferedAmount()`)
 *  - Byte-weighted token-bucket rate limiting
 *  - Priority-aware sampling & micro-batch coalescing for droppable chunks
 *  - Safe pass-through of critical control/error/permission frames
 */
export class ReactiveBackpressureController {
  private readonly highWaterMark: number
  private readonly criticalWaterMark: number
  private readonly evictWaterMark: number
  private readonly maxBytesPerSec: number
  private readonly burstBytes: number
  private readonly sampleEveryN: number
  private readonly maxBatchBytes: number
  private readonly now: () => number
  private readonly onBackpressureSummary?: ReactiveBackpressureConfig['onBackpressureSummary']

  private tokens: number
  private lastRefillMs: number
  private droppableSeenSinceCongestion = 0
  private pendingBatch: string[] = []
  private pendingBatchBytes = 0

  private sentCount = 0
  private droppedCount = 0
  private sampledCount = 0
  private batchedCount = 0
  private lastLevel: BackpressureLevel = 'normal'
  private burstDropped = 0
  private burstSampled = 0

  constructor(private readonly sink: BoundedSink, config: ReactiveBackpressureConfig = {}) {
    this.highWaterMark = Math.max(1, config.highWaterMark ?? DEFAULT_HIGH_WATER)
    this.criticalWaterMark = Math.max(
      this.highWaterMark,
      config.criticalWaterMark ?? DEFAULT_CRITICAL_WATER,
    )
    this.evictWaterMark = Math.max(
      this.criticalWaterMark,
      config.evictWaterMark ?? WS_SEND_MAX_BUFFERED,
    )
    this.maxBytesPerSec = Math.max(1, config.maxBytesPerSec ?? DEFAULT_MAX_BYTES_PER_SEC)
    this.burstBytes = Math.max(1, config.burstBytes ?? DEFAULT_BURST_BYTES)
    this.sampleEveryN = Math.max(2, Math.floor(config.sampleEveryN ?? DEFAULT_SAMPLE_EVERY_N))
    this.maxBatchBytes = Math.max(1_024, config.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES)
    this.now = config.now ?? Date.now
    this.onBackpressureSummary = config.onBackpressureSummary

    this.tokens = this.burstBytes
    this.lastRefillMs = this.now()
  }

  private refill(): void {
    const t = this.now()
    const elapsedSec = Math.max(0, (t - this.lastRefillMs) / 1000)
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.burstBytes, this.tokens + elapsedSec * this.maxBytesPerSec)
      this.lastRefillMs = t
    }
  }

  private currentBuffered(): number {
    return this.sink.getBufferedAmount ? this.sink.getBufferedAmount() : 0
  }

  private evaluateLevel(bufferedBytes: number): BackpressureLevel {
    if (!this.sink.__active || bufferedBytes > this.evictWaterMark) return 'evict'
    if (bufferedBytes >= this.criticalWaterMark) return 'critical'
    if (bufferedBytes >= this.highWaterMark) return 'congested'
    return 'normal'
  }

  private maybeNotifyRecovery(newLevel: BackpressureLevel, bufferedBytes: number): void {
    if (
      this.lastLevel !== 'normal' &&
      newLevel === 'normal' &&
      (this.burstDropped > 0 || this.burstSampled > 0)
    ) {
      this.onBackpressureSummary?.({
        dropped: this.burstDropped,
        sampled: this.burstSampled,
        level: newLevel,
        bufferedBytes,
      })
      this.burstDropped = 0
      this.burstSampled = 0
      this.droppableSeenSinceCongestion = 0
    }
    this.lastLevel = newLevel
  }

  /**
   * Enqueue a serialized event frame with priority-aware backpressure control.
   */
  publish(
    data: string,
    opts?: { eventType?: string | null; priority?: StreamPriority; allowBatch?: boolean },
  ): BackpressureDecision {
    this.refill()
    const priority = opts?.priority ?? classifyEventPriority(opts?.eventType)
    const bufferedBytes = this.currentBuffered()
    const level = this.evaluateLevel(bufferedBytes)
    const size = data.length

    if (level === 'evict' || size > WS_SEND_MAX_MESSAGE) {
      return {
        action: 'evict',
        level: 'evict',
        priority,
        bufferedBytes,
        droppedTotal: this.droppedCount,
        sampledTotal: this.sampledCount,
      }
    }

    this.maybeNotifyRecovery(level, bufferedBytes)

    // Critical events always bypass rate-limiting & sampling (subject to hard evict cap).
    if (priority === 'critical') {
      const ok = boundSend(this.sink, data)
      if (!ok) {
        return {
          action: 'evict',
          level: 'evict',
          priority,
          bufferedBytes,
          droppedTotal: this.droppedCount,
          sampledTotal: this.sampledCount,
        }
      }
      this.sentCount++
      this.tokens = Math.max(0, this.tokens - size)
      return {
        action: 'sent',
        level,
        priority,
        bufferedBytes,
        droppedTotal: this.droppedCount,
        sampledTotal: this.sampledCount,
      }
    }

    // In critical buffer state, drop all droppable thought/chunk events.
    if (level === 'critical' && priority === 'droppable') {
      this.droppedCount++
      this.burstDropped++
      return {
        action: 'dropped',
        level,
        priority,
        bufferedBytes,
        droppedTotal: this.droppedCount,
        sampledTotal: this.sampledCount,
      }
    }

    // Under congestion or exhausted token bucket, sample droppable chunks (keep 1 in N).
    const bucketLow = this.tokens < size
    if (priority === 'droppable' && (level === 'congested' || bucketLow)) {
      this.droppableSeenSinceCongestion++
      const keep = this.droppableSeenSinceCongestion % this.sampleEveryN === 1
      if (!keep) {
        this.sampledCount++
        this.burstSampled++
        return {
          action: 'sampled_drop',
          level,
          priority,
          bufferedBytes,
          droppedTotal: this.droppedCount,
          sampledTotal: this.sampledCount,
        }
      }
    }

    // Optional micro-batch coalescing for droppable frames
    if (opts?.allowBatch && priority === 'droppable') {
      if (this.pendingBatchBytes + size > this.maxBatchBytes) {
        const flushed = this.flush()
        if (!flushed) {
          return {
            action: 'evict',
            level: 'evict',
            priority,
            bufferedBytes: this.currentBuffered(),
            droppedTotal: this.droppedCount,
            sampledTotal: this.sampledCount,
          }
        }
      }
      this.pendingBatch.push(data)
      this.pendingBatchBytes += size
      this.batchedCount++
      return {
        action: 'batched',
        level,
        priority,
        bufferedBytes,
        droppedTotal: this.droppedCount,
        sampledTotal: this.sampledCount,
      }
    }

    // Normal/congested send if within byte budget (or normal priority guaranteed below critical)
    if (bucketLow && priority === 'droppable') {
      this.droppedCount++
      this.burstDropped++
      return {
        action: 'dropped',
        level,
        priority,
        bufferedBytes,
        droppedTotal: this.droppedCount,
        sampledTotal: this.sampledCount,
      }
    }

    const ok = boundSend(this.sink, data)
    if (!ok) {
      return {
        action: 'evict',
        level: 'evict',
        priority,
        bufferedBytes,
        droppedTotal: this.droppedCount,
        sampledTotal: this.sampledCount,
      }
    }
    this.sentCount++
    this.tokens = Math.max(0, this.tokens - size)
    return {
      action: 'sent',
      level,
      priority,
      bufferedBytes,
      droppedTotal: this.droppedCount,
      sampledTotal: this.sampledCount,
    }
  }

  /**
   * Flush any coalesced droppable frames as a single `stream.batch` envelope.
   * Returns false if the socket should be evicted.
   */
  flush(): boolean {
    if (this.pendingBatch.length === 0) return true
    const frames = this.pendingBatch
    this.pendingBatch = []
    this.pendingBatchBytes = 0
    const envelope = JSON.stringify({
      type: 'stream.batch',
      count: frames.length,
      items: frames,
      timestamp: this.now(),
    })
    if (envelope.length > WS_SEND_MAX_MESSAGE) {
      // Fallback: send individually within bounds
      for (const f of frames) {
        if (!boundSend(this.sink, f)) return false
        this.sentCount++
      }
      return true
    }
    if (!boundSend(this.sink, envelope)) return false
    this.sentCount++
    this.tokens = Math.max(0, this.tokens - envelope.length)
    return true
  }

  stats(): BackpressureStats {
    this.refill()
    const bufferedBytes = this.currentBuffered()
    return {
      level: this.evaluateLevel(bufferedBytes),
      bufferedBytes,
      availableTokens: Math.floor(this.tokens),
      sentCount: this.sentCount,
      droppedCount: this.droppedCount,
      sampledCount: this.sampledCount,
      batchedCount: this.batchedCount,
      pendingBatchFrames: this.pendingBatch.length,
    }
  }
}
