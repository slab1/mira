/**
 * Global Distributed Token Bucket & Adaptive Backoff Queue (Gap 16)
 *
 * Prevents 429 rate-limit cascades across concurrent agent swarms and worker
 * threads by coordinating provider/tenant/model request budgets globally:
 *  1. Pluggable atomic store (`InMemoryRateLimitStore` for single-node or
 *     `RedisRateLimitStore` for multi-node deployments).
 *  2. Shared token bucket refill/consume with per-scope capacity & refill rate.
 *  3. Adaptive AIMD backoff & shared `Retry-After` cooldown window when an
 *     upstream provider returns 429 — preventing thundering-herd retries.
 *  4. Bounded priority waiting queue respecting `maxWaitMs`, jittered backoff,
 *     and `AbortSignal` cancellation.
 */

export interface BucketConsumeResult {
  allowed: boolean
  remainingTokens: number
  retryAfterMs: number
  cooldownActive: boolean
}

export interface RateLimitScopeConfig {
  /** Maximum burst tokens in the shared bucket. */
  capacity: number
  /** Nominal refill rate (tokens per second). */
  refillPerSec: number
  /** Minimum multiplicative floor for adaptive AIMD throttling (default: 0.1). */
  minRateMultiplier?: number
}

export interface BucketState {
  tokens: number
  lastRefillMs: number
  /** Adaptive multiplier applied to nominal refill rate in [minRateMultiplier, 1.0]. */
  rateMultiplier: number
  /** Shared upstream 429 cooldown deadline (epoch ms). */
  cooldownUntilMs: number
}

export interface DistributedRateLimitStore {
  /** Atomically consume `tokens` from `scopeKey` or return the wait duration. */
  tryConsume(
    scopeKey: string,
    tokens: number,
    config: RateLimitScopeConfig,
    nowMs: number,
  ): Promise<BucketConsumeResult>
  /** Record an upstream 429 response, opening a shared cooldown and reducing rate. */
  recordRateLimit(
    scopeKey: string,
    config: RateLimitScopeConfig,
    retryAfterMs: number,
    nowMs: number,
  ): Promise<BucketState>
  /** Record a successful upstream call to gradually recover effective rate. */
  recordSuccess(
    scopeKey: string,
    config: RateLimitScopeConfig,
    nowMs: number,
  ): Promise<BucketState>
  getState(scopeKey: string): Promise<BucketState | null>
}

function defaultState(config: RateLimitScopeConfig, nowMs: number): BucketState {
  return {
    tokens: config.capacity,
    lastRefillMs: nowMs,
    rateMultiplier: 1.0,
    cooldownUntilMs: 0,
  }
}

function refillState(state: BucketState, config: RateLimitScopeConfig, nowMs: number): void {
  const elapsedSec = Math.max(0, (nowMs - state.lastRefillMs) / 1000)
  if (elapsedSec > 0) {
    const effectiveRate = config.refillPerSec * state.rateMultiplier
    state.tokens = Math.min(config.capacity, state.tokens + elapsedSec * effectiveRate)
    state.lastRefillMs = nowMs
  }
}

/**
 * Single-process atomic store (safe for concurrent async callers in Bun/Node).
 */
export class InMemoryRateLimitStore implements DistributedRateLimitStore {
  private readonly states = new Map<string, BucketState>()

  async tryConsume(
    scopeKey: string,
    tokens: number,
    config: RateLimitScopeConfig,
    nowMs: number,
  ): Promise<BucketConsumeResult> {
    const state = this.states.get(scopeKey) ?? defaultState(config, nowMs)
    this.states.set(scopeKey, state)
    refillState(state, config, nowMs)

    if (state.cooldownUntilMs > nowMs) {
      return {
        allowed: false,
        remainingTokens: Math.floor(state.tokens),
        retryAfterMs: Math.ceil(state.cooldownUntilMs - nowMs),
        cooldownActive: true,
      }
    }

    if (state.tokens >= tokens) {
      state.tokens -= tokens
      return {
        allowed: true,
        remainingTokens: Math.floor(state.tokens),
        retryAfterMs: 0,
        cooldownActive: false,
      }
    }

    const effectiveRate = Math.max(0.001, config.refillPerSec * state.rateMultiplier)
    const deficit = tokens - state.tokens
    return {
      allowed: false,
      remainingTokens: Math.floor(state.tokens),
      retryAfterMs: Math.ceil((deficit / effectiveRate) * 1000),
      cooldownActive: false,
    }
  }

  async recordRateLimit(
    scopeKey: string,
    config: RateLimitScopeConfig,
    retryAfterMs: number,
    nowMs: number,
  ): Promise<BucketState> {
    const state = this.states.get(scopeKey) ?? defaultState(config, nowMs)
    refillState(state, config, nowMs)
    const floor = Math.max(0.05, Math.min(1, config.minRateMultiplier ?? 0.1))
    // AIMD multiplicative decrease on 429 cascade signal
    state.rateMultiplier = Math.max(floor, state.rateMultiplier * 0.5)
    state.cooldownUntilMs = Math.max(state.cooldownUntilMs, nowMs + Math.max(100, retryAfterMs))
    state.tokens = 0
    this.states.set(scopeKey, state)
    return { ...state }
  }

  async recordSuccess(
    scopeKey: string,
    config: RateLimitScopeConfig,
    nowMs: number,
  ): Promise<BucketState> {
    const state = this.states.get(scopeKey) ?? defaultState(config, nowMs)
    refillState(state, config, nowMs)
    // Gentle additive recovery once upstream calls succeed again
    if (state.cooldownUntilMs <= nowMs) {
      state.rateMultiplier = Math.min(1.0, state.rateMultiplier + 0.05)
    }
    this.states.set(scopeKey, state)
    return { ...state }
  }

  async getState(scopeKey: string): Promise<BucketState | null> {
    const s = this.states.get(scopeKey)
    return s ? { ...s } : null
  }
}

/** Minimal Redis adapter compatible with ioredis/node-redis/Bun Redis clients. */
export interface RedisRateLimitClient {
  evalTokenBucket(
    key: string,
    tokens: number,
    capacity: number,
    refillPerSec: number,
    minRateMultiplier: number,
    nowMs: number,
  ): Promise<BucketConsumeResult>
  getJson(key: string): Promise<BucketState | null>
  setJson(key: string, value: BucketState, ttlMs: number): Promise<void>
}

export class RedisRateLimitStore implements DistributedRateLimitStore {
  constructor(
    private readonly client: RedisRateLimitClient,
    private readonly keyPrefix = 'mira:rl:',
    private readonly ttlMs = 300_000,
  ) {}

  private key(scopeKey: string): string {
    return `${this.keyPrefix}${scopeKey}`
  }

  async tryConsume(
    scopeKey: string,
    tokens: number,
    config: RateLimitScopeConfig,
    nowMs: number,
  ): Promise<BucketConsumeResult> {
    return this.client.evalTokenBucket(
      this.key(scopeKey),
      tokens,
      config.capacity,
      config.refillPerSec,
      config.minRateMultiplier ?? 0.1,
      nowMs,
    )
  }

  async recordRateLimit(
    scopeKey: string,
    config: RateLimitScopeConfig,
    retryAfterMs: number,
    nowMs: number,
  ): Promise<BucketState> {
    const k = this.key(scopeKey)
    const state = (await this.client.getJson(k)) ?? defaultState(config, nowMs)
    const floor = Math.max(0.05, Math.min(1, config.minRateMultiplier ?? 0.1))
    state.rateMultiplier = Math.max(floor, state.rateMultiplier * 0.5)
    state.cooldownUntilMs = Math.max(state.cooldownUntilMs, nowMs + Math.max(100, retryAfterMs))
    state.tokens = 0
    state.lastRefillMs = nowMs
    await this.client.setJson(k, state, Math.max(this.ttlMs, retryAfterMs + 60_000))
    return state
  }

  async recordSuccess(
    scopeKey: string,
    config: RateLimitScopeConfig,
    nowMs: number,
  ): Promise<BucketState> {
    const k = this.key(scopeKey)
    const state = (await this.client.getJson(k)) ?? defaultState(config, nowMs)
    if (state.cooldownUntilMs <= nowMs) {
      state.rateMultiplier = Math.min(1.0, state.rateMultiplier + 0.05)
    }
    await this.client.setJson(k, state, this.ttlMs)
    return state
  }

  async getState(scopeKey: string): Promise<BucketState | null> {
    return this.client.getJson(this.key(scopeKey))
  }
}

export interface AcquireOptions {
  tokens?: number
  /** Max time to wait in queue before rejecting with rate-limit timeout (default: 0). */
  maxWaitMs?: number
  /** Higher priority callers are dequeued first (default: 0). */
  priority?: number
  signal?: AbortSignal
}

export interface DistributedLimiterOptions {
  store?: DistributedRateLimitStore
  defaultConfig?: RateLimitScopeConfig
  /** Max queued waiters per scope before shedding load (default: 64). */
  maxQueueDepth?: number
  /** Max jitter added to adaptive backoff waits in ms (default: 50). */
  jitterMs?: number
  now?: () => number
}

interface QueueEntry {
  priority: number
  enqueuedAt: number
  tokens: number
  deadline: number
  signal?: AbortSignal
  resolve: (res: BucketConsumeResult) => void
  reject: (err: Error) => void
}

const DEFAULT_SCOPE_CONFIG: RateLimitScopeConfig = {
  capacity: 20,
  refillPerSec: 10,
  minRateMultiplier: 0.1,
}

export class RateLimitQueueError extends Error {
  readonly status = 429
  readonly retryable = true
  constructor(message: string, readonly retryAfterMs: number) {
    super(message)
    this.name = 'RateLimitQueueError'
  }
}

/**
 * Global coordinator combining shared token buckets, AIMD adaptive cooldowns,
 * and bounded priority queuing across concurrent agent sessions.
 */
export class DistributedTokenBucketLimiter {
  private readonly store: DistributedRateLimitStore
  private readonly defaultConfig: RateLimitScopeConfig
  private readonly scopeConfigs = new Map<string, RateLimitScopeConfig>()
  private readonly queues = new Map<string, QueueEntry[]>()
  private readonly pumping = new Set<string>()
  private readonly maxQueueDepth: number
  private readonly jitterMs: number
  private readonly now: () => number

  constructor(opts: DistributedLimiterOptions = {}) {
    this.store = opts.store ?? new InMemoryRateLimitStore()
    this.defaultConfig = opts.defaultConfig ?? DEFAULT_SCOPE_CONFIG
    this.maxQueueDepth = Math.max(1, opts.maxQueueDepth ?? 64)
    this.jitterMs = Math.max(0, opts.jitterMs ?? 50)
    this.now = opts.now ?? Date.now
  }

  configureScope(scopeKey: string, config: RateLimitScopeConfig): void {
    this.scopeConfigs.set(scopeKey, config)
  }

  private configFor(scopeKey: string): RateLimitScopeConfig {
    return this.scopeConfigs.get(scopeKey) ?? this.defaultConfig
  }

  async tryAcquire(scopeKey: string, tokens = 1): Promise<BucketConsumeResult> {
    return this.store.tryConsume(scopeKey, tokens, this.configFor(scopeKey), this.now())
  }

  async acquire(scopeKey: string, opts: AcquireOptions = {}): Promise<BucketConsumeResult> {
    const tokens = opts.tokens ?? 1
    const maxWaitMs = Math.max(0, opts.maxWaitMs ?? 0)
    const priority = opts.priority ?? 0

    if (opts.signal?.aborted) {
      throw new Error(`Rate-limit acquire aborted for "${scopeKey}"`)
    }

    // Fast path when no queue exists ahead of us
    const existingBefore = this.queues.get(scopeKey)
    if (!existingBefore || existingBefore.length === 0) {
      // Reserve an in-flight flag via queue creation so concurrent callers serialize cleanly
      const immediate = await this.tryAcquire(scopeKey, tokens)
      if (immediate.allowed || maxWaitMs === 0) return immediate
    }

    if (maxWaitMs === 0) {
      return { allowed: false, remainingTokens: 0, retryAfterMs: 100, cooldownActive: false }
    }

    const queue = this.queues.get(scopeKey) ?? []
    this.queues.set(scopeKey, queue)
    if (queue.length >= this.maxQueueDepth) {
      throw new RateLimitQueueError(
        `Global rate-limit queue full for "${scopeKey}" (${this.maxQueueDepth} waiting)`,
        500,
      )
    }

    return new Promise<BucketConsumeResult>((resolve, reject) => {
      const entry: QueueEntry = {
        priority,
        enqueuedAt: this.now(),
        tokens,
        deadline: this.now() + maxWaitMs,
        signal: opts.signal,
        resolve,
        reject,
      }
      queue.push(entry)
      queue.sort((a, b) => b.priority - a.priority || a.enqueuedAt - b.enqueuedAt)
      void this.pump(scopeKey)
    })
  }

  private async pump(scopeKey: string): Promise<void> {
    if (this.pumping.has(scopeKey)) return
    this.pumping.add(scopeKey)
    try {
      while (true) {
        const queue = this.queues.get(scopeKey)
        if (!queue || queue.length === 0) break

        // Drop aborted or expired waiters first
        const head = queue[0]!
        if (head.signal?.aborted) {
          queue.shift()
          head.reject(new Error(`Rate-limit acquire aborted for "${scopeKey}"`))
          continue
        }
        const nowMs = this.now()
        if (nowMs >= head.deadline) {
          queue.shift()
          head.resolve({
            allowed: false,
            remainingTokens: 0,
            retryAfterMs: 0,
            cooldownActive: false,
          })
          continue
        }

        const res = await this.store.tryConsume(scopeKey, head.tokens, this.configFor(scopeKey), nowMs)
        if (res.allowed) {
          queue.shift()
          head.resolve(res)
          continue
        }

        const jitter = this.jitterMs > 0 ? Math.floor(Math.random() * this.jitterMs) : 0
        const remainingWait = Math.max(1, head.deadline - nowMs)
        const sleepMs = Math.min(remainingWait, Math.max(10, res.retryAfterMs + jitter))
        await new Promise((r) => setTimeout(r, sleepMs))
      }
    } finally {
      this.pumping.delete(scopeKey)
    }
  }

  async recordRateLimitResponse(scopeKey: string, retryAfterMs = 1_000): Promise<BucketState> {
    return this.store.recordRateLimit(scopeKey, this.configFor(scopeKey), retryAfterMs, this.now())
  }

  async recordSuccess(scopeKey: string): Promise<BucketState> {
    return this.store.recordSuccess(scopeKey, this.configFor(scopeKey), this.now())
  }

  async getState(scopeKey: string): Promise<BucketState | null> {
    return this.store.getState(scopeKey)
  }

  queueDepth(scopeKey?: string): number {
    if (scopeKey) return this.queues.get(scopeKey)?.length ?? 0
    let total = 0
    for (const q of this.queues.values()) total += q.length
    return total
  }
}

let globalLimiter: DistributedTokenBucketLimiter | null = null

export function getGlobalRateLimiter(): DistributedTokenBucketLimiter {
  if (!globalLimiter) {
    globalLimiter = new DistributedTokenBucketLimiter()
  }
  return globalLimiter
}

export function setGlobalRateLimiter(limiter: DistributedTokenBucketLimiter | null): void {
  globalLimiter = limiter
}
