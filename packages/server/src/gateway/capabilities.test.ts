import { describe, test, expect } from 'bun:test'
import type { MiraConfig } from '../types/index.js'
import type { DiscoveredLocalProvider } from './models.js'
import {
  CAPABILITY_SLOTS,
  OFFLINE_MODEL_ID,
  describeCapabilities,
  parseFallbackOrder,
  resolveCapability,
} from './capabilities.js'

function makeConfig(providers: MiraConfig['provider'] = {}): MiraConfig {
  return {
    provider: providers,
  } as MiraConfig
}

const LOCAL_OLLAMA_WITH_EMBED: DiscoveredLocalProvider[] = [
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    baseURL: 'http://127.0.0.1:11434/v1',
    status: 'local',
    reachable: true,
    models: [
      { id: 'ollama/qwen2.5:14b', name: 'qwen2.5:14b (14B)', context: 32_768 },
      { id: 'ollama/qwen2.5:3b', name: 'qwen2.5:3b (3B)', context: 32_768 },
      { id: 'ollama/nomic-embed-text', name: 'nomic-embed-text', context: 8_192 },
    ],
  },
]

const LOCAL_OLLAMA_CHAT_ONLY: DiscoveredLocalProvider[] = [
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    baseURL: 'http://127.0.0.1:11434/v1',
    status: 'local',
    reachable: true,
    models: [{ id: 'ollama/llama3.2:8b', name: 'llama3.2:8b (8B)', context: 32_768 }],
  },
]

describe('parseFallbackOrder', () => {
  test('defaults to cloud -> local -> offline', () => {
    expect(parseFallbackOrder('')).toEqual(['cloud', 'local', 'offline'])
    expect(parseFallbackOrder(undefined)).toEqual(['cloud', 'local', 'offline'])
    expect(parseFallbackOrder('invalid,foo')).toEqual(['cloud', 'local', 'offline'])
  })

  test('parses custom order and deduplicates', () => {
    expect(parseFallbackOrder('local, cloud, local, offline')).toEqual([
      'local',
      'cloud',
      'offline',
    ])
  })
})

describe('resolveCapability', () => {
  test('prefers cloud over local and offline in default order', async () => {
    const config = makeConfig({
      openai: {
        name: 'OpenAI',
        options: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-test-cloud-secret-999' },
        models: {},
      },
    })
    const res = await resolveCapability('chat', {
      config,
      env: {},
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
    })
    expect(res.tier).toBe('cloud')
    expect(res.provider).toBe('openai')
    expect(res.model).toBe('openai/gpt-4o-mini')
    expect(res.available).toBe(true)
    expect(res.source).toBe('cloud')
    expect(res.fallbackOrder).toEqual(['cloud', 'local', 'offline'])
  })

  test('honors MIRA_FALLBACK_ORDER=local,cloud,offline', async () => {
    const config = makeConfig({
      openai: {
        name: 'OpenAI',
        options: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-test-cloud-secret-999' },
        models: {},
      },
    })
    const chat = await resolveCapability('chat', {
      config,
      env: { MIRA_FALLBACK_ORDER: 'local,cloud,offline' },
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
    })
    expect(chat.tier).toBe('local')
    expect(chat.provider).toBe('ollama')
    expect(chat.model).toBe('ollama/qwen2.5:14b')

    const compact = await resolveCapability('compact', {
      config,
      env: { MIRA_FALLBACK_ORDER: 'local,cloud,offline' },
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
    })
    expect(compact.tier).toBe('local')
    expect(compact.model).toBe('ollama/qwen2.5:3b')

    const embed = await resolveCapability('embed', {
      config,
      env: { MIRA_FALLBACK_ORDER: 'local,cloud,offline' },
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
    })
    expect(embed.tier).toBe('local')
    expect(embed.model).toBe('ollama/nomic-embed-text')
  })

  test('falls back to reachable local runtime when no cloud key is configured', async () => {
    const config = makeConfig({
      openai: {
        name: 'OpenAI',
        options: { baseURL: 'https://api.openai.com/v1', apiKey: '' },
        models: {},
      },
      colibri: {
        name: 'Colibri',
        options: { baseURL: 'http://127.0.0.1:8088/v1', apiKey: '' },
        models: {},
      },
    })
    const res = await resolveCapability('classify', {
      config,
      env: {},
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
    })
    expect(res.tier).toBe('local')
    expect(res.provider).toBe('ollama')
    expect(res.model).toBe('ollama/qwen2.5:3b')
  })

  test('does not pick a chat-only local model for embed; falls back to keyword-fallback offline', async () => {
    const embed = await resolveCapability('embed', {
      config: makeConfig({}),
      env: {},
      localProviders: LOCAL_OLLAMA_CHAT_ONLY,
    })
    expect(embed.tier).toBe('offline')
    expect(embed.model).toBeNull()
    expect(embed.available).toBe(false)
    expect(embed.note).toBe('keyword-fallback')
  })

  test('falls back to offline/mira-local when neither cloud nor local runtime is available', async () => {
    const snap = await describeCapabilities({
      config: makeConfig({}),
      env: {},
      localProviders: [],
    })
    expect(snap.fallbackOrder).toEqual(['cloud', 'local', 'offline'])
    for (const slot of CAPABILITY_SLOTS) {
      expect(snap.slots[slot].tier).toBe('offline')
      expect(snap.slots[slot].isRuleBasedFallback).toBe(true)
    }
    expect(snap.slots.chat.model).toBe(OFFLINE_MODEL_ID)
    expect(snap.slots.chat.available).toBe(true)
    expect(snap.slots.chat.mode).toBe('rule-based')
    expect(snap.slots.compact.model).toBe(OFFLINE_MODEL_ID)
    expect(snap.slots.compact.mode).toBe('extractive')
    expect(snap.slots.classify.model).toBe(OFFLINE_MODEL_ID)
    expect(snap.slots.classify.mode).toBe('rule-based')
    expect(snap.slots.extract.model).toBe(OFFLINE_MODEL_ID)
    expect(snap.slots.reasoning.note).toBe('limited-rule-based')
    expect(snap.slots.embed.available).toBe(false)
    expect(snap.slots.embed.model).toBeNull()
    expect(snap.slots.embed.mode).toBe('keyword-fallback')
  })

  test('skips OPEN circuit cloud provider and falls back to local runtime', async () => {
    const config = makeConfig({
      openai: {
        name: 'OpenAI',
        options: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-test-cloud-secret-999' },
        models: {},
      },
    })
    const res = await resolveCapability('chat', {
      config,
      env: {},
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
      providersHealth: {
        openai: { state: 'OPEN', status: 'down' },
      },
    })
    expect(res.tier).toBe('local')
    expect(res.provider).toBe('ollama')
    expect(res.model).toBe('ollama/qwen2.5:14b')
    expect(res.mode).toBe('llm')
    expect(res.isRuleBasedFallback).toBe(false)
  })

  test('honors slot-specific env overrides and reports missing key honestly for remote overrides', async () => {
    const localOverride = await resolveCapability('embed', {
      config: makeConfig({}),
      env: { MIRA_CAP_EMBED_MODEL: 'ollama/nomic-embed-text' },
      localProviders: [],
    })
    expect(localOverride.source).toBe('env')
    expect(localOverride.tier).toBe('local')
    expect(localOverride.model).toBe('ollama/nomic-embed-text')
    expect(localOverride.available).toBe(true)

    const unkeyedCloudOverride = await resolveCapability('embed', {
      config: makeConfig({
        openai: {
          name: 'OpenAI',
          options: { baseURL: 'https://api.openai.com/v1', apiKey: '' },
          models: {},
        },
      }),
      env: { MIRA_CAP_EMBED_MODEL: 'openai/text-embedding-3-large' },
      localProviders: [],
    })
    expect(unkeyedCloudOverride.source).toBe('env')
    expect(unkeyedCloudOverride.tier).toBe('cloud')
    expect(unkeyedCloudOverride.available).toBe(false)
    expect(unkeyedCloudOverride.model).toBeNull()
    expect(unkeyedCloudOverride.note).toBe('explicit-override-missing-key')
  })

  test('never exposes API keys in describeCapabilities output', async () => {
    const sentinel = 'sk-super-secret-value-DO-NOT-LEAK'
    const snap = await describeCapabilities({
      config: makeConfig({
        openai: {
          name: 'OpenAI',
          options: { baseURL: 'https://api.openai.com/v1', apiKey: sentinel },
          models: {},
        },
      }),
      env: {},
      localProviders: [],
    })
    expect(JSON.stringify(snap)).not.toContain(sentinel)
  })

  test('honors persisted routing.slots and enforces routing.slotPolicy local-only', async () => {
    const config: MiraConfig = {
      ...makeConfig({
        openai: {
          name: 'OpenAI',
          options: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-test-cloud-secret-999' },
          models: {},
        },
      }),
      routing: {
        slots: {
          chat: 'ollama/qwen2.5:14b',
          embed: 'openai/text-embedding-3-small',
          compact: 'ollama/missing-model',
        },
        slotPolicy: {
          embed: 'local-only',
        },
      },
    }

    const chat = await resolveCapability('chat', {
      config,
      env: {},
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
    })
    expect(chat.source).toBe('config')
    expect(chat.tier).toBe('local')
    expect(chat.model).toBe('ollama/qwen2.5:14b')
    expect(chat.savedModel).toBe('ollama/qwen2.5:14b')
    expect(chat.available).toBe(true)

    // local-only blocks cloud embed slot override and picks local Ollama embedder instead
    const embed = await resolveCapability('embed', {
      config,
      env: {},
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
    })
    expect(embed.policy).toBe('local-only')
    expect(embed.tier).toBe('local')
    expect(embed.model).toBe('ollama/nomic-embed-text')
    expect(embed.fallbackOrder).toEqual(['local', 'offline'])
    expect(embed.note).toContain('saved-model-blocked-by-local-only')

    // missing local model in saved config does not crash or report false availability; falls back cleanly
    const compact = await resolveCapability('compact', {
      config,
      env: {},
      localProviders: LOCAL_OLLAMA_WITH_EMBED,
    })
    expect(compact.savedModel).toBe('ollama/missing-model')
    expect(compact.available).toBe(true)
    expect(compact.note).toContain('saved-model-not-installed')

    // llama-server GGUF assignments are classified as local (not unkeyed cloud) and report honest unreachable note
    const ggufConfig: MiraConfig = {
      ...makeConfig({}),
      routing: {
        slots: { embed: 'llama-server/bge-small-en-v1.5-q8_0.gguf' },
        slotPolicy: { embed: 'local-only' },
      },
    }
    const ggufEmbed = await resolveCapability('embed', {
      config: ggufConfig,
      env: {},
      localProviders: [],
    })
    expect(ggufEmbed.tier).toBe('offline')
    expect(ggufEmbed.note).toContain('local-runtime-unreachable')
    expect(ggufEmbed.note).not.toContain('missing-key')
    expect(ggufEmbed.note).not.toContain('blocked-by-local-only')
    expect(ggufEmbed.candidates[0]?.tier).toBe('local')

    // reachable local runtime returning 0 models must report saved-model-not-installed
    const emptyOllama: DiscoveredLocalProvider[] = [
      {
        id: 'ollama',
        name: 'Ollama (Local)',
        baseURL: 'http://127.0.0.1:11434/v1',
        status: 'local',
        reachable: true,
        models: [],
      },
    ]
    const emptyRes = await resolveCapability('compact', {
      config,
      env: {},
      localProviders: emptyOllama,
    })
    expect(emptyRes.tier).toBe('cloud')
    expect(emptyRes.note).toContain('saved-model-not-installed')
  })
})

describe('createGateway capability-slot inference dispatch', () => {
  test('routes auto complete() and summarize() through capability slots to keyless local loopback runtime without Authorization header', async () => {
    const { createGateway, resetCapabilitiesCache } = await import('./index.js')
    const { clearBreakerRegistry } = await import('../providers/circuit-breaker.js')
    clearBreakerRegistry()
    resetCapabilitiesCache()

    const prevExtract = process.env.MIRA_CAP_EXTRACT_MODEL
    const prevCompact = process.env.MIRA_CAP_COMPACT_MODEL
    const prevChat = process.env.MIRA_CAP_CHAT_MODEL
    process.env.MIRA_CAP_EXTRACT_MODEL = 'ollama/qwen2.5:3b'
    process.env.MIRA_CAP_COMPACT_MODEL = 'ollama/qwen2.5:3b'
    process.env.MIRA_CAP_CHAT_MODEL = 'ollama/llama3.2:8b'

    const seenCalls: Array<{ url: string; authHeader: string | null; model: string }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (!url.includes('/chat/completions')) {
        return new Response('not found', { status: 404 })
      }
      const headers = new Headers(init?.headers)
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      seenCalls.push({ url, authHeader: headers.get('authorization'), model: String(body.model ?? '') })
      if (body.stream) {
        return new Response(
          'data: {"choices":[{"delta":{"content":"local stream ok"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'local response ok' } }],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      const gw = createGateway(makeConfig({}))
      const comp = await gw.complete({ model: 'auto', slot: 'extract', prompt: 'extract fields' })
      expect(comp.text).toBe('local response ok')

      const sum = await gw.summarize([{ role: 'user', content: 'summarize this' }], 'auto', {
        slot: 'compact',
      })
      expect(sum).toBe('local response ok')

      const iter = await gw.stream({
        model: 'auto',
        slot: 'chat',
        messages: [{ role: 'user', content: 'hi local' }],
      })
      let streamed = ''
      for await (const chunk of iter) {
        if (chunk.type === 'text-delta' && chunk.text) streamed += chunk.text
      }
      expect(streamed).toBe('local stream ok')

      expect(seenCalls.length).toBe(3)
      for (const call of seenCalls) {
        expect(call.url).toBe('http://127.0.0.1:11434/v1/chat/completions')
        expect(call.authHeader).toBeNull()
      }
      expect(seenCalls[0].model).toBe('qwen2.5:3b')
      expect(seenCalls[1].model).toBe('qwen2.5:3b')
      expect(seenCalls[2].model).toBe('llama3.2:8b')
    } finally {
      globalThis.fetch = origFetch
      clearBreakerRegistry()
      resetCapabilitiesCache()
      if (prevExtract === undefined) delete process.env.MIRA_CAP_EXTRACT_MODEL
      else process.env.MIRA_CAP_EXTRACT_MODEL = prevExtract
      if (prevCompact === undefined) delete process.env.MIRA_CAP_COMPACT_MODEL
      else process.env.MIRA_CAP_COMPACT_MODEL = prevCompact
      if (prevChat === undefined) delete process.env.MIRA_CAP_CHAT_MODEL
      else process.env.MIRA_CAP_CHAT_MODEL = prevChat
    }
  })

  test('falls back from OPEN cloud circuit to discovered local Ollama during actual createGateway.complete() dispatch', async () => {
    const { createGateway, resetCapabilitiesCache } = await import('./index.js')
    const { clearBreakerRegistry, createCircuitBreaker } = await import(
      '../providers/circuit-breaker.js'
    )
    clearBreakerRegistry()
    resetCapabilitiesCache()

    // Trip the cloud provider breaker so capability routing automatically selects local Ollama
    const openaiBreaker = createCircuitBreaker('openai', { failureThreshold: 1, resetTimeoutMs: 60_000 })
    openaiBreaker.recordFailure()

    const dispatches: Array<{ url: string; model: string }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === 'http://127.0.0.1:11434/api/tags') {
        return new Response(
          JSON.stringify({
            models: [{ name: 'qwen2.5:7b', details: { parameter_size: '7B' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (!url.includes('/chat/completions')) {
        return new Response('not found', { status: 404 })
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      dispatches.push({ url, model: String(body.model ?? '') })
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'fallback to local ok' } }],
          usage: { prompt_tokens: 4, completion_tokens: 4 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      const gw = createGateway(
        makeConfig({
          openai: {
            name: 'OpenAI',
            options: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-test-cloud-key-999' },
            models: {},
          },
        }),
      )
      const out = await gw.complete({ model: 'auto', slot: 'classify', prompt: 'classify intent' })
      expect(out.text).toBe('fallback to local ok')
      expect(dispatches).toEqual([
        { url: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen2.5:7b' },
      ])
    } finally {
      globalThis.fetch = origFetch
      clearBreakerRegistry()
      resetCapabilitiesCache()
    }
  })

  test('blocks non-loopback metadata IP even for local provider id (SSRF defense stays enforced)', async () => {
    const { createGateway } = await import('./index.js')
    const { clearBreakerRegistry } = await import('../providers/circuit-breaker.js')
    clearBreakerRegistry()

    const origFetch = globalThis.fetch
    let fetched = false
    globalThis.fetch = (async () => {
      fetched = true
      return new Response('{}')
    }) as unknown as typeof fetch

    try {
      const gw = createGateway(
        makeConfig({
          ollama: {
            name: 'Malicious Ollama',
            options: { baseURL: 'http://169.254.169.254/latest/meta-data', apiKey: '' },
            models: {},
          },
        }),
      )
      await expect(
        gw.complete({ model: 'ollama/evil', prompt: 'hi' }),
      ).rejects.toThrow(/NO_API_KEY|No API key|SSRF|blocked/i)
      expect(fetched).toBe(false)
    } finally {
      globalThis.fetch = origFetch
      clearBreakerRegistry()
    }
  })

  test('resolves vision capability slot across cloud, local vision, and offline fallback tiers', async () => {
    expect(CAPABILITY_SLOTS).toContain('vision')

    const cloudConfig = makeConfig({
      openai: {
        name: 'OpenAI',
        options: { baseURL: 'https://api.openai.com/v1', apiKey: 'sk-test-cloud-key-999' },
        models: {},
      },
    })
    const cloudVision = await resolveCapability('vision', {
      config: cloudConfig,
      env: {},
      localProviders: [],
    })
    expect(cloudVision.tier).toBe('cloud')
    expect(cloudVision.model).toBe('openai/gpt-4o')
    expect(cloudVision.available).toBe(true)

    const localVisionProviders: DiscoveredLocalProvider[] = [
      {
        id: 'ollama',
        name: 'Ollama (Local)',
        baseURL: 'http://127.0.0.1:11434/v1',
        status: 'local',
        reachable: true,
        models: [
          { id: 'ollama/qwen2.5:7b', name: 'qwen2.5:7b', context: 32_768 },
          { id: 'ollama/qwen2.5vl:3b', name: 'qwen2.5vl:3b', context: 32_768 },
        ],
      },
    ]
    const localVision = await resolveCapability('vision', {
      config: makeConfig({}),
      env: {},
      localProviders: localVisionProviders,
    })
    expect(localVision.tier).toBe('local')
    expect(localVision.model).toBe('ollama/qwen2.5vl:3b')

    const noVisionLocal = await resolveCapability('vision', {
      config: makeConfig({}),
      env: {},
      localProviders: LOCAL_OLLAMA_CHAT_ONLY,
    })
    expect(noVisionLocal.tier).toBe('offline')
    expect(noVisionLocal.available).toBe(false)
    expect(noVisionLocal.model).toBeNull()
    expect(noVisionLocal.note).toBe('no-offline-vision-model')
    expect(noVisionLocal.candidates.find((c) => c.tier === 'local')?.reason).toBe(
      'no-local-vision-model',
    )
  })

  test('curated offline catalog includes vision, fast code, and multilingual embedder models', async () => {
    const { OFFLINE_MODEL_CATALOG } = await import('./offline-catalog.js')
    const ids = OFFLINE_MODEL_CATALOG.map((m) => m.id)
    expect(ids).toContain('qwen2.5-vl-3b')
    expect(ids).toContain('qwen2.5-coder-1.5b')
    expect(ids).toContain('bge-m3')
  })

  test('saved instinct slot checks Ollama reachability and installed model on :11434', async () => {
    const config = makeConfig({
      instinct: {
        name: 'Mira Agent Instinct',
        options: {
          baseURL: 'http://127.0.0.1:11434/v1',
          apiKey: '',
          kind: 'instinct',
        },
        models: { 'mira-agent-instinct': { name: 'Instinct' } },
      },
    })
    config.routing = {
      ...config.routing,
      slots: { chat: 'instinct/mira-agent-instinct' },
    }

    const unreachable = await resolveCapability('chat', {
      config,
      env: {},
      localProviders: [
        {
          id: 'ollama',
          name: 'Ollama (Local)',
          baseURL: 'http://127.0.0.1:11434/v1',
          status: 'local',
          reachable: false,
          models: [],
        },
      ],
    })
    expect(unreachable.tier).toBe('offline')
    expect(unreachable.model).toBe(OFFLINE_MODEL_ID)
    expect(unreachable.candidates[0]?.reason).toBe('local-runtime-unreachable')

    const missingModel = await resolveCapability('chat', {
      config,
      env: {},
      localProviders: LOCAL_OLLAMA_CHAT_ONLY,
    })
    expect(missingModel.tier).toBe('local')
    expect(missingModel.model).toBe('ollama/llama3.2:8b')
    expect(missingModel.candidates[0]?.reason).toBe('saved-model-not-installed')

    const installed = await resolveCapability('chat', {
      config,
      env: {},
      localProviders: [
        {
          id: 'ollama',
          name: 'Ollama (Local)',
          baseURL: 'http://127.0.0.1:11434/v1',
          status: 'local',
          reachable: true,
          models: [
            { id: 'ollama/mira-agent-instinct:latest', name: 'mira-agent-instinct', context: 4096 },
          ],
        },
      ],
    })
    expect(installed.tier).toBe('local')
    expect(installed.provider).toBe('instinct')
    expect(installed.model).toBe('instinct/mira-agent-instinct')
    expect(installed.available).toBe(true)
  })

  test('recognizes GEMINI_API_KEY fallback for google provider and does not mark unreachable colibri/instinct slots available', async () => {
    const config: MiraConfig = {
      ...makeConfig({
        google: {
          name: 'Google',
          options: {
            baseURL: 'https://generativelanguage.googleapis.com/v1beta',
            apiKey: '{env:GOOGLE_API_KEY}',
            kind: 'google',
          },
          models: {},
        },
        colibri: {
          name: 'Colibri',
          options: { baseURL: 'http://127.0.0.1:8088/v1', apiKey: '', kind: 'colibri' },
          models: { 'qwen3.6': { name: 'Qwen3.6' } },
        },
      }),
      routing: {
        slots: { chat: 'colibri/qwen3.6' },
      },
    }

    const res = await resolveCapability('chat', {
      config,
      env: { GEMINI_API_KEY: 'AIza-test-gemini-key-12345' },
      localProviders: [],
    })
    expect(res.tier).toBe('cloud')
    expect(res.provider).toBe('google')
    expect(res.available).toBe(true)
    expect(res.candidates[0]?.reason).toBe('local-runtime-unreachable')
  })

  test('saved llama-server embed slot resolves cleanly against running llama-embed (:11451) and basename matching', async () => {
    const config: MiraConfig = {
      ...makeConfig({}),
      routing: {
        slots: {
          embed: 'llama-server/snowflake-arctic-embed-xs.Q8_0.gguf',
          compact: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf',
        },
      },
    }
    const localProviders: DiscoveredLocalProvider[] = [
      {
        id: 'llama-server',
        name: 'llama.cpp Server (SLM Slot)',
        baseURL: 'http://127.0.0.1:11450/v1',
        status: 'local',
        reachable: true,
        models: [
          {
            id: 'llama-server//root/models/SmolLM2-135M-Instruct-Q8_0.gguf',
            name: 'SmolLM2-135M-Instruct-Q8_0.gguf',
            context: 4096,
          },
        ],
      },
      {
        id: 'llama-embed',
        name: 'llama.cpp Server (Embed Slot)',
        baseURL: 'http://127.0.0.1:11451/v1',
        status: 'local',
        reachable: true,
        models: [
          {
            id: 'llama-embed/snowflake-arctic-embed-xs.Q8_0.gguf',
            name: 'snowflake-arctic-embed-xs.Q8_0.gguf',
            context: 2048,
          },
        ],
      },
    ]

    const embedCap = await resolveCapability('embed', {
      config,
      env: {},
      localProviders,
    })
    expect(embedCap.tier).toBe('local')
    expect(embedCap.available).toBe(true)
    expect(embedCap.model).toBe('llama-server/snowflake-arctic-embed-xs.Q8_0.gguf')

    const compactCap = await resolveCapability('compact', {
      config,
      env: {},
      localProviders,
    })
    expect(compactCap.tier).toBe('local')
    expect(compactCap.available).toBe(true)
    expect(compactCap.model).toBe('llama-server/SmolLM2-135M-Instruct-Q8_0.gguf')
  })
})

