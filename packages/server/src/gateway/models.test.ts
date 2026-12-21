import { describe, test, expect, mock, beforeEach, afterAll } from 'bun:test'
import { listModels, clearModelsCache, isLocalBaseUrl, discoverLocalProviders } from './models.js'

// Mock fetch to avoid network calls
const originalFetch = globalThis.fetch

function mockFetchJson(response: unknown, ok = true, status = 200) {
  globalThis.fetch = mock(() =>
    Promise.resolve({
      ok,
      status,
      json: () => Promise.resolve(response),
    } as Response),
  ) as unknown as typeof fetch
}

beforeEach(() => {
  clearModelsCache()
  globalThis.fetch = originalFetch
})

// The fetch stub MUST NOT leak to other test files sharing this bun test
// process (e.g. mcp/http-client.test.ts runs after gateway/ alphabetically
// and needs the real fetch to reach its mock servers). beforeEach restores
// before each test here, but after the LAST test the stub would persist —
afterAll(() => {
  globalThis.fetch = originalFetch
})

describe('listModels', () => {
  test('returns models from openrouter /models endpoint', async () => {
    mockFetchJson({
      data: [
        { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', context_length: 200000 },
        { id: 'openai/gpt-4o', name: 'GPT-4o', context_length: 128000 },
      ],
    })
    const models = await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })
    expect(models.length).toBe(2)
    expect(models[0].id).toBe('openrouter/anthropic/claude-sonnet-4')
    expect(models[0].name).toBe('Claude Sonnet 4')
    expect(models[0].context).toBe(200000)
    expect(models[1].id).toBe('openrouter/openai/gpt-4o')
  })

  test('caches results within TTL', async () => {
    mockFetchJson({
      data: [{ id: 'test-model', name: 'Test', context_length: 128000 }],
    })
    const models1 = await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    const models2 = await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })
    // Should still be 1 call (cached)
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    expect(models2).toEqual(models1)
  })

  test('returns stale cache on fetch failure', async () => {
    mockFetchJson({
      data: [{ id: 'cached-model', name: 'Cached', context_length: 128000 }],
    })
    await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })

    // Now make fetch fail
    globalThis.fetch = mock(() =>
      Promise.reject(new Error('network error')),
    ) as unknown as typeof fetch
    const models = await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })
    expect(models.length).toBe(1)
    expect(models[0].id).toBe('openrouter/cached-model')
  })

  test('throws when both openrouter and native fetch fail and no cache', async () => {
    globalThis.fetch = mock(() =>
      Promise.reject(new Error('network error')),
    ) as unknown as typeof fetch
    await expect(
      listModels({
        baseURL: 'https://openrouter.ai/api/v1',
        apiKey: 'test-key',
        headers: {},
        providerKey: 'openrouter',
      }),
    ).rejects.toThrow('Failed to list models')
  })

  test('for non-openrouter, tries native /models endpoint', async () => {
    mockFetchJson({
      data: [{ id: 'gpt-4o', name: 'GPT-4o', context_length: 128000 }],
    })
    const models = await listModels({
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openai',
    })
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    expect(models.length).toBe(1)
    expect(models[0].id).toBe('openai/gpt-4o')
  })

  test('handles missing context_length with default 128000', async () => {
    mockFetchJson({
      data: [{ id: 'model', name: 'Model' }], // no context_length
    })
    const models = await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })
    expect(models[0].context).toBe(128_000)
  })

  test('handles contextLength field (alternative naming)', async () => {
    mockFetchJson({
      data: [{ id: 'model', name: 'Model', contextLength: 64000 }],
    })
    const models = await listModels({
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openai',
    })
    expect(models[0].context).toBe(64000)
  })

  test('limits to 100 models', async () => {
    const manyModels = Array.from({ length: 150 }, (_, i) => ({
      id: `model-${i}`,
      name: `Model ${i}`,
      context_length: 128000,
    }))
    mockFetchJson({ data: manyModels })
    const models = await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })
    expect(models.length).toBe(100)
  })

  test('clearModelsCache resets state', async () => {
    mockFetchJson({
      data: [{ id: 'model', name: 'Model', context_length: 128000 }],
    })
    const firstFetch = globalThis.fetch
    await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })
    clearModelsCache()
    // After clearing, fetch should be called again
    mockFetchJson({
      data: [{ id: 'model2', name: 'Model 2', context_length: 64000 }],
    })
    const secondFetch = globalThis.fetch
    const models = await listModels({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      headers: {},
      providerKey: 'openrouter',
    })
    expect(firstFetch).toHaveBeenCalledTimes(1)
    expect(secondFetch).toHaveBeenCalledTimes(1)
    expect(models[0].id).toBe('openrouter/model2')
  })

  test('filters out non-chat/404 NVIDIA models and puts preferred chat model first', async () => {
    mockFetchJson({
      data: [
        { id: 'bigcode/starcoder2-15b' },
        { id: 'nvidia/embed-qa-4' },
        { id: 'nvidia/nvclip' },
        { id: 'google/gemma-3-12b-it' },
        { id: 'nvidia/nemotron-3.5-bolt-e4b' },
        { id: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
      ],
    })
    const models = await listModels({
      baseURL: 'https://integrate.api.nvidia.com/v1',
      apiKey: 'nvapi-test',
      headers: {},
      providerKey: 'nvidia',
    })
    expect(models.map((m) => m.id)).toEqual([
      'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      'nvidia/nvidia/nemotron-3.5-bolt-e4b',
    ])
  })

  test('filters out non-chat Google Gemini models and puts gemini-2.5-flash first', async () => {
    mockFetchJson({
      models: [
        {
          name: 'models/gemini-embedding-001',
          displayName: 'Gemini Embedding 001',
          supportedGenerationMethods: ['embedContent'],
        },
        {
          name: 'models/gemini-2.5-flash-preview-tts',
          displayName: 'Gemini 2.5 Flash Preview TTS',
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/gemini-2.5-flash-image',
          displayName: 'Nano Banana',
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/gemini-2.5-pro',
          displayName: 'Gemini 2.5 Pro',
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          supportedGenerationMethods: ['generateContent'],
        },
      ],
    })
    const models = await listModels({
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'gk-test',
      headers: {},
      providerKey: 'google',
    })
    expect(models.map((m) => m.id)).toEqual([
      'google/gemini-2.5-flash',
      'google/gemini-2.5-pro',
    ])
  })

  test('isLocalBaseUrl allows only loopback http(s) URLs', () => {
    expect(isLocalBaseUrl('http://127.0.0.1:11434/v1')).toBe(true)
    expect(isLocalBaseUrl('http://localhost:1234/v1')).toBe(true)
    expect(isLocalBaseUrl('http://[::1]:8000/v1')).toBe(true)
    expect(isLocalBaseUrl('http://169.254.169.254/latest')).toBe(false)
    expect(isLocalBaseUrl('https://api.openai.com/v1')).toBe(false)
  })

  test('lists Ollama models via /api/tags without an API key', async () => {
    globalThis.fetch = mock((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/tags')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              models: [
                { name: 'qwen2.5-coder:14b', details: { parameter_size: '14B' } },
                { name: 'llama3.3:70b' },
              ],
            }),
        } as Response)
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) } as Response)
    }) as unknown as typeof fetch

    const models = await listModels({
      baseURL: 'http://127.0.0.1:11434/v1',
      apiKey: '',
      headers: {},
      providerKey: 'ollama',
    })
    expect(models.map((m) => m.id)).toEqual([
      'ollama/qwen2.5-coder:14b',
      'ollama/llama3.3:70b',
    ])
    expect(models[0].name).toBe('qwen2.5-coder:14b (14B)')
  })

  test('discoverLocalProviders probes loopback runtimes cleanly', async () => {
    globalThis.fetch = mock((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('11434/api/tags')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ models: [{ name: 'mistral:latest' }] }),
        } as Response)
      }
      return Promise.reject(new Error('ECONNREFUSED'))
    }) as unknown as typeof fetch

    const discovered = await discoverLocalProviders({ timeoutMs: 300 })
    const ollama = discovered.find((d) => d.id === 'ollama')
    const lmstudio = discovered.find((d) => d.id === 'lmstudio')
    expect(ollama?.reachable).toBe(true)
    expect(ollama?.models[0]?.id).toBe('ollama/mistral:latest')
    expect(lmstudio?.reachable).toBe(false)
  })
})
