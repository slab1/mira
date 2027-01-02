import { describe, expect, test } from 'bun:test'
import {
  DistributedTokenBucketLimiter,
  InMemoryRateLimitStore,
  RateLimitQueueError,
  RedisRateLimitStore,
  type BucketState,
  type RedisRateLimitClient,
} from './distributed-rate-limiter.js'

describe('DistributedTokenBucketLimiter (Gap 16)', () => {
  test('enforces shared token bucket capacity and refills over time', async () => {
    let now = 1_000
    const limiter = new DistributedTokenBucketLimiter({
      store: new InMemoryRateLimitStore(),
      defaultConfig: { capacity: 2, refillPerSec: 1 },
      jitterMs: 0,
      now: () => now,
    })

    expect((await limiter.tryAcquire('provider:anthropic')).allowed).toBe(true)
    expect((await limiter.tryAcquire('provider:anthropic')).allowed).toBe(true)
    const denied = await limiter.tryAcquire('provider:anthropic')
    expect(denied.allowed).toBe(false)
    expect(denied.retryAfterMs).toBeGreaterThan(0)

    now += 1_000
    expect((await limiter.tryAcquire('provider:anthropic')).allowed).toBe(true)
  })

  test('applies AIMD multiplicative decrease and shared cooldown on 429, then recovers on success', async () => {
    let now = 5_000
    const limiter = new DistributedTokenBucketLimiter({
      store: new InMemoryRateLimitStore(),
      defaultConfig: { capacity: 10, refillPerSec: 10, minRateMultiplier: 0.1 },
      jitterMs: 0,
      now: () => now,
    })

    const state429 = await limiter.recordRateLimitResponse('provider:openai', 2_000)
    expect(state429.rateMultiplier).toBeCloseTo(0.5, 5)
    expect(state429.cooldownUntilMs).toBe(7_000)

    const duringCooldown = await limiter.tryAcquire('provider:openai')
    expect(duringCooldown.allowed).toBe(false)
    expect(duringCooldown.cooldownActive).toBe(true)
    expect(duringCooldown.retryAfterMs).toBe(2_000)

    now = 7_500
    const recovered = await limiter.recordSuccess('provider:openai')
    expect(recovered.rateMultiplier).toBeGreaterThan(0.5)
  })

  test('queues callers up to maxWaitMs and rejects cleanly past maxQueueDepth or abort', async () => {
    const limiter = new DistributedTokenBucketLimiter({
      store: new InMemoryRateLimitStore(),
      defaultConfig: { capacity: 1, refillPerSec: 20 },
      maxQueueDepth: 1,
      jitterMs: 0,
    })

    // Consume initial burst token
    expect((await limiter.acquire('provider:x')).allowed).toBe(true)

    const p1 = limiter.acquire('provider:x', { maxWaitMs: 500 })
    const overflow = limiter.acquire('provider:x', { maxWaitMs: 500 })
    await expect(overflow).rejects.toThrow(RateLimitQueueError)
    expect((await p1).allowed).toBe(true)

    const ac = new AbortController()
    ac.abort(new Error('cancelled'))
    await expect(limiter.acquire('provider:x', { signal: ac.signal })).rejects.toThrow(/aborted/i)
  })

  test('delegates cleanly to RedisRateLimitStore adapter', async () => {
    const backing = new Map<string, BucketState>()
    let evalCalls = 0
    const fakeRedis: RedisRateLimitClient = {
      async evalTokenBucket(key, _tokens, capacity, _refill, _min, nowMs) {
        evalCalls++
        const cur = backing.get(key) ?? {
          tokens: capacity,
          lastRefillMs: nowMs,
          rateMultiplier: 1,
          cooldownUntilMs: 0,
        }
        if (cur.cooldownUntilMs > nowMs) {
          return {
            allowed: false,
            remainingTokens: 0,
            retryAfterMs: cur.cooldownUntilMs - nowMs,
            cooldownActive: true,
          }
        }
        cur.tokens -= 1
        backing.set(key, cur)
        return { allowed: true, remainingTokens: cur.tokens, retryAfterMs: 0, cooldownActive: false }
      },
      async getJson(key) {
        return backing.get(key) ?? null
      },
      async setJson(key, value) {
        backing.set(key, value)
      },
    }

    const limiter = new DistributedTokenBucketLimiter({
      store: new RedisRateLimitStore(fakeRedis),
      defaultConfig: { capacity: 5, refillPerSec: 5 },
      now: () => 10_000,
    })

    expect((await limiter.tryAcquire('provider:gemini')).allowed).toBe(true)
    expect(evalCalls).toBe(1)
    await limiter.recordRateLimitResponse('provider:gemini', 500)
    const blocked = await limiter.tryAcquire('provider:gemini')
    expect(blocked.allowed).toBe(false)
    expect(blocked.cooldownActive).toBe(true)
  })
})
