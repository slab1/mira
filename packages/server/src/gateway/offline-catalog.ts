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
  family: 'chat' | 'reasoning' | 'embed' | 'vision' | 'code'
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
  {
    id: 'qwen2.5-vl-3b',
    name: 'Qwen 2.5 VL 3B Instruct (Q4_K_M)',
    description: 'Local multimodal vision-language model for screenshot inspection and OCR.',
    family: 'vision',
    quant: 'Q4_K_M',
    purposes: ['vision', 'extract'],
    primaryPurpose: 'vision',
    ollamaTag: 'qwen2.5vl:3b',
    ggufUrl:
      'https://huggingface.co/unsloth/Qwen2.5-VL-3B-Instruct-GGUF/resolve/main/Qwen2.5-VL-3B-Instruct-Q4_K_M.gguf',
    ggufFilename: 'Qwen2.5-VL-3B-Instruct-Q4_K_M.gguf',
    sizeBytes: 2_100 * 1024 * 1024,
    minRamGb: 4,
    recommendedRamGb: 8,
  },
  {
    id: 'qwen2.5-coder-1.5b',
    name: 'Qwen 2.5 Coder 1.5B Instruct (Q4_K_M)',
    description: 'Fast compact code assistant for local edits, completions, and context compaction.',
    family: 'code',
    quant: 'Q4_K_M',
    purposes: ['compact', 'chat', 'extract'],
    primaryPurpose: 'chat',
    ollamaTag: 'qwen2.5-coder:1.5b',
    ggufUrl:
      'https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf',
    ggufFilename: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf',
    sizeBytes: 1_120 * 1024 * 1024,
    minRamGb: 3,
    recommendedRamGb: 4,
  },
  {
    id: 'bge-m3',
    name: 'BGE M3 Multilingual Embeddings (Q4_K_M)',
    description: 'High-accuracy multilingual semantic vector model for long-document retrieval.',
    family: 'embed',
    quant: 'Q4_K_M',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'bge-m3:latest',
    ggufUrl: 'https://huggingface.co/gpustack/bge-m3-GGUF/resolve/main/bge-m3-Q4_K_M.gguf',
    ggufFilename: 'bge-m3-Q4_K_M.gguf',
    sizeBytes: 440 * 1024 * 1024,
    minRamGb: 2,
    recommendedRamGb: 4,
  },
]

export const ALLOWED_GGUF_FILENAME_RE = /^[A-Za-z0-9._-]+\.gguf$/
export const ALLOWED_REMOTE_HOSTS = new Set([
  'huggingface.co',
  'hf.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cdn-lfs-eu-1.huggingface.co',
])
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

export function isAllowedRemoteDownloadUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'invalid download URL' }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `blocked non-HTTPS scheme (${parsed.protocol})` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials in download URL are not permitted' }
  }
  const host = parsed.hostname.toLowerCase()
  const isHfCdnHost =
    host === 'cdn.hf.co' ||
    host.endsWith('.cdn.hf.co') ||
    host === 'xethub.hf.co' ||
    host.endsWith('.xethub.hf.co') ||
    host.endsWith('.cdn-lfs.huggingface.co') ||
    /^cdn-lfs(?:-[a-z0-9-]+)?\.huggingface\.co$/.test(host) ||
    /^[a-z0-9.-]+\.cdn-lfs(?:-[a-z0-9-]+)?\.huggingface\.co$/.test(host)
  if (!ALLOWED_REMOTE_HOSTS.has(host) && !isHfCdnHost) {
    return { ok: false, reason: `download host "${host}" is not in the allowlist` }
  }
  return { ok: true, url: parsed }
}

/** Validate admin-supplied custom GGUF catalog entries (never fabricates SHA-256 hashes). */
export function validateCustomCatalogEntries(raw: unknown): OfflineCatalogEntry[] {
  if (!Array.isArray(raw)) return []
  const builtInIds = new Set(OFFLINE_MODEL_CATALOG.map((e) => e.id.toLowerCase()))
  const seen = new Set<string>()
  const out: OfflineCatalogEntry[] = []

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<OfflineCatalogEntry>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    const ggufUrl = typeof rec.ggufUrl === 'string' ? rec.ggufUrl.trim() : ''
    const ggufFilename = typeof rec.ggufFilename === 'string' ? rec.ggufFilename.trim() : ''
    const ollamaTag = typeof rec.ollamaTag === 'string' ? rec.ollamaTag.trim() : ''
    const sizeBytes = typeof rec.sizeBytes === 'number' ? rec.sizeBytes : NaN
    const minRamGb = typeof rec.minRamGb === 'number' ? rec.minRamGb : 4
    const recommendedRamGb = typeof rec.recommendedRamGb === 'number' ? rec.recommendedRamGb : Math.max(minRamGb, 8)
    const sha256 = typeof rec.sha256 === 'string' && rec.sha256.trim() ? rec.sha256.trim().toLowerCase() : undefined

    if (!id || !CUSTOM_ID_RE.test(id)) continue
    if (builtInIds.has(id.toLowerCase()) || seen.has(id.toLowerCase())) continue
    if (!name || name.length > 120) continue
    if (!ALLOWED_GGUF_FILENAME_RE.test(ggufFilename)) continue
    if (!isAllowedRemoteDownloadUrl(ggufUrl).ok) continue
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) continue
    if (sha256 !== undefined && !SHA256_HEX_RE.test(sha256)) continue

    const family =
      rec.family === 'embed' ||
      rec.family === 'reasoning' ||
      rec.family === 'vision' ||
      rec.family === 'code' ||
      rec.family === 'chat'
        ? rec.family
        : 'chat'
    const allowedSlots: readonly CapabilitySlot[] = [
      'chat',
      'reasoning',
      'embed',
      'compact',
      'classify',
      'extract',
      'vision',
    ]
    const purposes = Array.isArray(rec.purposes)
      ? rec.purposes.filter((p): p is CapabilitySlot => allowedSlots.includes(p as CapabilitySlot))
      : []
    const effectivePurposes: readonly CapabilitySlot[] = purposes.length > 0 ? purposes : [family === 'embed' ? 'embed' : 'chat']
    const primaryPurpose =
      rec.primaryPurpose && effectivePurposes.includes(rec.primaryPurpose)
        ? rec.primaryPurpose
        : effectivePurposes[0]

    seen.add(id.toLowerCase())
    out.push({
      id,
      name,
      description:
        typeof rec.description === 'string' && rec.description.trim()
          ? rec.description.trim().slice(0, 240)
          : 'Custom offline GGUF model entry.',
      family,
      quant: typeof rec.quant === 'string' && rec.quant.trim() ? rec.quant.trim().slice(0, 24) : 'CUSTOM',
      purposes: effectivePurposes,
      primaryPurpose,
      ollamaTag: ollamaTag || id,
      ggufUrl,
      ggufFilename,
      sizeBytes,
      minRamGb: Math.max(1, minRamGb),
      recommendedRamGb: Math.max(1, recommendedRamGb),
      ...(sha256 ? { sha256 } : {}),
    })
  }
  return out
}

/** Merge validated custom entries onto the curated built-in catalog without overriding built-ins. */
export function mergeCustomCatalogEntries(
  customEntries?: readonly OfflineCatalogEntry[],
): readonly OfflineCatalogEntry[] {
  if (!customEntries || customEntries.length === 0) return OFFLINE_MODEL_CATALOG
  const valid = validateCustomCatalogEntries(customEntries)
  return valid.length > 0 ? [...OFFLINE_MODEL_CATALOG, ...valid] : OFFLINE_MODEL_CATALOG
}

export function findCatalogEntry(
  id: string,
  customEntries?: readonly OfflineCatalogEntry[],
): OfflineCatalogEntry | undefined {
  const normalized = id.trim().toLowerCase()
  const catalog = mergeCustomCatalogEntries(customEntries)
  return catalog.find(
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
  customEntries?: readonly OfflineCatalogEntry[]
}): CatalogModelStatus[] {
  const ollama = opts.localProviders.find((p) => p.id.toLowerCase() === 'ollama')
  const ollamaReachable = Boolean(ollama?.reachable)
  const ollamaModels = new Set(
    (ollama?.models ?? []).map((m) =>
      normalizeTag(m.id.startsWith('ollama/') ? m.id.slice('ollama/'.length) : m.id),
    ),
  )

  const diskNames = new Set(opts.onDiskModels.map((m) => m.name.trim().toLowerCase()))
  const diskGgufNames = new Set(
    opts.onDiskModels
      .filter((m) => m.format === 'gguf')
      .map((m) => m.name.trim().toLowerCase()),
  )
  const diskOllamaTags = new Set(
    opts.onDiskModels
      .filter((m) => m.format === 'ollama-manifest' || m.source === 'ollama')
      .map((m) => normalizeTag(m.name)),
  )

  const catalog = mergeCustomCatalogEntries(opts.customEntries)
  return catalog.map((entry) => {
    const { fit, reason } = assessCatalogFit(entry, opts.hardware)
    const bareTag = normalizeTag(entry.ollamaTag)
    const ggufStem = entry.ggufFilename.replace(/\.gguf$/i, '').toLowerCase()

    const installedInOllama = ollamaModels.has(bareTag)
    const hasGgufOnDisk =
      diskGgufNames.has(ggufStem) || diskGgufNames.has(entry.ggufFilename.toLowerCase())
    const hasOllamaManifestOnDisk = diskOllamaTags.has(bareTag)
    const installedOnDisk =
      hasGgufOnDisk ||
      hasOllamaManifestOnDisk ||
      diskNames.has(ggufStem) ||
      diskNames.has(entry.ggufFilename.toLowerCase())

    const recommendedModelId = installedInOllama
      ? `ollama/${entry.ollamaTag}`
      : hasGgufOnDisk
        ? `llama-server/${entry.ggufFilename}`
        : hasOllamaManifestOnDisk || ollamaReachable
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
