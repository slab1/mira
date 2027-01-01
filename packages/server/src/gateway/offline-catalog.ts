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
import { delimiter, dirname, join, resolve } from 'node:path'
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
  contextWindow: number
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

export interface OfflineMicroBundle {
  id: string
  name: string
  description: string
  totalSizeBytes: number
  models: ReadonlyArray<{
    catalogId: string
    role: 'embed' | 'route' | 'extract' | 'classify' | 'compact' | 'chat'
    slots: readonly CapabilitySlot[]
  }>
  pipelineStages: readonly string[]
}

export const OFFLINE_MODEL_CATALOG: readonly OfflineCatalogEntry[] = [
  {
    id: 'bge-micro-v2',
    name: 'BGE Micro v2 (Q8_0)',
    description: 'Ultra-tiny ~19 MiB English embedder for instant local memory search and intent routing.',
    family: 'embed',
    quant: 'Q8_0',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'hf.co/mradermacher/bge-micro-v2-GGUF:Q8_0',
    ggufUrl:
      'https://huggingface.co/mradermacher/bge-micro-v2-GGUF/resolve/main/bge-micro-v2.Q8_0.gguf',
    ggufFilename: 'bge-micro-v2.Q8_0.gguf',
    sizeBytes: 19_577_088,
    minRamGb: 1,
    recommendedRamGb: 1,
    contextWindow: 512,
    sha256: '4f11548f17846dd3c57e3359b30507354da986332abd3214148ee0da1f8f7cfb',
  },
  {
    id: 'all-minilm-l6-v2',
    name: 'All-MiniLM-L6-v2 (Q8_0)',
    description: 'Compact ~24 MiB semantic encoder ideal for fast local intent routing and RAG.',
    family: 'embed',
    quant: 'Q8_0',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'all-minilm:l6-v2',
    ggufUrl:
      'https://huggingface.co/second-state/All-MiniLM-L6-v2-Embedding-GGUF/resolve/main/all-MiniLM-L6-v2-Q8_0.gguf',
    ggufFilename: 'all-MiniLM-L6-v2-Q8_0.gguf',
    sizeBytes: 25_008_064,
    minRamGb: 1,
    recommendedRamGb: 1,
    contextWindow: 512,
    sha256: '263215c3cadd6e16740741a7624ab4cbb6c8e777688bd5331ecfbf5681c2f8ed',
  },
  {
    id: 'snowflake-arctic-embed-xs',
    name: 'Snowflake Arctic Embed XS (Q8_0)',
    description: 'Best-in-class ~24 MiB retrieval-tuned embedder for hybrid search and tool routing.',
    family: 'embed',
    quant: 'Q8_0',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'snowflake-arctic-embed:22m',
    ggufUrl:
      'https://huggingface.co/mradermacher/snowflake-arctic-embed-xs-GGUF/resolve/main/snowflake-arctic-embed-xs.Q8_0.gguf',
    ggufFilename: 'snowflake-arctic-embed-xs.Q8_0.gguf',
    sizeBytes: 25_279_840,
    minRamGb: 1,
    recommendedRamGb: 1,
    contextWindow: 512,
    sha256: 'a2fe17db11616959ab2235a7727bc7d080becfe77b6ab16671b25866da8ea582',
  },
  {
    id: 'gte-small',
    name: 'GTE Small (Q8_0)',
    description: 'High-precision ~35 MiB English semantic encoder for memory and code relevance.',
    family: 'embed',
    quant: 'Q8_0',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'hf.co/ggml-org/gte-small-Q8_0-GGUF:Q8_0',
    ggufUrl:
      'https://huggingface.co/ggml-org/gte-small-Q8_0-GGUF/resolve/main/gte-small-q8_0.gguf',
    ggufFilename: 'gte-small-q8_0.gguf',
    sizeBytes: 36_685_056,
    minRamGb: 1,
    recommendedRamGb: 1,
    contextWindow: 512,
    sha256: '945a2da32e7bfb2cdb3a3fde50bc40c5d103db84fedc078adf415f3bb10f2ed0',
  },
  {
    id: 'bge-small-en-v1.5',
    name: 'BGE Small EN v1.5 (Q8_0)',
    description: 'Ultra-light ~35 MiB English semantic embeddings for fast local memory search.',
    family: 'embed',
    quant: 'Q8_0',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'quentinz/bge-small-en-v1.5:q8_0',
    ggufUrl:
      'https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/main/bge-small-en-v1.5-q8_0.gguf',
    ggufFilename: 'bge-small-en-v1.5-q8_0.gguf',
    sizeBytes: 36_806_944,
    minRamGb: 1,
    recommendedRamGb: 2,
    contextWindow: 512,
    sha256: 'ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514',
  },
  {
    id: 'smollm2-135m',
    name: 'SmolLM2 135M Instruct (Q8_0)',
    description: 'Snappy ~138 MiB micro-SLM for grammar-constrained classification, extraction, and short summaries.',
    family: 'chat',
    quant: 'Q8_0',
    purposes: ['classify', 'extract', 'compact', 'chat'],
    primaryPurpose: 'classify',
    ollamaTag: 'smollm2:135m',
    ggufUrl:
      'https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q8_0.gguf',
    ggufFilename: 'SmolLM2-135M-Instruct-Q8_0.gguf',
    sizeBytes: 144_811_360,
    minRamGb: 1,
    recommendedRamGb: 2,
    contextWindow: 8192,
    sha256: '5a1395716f7913741cc51d98581b9b1228d80987a9f7d3664106742eb06bba83',
  },
  {
    id: 'granite-4.0-h-350m',
    name: 'Granite 4.0 H 350M (Q3_K_M)',
    description: 'Hybrid Mamba-2+attention ~180 MiB micro-model built for low-RAM function routing and RAG.',
    family: 'chat',
    quant: 'Q3_K_M',
    purposes: ['classify', 'extract', 'compact', 'chat'],
    primaryPurpose: 'classify',
    ollamaTag: 'granite4:350m-h',
    ggufUrl:
      'https://huggingface.co/unsloth/granite-4.0-h-350m-GGUF/resolve/main/granite-4.0-h-350m-Q3_K_M.gguf',
    ggufFilename: 'granite-4.0-h-350m-Q3_K_M.gguf',
    sizeBytes: 188_700_064,
    minRamGb: 1,
    recommendedRamGb: 2,
    contextWindow: 8192,
    sha256: 'e56b7272abb7e5374b15c4006d1cbb309abd58900891c6135d3aedfd336fc3da',
  },
  {
    id: 'lfm2-350m',
    name: 'LFM2 350M (Q3_K_M)',
    description: 'Hybrid conv+attention ~184 MiB edge SLM optimized for structured extraction and tool routing.',
    family: 'chat',
    quant: 'Q3_K_M',
    purposes: ['extract', 'classify', 'compact', 'chat'],
    primaryPurpose: 'extract',
    ollamaTag: 'lfm2:350m',
    ggufUrl:
      'https://huggingface.co/unsloth/LFM2-350M-GGUF/resolve/main/LFM2-350M-Q3_K_M.gguf',
    ggufFilename: 'LFM2-350M-Q3_K_M.gguf',
    sizeBytes: 193_149_664,
    minRamGb: 1,
    recommendedRamGb: 2,
    contextWindow: 8192,
    sha256: '2f596419ea04276ad85c92c21cdfe962312c3ff6b66b565d17ac7685e7ff5379',
  },
  {
    id: 'smollm2-360m',
    name: 'SmolLM2 360M Instruct (Q3_K_S)',
    description: 'Compact ~208 MiB micro-SLM for offline compaction, routing, and brief chat.',
    family: 'chat',
    quant: 'Q3_K_S',
    purposes: ['compact', 'classify', 'extract', 'chat'],
    primaryPurpose: 'compact',
    ollamaTag: 'smollm2:360m',
    ggufUrl:
      'https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/resolve/main/SmolLM2-360M-Instruct-Q3_K_S.gguf',
    ggufFilename: 'SmolLM2-360M-Instruct-Q3_K_S.gguf',
    sizeBytes: 218_674_080,
    minRamGb: 1,
    recommendedRamGb: 2,
    contextWindow: 8192,
    sha256: '1f9887d42aba8663229628833f363ffa6d45d1c77c81640ef05700c0c54f85de',
  },
  {
    id: 'embeddinggemma-300m',
    name: 'EmbeddingGemma 300M (IQ4_XS)',
    description: 'Compact ~217 MiB multilingual (100+ languages) & code embedder with Matryoshka dims.',
    family: 'embed',
    quant: 'IQ4_XS',
    purposes: ['embed'],
    primaryPurpose: 'embed',
    ollamaTag: 'embeddinggemma:300m',
    ggufUrl:
      'https://huggingface.co/mradermacher/embeddinggemma-300m-GGUF/resolve/main/embeddinggemma-300m.IQ4_XS.gguf',
    ggufFilename: 'embeddinggemma-300m.IQ4_XS.gguf',
    sizeBytes: 227_084_704,
    minRamGb: 1,
    recommendedRamGb: 2,
    contextWindow: 2048,
    sha256: '8330ed7c4f5f89394c95ecc94992ac3aae6179198b10f50a5171d08a8a17fcf1',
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
    contextWindow: 8192,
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
    contextWindow: 131072,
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
    contextWindow: 32768,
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
    contextWindow: 32768,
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
    contextWindow: 32768,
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
    contextWindow: 32768,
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
    contextWindow: 32768,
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
    contextWindow: 32768,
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
    contextWindow: 32768,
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
    contextWindow: 8192,
  },
]

export const OFFLINE_MICRO_BUNDLES: readonly OfflineMicroBundle[] = [
  {
    id: 'ultra-lean',
    name: 'Ultra-Lean Router & Search (~24 MiB)',
    description: 'Zero-SLM bundle pairing retrieval-tuned embeddings with hybrid BM25 + lexical reranking for instant intent & tool routing.',
    totalSizeBytes: 25_279_840,
    models: [
      { catalogId: 'snowflake-arctic-embed-xs', role: 'embed', slots: ['embed'] },
    ],
    pipelineStages: ['semantic-route', 'hybrid-retrieve', 'lexical-rerank'],
  },
  {
    id: 'balanced-micro',
    name: 'Balanced Coordinated Micro-Stack (~162 MiB)',
    description: 'Coordinates Arctic Embed XS (~24 MiB) for routing/retrieval with SmolLM2 135M Q8_0 (~138 MiB) for grammar-constrained classification, extraction, and summaries.',
    totalSizeBytes: 25_279_840 + 144_811_360,
    models: [
      { catalogId: 'snowflake-arctic-embed-xs', role: 'embed', slots: ['embed'] },
      { catalogId: 'smollm2-135m', role: 'classify', slots: ['classify', 'extract', 'compact'] },
    ],
    pipelineStages: ['semantic-route', 'hybrid-retrieve', 'lexical-rerank', 'schema-constrained-slm'],
  },
  {
    id: 'max-power-micro',
    name: 'Max-Power Micro Agents (~199 MiB)',
    description: 'Pairs BGE Micro v2 (~19 MiB) with hybrid Mamba-2 Granite 4.0 H 350M (~180 MiB) for strong function routing and extraction strictly within 208 MiB.',
    totalSizeBytes: 19_577_088 + 188_700_064,
    models: [
      { catalogId: 'bge-micro-v2', role: 'embed', slots: ['embed'] },
      { catalogId: 'granite-4.0-h-350m', role: 'classify', slots: ['classify', 'extract', 'compact', 'chat'] },
    ],
    pipelineStages: ['semantic-route', 'hybrid-retrieve', 'lexical-rerank', 'schema-constrained-slm'],
  },
  {
    id: 'smart-bge-lfm2',
    name: 'Extraction Micro-Stack (~203 MiB)',
    description: 'Pairs BGE Micro v2 (~19 MiB) with hybrid conv+attention LFM2 350M (~184 MiB) for structured JSON extraction and tool selection.',
    totalSizeBytes: 19_577_088 + 193_149_664,
    models: [
      { catalogId: 'bge-micro-v2', role: 'embed', slots: ['embed'] },
      { catalogId: 'lfm2-350m', role: 'extract', slots: ['extract', 'classify', 'compact', 'chat'] },
    ],
    pipelineStages: ['semantic-route', 'hybrid-retrieve', 'lexical-rerank', 'schema-constrained-slm'],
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
    const contextWindow =
      typeof rec.contextWindow === 'number' && Number.isFinite(rec.contextWindow) && rec.contextWindow > 0
        ? Math.round(rec.contextWindow)
        : 4096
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
      contextWindow,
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

function expandConfiguredDir(raw: string, homeDir: string, cwd?: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^"(.*)"$/, '$1').trim()
  if (!trimmed || trimmed.length > 500 || /[\0\r\n]/.test(trimmed)) return null
  const expanded =
    trimmed === '~'
      ? homeDir
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? join(homeDir, trimmed.slice(2))
        : trimmed
  if (!expanded) return null
  return cwd ? resolve(cwd, expanded) : resolve(expanded)
}

export function resolveModelsDownloadDir(
  env: Record<string, string | undefined> = process.env,
  homeDir = homedir(),
  extraDirs?: readonly string[],
  cwd?: string,
): { dir: string; label: string } {
  const override = (env.MIRA_MODELS_DIR ?? '').trim()
  if (override) {
    const first = override.split(delimiter).map((p) => expandConfiguredDir(p, homeDir, cwd)).find(Boolean)
    if (first) return { dir: first, label: 'MIRA_MODELS_DIR' }
  }
  if (extraDirs && extraDirs.length > 0) {
    for (let i = 0; i < extraDirs.length; i++) {
      const normalized = expandConfiguredDir(extraDirs[i]!, homeDir, cwd)
      if (normalized) {
        return { dir: normalized, label: `custom[${i + 1}]` }
      }
    }
  }
  return { dir: resolve(homeDir, 'models'), label: '~/models' }
}

/**
 * Ordered, deduplicated list of directories to search when reusing or deleting
 * local `.gguf` weights. Labels are redacted and never contain raw host paths.
 */
export function resolveModelsSearchDirs(
  env: Record<string, string | undefined> = process.env,
  homeDir = homedir(),
  extraDirs?: readonly string[],
  cwd?: string,
): Array<{ dir: string; label: string }> {
  const out: Array<{ dir: string; label: string }> = []
  const seen = new Set<string>()
  const add = (raw: string | undefined, label: string, base?: string) => {
    if (!raw) return
    const normalized = expandConfiguredDir(raw, homeDir, base)
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    out.push({ dir: normalized, label })
  }

  const singleEnv = (env.MIRA_MODELS_DIR ?? '').trim()
  if (singleEnv) {
    const parts = singleEnv.split(delimiter).map((p) => p.trim()).filter(Boolean)
    parts.forEach((p, idx) =>
      add(p, parts.length === 1 ? 'MIRA_MODELS_DIR' : `MIRA_MODELS_DIR[${idx + 1}]`, cwd),
    )
  }

  const multiEnv = (env.MIRA_MODELS_DIRS ?? '').trim()
  if (multiEnv) {
    const parts = multiEnv.split(delimiter).map((p) => p.trim()).filter(Boolean)
    parts.forEach((p, idx) => add(p, `MIRA_MODELS_DIRS[${idx + 1}]`, cwd))
  }

  if (extraDirs && extraDirs.length > 0) {
    extraDirs.slice(0, 20).forEach((p, idx) => add(p, `custom[${idx + 1}]`, cwd))
  }

  if (cwd) {
    add(join(cwd, 'models'), './models')
  }
  add(join(homeDir, 'models'), '~/models')
  add(join(homeDir, '.local', 'share', 'models'), '~/.local/share/models')
  add(join(homeDir, '.cache', 'llama.cpp'), '~/.cache/llama.cpp')
  const llamaCache = (env.LLAMA_CACHE ?? '').trim()
  if (llamaCache) {
    add(llamaCache, 'LLAMA_CACHE', cwd)
  }

  return out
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
    extraDirs?: readonly string[]
    cwd?: string
    totalRamBytes?: number
    freeRamBytes?: number
    freeDiskBytes?: number | null
  },
): MachineHardwareInfo {
  const { dir, label } = resolveModelsDownloadDir(
    opts?.env,
    opts?.homeDir,
    opts?.extraDirs,
    opts?.cwd,
  )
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
