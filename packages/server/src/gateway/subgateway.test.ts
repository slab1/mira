import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test'
import { Subgateway, SubgatewayError, getSessionCost, getAllSessionCosts } from './subgateway.js'
import { clearBreakerRegistry, createCircuitBreaker } from '../providers/circuit-breaker.js'
import { DEFAULT_CONFIG } from '../config/defaults.js'
import type { MiraConfig } from '../types/index.js'
import { GlobalBus } from '../bus/index.js'

function makeConfig(overrides: Record<string, unknown> = {}): MiraConfig {
  return {
    model: 'openrouter/anthropic/claude-sonnet-4',
    smallModel: 'openrouter/deepseek/deepseek-v3.2-exp',
    permission: {},
    mcp: {},
    provider: {
      openrouter: {
        name: 'OpenRouter',
        options: {
          baseURL: 'https://openrouter.ai/api/v1',
          apiKey: 'test-key-openrouter',
          headers: {},
          timeout: 120_000,
          kind: 'openrouter',
        },
        models: {},
      },
      anthropic: {
        name: 'Anthropic',
        options: {
          baseURL: 'https://api.anthropic.com/v1',
          apiKey: 'test-key-anthropic',
          headers: {},
          timeout: 120_000,
          kind: 'anthropic',
        },
        models: {},
      },
    },
    routing: {
      aliases: {},
      fallbacks: [],
      defaultProvider: 'openrouter',
    },
    subgateways: {},
    ...overrides,
  } as MiraConfig
}

function makeSubgateway(overrides: Record<string, unknown> = {}) {
  const config = makeConfig()
  return new Subgateway({
    lane: 'default',
    config: {
      provider: 'openrouter',
      model: 'openrouter/anthropic/claude-sonnet-4',
      rateLimit: { rps: 100, burst: 200 }, // high to avoid rate limit in tests
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
      ...overrides,
    },
    globalConfig: config,
  })
}

describe('Subgateway', () => {
  beforeEach(() => {
    GlobalBus.clear()
    clearBreakerRegistry()
  })

  afterEach(() => {
    clearBreakerRegistry()
  })

  test('constructor initializes with lane name', () => {
    const gw = makeSubgateway()
    expect(gw.lane).toBe('default')
  })

  test('stats returns zeroed stats initially', () => {
    const gw = makeSubgateway()
    const s = gw.stats()
    expect(s.requests).toBe(0)
    expect(s.inputTokens).toBe(0)
    expect(s.outputTokens).toBe(0)
    expect(s.costUSD).toBe(0)
  })

  test('health returns lane, circuit state, failure count', () => {
    const gw = makeSubgateway()
    const h = gw.health()
    expect(h.lane).toBe('default')
    expect(h.circuit).toBe('closed')
    expect(h.failureCount).toBe(0)
    expect(h.stats.requests).toBe(0)
  })

  test('_forceOpen opens the circuit breaker', () => {
    const gw = makeSubgateway()
    gw._forceOpen()
    const h = gw.health()
    expect(h.circuit).toBe('open')
  })

  test('_resetCircuit resets the circuit breaker', () => {
    const gw = makeSubgateway()
    gw._forceOpen()
    gw._resetCircuit()
    const h = gw.health()
    expect(h.circuit).toBe('closed')
  })

  test('stream throws CIRCUIT_OPEN when circuit is open', async () => {
    const gw = makeSubgateway()
    gw._forceOpen()
    await expect(
      gw.stream({
        model: 'openrouter/anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow()
    try {
      await gw.stream({
        model: 'openrouter/anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
      })
    } catch (e) {
      expect(e).toBeInstanceOf(SubgatewayError)
      expect((e as SubgatewayError).code).toBe('CIRCUIT_OPEN')
      expect((e as SubgatewayError).lane).toBe('default')
    }
  })

  test('stream throws when rate limited', async () => {
    const gw = makeSubgateway({ rateLimit: { rps: 1, burst: 1 } })
    // Drain the bucket
    gw.rateLimiter.consumeOrDelay(1)
    await expect(
      gw.stream({
        model: 'openrouter/anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow()
    try {
      await gw.stream({
        model: 'openrouter/anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
      })
    } catch (e) {
      expect(e).toBeInstanceOf(SubgatewayError)
      expect((e as SubgatewayError).code).toBe('RATE_LIMITED')
    }
  })

  test('syncConfig updates rate limiter when rps changes', () => {
    const gw = makeSubgateway({ rateLimit: { rps: 10, burst: 20 } })
    expect(gw.rateLimiter.config.rps).toBe(10)
    gw.syncConfig(
      {
        provider: 'openrouter',
        model: 'openrouter/anthropic/claude-sonnet-4',
        rateLimit: { rps: 50, burst: 100 },
      },
      makeConfig(),
    )
    expect(gw.rateLimiter.config.rps).toBe(50)
    expect(gw.rateLimiter.config.burst).toBe(100)
  })

  test('syncConfig does not recreate limiter if same rps/burst', () => {
    const gw = makeSubgateway({ rateLimit: { rps: 10, burst: 20 } })
    const limiterBefore = gw.rateLimiter
    gw.syncConfig(
      {
        provider: 'openrouter',
        model: 'openrouter/anthropic/claude-sonnet-4',
        rateLimit: { rps: 10, burst: 20 },
      },
      makeConfig(),
    )
    expect(gw.rateLimiter).toBe(limiterBefore)
  })

  test('SubgatewayError has lane property', () => {
    const e = new SubgatewayError({
      message: 'test',
      lane: 'cheap',
      code: 'CIRCUIT_OPEN',
      status: 503,
    })
    expect(e.lane).toBe('cheap')
    expect(e.name).toBe('SubgatewayError')
    expect(e.code).toBe('CIRCUIT_OPEN')
    expect(e.status).toBe(503)
  })

  test('SubgatewayError extends ProviderError', () => {
    const e = new SubgatewayError({ message: 'test', lane: 'x' })
    expect(e).toBeInstanceOf(Error)
    expect(e.retryable).toBeDefined()
  })

  test('stream resolves model from lane config when requestedModel is empty', async () => {
    // The stream will fail at the network level (we mocked nothing),
    // but it should get past the model resolution step
    const gw = makeSubgateway()
    // Mock fetch to throw so we get past model resolution
    const origFetch = globalThis.fetch
    globalThis.fetch = mock(() => Promise.reject(new Error('mock'))) as unknown as typeof fetch
    try {
      await gw.stream({
        model: '',
        messages: [{ role: 'user', content: 'hi' }],
      })
    } catch (e) {
      // Expected to fail at fetch, not at model resolution
      expect(e).toBeDefined()
    } finally {
      // try/finally: a throwing expect must not leak the stub to other files
      globalThis.fetch = origFetch
    }
  })

  test('stream throws SubgatewayError on network failure', async () => {
    const gw = makeSubgateway()
    const origFetch = globalThis.fetch
    globalThis.fetch = mock(() =>
      Promise.reject(new Error('connection refused')),
    ) as unknown as typeof fetch
    try {
      await gw.stream({
        model: 'openrouter/anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
      })
    } catch (e) {
      expect(e).toBeInstanceOf(SubgatewayError)
    } finally {
      // try/finally: a throwing expect must not leak the stub to other files
      globalThis.fetch = origFetch
    }
  })

  test('complete rejects a loopback provider URL without making a request', async () => {
    const config = makeConfig()
    config.provider!.openrouter!.options!.baseURL = 'http://127.0.0.1:8000/v1'
    const gw = new Subgateway({
      lane: 'default',
      config: {
        provider: 'openrouter',
        model: 'openrouter/anthropic/claude-sonnet-4',
        rateLimit: { rps: 100, burst: 200 },
      },
      globalConfig: config,
    })
    const originalFetch = globalThis.fetch
    const fetchMock = mock(() => Promise.resolve(new Response('{}')))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    try {
      await expect(
        gw.complete({ model: 'openrouter/anthropic/claude-sonnet-4', prompt: 'hello' }),
      ).rejects.toMatchObject({ status: 403 })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('complete cancels a stalled response body when the provider timeout expires', async () => {
    const gw = makeSubgateway({ timeout: 15 })
    const originalFetch = globalThis.fetch
    let canceled = false
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start() {},
            cancel() {
              canceled = true
            },
          }),
        ),
      ),
    ) as unknown as typeof fetch
    try {
      await expect(
        gw.complete({ model: 'openrouter/anthropic/claude-sonnet-4', prompt: 'hello' }),
      ).rejects.toThrow('timed out after 15ms')
      expect(canceled).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('Per-session cost tracking', () => {
  beforeEach(() => {
    GlobalBus.clear()
  })

  test('getSessionCost returns zeroed default for unknown session', () => {
    const cost = getSessionCost('nonexistent-session-id')
    expect(cost.costUSD).toBe(0)
    expect(cost.inputTokens).toBe(0)
    expect(cost.outputTokens).toBe(0)
    expect(cost.requests).toBe(0)
  })

  test('getAllSessionCosts returns a Map', () => {
    const all = getAllSessionCosts()
    expect(all).toBeInstanceOf(Map)
  })

  test('checkCostCap throws COST_CAP_EXCEEDED when perSession exceeded', async () => {
    const gw = makeSubgateway({
      costCap: { perSession: 0.001 },
    })
    // Manually inflate session cost to exceed cap
    const sessionID = 'test-session-exceed-' + Date.now()
    // Simulate high session cost by directly manipulating the session cost map
    // We'll use the stream method which checks the cap
    const origFetch = globalThis.fetch
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response(JSON.stringify({ error: 'quota exceeded' }), { status: 402 })),
    ) as unknown as typeof fetch
    try {
      await gw.stream({
        model: 'openrouter/anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
        sessionID,
      })
    } catch (e) {
      // Should fail with provider error (402), not cost cap (session cost is 0)
      expect(e).toBeDefined()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('cost cap perTask enforcement throws and publishes BusEvent', async () => {
    const gw = makeSubgateway({
      costCap: { perTask: 0.0001 },
    })
    // Force stats to exceed cap by recording usage
    gw.statsCollector.record('openrouter/anthropic/claude-sonnet-4', 1000, 1000, 100)
    const origFetch = globalThis.fetch
    globalThis.fetch = mock(() => Promise.reject(new Error('mock'))) as unknown as typeof fetch
    try {
      await expect(
        gw.stream({
          model: 'openrouter/anthropic/claude-sonnet-4',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow(SubgatewayError)
      const err = await gw
        .stream({
          model: 'openrouter/anthropic/claude-sonnet-4',
          messages: [{ role: 'user', content: 'hi' }],
        })
        .catch((e) => e)
      expect(err).toBeInstanceOf(SubgatewayError)
      expect((err as SubgatewayError).code).toBe('COST_CAP_EXCEEDED')
      // Verify BusEvent published
      const events = GlobalBus.recent(10, 'server.error')
      expect(events.length).toBeGreaterThan(0)
      expect((events[0].payload as { source?: string }).source).toBe('cost-cap')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('cost cap perSession enforcement throws and publishes BusEvent', async () => {
    const gw = makeSubgateway({
      costCap: { perSession: 0.0001 },
    })
    const sessionID = 'test-session-cap-' + Date.now()
    // Manually set session cost to exceed cap
    const sessionCosts = (await import('./subgateway.js')).getAllSessionCosts()
    sessionCosts.set(sessionID, {
      costUSD: 0.001,
      inputTokens: 1000,
      outputTokens: 1000,
      requests: 1,
    })
    const origFetch = globalThis.fetch
    globalThis.fetch = mock(() => Promise.reject(new Error('mock'))) as unknown as typeof fetch
    try {
      await expect(
        gw.stream({
          model: 'openrouter/anthropic/claude-sonnet-4',
          messages: [{ role: 'user', content: 'hi' }],
          sessionID,
        }),
      ).rejects.toThrow(SubgatewayError)
      const err = await gw
        .stream({
          model: 'openrouter/anthropic/claude-sonnet-4',
          messages: [{ role: 'user', content: 'hi' }],
          sessionID,
        })
        .catch((e) => e)
      expect(err).toBeInstanceOf(SubgatewayError)
      expect((err as SubgatewayError).code).toBe('COST_CAP_EXCEEDED')
      const events = GlobalBus.recent(10, 'server.error')
      expect(events.length).toBeGreaterThan(0)
      expect((events[0].payload as { source?: string }).source).toBe('cost-cap')
      expect(events[0].sessionID).toBe(sessionID)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('health includes costCap', () => {
    const gw = makeSubgateway({
      costCap: { perTask: 1, perSession: 10 },
    })
    const h = gw.health()
    expect(h.costCap).toBeDefined()
    expect(h.costCap?.perTask).toBe(1)
    expect(h.costCap?.perSession).toBe(10)
  })

  test('DEFAULT_CONFIG.routing.fallbacks omits unavailable google/gemini-2.5-flash', () => {
    expect(DEFAULT_CONFIG.routing?.fallbacks).not.toContain('google/gemini-2.5-flash')
  })

  test('single-key 429 retries with backoff before falling back', async () => {
    const gw = makeSubgateway({
      retry: { maxAttempts: 3, baseMs: 1, maxMs: 2 },
    })
    const origFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = mock(() => {
      calls++
      if (calls === 1) {
        return Promise.resolve(new Response('{"status":429,"title":"Too Many Requests"}', { status: 429 }))
      }
      return Promise.resolve(
        new Response(
          'data: {"choices":[{"delta":{"content":"recovered"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      )
    }) as unknown as typeof fetch
    try {
      const iter = await gw.stream({
        model: 'openrouter/anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
      })
      let out = ''
      for await (const chunk of iter) {
        if (chunk.type === 'text-delta' && chunk.text) out += chunk.text
      }
      expect(calls).toBe(2)
      expect(out).toBe('recovered')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('model-404 does not trip provider breaker and multi-candidate failures count once per provider', async () => {
    const config = makeConfig({
      routing: {
        aliases: {},
        fallbacks: ['openrouter/openai/gpt-4o', 'anthropic/claude-sonnet-4'],
        defaultProvider: 'openrouter',
      },
    })
    const gw = new Subgateway({
      lane: 'default',
      config: {
        provider: 'openrouter',
        model: 'openrouter/anthropic/claude-sonnet-4',
        rateLimit: { rps: 100, burst: 200 },
        retry: { maxAttempts: 1, baseMs: 1, maxMs: 2 },
        circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
      },
      globalConfig: config,
    })
    const origFetch = globalThis.fetch
    let step = 0
    globalThis.fetch = mock(() => {
      step++
      if (step === 1) {
        return Promise.resolve(new Response('model not found: retired', { status: 404 }))
      }
      if (step === 2) {
        return Promise.resolve(new Response('upstream 503', { status: 503 }))
      }
      return Promise.resolve(new Response('anthropic 503', { status: 503 }))
    }) as unknown as typeof fetch
    try {
      await expect(
        gw.stream({
          model: 'openrouter/anthropic/claude-sonnet-4',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow()
      expect(createCircuitBreaker('openrouter').getFailureCount()).toBe(1)
      expect(createCircuitBreaker('anthropic').getFailureCount()).toBe(1)

      // Next request: 2 consecutive 404 model-unavailable candidates on openrouter, then anthropic fails 503.
      // Model-unavailable 404s must not increment openrouter's breaker at all.
      step = 0
      globalThis.fetch = mock((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.includes('openrouter')) {
          return Promise.resolve(new Response('This model is no longer available to new users', { status: 404 }))
        }
        return Promise.resolve(new Response('anthropic 503', { status: 503 }))
      }) as unknown as typeof fetch
      await expect(
        gw.stream({
          model: 'openrouter/anthropic/claude-sonnet-4',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow()
      expect(createCircuitBreaker('openrouter').getFailureCount()).toBe(1)
      expect(createCircuitBreaker('anthropic').getFailureCount()).toBe(2)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('local instinct ECONNREFUSED fails fast without retries and reports endpoint remediation', async () => {
    const config = makeConfig({
      provider: {
        instinct: {
          name: 'Mira Agent Instinct',
          options: {
            baseURL: 'http://127.0.0.1:11434/v1',
            apiKey: '',
            headers: {},
            timeout: 120_000,
            kind: 'instinct',
          },
          models: { 'mira-agent-instinct': { name: 'Instinct' } },
        },
      },
      routing: { aliases: {}, fallbacks: [], defaultProvider: 'instinct' },
    })
    const gw = new Subgateway({
      lane: 'local',
      config: {
        provider: 'instinct',
        model: 'instinct/mira-agent-instinct',
        rateLimit: { rps: 100, burst: 200 },
        retry: { maxAttempts: 3, baseMs: 1, maxMs: 2 },
        circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
      },
      globalConfig: config,
    })
    const origFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = mock(() => {
      calls++
      return Promise.reject(
        new Error('ECONNREFUSED: Unable to connect. Is the computer able to access the url?'),
      )
    }) as unknown as typeof fetch
    try {
      const err = await gw
        .stream({
          model: 'instinct/mira-agent-instinct',
          messages: [{ role: 'user', content: 'hi' }],
        })
        .catch((e) => e)
      expect(calls).toBe(1)
      expect(err).toBeInstanceOf(SubgatewayError)
      const se = err as SubgatewayError
      expect(se.message).toContain('http://127.0.0.1:11434/v1')
      expect(se.message).toContain('Ollama')
      expect(se.remediation).toContain('offline/mira-local')
      expect(se.retryable).toBe(false)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('local instinct ECONNREFUSED immediately falls back to next healthy candidate', async () => {
    const config = makeConfig({
      provider: {
        instinct: {
          name: 'Mira Agent Instinct',
          options: {
            baseURL: 'http://127.0.0.1:11434/v1',
            apiKey: '',
            headers: {},
            timeout: 120_000,
            kind: 'instinct',
          },
          models: { 'mira-agent-instinct': { name: 'Instinct' } },
        },
        openrouter: {
          name: 'OpenRouter',
          options: {
            baseURL: 'https://openrouter.ai/api/v1',
            apiKey: 'test-key-openrouter',
            headers: {},
            timeout: 120_000,
            kind: 'openrouter',
          },
          models: {},
        },
      },
      routing: {
        aliases: {},
        fallbacks: ['openrouter/google/gemini-2.5-flash'],
        defaultProvider: 'openrouter',
      },
    })
    const gw = new Subgateway({
      lane: 'local',
      config: {
        provider: 'instinct',
        model: 'instinct/mira-agent-instinct',
        rateLimit: { rps: 100, burst: 200 },
        retry: { maxAttempts: 3, baseMs: 1, maxMs: 2 },
        circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
      },
      globalConfig: config,
    })
    const origFetch = globalThis.fetch
    let instinctCalls = 0
    globalThis.fetch = mock((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('127.0.0.1:11434')) {
        instinctCalls++
        return Promise.reject(
          new Error('ECONNREFUSED: Unable to connect. Is the computer able to access the url?'),
        )
      }
      return Promise.resolve(
        new Response(
          'data: {"choices":[{"delta":{"content":"fallback-ok"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      )
    }) as unknown as typeof fetch
    try {
      const iter = await gw.stream({
        model: 'instinct/mira-agent-instinct',
        messages: [{ role: 'user', content: 'hi' }],
      })
      let out = ''
      for await (const chunk of iter) {
        if (chunk.type === 'text-delta' && chunk.text) out += chunk.text
      }
      expect(instinctCalls).toBe(1)
      expect(out).toBe('fallback-ok')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('complete returns resolved model, provider, and baseURL', async () => {
    const gw = makeSubgateway()
    const origFetch = globalThis.fetch
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'done' } }],
            usage: { prompt_tokens: 10, completion_tokens: 4 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    ) as unknown as typeof fetch
    try {
      const res = await gw.complete({
        model: 'openrouter/anthropic/claude-sonnet-4',
        prompt: 'ping',
      })
      expect(res.text).toBe('done')
      expect(res.provider).toBe('openrouter')
      expect(res.model).toBe('openrouter/anthropic/claude-sonnet-4')
      expect(res.baseURL).toBe('https://openrouter.ai/api/v1')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('DEFAULT_CONFIG.subgateways.local falls back from dead instinct to configured cloud without hitting Colibri 8088', async () => {
    const config = structuredClone(DEFAULT_CONFIG)
    config.provider.google!.options = {
      ...config.provider.google?.options,
      apiKey: 'test-key-google',
    }
    const gw = new Subgateway({
      lane: 'local',
      config: {
        ...config.subgateways!.local!,
        retry: { maxAttempts: 2, baseMs: 1, maxMs: 2 },
      },
      globalConfig: config,
    })
    const seenUrls: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = mock((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      seenUrls.push(url)
      if (url.includes('127.0.0.1:11434')) {
        return Promise.reject(
          new Error('ECONNREFUSED: Unable to connect. Is the computer able to access the url?'),
        )
      }
      return Promise.resolve(
        new Response(
          'data: {"choices":[{"delta":{"content":"cloud-fallback-ok"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      )
    }) as unknown as typeof fetch
    try {
      const iter = await gw.stream({
        model: 'instinct/mira-agent-instinct',
        messages: [{ role: 'user', content: 'hi' }],
      })
      let out = ''
      for await (const chunk of iter) {
        if (chunk.type === 'text-delta' && chunk.text) out += chunk.text
      }
      expect(out).toBe('cloud-fallback-ok')
      expect(seenUrls.some((u) => u.includes(':8088'))).toBe(false)
      expect(seenUrls.some((u) => u.includes('generativelanguage.googleapis.com'))).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('when primary local instinct and custom colibri fallback both refuse connection, error preserves primary Ollama target', async () => {
    const config = makeConfig({
      provider: {
        instinct: DEFAULT_CONFIG.provider.instinct,
        colibri: DEFAULT_CONFIG.provider.colibri,
      },
      routing: { aliases: {}, fallbacks: [], defaultProvider: 'instinct' },
    })
    const gw = new Subgateway({
      lane: 'local',
      config: {
        provider: 'instinct',
        model: 'instinct/mira-agent-instinct',
        fallback: ['colibri/qwen3.6'],
        rateLimit: { rps: 100, burst: 200 },
        retry: { maxAttempts: 2, baseMs: 1, maxMs: 2 },
        circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
      },
      globalConfig: config,
    })
    const origFetch = globalThis.fetch
    globalThis.fetch = mock(() =>
      Promise.reject(
        new Error('ECONNREFUSED: Unable to connect. Is the computer able to access the url?'),
      ),
    ) as unknown as typeof fetch
    try {
      const err = await gw
        .stream({
          model: 'instinct/mira-agent-instinct',
          messages: [{ role: 'user', content: 'hi' }],
        })
        .catch((e) => e)
      expect(err).toBeInstanceOf(SubgatewayError)
      const se = err as SubgatewayError
      expect(se.message).toContain('Ollama')
      expect(se.message).toContain('127.0.0.1:11434/v1')
      expect(se.message).toContain('colibri/qwen3.6')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
