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
    }
    expect(snap.slots.chat.model).toBe(OFFLINE_MODEL_ID)
    expect(snap.slots.chat.available).toBe(true)
    expect(snap.slots.compact.model).toBe(OFFLINE_MODEL_ID)
    expect(snap.slots.classify.model).toBe(OFFLINE_MODEL_ID)
    expect(snap.slots.extract.model).toBe(OFFLINE_MODEL_ID)
    expect(snap.slots.reasoning.note).toBe('limited-rule-based')
    expect(snap.slots.embed.available).toBe(false)
    expect(snap.slots.embed.model).toBeNull()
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
})
