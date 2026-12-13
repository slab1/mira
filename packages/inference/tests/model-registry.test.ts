import { afterEach, describe, expect, mock, test } from 'bun:test'
import {
  MIRA_AGENT_INSTINCT,
  ModelRegistry,
  buildModelfile,
  kvCacheGB,
  pickVariant,
  verifyInstalledModel,
  type ModelSpec,
} from '../src/index.js'
import { InferenceEngine } from '../src/core/inference-engine.js'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const v2: ModelSpec = { ...MIRA_AGENT_INSTINCT, version: '0.2.0' }

describe('ModelRegistry', () => {
  test('first version is active; setActive and rollback move the pointer', () => {
    const r = new ModelRegistry()
    r.register(MIRA_AGENT_INSTINCT)
    r.register(v2)
    expect(r.activeVersion('mira-agent-instinct')).toBe('0.1.0')
    expect(r.setActive('mira-agent-instinct', '0.2.0')).toBe('0.1.0')
    expect(r.get('mira-agent-instinct')?.version).toBe('0.2.0')
    expect(r.rollback('mira-agent-instinct')).toBe('0.1.0')
    expect(() => r.rollback('mira-agent-instinct')).toThrow('no earlier version')
  })

  test('rejects duplicates, unknown versions and empty variants', () => {
    const r = new ModelRegistry()
    r.register(MIRA_AGENT_INSTINCT)
    expect(() => r.register(MIRA_AGENT_INSTINCT)).toThrow('already registered')
    expect(() => r.setActive('mira-agent-instinct', '9.9.9')).toThrow('not registered')
    expect(() => r.register({ ...v2, version: '3', variants: [] })).toThrow('no variants')
  })
})

describe('pickVariant', () => {
  test('8 GB machine gets Q4_K_M with a short context, never Q8', () => {
    const c = pickVariant(MIRA_AGENT_INSTINCT, { totalGB: 8, freeGB: 3, cpuCores: 4 })
    expect(c?.variant.quant).toBe('Q4_K_M')
    expect(c!.numCtx).toBeLessThanOrEqual(4096)
  })

  test('16 GB machine gets a larger variant when unverified allowed', () => {
    const c = pickVariant(
      MIRA_AGENT_INSTINCT,
      { totalGB: 16, freeGB: 10, cpuCores: 8 },
      { includeUnverified: true },
    )
    expect(c?.variant.quant).toBe('Q8_0')
  })

  test('returns undefined when nothing fits', () => {
    expect(pickVariant(MIRA_AGENT_INSTINCT, { totalGB: 6, freeGB: 3, cpuCores: 4 })).toBeUndefined()
  })

  test('kv cache grows linearly with context', () => {
    expect(kvCacheGB(MIRA_AGENT_INSTINCT, 8192)).toBeCloseTo(
      2 * kvCacheGB(MIRA_AGENT_INSTINCT, 4096),
    )
  })
})

describe('buildModelfile', () => {
  test('sets template, stop tokens and context', () => {
    const f = buildModelfile(MIRA_AGENT_INSTINCT, '/models/instinct.Q4_K_M.gguf', 4096)
    expect(f).toContain('FROM /models/instinct.Q4_K_M.gguf')
    expect(f).toContain('<|im_start|>')
    expect(f).toContain('PARAMETER stop "<|im_end|>"')
    expect(f).toContain('PARAMETER num_ctx 4096')
  })

  test('rejects injection through the path and bad context', () => {
    expect(() => buildModelfile(MIRA_AGENT_INSTINCT, 'a.gguf\nSYSTEM x', 4096)).toThrow(
      'invalid GGUF path',
    )
    expect(() => buildModelfile(MIRA_AGENT_INSTINCT, 'a.gguf', 10)).toThrow('numCtx')
  })
})

function tags(models: Array<{ name: string; digest: string }>) {
  globalThis.fetch = mock(
    async () => new Response(JSON.stringify({ models })),
  ) as unknown as typeof fetch
}

describe('verifyInstalledModel', () => {
  const pinned: ModelSpec = {
    ...MIRA_AGENT_INSTINCT,
    digest: 'abc123',
    canary: { prompt: 'who are you', mustMatch: /instinct/i },
  }

  test('passes when present, digest matches and canary matches', async () => {
    tags([{ name: 'mira-agent-instinct:latest', digest: 'sha256:abc123' }])
    const r = await verifyInstalledModel(pinned, { ask: async () => 'I am Mira Instinct' })
    expect(r.ok).toBe(true)
  })

  test('fails on a base model: digest differs and canary misses', async () => {
    tags([{ name: 'mira-agent-instinct:latest', digest: 'sha256:base' }])
    const r = await verifyInstalledModel(pinned, { ask: async () => 'I am Qwen' })
    expect(r.ok).toBe(false)
    expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(['digest', 'canary'])
  })

  test('fails closed when Ollama is unreachable or model missing', async () => {
    globalThis.fetch = mock(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    expect((await verifyInstalledModel(MIRA_AGENT_INSTINCT)).ok).toBe(false)
    tags([])
    expect((await verifyInstalledModel(MIRA_AGENT_INSTINCT)).checks[0].detail).toContain(
      'not installed',
    )
  })

  test('a throwing canary is a failure, not a pass', async () => {
    tags([{ name: 'mira-agent-instinct', digest: 'abc123' }])
    const r = await verifyInstalledModel(pinned, {
      ask: async () => {
        throw new Error('boom')
      },
    })
    expect(r.ok).toBe(false)
  })
})

describe('cloud fallback model', () => {
  test('uses fallbackModel instead of the local model name', async () => {
    const bodies: string[] = []
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      if (u.includes('11434')) return new Response('down', { status: 500 })
      if (init?.body) bodies.push(String(init.body))
      return new Response(JSON.stringify({ choices: [{ message: { content: 'cloud' } }] }))
    }) as unknown as typeof fetch
    const engine = new InferenceEngine(
      { privacy: 'cloud_allowed', allowCloudFallback: true, maxRetries: 0 },
      undefined,
      'key',
    )
    const res = await engine.execute({
      model: 'mira-agent-instinct',
      fallbackModel: 'cloud/meta/llama-3.1-8b-instruct',
      prompt: 'hi',
    })
    expect(res.text).toBe('cloud')
    expect(JSON.parse(bodies.at(-1)!).model).toBe('meta/llama-3.1-8b-instruct')
  })
})
