/**
 * Gateway — Pricing & Usage Tracking
 *
 * Single source for cost calculation (per-request + cumulative).
 * Extracted from providers/pricing.ts to be gateway-owned.
 */

export const PRICING_TABLE: Array<{
  match: (m: string) => boolean
  input: number
  output: number
}> = [
  { match: (m) => m.includes('claude-opus'), input: 15, output: 75 },
  { match: (m) => m.includes('claude-3-7-sonnet') || m.includes('claude-sonnet-4'), input: 3, output: 15 },
  { match: (m) => m.includes('claude-sonnet'), input: 3, output: 15 },
  { match: (m) => m.includes('haiku'), input: 0.8, output: 4 },
  { match: (m) => m.includes('gpt-4o-mini') || m.includes('o3-mini'), input: 0.15, output: 0.60 },
  { match: (m) => m.includes('gpt-4o'), input: 2.5, output: 10 },
  { match: (m) => m.includes('gpt-4'), input: 10, output: 30 },
  { match: (m) => m.includes('o1'), input: 15, output: 60 },
  { match: (m) => m.includes('deepseek-v4-flash') || m.includes('deepseek-chat'), input: 0.14, output: 0.28 },
  { match: (m) => m.includes('deepseek-v4-pro') || m.includes('deepseek-reasoner'), input: 0.55, output: 2.19 },
  { match: (m) => m.includes('deepseek'), input: 0.27, output: 1.1 },
  { match: (m) => m.includes('nemotron-3.5-bolt') || m.includes('nemotron-3.5-lightning'), input: 0.12, output: 0.30 },
  { match: (m) => m.includes('nemotron-3-ultra') || m.includes('nemotron-3.5-super'), input: 0.50, output: 1.50 },
  { match: (m) => m.includes('nemotron') || m.includes('laguna') || m.includes('minimax'), input: 0.20, output: 0.60 },
  { match: (m) => m.includes('gemini'), input: 1.25, output: 5 },
  { match: (m) => m.includes('llama') || m.includes('mistral'), input: 0.5, output: 0.8 },
]

export function priceFor(modelID: string): [number, number] {
  const m = modelID.toLowerCase()
  for (const entry of PRICING_TABLE) {
    if (entry.match(m)) return [entry.input, entry.output]
  }
  return [1, 2]
}

export interface ModelPricingInfo {
  inputPer1M: number
  outputPer1M: number
  /** True when matched against a known entry in PRICING_TABLE; false when using the default [1, 2] fallback. */
  priced: boolean
}

export function describeModelPricing(modelID: string): ModelPricingInfo {
  const m = modelID.toLowerCase()
  for (const entry of PRICING_TABLE) {
    if (entry.match(m)) {
      return { inputPer1M: entry.input, outputPer1M: entry.output, priced: true }
    }
  }
  return { inputPer1M: 1, outputPer1M: 2, priced: false }
}

// The UsageStats / createUsageStats / record / statsSnapshot / GatewayStatsStore
// half of this file was removed 2026-10-12: all had zero production callers and
// duplicated the live collector in gateway/stats.ts (SubgatewayStatsCollector),
// which is what the Subgateway actually records into. `priceFor` + PRICING_TABLE
// below remain the single pricing source of truth.
