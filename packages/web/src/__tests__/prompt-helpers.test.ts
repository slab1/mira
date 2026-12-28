import { describe, expect, test } from 'bun:test'
import {
  findMissingKeyProvider,
  OFFLINE_LOCAL_MODEL,
  pickFirstConfiguredModel,
} from '../components/promptHelpers'
import type { ProviderEntry } from '../api/client'

describe('pickFirstConfiguredModel', () => {
  test('skips opportunistic local providers (colibri, instinct) even when hasKey is true', () => {
    const providers: ProviderEntry[] = [
      {
        id: 'colibri',
        name: 'Colibri',
        hasKey: true,
        isLocal: true,
        status: 'local',
        models: [{ id: 'colibri/qwen3.6', name: 'Qwen3.6' }],
      },
      {
        id: 'instinct',
        name: 'Instinct',
        hasKey: true,
        isLocal: true,
        status: 'local',
        models: [{ id: 'instinct/mira-agent-instinct', name: 'Instinct' }],
      },
      {
        id: 'openrouter',
        name: 'OpenRouter',
        hasKey: false,
        status: 'missing-key',
        models: [{ id: 'openrouter/anthropic/claude-sonnet-4', name: 'Claude' }],
      },
    ]

    expect(pickFirstConfiguredModel(providers)).toBe('auto')
  })

  test('prefers configured cloud providers over local providers', () => {
    const providers: ProviderEntry[] = [
      {
        id: 'ollama',
        name: 'Ollama',
        hasKey: true,
        isLocal: true,
        status: 'local',
        models: [{ id: 'ollama/llama3.3', name: 'Llama 3.3' }],
      },
      {
        id: 'google',
        name: 'Google',
        hasKey: true,
        isLocal: false,
        status: 'configured',
        models: [{ id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash' }],
      },
    ]

    expect(pickFirstConfiguredModel(providers)).toBe('google/gemini-2.5-flash')
  })

  test('falls back to genuine local provider when no cloud provider has a key', () => {
    const providers: ProviderEntry[] = [
      {
        id: 'colibri',
        name: 'Colibri',
        hasKey: false,
        isLocal: true,
        status: 'local',
        models: [{ id: 'colibri/qwen3.6', name: 'Qwen3.6' }],
      },
      {
        id: 'ollama',
        name: 'Ollama',
        hasKey: true,
        isLocal: true,
        status: 'local',
        models: [{ id: 'ollama/llama3.3', name: 'Llama 3.3' }],
      },
    ]

    expect(pickFirstConfiguredModel(providers)).toBe('ollama/llama3.3')
  })

  test('findMissingKeyProvider treats offline/mira-local as always available', () => {
    const providers: ProviderEntry[] = [
      {
        id: 'openrouter',
        name: 'OpenRouter',
        hasKey: false,
        status: 'missing-key',
        models: [{ id: 'openrouter/anthropic/claude-sonnet-4', name: 'Claude' }],
      },
    ]
    expect(findMissingKeyProvider(OFFLINE_LOCAL_MODEL, providers)).toBeNull()
  })
})
