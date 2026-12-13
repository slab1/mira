import { cpus, freemem, totalmem } from 'node:os'
import type { ModelSpec, QuantVariant } from '../models/model-registry.js'

export interface HardwareInfo {
  totalGB: number
  freeGB: number
  cpuCores: number
}

const GB = 1024 ** 3

export function probeHardware(): HardwareInfo {
  return { totalGB: totalmem() / GB, freeGB: freemem() / GB, cpuCores: cpus().length }
}

/** KV cache size in GB for `ctx` tokens at fp16 (K and V, every layer). */
export function kvCacheGB(spec: ModelSpec, ctx: number): number {
  const { layers, kvHeads, headDim } = spec.kv
  return (2 * layers * kvHeads * headDim * 2 * ctx) / GB
}

export interface VariantChoice {
  variant: QuantVariant
  numCtx: number
  estimatedGB: number
  reason: string
}

/** Memory kept back for the OS and Mira itself. */
const RESERVE_GB = 2.5
const CTX_STEPS = [8192, 4096, 2048]

/**
 * Pick the best-quality variant that fits the machine, trying larger
 * contexts first. Returns undefined when nothing fits, so the caller can
 * route to a smaller model or cloud instead of loading something that swaps.
 * Estimates are a floor: measure real usage before trusting them.
 */
export function pickVariant(
  spec: ModelSpec,
  hw: HardwareInfo,
  opts: { includeUnverified?: boolean } = {},
): VariantChoice | undefined {
  const budget = hw.totalGB - RESERVE_GB
  const byQuality = spec.variants
    .filter((v) => v.verified !== false || opts.includeUnverified)
    .sort((a, b) => b.weightsGB - a.weightsGB)
  for (const numCtx of CTX_STEPS) {
    for (const variant of byQuality) {
      const estimatedGB = variant.weightsGB + kvCacheGB(spec, numCtx)
      if (estimatedGB <= budget) {
        return {
          variant,
          numCtx,
          estimatedGB,
          reason: `${variant.quant} at ${numCtx} ctx needs ~${estimatedGB.toFixed(1)} GB of ${budget.toFixed(1)} GB usable`,
        }
      }
    }
  }
  return undefined
}
