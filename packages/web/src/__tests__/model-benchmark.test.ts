import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  blendedPer1kUsd,
  buildComparisonMarkdown,
  computeBenchmarkSummary,
  formatContextWindow,
  formatRunCostUsd,
  formatUsdPer1k,
  pickDefaultComparisonModels,
  sortBenchmarkCatalog,
  type BenchmarkCatalogEntry,
} from '../components/benchmarkHelpers'

const SAMPLE_CATALOG: BenchmarkCatalogEntry[] = [
  {
    id: 'anthropic/claude-sonnet-4',
    name: 'Claude Sonnet 4',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    hasKey: true,
    context: 200000,
    outputLimit: 8192,
    inputPer1M: 3,
    outputPer1M: 15,
    priced: true,
    providerHealth: { status: 'healthy', latencyMs: 520 },
    telemetry: { requests: 12, inputTokens: 10000, outputTokens: 2000, costUSD: 0.06 },
  },
  {
    id: 'openai/gpt-4o-mini',
    name: 'GPT-4o mini',
    providerId: 'openai',
    providerName: 'OpenAI',
    hasKey: true,
    context: 128000,
    outputLimit: 16384,
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    priced: true,
    providerHealth: { status: 'healthy', latencyMs: 280 },
    telemetry: { requests: 4, inputTokens: 2000, outputTokens: 500, costUSD: 0.0006 },
  },
  {
    id: 'deepseek/deepseek-chat',
    name: 'DeepSeek Chat',
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    hasKey: false,
    context: 64000,
    outputLimit: 8192,
    inputPer1M: 0.14,
    outputPer1M: 0.28,
    priced: true,
    providerHealth: null,
    telemetry: null,
  },
]

describe('benchmarkHelpers', () => {
  test('blendedPer1kUsd calculates 3:1 input/output weighted cost per 1K tokens', () => {
    // 0.75 * 0.15 + 0.25 * 0.60 = 0.2625 per 1M -> 0.0002625 per 1K
    expect(blendedPer1kUsd(0.15, 0.6)).toBeCloseTo(0.0002625, 8)
    expect(formatUsdPer1k(0.0002625)).toBe('$0.00026')
    expect(formatRunCostUsd(null)).toBe('Unavailable')
    expect(formatContextWindow(1000000)).toBe('1M')
  })

  test('pickDefaultComparisonModels prioritizes default, smallModel, and distinct keyed providers', () => {
    const picked = pickDefaultComparisonModels(
      SAMPLE_CATALOG,
      'anthropic/claude-sonnet-4',
      'openai/gpt-4o-mini',
      3,
    )
    expect(picked).toEqual([
      'anthropic/claude-sonnet-4',
      'openai/gpt-4o-mini',
      'deepseek/deepseek-chat',
    ])
  })

  test('computeBenchmarkSummary identifies fastest latency, highest tok/s, and cheapest cost', () => {
    const summary = computeBenchmarkSummary([
      {
        id: 'anthropic/claude-sonnet-4',
        inputPer1M: 3,
        outputPer1M: 15,
        result: {
          modelId: 'anthropic/claude-sonnet-4',
          providerId: 'anthropic',
          ok: true,
          latencyMs: 600,
          inputTokens: 80,
          outputTokens: 60,
          tokensPerSec: 100,
          costUsd: 0.00114,
          costPer1kMeasured: 0.00814,
          inputPer1M: 3,
          outputPer1M: 15,
          priced: true,
          outputPreview: 'ok',
        },
      },
      {
        id: 'openai/gpt-4o-mini',
        inputPer1M: 0.15,
        outputPer1M: 0.6,
        result: {
          modelId: 'openai/gpt-4o-mini',
          providerId: 'openai',
          ok: true,
          latencyMs: 300,
          inputTokens: 80,
          outputTokens: 60,
          tokensPerSec: 200,
          costUsd: 0.000048,
          costPer1kMeasured: 0.00034,
          inputPer1M: 0.15,
          outputPer1M: 0.6,
          priced: true,
          outputPreview: 'ok',
        },
      },
    ])

    expect(summary.fastestLatencyModelId).toBe('openai/gpt-4o-mini')
    expect(summary.highestTpsModelId).toBe('openai/gpt-4o-mini')
    expect(summary.cheapestBlendedModelId).toBe('openai/gpt-4o-mini')
    expect(summary.cheapestMeasuredModelId).toBe('openai/gpt-4o-mini')
    expect(summary.speedScoreByModel['openai/gpt-4o-mini']).toBe(100)
    expect(summary.speedScoreByModel['anthropic/claude-sonnet-4']).toBe(50)
  })

  test('sortBenchmarkCatalog supports sorting by cost, usage, and filtering by provider', () => {
    const byUsage = sortBenchmarkCatalog(SAMPLE_CATALOG, 'usage', '')
    expect(byUsage[0]?.id).toBe('anthropic/claude-sonnet-4')

    const onlyOpenAI = sortBenchmarkCatalog(SAMPLE_CATALOG, 'blended', 'openai')
    expect(onlyOpenAI.map((m) => m.id)).toEqual(['openai/gpt-4o-mini'])
  })

  test('buildComparisonMarkdown produces side-by-side markdown table', () => {
    const md = buildComparisonMarkdown([
      {
        id: 'openai/gpt-4o-mini',
        providerId: 'openai',
        inputPer1M: 0.15,
        outputPer1M: 0.6,
        priced: true,
      },
      {
        id: 'anthropic/claude-sonnet-4',
        providerId: 'anthropic',
        inputPer1M: 3,
        outputPer1M: 15,
        priced: true,
      },
    ])
    expect(md).toContain('`openai/gpt-4o-mini`')
    expect(md).toContain('`anthropic/claude-sonnet-4`')
    expect(md).toContain('Input $/1M')
    expect(md).toContain('Est. $/1K (3:1)')
  })
})

describe('SettingsPanel Benchmark wiring', () => {
  test('SettingsPanel includes Benchmarks tab, wide modal class, and ModelBenchmarkView', () => {
    // SettingsPanel is split across SettingsPanel.tsx and components/settings/*.tsx.
    const settingsDir = join(__dirname, '..', 'components', 'settings')
    const settingsSrc = [
      readFileSync(join(__dirname, '..', 'components', 'SettingsPanel.tsx'), 'utf-8'),
      ...readdirSync(settingsDir)
        .filter((f) => f.endsWith('.tsx'))
        .map((f) => readFileSync(join(settingsDir, f), 'utf-8')),
    ].join('\n')
    expect(settingsSrc).toContain("id: 'benchmark'")
    expect(settingsSrc).toContain("label: 'Benchmarks'")
    expect(settingsSrc).toContain('ModelBenchmarkView')
    expect(settingsSrc).toContain('Compare Speed &amp; Cost')
    expect(settingsSrc).toContain('modal-wide')
  })
})
