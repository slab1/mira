/**
 * Gateway — Curated Offline Model Catalog & Hardware Sizing
 *
 * Provides a verified, lightweight catalog of open-weight models tailored to
 * Mira's capability slots (`chat`, `reasoning`, `embed`, `compact`, `classify`,
 * `extract`), sized dynamically against the host's RAM and free disk space.
 *
 * Security notes:
 *   - Only curated HuggingFace GGUF URLs and official Ollama tags live here;
 *     client requests reference models by `id` slug, never raw URLs.
 *   - Excludes pickle/`.bin` formats — weights are strictly `.gguf` or Ollama.
 */

import { existsSync, statfsSync } from 'node:fs'
import { homedir, freemem, totalmem } from 'node:os'
import { dirname, resolve } from 'node:path'
import type { CapabilitySlot } from './capabilities.js'
import type { DiscoveredLocalProvider } from './models.js'
import type { DetectedOfflineModel } from './offline-models.js'

export interface OfflineCatalogEntry {
  id: string
  name: string
  description: string
  family: 'chat' | 'reasoning' | 'embed'
  quant: string
  purposes: readonly CapabilitySlot[]
  primaryPurpose: CapabilitySlot
  ollamaTag: string
  ggufUrl: string
  ggufFilename: string
  sizeBytes: number
  minRamGb: number
  recommendedRamGb: number
  sha256?: string
}

export type HardwareFit = 'recommended' | 'fits' | 'too-large'

export interface MachineHardwareInfo {
  totalRamGb: number
  freeRamGb: number
  freeDiskGb: number | null
  freeDiskBytes: number | null
  modelsDirLabel: string
}

export interface CatalogModelStatus extends OfflineCatalogEntry {
  fit: HardwareFit
  fitReason: string
  installedInOllama: boolean
  installedOnDisk: boolean
  installed: boolean
  assignedSlots: CapabilitySlot[]
  recommendedModelId: string
}

export const OFFLINE_MODEL_CATALOG: readonly OfflineCatalogEntry[] = [
  {
    id: 'bge-small-en-v1.5',
    name: 'BGE Small EN v1.5 (Q8_0)',
    description: 'Ultra-light English semantic embeddings for fast local memory search.',
    family: 'embed',
    quant: 'Q8_0',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'quentinz/bge-small-en-v1.5:q8_0',
    ggufUrl:
      'https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/main/bge-small-en-v1.5-q8_0.gguf',
    ggufFilename: 'bge-small-en-v1.5-q8_0.gguf',
    sizeBytes: 70 * 1024 * 1024,
    minRamGb: 1,
    recommendedRamGb: 2,
  },
  {
    id: 'nomic-embed-text',
    name: 'Nomic Embed Text v1.5 (Q4_K_M)',
    description: 'Long-context (8K) semantic embeddings ideal for code & repo indexing.',
    family: 'embed',
    quant: 'Q4_K_M',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'nomic-embed-text:latest',
    ggufUrl:
      'https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/main/nomic-embed-text-v1.5.Q4_K_M.gguf',
    ggufFilename: 'nomic-embed-text-v1.5.Q4_K_M.gguf',
    sizeBytes: 274 * 1024 * 1024,
    minRamGb: 2,
    recommendedRamGb: 4,
  },
  {
    id: 'llama3.2-1b',
    name: 'Llama 3.2 1B Instruct (Q4_K_M)',
    description: 'Very low memory footprint for quick intent classification and extraction.',
    family: 'chat',
    quant: 'Q4_K_M',
    purposes: ['classify', 'extract', 'compact'],
    primaryPurpose: 'classify',
    ollamaTag: 'llama3.2:1b',
    ggufUrl:
      'https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf',
    ggufFilename: 'Llama-3.2-1B-Instruct-Q4_K_M.gguf',
    sizeBytes: 808 * 1024 * 1024,
    minRamGb: 2,
    recommendedRamGb: 4,
  },
  {
    id: 'qwen2.5-1.5b',
    name: 'Qwen 2.5 1.5B Instruct (Q4_K_M)',
    description: 'Crisp structured JSON extraction, compaction, and classification.',
    family: 'chat',
    quant: 'Q4_K_M',
    purposes: ['classify', 'extract', 'compact'],
    primaryPurpose: 'extract',
    ollamaTag: 'qwen2.5:1.5b',
    ggufUrl:
      'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf',
    ggufFilename: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
    sizeBytes: 1_120 * 1024 * 1024,
    minRamGb: 3,
    recommendedRamGb: 4,
  },
  {
    id: 'qwen2.5-3b',
    name: 'Qwen 2.5 3B Instruct (Q4_K_M)',
    description: 'Balanced small offline model for compaction, summaries, and light chat.',
    family: 'chat',
    quant: 'Q4_K_M',
    purposes: ['compact', 'classify', 'extract', 'chat'],
    primaryPurpose: 'compact',
    ollamaTag: 'qwen2.5:3b',
    ggufUrl:
      'https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf',
    ggufFilename: 'qwen2.5-3b-instruct-q4_k_m.gguf',
    sizeBytes: 2_100 * 1024 * 1024,
    minRamGb: 4,
    recommendedRamGb: 8,
  },
  {
    id: 'qwen2.5-coder-7b',
    name: 'Qwen 2.5 Coder 7B Instruct (Q4_K_M)',
    description: 'Dedicated local coding assistant for offline interactive sessions.',
    family: 'chat',
    quant: 'Q4_K_M',
    purposes: ['chat', 'compact'],
    primaryPurpose: 'chat',
    ollamaTag: 'qwen2.5-coder:7b',
    ggufUrl:
      'https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF/resolve/main/qwen2.5-coder-7b-instruct-q4_k_m.gguf',
    ggufFilename: 'qwen2.5-coder-7b-instruct-q4_k_m.gguf',
    sizeBytes: 4_700 * 1024 * 1024,
    minRamGb: 8,
    recommendedRamGb: 16,
  },
  {
    id: 'qwen3-8b',
    name: 'Qwen 3 8B (Q4_K_M)',
    description: 'Versatile local chat and planning model with hybrid thinking mode.',
    family: 'chat',
    quant: 'Q4_K_M',
    purposes: ['chat', 'reasoning'],
    primaryPurpose: 'chat',
    ollamaTag: 'qwen3:8b',
    ggufUrl: 'https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q4_K_M.gguf',
    ggufFilename: 'Qwen3-8B-Q4_K_M.gguf',
    sizeBytes: 5_000 * 1024 * 1024,
    minRamGb: 8,
    recommendedRamGb: 16,
  },
  {
    id: 'deepseek-r1-7b',
    name: 'DeepSeek R1 Distill 7B (Q4_K_M)',
    description: 'Offline step-by-step reasoning and architecture analysis.',
    family: 'reasoning',
    quant: 'Q4_K_M',
    purposes: ['reasoning', 'chat'],
    primaryPurpose: 'reasoning',
    ollamaTag: 'deepseek-r1:7b',
    ggufUrl:
      'https://huggingface.co/bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF/resolve/main/DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf',
    ggufFilename: 'DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf',
    sizeBytes: 4_700 * 1024 * 1024,
    minRamGb: 8,
    recommendedRamGb: 16,
  },
]

export function findCatalogEntry(id: string): OfflineCatalogEntry | undefined {
  const normalized = id.trim().toLowerCase()
  return OFFLINE_MODEL_CATALOG.find(
    (item) =>
      item.id.toLowerCase() === normalized ||
      item.ollamaTag.toLowerCase() === normalized ||
      item.ggufFilename.toLowerCase() === normalized,
  )
}

export function resolveModelsDownloadDir(
  env: Record<string, string | undefined> = process.env,
  homeDir = homedir(),
): { dir: string; label: string } {
  const override = (env.MIRA_MODELS_DIR ?? '').trim()
  if (override) {
    return { dir: resolve(override), label: 'MIRA_MODELS_DIR' }
  }
  return { dir: resolve(homeDir, 'models'), label: '~/models' }
}

function probeFreeDiskBytes(targetDir: string): number | null {
  let probe = targetDir
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  try {
    const stats = statfsSync(probe)
    const free = Number(stats.bavail) * Number(stats.bsize)
    return Number.isFinite(free) && free >= 0 ? free : null
  } catch {
    return null
  }
}

export function getMachineHardwareInfo(
  opts?: {
    env?: Record<string, string | undefined>
    homeDir?: string
    totalRamBytes?: number
    freeRamBytes?: number
    freeDiskBytes?: number | null
  },
): MachineHardwareInfo {
  const { dir, label } = resolveModelsDownloadDir(opts?.env, opts?.homeDir)
  const totalBytes = opts?.totalRamBytes ?? totalmem()
  const freeBytes = opts?.freeRamBytes ?? freemem()
  const diskBytes =
    opts?.freeDiskBytes !== undefined ? opts.freeDiskBytes : probeFreeDiskBytes(dir)
  return {
    totalRamGb: Number((totalBytes / 1024 ** 3).toFixed(1)),
    freeRamGb: Number((freeBytes / 1024 ** 3).toFixed(1)),
    freeDiskGb: diskBytes !== null ? Number((diskBytes / 1024 ** 3).toFixed(1)) : null,
    freeDiskBytes: diskBytes,
    modelsDirLabel: label,
  }
}

export function assessCatalogFit(
  entry: OfflineCatalogEntry,
  hw: MachineHardwareInfo,
): { fit: HardwareFit; reason: string } {
  if (hw.freeDiskBytes !== null && hw.freeDiskBytes < entry.sizeBytes * 1.1) {
    const needGb = ((entry.sizeBytes * 1.1) / 1024 ** 3).toFixed(1)
    return { fit: 'too-large', reason: `Needs ~${needGb} GB free disk` }
  }
  if (hw.totalRamGb < entry.minRamGb) {
    return {
      fit: 'too-large',
      reason: `Requires >= ${entry.minRamGb} GB RAM (${hw.totalRamGb} GB detected)`,
    }
  }
  if (hw.totalRamGb >= entry.recommendedRamGb) {
    return { fit: 'recommended', reason: `Recommended for ${hw.totalRamGb} GB RAM` }
  }
  return { fit: 'fits', reason: `Runs within ${hw.totalRamGb} GB RAM` }
}

function normalizeTag(value: string): string {
  const lower = value.trim().toLowerCase()
  return lower.endsWith(':latest') ? lower.slice(0, -':latest'.length) : lower
}

export function buildCatalogStatusList(opts: {
  hardware: MachineHardwareInfo
  localProviders: DiscoveredLocalProvider[]
  onDiskModels: DetectedOfflineModel[]
  slotBindings?: Partial<Record<CapabilitySlot, string>>
}): CatalogModelStatus[] {
  const ollama = opts.localProviders.find((p) => p.id.toLowerCase() === 'ollama')
  const ollamaReachable = Boolean(ollama?.reachable)
  const ollamaModels = new Set(
    (ollama?.models ?? []).map((m) =>
      normalizeTag(m.id.startsWith('ollama/') ? m.id.slice('ollama/'.length) : m.id),
    ),
  )

  const diskNames = new Set(opts.onDiskModels.map((m) => m.name.trim().toLowerCase()))
  const diskTags = new Set(
    opts.onDiskModels.map((m) => normalizeTag(m.name)),
  )

  return OFFLINE_MODEL_CATALOG.map((entry) => {
    const { fit, reason } = assessCatalogFit(entry, opts.hardware)
    const bareTag = normalizeTag(entry.ollamaTag)
    const ggufStem = entry.ggufFilename.replace(/\.gguf$/i, '').toLowerCase()

    const installedInOllama = ollamaModels.has(bareTag)
    const installedOnDisk =
      diskNames.has(ggufStem) ||
      diskNames.has(entry.ggufFilename.toLowerCase()) ||
      diskTags.has(bareTag)

    const recommendedModelId =
      installedInOllama || ollamaReachable
        ? `ollama/${entry.ollamaTag}`
        : `llama-server/${entry.ggufFilename}`

    const assignedSlots = Object.entries(opts.slotBindings ?? {})
      .filter(([, modelId]) => {
        if (!modelId) return false
        const lower = modelId.trim().toLowerCase()
        const bare = lower.includes('/') ? lower.slice(lower.indexOf('/') + 1) : lower
        return (
          normalizeTag(bare) === bareTag ||
          bare === entry.ggufFilename.toLowerCase() ||
          bare === ggufStem ||
          bare === entry.id.toLowerCase()
        )
      })
      .map(([slot]) => slot as CapabilitySlot)

    return {
      ...entry,
      fit,
      fitReason: reason,
      installedInOllama,
      installedOnDisk,
      installed: installedInOllama || installedOnDisk,
      assignedSlots,
      recommendedModelId,
    }
  })
}
