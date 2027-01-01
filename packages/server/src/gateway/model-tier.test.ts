import { describe, expect, test } from 'bun:test'
import { isReducedTier, modelTierOf } from './model-tier.js'

describe('modelTierOf', () => {
  test('offline, local, cloud and unknown', () => {
    expect(modelTierOf({ model: 'offline/mira-local' })).toBe('offline')
    expect(modelTierOf({ model: 'ollama/llama3' })).toBe('local')
    expect(modelTierOf({ providerKey: 'ollama' })).toBe('local')
    expect(modelTierOf({ model: 'x/y', baseURL: 'http://127.0.0.1:8088/v1' })).toBe('local')
    expect(modelTierOf({ model: 'openai/gpt-4o' })).toBe('cloud')
    expect(modelTierOf({ providerKey: 'nvidia' })).toBe('cloud')
    expect(modelTierOf({ model: 'auto' })).toBe('unknown')
    expect(modelTierOf({})).toBe('unknown')
  })
  test('a non-loopback URL is never local', () => {
    expect(modelTierOf({ model: 'x/y', baseURL: 'http://evil.example.com:11434' })).toBe('cloud')
  })
  test('only local and offline are flagged as reduced', () => {
    expect(isReducedTier('local')).toBe(true)
    expect(isReducedTier('offline')).toBe(true)
    expect(isReducedTier('cloud')).toBe(false)
    expect(isReducedTier('unknown')).toBe(false)
  })
})
