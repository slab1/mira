export interface BenchmarkCatalogEntry {
  id: string
  name: string
  providerId: string
  providerName: string
  hasKey: boolean
  context: number | null
  outputLimit: number | null
  inputPer1M: number
  outputPer1M: number
  priced: boolean
  providerHealth: { status?: string; state?: string; latencyMs?: number } | null
  telemetry: {
    requests: number
    inputTokens: number
    outputTokens: number
    costUSD: number
  } | null
}

export interface BenchmarkResultEntry {
  modelId: string
  providerId: string
  ok: boolean
  latencyMs: number
  inputTokens: number | null
  outputTokens: number | null
  tokensPerSec: number | null
  costUsd: number | null
  costPer1kMeasured: number | null
  inputPer1M: number
  outputPer1M: number
  priced: boolean
  outputPreview: string
  error?: string
}

export type BenchmarkSortKey = 'blended' | 'input' | 'output' | 'provider' | 'usage'

export const BENCHMARK_PRESETS: Array<{ id: string; label: string; prompt: string }> = [
  {
    id: 'latency',
    label: 'Concise Reasoning',
    prompt:
      'Reply in two concise sentences comparing event-driven vs polling architectures for developer tools.',
  },
  {
    id: 'code',
    label: 'TypeScript Function',
    prompt:
      'Write a minimal TypeScript debounce(fn, ms) helper with explicit parameter and return types.',
  },
  {
    id: 'json',
    label: 'Structured JSON',
    prompt:
      'Return only valid JSON with keys "status", "latency_target_ms", and "steps" (3 short strings) for a health check.',
  },
]

/**
 * Standard 3:1 input:output token blend per 1,000 tokens (USD), matching typical
 * coding & agentic turn proportions while allowing exact $/1M comparison too.
 */
export function blendedPer1kUsd(
  inputPer1M: number,
  outputPer1M: number,
  inputWeight = 0.75,
): number {
  const safeWeight = Math.min(1, Math.max(0, inputWeight))
  const per1M = inputPer1M * safeWeight + outputPer1M * (1 - safeWeight)
  return per1M / 1000
}

export function formatUsdRatePer1M(usd: number): string {
  if (!Number.isFinite(usd)) return '—'
  if (usd >= 10) return `$${usd.toFixed(2)}`
  if (usd >= 1) return `$${usd.toFixed(2)}`
  return `$${usd.toFixed(2)}`
}

export function formatUsdPer1k(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return 'Unavailable'
  if (usd === 0) return '$0.0000'
  if (usd < 0.0001) return `$${usd.toFixed(6)}`
  if (usd < 0.01) return `$${usd.toFixed(5)}`
  return `$${usd.toFixed(4)}`
}

export function formatRunCostUsd(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return 'Unavailable'
  if (usd === 0) return '$0.000000'
  if (usd < 0.001) return `$${usd.toFixed(6)}`
  return `$${usd.toFixed(4)}`
}

export function formatContextWindow(tokens: number | null): string {
  if (!tokens || !Number.isFinite(tokens)) return '—'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`
  return String(tokens)
}

/**
 * Selects up to `maxCount` distinct models across configured providers to populate
 * the initial side-by-side comparison grid cleanly.
 */
export function pickDefaultComparisonModels(
  catalog: BenchmarkCatalogEntry[],
  defaultModel: string,
  smallModel: string,
  maxCount = 3,
): string[] {
  const picked: string[] = []
  const byId = new Map(catalog.map((m) => [m.id, m]))
  const push = (id: string) => {
    const clean = id.trim()
    if (!clean || picked.includes(clean) || picked.length >= maxCount) return
    picked.push(clean)
  }

  if (defaultModel && byId.has(defaultModel)) push(defaultModel)
  if (smallModel && byId.has(smallModel)) push(smallModel)

  // Prefer one model per distinct configured provider (preferring providers with API keys)
  const seenProviders = new Set(
    picked.map((id) => byId.get(id)?.providerId ?? id.split('/')[0] ?? ''),
  )
  const sorted = [...catalog].sort((a, b) => {
    if (a.hasKey !== b.hasKey) return a.hasKey ? -1 : 1
    return blendedPer1kUsd(a.inputPer1M, a.outputPer1M) - blendedPer1kUsd(b.inputPer1M, b.outputPer1M)
  })

  for (const m of sorted) {
    if (picked.length >= maxCount) break
    if (!seenProviders.has(m.providerId)) {
      seenProviders.add(m.providerId)
      push(m.id)
    }
  }
  for (const m of sorted) {
    if (picked.length >= maxCount) break
    push(m.id)
  }
  return picked
}

export interface ComparisonSummary {
  fastestLatencyModelId: string | null
  highestTpsModelId: string | null
  cheapestBlendedModelId: string | null
  cheapestMeasuredModelId: string | null
  speedScoreByModel: Record<string, number>
  costRatioByModel: Record<string, number>
}

export function computeBenchmarkSummary(
  selectedEntries: Array<{
    id: string
    inputPer1M: number
    outputPer1M: number
    result?: BenchmarkResultEntry
  }>,
): ComparisonSummary {
  let fastestLatencyModelId: string | null = null
  let fastestMs = Infinity
  let highestTpsModelId: string | null = null
  let highestTps = -1
  let cheapestBlendedModelId: string | null = null
  let lowestBlended = Infinity
  let cheapestMeasuredModelId: string | null = null
  let lowestMeasured = Infinity
  let maxBlended = 0

  for (const item of selectedEntries) {
    const blended = blendedPer1kUsd(item.inputPer1M, item.outputPer1M)
    if (blended > maxBlended) maxBlended = blended
    if (blended < lowestBlended) {
      lowestBlended = blended
      cheapestBlendedModelId = item.id
    }
    const r = item.result
    if (r?.ok) {
      if (r.latencyMs > 0 && r.latencyMs < fastestMs) {
        fastestMs = r.latencyMs
        fastestLatencyModelId = item.id
      }
      if (r.tokensPerSec !== null && r.tokensPerSec > highestTps) {
        highestTps = r.tokensPerSec
        highestTpsModelId = item.id
      }
      if (r.costPer1kMeasured !== null && r.costPer1kMeasured < lowestMeasured) {
        lowestMeasured = r.costPer1kMeasured
        cheapestMeasuredModelId = item.id
      }
    }
  }

  const speedScoreByModel: Record<string, number> = {}
  const costRatioByModel: Record<string, number> = {}

  for (const item of selectedEntries) {
    const blended = blendedPer1kUsd(item.inputPer1M, item.outputPer1M)
    costRatioByModel[item.id] =
      maxBlended > 0 ? Math.max(8, Math.round((blended / maxBlended) * 100)) : 0
    const r = item.result
    if (r?.ok && r.latencyMs > 0 && Number.isFinite(fastestMs)) {
      speedScoreByModel[item.id] = Math.max(10, Math.round((fastestMs / r.latencyMs) * 100))
    }
  }

  return {
    fastestLatencyModelId,
    highestTpsModelId,
    cheapestBlendedModelId,
    cheapestMeasuredModelId,
    speedScoreByModel,
    costRatioByModel,
  }
}

export function sortBenchmarkCatalog(
  models: BenchmarkCatalogEntry[],
  sortBy: BenchmarkSortKey,
  filterProvider: string,
): BenchmarkCatalogEntry[] {
  const filtered = filterProvider
    ? models.filter((m) => m.providerId.toLowerCase() === filterProvider.toLowerCase())
    : models

  return [...filtered].sort((a, b) => {
    if (sortBy === 'input') return a.inputPer1M - b.inputPer1M
    if (sortBy === 'output') return a.outputPer1M - b.outputPer1M
    if (sortBy === 'provider') {
      const pCmp = a.providerId.localeCompare(b.providerId)
      return pCmp !== 0 ? pCmp : a.id.localeCompare(b.id)
    }
    if (sortBy === 'usage') {
      const aReq = a.telemetry?.requests ?? 0
      const bReq = b.telemetry?.requests ?? 0
      if (aReq !== bReq) return bReq - aReq
    }
    return blendedPer1kUsd(a.inputPer1M, a.outputPer1M) - blendedPer1kUsd(b.inputPer1M, b.outputPer1M)
  })
}

export function buildComparisonMarkdown(
  columns: Array<{
    id: string
    providerId: string
    inputPer1M: number
    outputPer1M: number
    priced: boolean
    result?: BenchmarkResultEntry
  }>,
): string {
  if (columns.length === 0) return ''
  const headers = ['Metric', ...columns.map((c) => `\`${c.id}\``)]
  const sep = ['---', ...columns.map(() => '---')]
  const rows: string[][] = [
    ['Provider', ...columns.map((c) => c.providerId || '—')],
    ['Input $/1M', ...columns.map((c) => formatUsdRatePer1M(c.inputPer1M))],
    ['Output $/1M', ...columns.map((c) => formatUsdRatePer1M(c.outputPer1M))],
    [
      'Est. $/1K (3:1)',
      ...columns.map((c) => formatUsdPer1k(blendedPer1kUsd(c.inputPer1M, c.outputPer1M))),
    ],
    ['Tariff Source', ...columns.map((c) => (c.priced ? 'Known rate' : 'Default estimate'))],
    [
      'Live Latency',
      ...columns.map((c) =>
        c.result ? (c.result.ok ? `${c.result.latencyMs} ms` : `Error (${c.result.latencyMs} ms)`) : '—',
      ),
    ],
    [
      'Throughput',
      ...columns.map((c) =>
        c.result?.tokensPerSec !== null && c.result?.tokensPerSec !== undefined
          ? `${c.result.tokensPerSec} tok/s`
          : '—',
      ),
    ],
    [
      'Measured Run Cost',
      ...columns.map((c) =>
        c.result ? formatRunCostUsd(c.result.costUsd) : '—',
      ),
    ],
  ]

  const fmtRow = (cells: string[]) => `| ${cells.join(' | ')} |`
  return [fmtRow(headers), fmtRow(sep), ...rows.map(fmtRow)].join('\n')
}
