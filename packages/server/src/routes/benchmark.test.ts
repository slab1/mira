import { describe, expect, test, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetConfigCache } from '../config/index.js'
import { describeModelPricing } from '../gateway/pricing.js'
import { mountConfigRoutes } from './config.js'

describe('describeModelPricing', () => {
  test('identifies known pricing vs default fallback estimate', () => {
    const known = describeModelPricing('openai/gpt-4o-mini')
    expect(known).toEqual({ inputPer1M: 0.15, outputPer1M: 0.6, priced: true })

    const fallback = describeModelPricing('custom/unknown-model-x')
    expect(fallback).toEqual({ inputPer1M: 1, outputPer1M: 2, priced: false })
  })
})

describe('model benchmark routes', () => {
  let dir = ''
  let server: { stop: (c?: boolean) => void; port: number | undefined } | null = null

  afterEach(() => {
    resetConfigCache()
    try {
      server?.stop(true)
    } catch {}
    server = null
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
      dir = ''
    }
  })

  test('GET /providers/benchmark/catalog returns priced models without exposing keys', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mira-bench-cat-'))
    process.env.MIRA_BENCH_TEST_KEY = 'secret-bench-key-999'
    writeFileSync(
      join(dir, 'mira.json'),
      JSON.stringify({
        model: 'openai/gpt-4o-mini',
        smallModel: 'openrouter/anthropic/claude-3.5-haiku',
        provider: {
          openai: {
            name: 'OpenAI',
            options: { apiKey: '{env:MIRA_BENCH_TEST_KEY}' },
            models: {
              'gpt-4o-mini': { name: 'GPT-4o mini', limit: { context: 128000, output: 16384 } },
            },
          },
          openrouter: {
            name: 'OpenRouter',
            options: {},
            models: {
              'anthropic/claude-3.5-haiku': { name: 'Claude 3.5 Haiku' },
            },
          },
        },
      }),
    )
    resetConfigCache()

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app, {
      gateway: {
        stats: () => ({
          avgLatencyMs: 310,
          byModel: {
            'openai/gpt-4o-mini': {
              requests: 4,
              inputTokens: 1200,
              outputTokens: 300,
              costUSD: 0.00036,
            },
          },
        }),
      },
    })
    server = Bun.serve({ port: 0, fetch: app.fetch })
    const res = await fetch(`http://127.0.0.1:${server.port}/providers/benchmark/catalog?cwd=${encodeURIComponent(dir)}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      defaultModel: string
      smallModel: string
      gatewayAvgLatencyMs: number | null
      models: Array<{
        id: string
        providerId: string
        hasKey: boolean
        inputPer1M: number
        outputPer1M: number
        priced: boolean
        telemetry: { requests: number } | null
      }>
    }
    expect(body.ok).toBe(true)
    expect(body.defaultModel).toBe('openai/gpt-4o-mini')
    expect(body.gatewayAvgLatencyMs).toBe(310)
    expect(JSON.stringify(body)).not.toContain('secret-bench-key-999')

    const mini = body.models.find((m) => m.id === 'openai/gpt-4o-mini')
    expect(mini).toBeDefined()
    expect(mini?.hasKey).toBe(true)
    expect(mini?.inputPer1M).toBe(0.15)
    expect(mini?.outputPer1M).toBe(0.6)
    expect(mini?.priced).toBe(true)
    expect(mini?.telemetry?.requests).toBe(4)

    const orHaiku = body.models.find((m) => m.id === 'openrouter/anthropic/claude-3.5-haiku')
    expect(orHaiku).toBeDefined()
    expect(orHaiku?.providerId).toBe('openrouter')
    expect(orHaiku?.hasKey).toBe(false)
  })

  test('POST /providers/benchmark validates inputs, measures latency & cost, and isolates per-model errors', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountConfigRoutes(app, {
      gateway: {
        stats: () => ({ byModel: {} }),
        complete: async ({ model }) => {
          if (model.includes('broken')) {
            throw new Error('429 rate limited')
          }
          await Bun.sleep(15)
          if (model.includes('no-usage')) {
            return { text: 'No usage returned by provider.' }
          }
          return {
            text: 'Concise response text.',
            inputTokens: 100,
            outputTokens: 50,
          }
        },
      },
    })
    server = Bun.serve({ port: 0, fetch: app.fetch })
    const base = `http://127.0.0.1:${server.port}`

    const badRes = await fetch(`${base}/providers/benchmark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: [] }),
    })
    expect(badRes.status).toBe(400)

    const tooManyRes = await fetch(`${base}/providers/benchmark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: ['a/1', 'a/2', 'a/3', 'a/4', 'a/5', 'a/6', 'a/7'] }),
    })
    expect(tooManyRes.status).toBe(400)

    const okRes = await fetch(`${base}/providers/benchmark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        models: ['openai/gpt-4o-mini', 'google/no-usage', 'anthropic/broken'],
        prompt: 'Test speed',
        maxTokens: 64,
      }),
    })
    expect(okRes.status).toBe(200)
    const data = (await okRes.json()) as {
      ok: boolean
      results: Array<{
        modelId: string
        ok: boolean
        latencyMs: number
        inputTokens: number | null
        outputTokens: number | null
        tokensPerSec: number | null
        costUsd: number | null
        error?: string
      }>
    }
    expect(data.ok).toBe(true)
    expect(data.results.length).toBe(3)

    const gpt = data.results[0]!
    expect(gpt.ok).toBe(true)
    expect(gpt.latencyMs).toBeGreaterThanOrEqual(1)
    expect(gpt.inputTokens).toBe(100)
    expect(gpt.outputTokens).toBe(50)
    expect(gpt.tokensPerSec).toBeGreaterThan(0)
    // (100 * 0.15 + 50 * 0.60) / 1_000_000 = 0.000045
    expect(gpt.costUsd).toBeCloseTo(0.000045, 9)

    const noUsage = data.results[1]!
    expect(noUsage.ok).toBe(true)
    expect(noUsage.inputTokens).toBeNull()
    expect(noUsage.outputTokens).toBeNull()
    expect(noUsage.tokensPerSec).toBeNull()
    expect(noUsage.costUsd).toBeNull()

    const broken = data.results[2]!
    expect(broken.ok).toBe(false)
    expect(broken.error).toContain('429')
  })
})
