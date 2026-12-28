/**
 * Gateway — Offline Model & Local Runtime Detector
 *
 * Discovers offline AI capability on the current machine without loading
 * multi-GB weights into RAM or spawning untrusted processes:
 *   1. Installed local runtime binaries on `PATH` (stat + execute bit only).
 *   2. On-disk model artifacts (`.gguf`, `.safetensors`, `.onnx`, `.mlx`,
 *      `.bin`, Ollama manifests, and HuggingFace Hub repo directories) across
 *      bounded, well-known locations (`MIRA_MODELS_DIR`, `./models`, `~/models`,
 *      `~/.cache/huggingface/hub`, `~/.ollama/models/manifests`,
 *      `~/.cache/lm-studio/models`).
 *   3. Mira's built-in rule-based fallback (`offline/mira-local`), which is
 *      always ready with zero downloads or API keys.
 *
 * Security & performance rules:
 *   - Never follows symlinks during directory walks.
 *   - Caps recursion depth, directory entries scanned, and models returned.
 *   - Never reads model weight bytes (metadata is inferred from names/sizes).
 *   - Never exposes raw absolute host paths or usernames in serialized output.
 */

import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'

export type OfflineModelFormat =
  | 'gguf'
  | 'safetensors'
  | 'onnx'
  | 'mlx'
  | 'bin'
  | 'ollama-manifest'
  | 'hf-repo'

export type OfflineModelSource =
  | 'env'
  | 'workspace'
  | 'home'
  | 'huggingface'
  | 'ollama'
  | 'lmstudio'

export type OfflineModelFamily = 'embed' | 'vision' | 'reasoning' | 'chat'

export interface InstalledLocalRuntime {
  id: string
  bin: string
  installed: boolean
}

export interface DetectedOfflineModel {
  name: string
  format: OfflineModelFormat
  source: OfflineModelSource
  family: OfflineModelFamily
  status: 'on-disk'
  sizeBytes: number | null
  quant?: string
  suggestedRuntime: string
}

export interface OfflineInventory {
  installedRuntimes: InstalledLocalRuntime[]
  onDiskModels: DetectedOfflineModel[]
  builtIn: {
    id: string
    name: string
    status: 'ready'
    capabilities: string[]
  }
}

export interface OfflineDetectOptions {
  cwd?: string
  homeDir?: string
  env?: Record<string, string | undefined>
  /** Minimum byte size for weight files (default 1 MB for .bin/.safetensors, 1 B for .gguf/.onnx/.mlx). */
  minSizeBytes?: number
  /** Bypass the short memoization cache (useful in tests or manual refreshes). */
  bypassCache?: boolean
}

const RUNTIME_BINS: ReadonlyArray<{ id: string; bin: string }> = [
  { id: 'ollama', bin: 'ollama' },
  { id: 'llama-server', bin: 'llama-server' },
  { id: 'llama-cli', bin: 'llama-cli' },
  { id: 'vllm', bin: 'vllm' },
  { id: 'colibri', bin: 'coli' },
  { id: 'mlx-lm', bin: 'mlx_lm.server' },
]

const FORMAT_BY_EXT: Record<string, OfflineModelFormat> = {
  '.gguf': 'gguf',
  '.safetensors': 'safetensors',
  '.onnx': 'onnx',
  '.mlx': 'mlx',
  '.bin': 'bin',
}

const EMBED_RE = /embed|bge|e5-|nomic|mxbai|snowflake|gte-|jina-embed/i
const VISION_RE = /llava|vision|-vl\b|vl-|pixtral|moondream|qwen.*vl|gemma.*3.*it/i
const REASONING_RE = /\br1\b|reason|think|qwq|o1-|o3-/i
const QUANT_RE = /\b(iq[1-4]_[a-z0-9_]+|q[2-8]_[a-z0-9_]+|q[2-8]_[01]|fp16|bf16|fp32|fp8|int4|int8)\b/i

const MAX_DEPTH = 4
const MAX_ENTRIES_PER_ROOT = 2_000
const MAX_MODELS = 100
const DEFAULT_WEIGHT_MIN_BYTES = 1024 * 1024 // 1 MB avoids tiny tokenizer/config .bin false positives
const CACHE_TTL_MS = 10_000

const BUILT_IN_FALLBACK = {
  id: 'offline/mira-local',
  name: 'Mira Built-in Offline Mode',
  status: 'ready' as const,
  capabilities: ['chat', 'compact', 'classify', 'extract', 'reasoning'],
}

function inferFamily(name: string): OfflineModelFamily {
  if (EMBED_RE.test(name)) return 'embed'
  if (VISION_RE.test(name)) return 'vision'
  if (REASONING_RE.test(name)) return 'reasoning'
  return 'chat'
}

function inferQuant(name: string): string | undefined {
  const m = name.match(QUANT_RE)
  return m ? m[1].toUpperCase() : undefined
}

function suggestRuntime(format: OfflineModelFormat, source: OfflineModelSource): string {
  if (source === 'ollama' || format === 'ollama-manifest') return 'ollama'
  if (source === 'lmstudio') return 'lmstudio'
  if (format === 'gguf') return 'llama-server'
  if (format === 'mlx') return 'mlx-lm'
  if (format === 'onnx') return 'onnxruntime'
  return 'vllm'
}

const DEFAULT_WIN_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD']

function parseWindowsPathExts(pathExt?: string): string[] {
  const raw = (pathExt ?? '').trim()
  const parts = (raw ? raw.split(';') : DEFAULT_WIN_PATHEXT)
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => (e.startsWith('.') ? e : `.${e}`))
  const out: string[] = []
  const seen = new Set<string>()
  for (const ext of parts) {
    for (const variant of [ext, ext.toLowerCase()]) {
      if (!seen.has(variant)) {
        seen.add(variant)
        out.push(variant)
      }
    }
  }
  return out
}

function candidateBinNames(bin: string, platform: NodeJS.Platform, pathExt?: string): string[] {
  if (platform !== 'win32') return [bin]
  const exts = parseWindowsPathExts(pathExt)
  const lowerBin = bin.toLowerCase()
  if (exts.some((ext) => lowerBin.endsWith(ext.toLowerCase()))) {
    return [bin]
  }
  return [bin, ...exts.map((ext) => `${bin}${ext}`)]
}

function isExecutableInPath(
  bin: string,
  pathEnv: string,
  opts?: { platform?: NodeJS.Platform; pathExt?: string },
): boolean {
  if (!pathEnv) return false
  const platform = opts?.platform ?? process.platform
  const sep = platform === 'win32' ? ';' : ':'
  const names = candidateBinNames(bin, platform, opts?.pathExt)
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, '$1')
    if (!trimmed) continue
    for (const name of names) {
      const candidate = join(trimmed, name)
      try {
        const st = statSync(candidate)
        if (!st.isFile()) continue
        if (platform !== 'win32') {
          accessSync(candidate, constants.X_OK)
        }
        return true
      } catch {
        // not present or not executable here
      }
    }
  }
  return false
}

/** Detect installed local LLM runtime binaries by scanning PATH without spawning processes. */
export function detectLocalRuntimes(
  env: Record<string, string | undefined> = process.env,
  opts?: { platform?: NodeJS.Platform },
): InstalledLocalRuntime[] {
  const pathEnv = env.PATH ?? env.Path ?? ''
  const pathExt = env.PATHEXT ?? env.Pathext
  return RUNTIME_BINS.map(({ id, bin }) => ({
    id,
    bin,
    installed: isExecutableInPath(bin, pathEnv, { platform: opts?.platform, pathExt }),
  }))
}

function scanModelRoot(
  rootDir: string,
  source: OfflineModelSource,
  out: DetectedOfflineModel[],
  seen: Set<string>,
  minSizeOverride?: number,
): void {
  if (out.length >= MAX_MODELS || !rootDir) return
  try {
    if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return
  } catch {
    return
  }

  let visited = 0

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || visited >= MAX_ENTRIES_PER_ROOT || out.length >= MAX_MODELS) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= MAX_ENTRIES_PER_ROOT || out.length >= MAX_MODELS) return
      visited++
      // Never follow symlinks to prevent loops or escaping the target directory.
      if (entry.isSymbolicLink()) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        // HuggingFace Hub layout: models--<org>--<repo>/snapshots/...
        if (source === 'huggingface' && depth === 0 && entry.name.startsWith('models--')) {
          const modelName = entry.name.slice('models--'.length).replace(/--/g, '/')
          const key = `${source}:${modelName.toLowerCase()}`
          if (modelName && !seen.has(key)) {
            seen.add(key)
            const quant = inferQuant(modelName)
            out.push({
              name: modelName,
              format: 'hf-repo',
              source,
              family: inferFamily(modelName),
              status: 'on-disk',
              sizeBytes: null,
              ...(quant ? { quant } : {}),
              suggestedRuntime: suggestRuntime('hf-repo', source),
            })
          }
          continue
        }
        walk(fullPath, depth + 1)
        continue
      }

      if (!entry.isFile()) continue

      // Ollama manifest layout: manifests/<registry>/<namespace>/<model>/<tag>
      if (source === 'ollama') {
        const rel = fullPath.slice(rootDir.length).replace(/^[/\\]+/, '')
        const parts = rel.split(/[/\\]/).filter(Boolean)
        if (parts.length >= 4) {
          const tag = parts[parts.length - 1]
          const model = parts[parts.length - 2]
          const namespace = parts[parts.length - 3]
          const label = namespace === 'library' ? `${model}:${tag}` : `${namespace}/${model}:${tag}`
          const key = `${source}:${label.toLowerCase()}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push({
              name: label,
              format: 'ollama-manifest',
              source,
              family: inferFamily(label),
              status: 'on-disk',
              sizeBytes: null,
              suggestedRuntime: 'ollama',
            })
          }
        }
        continue
      }

      const ext = extname(entry.name).toLowerCase()
      const format = FORMAT_BY_EXT[ext]
      if (!format) continue

      let sizeBytes = 0
      try {
        sizeBytes = statSync(fullPath).size
      } catch {
        continue
      }
      const minBytes =
        minSizeOverride !== undefined
          ? minSizeOverride
          : format === 'bin' || format === 'safetensors'
            ? DEFAULT_WEIGHT_MIN_BYTES
            : 1
      if (sizeBytes < minBytes) continue

      const stem = basename(entry.name, ext)
      const key = `${source}:${format}:${stem.toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      const quant = inferQuant(stem)
      out.push({
        name: stem,
        format,
        source,
        family: inferFamily(stem),
        status: 'on-disk',
        sizeBytes,
        ...(quant ? { quant } : {}),
        suggestedRuntime: suggestRuntime(format, source),
      })
    }
  }

  walk(rootDir, 0)
}

/** Scan bounded local directories for offline model files without reading weight bytes. */
export function scanOfflineModelFiles(opts: OfflineDetectOptions = {}): DetectedOfflineModel[] {
  const env = opts.env ?? process.env
  const cwd = resolve(opts.cwd ?? process.cwd())
  const home = resolve(opts.homeDir ?? homedir())

  const roots: Array<{ dir: string; source: OfflineModelSource }> = []
  const envModelsDir = (env.MIRA_MODELS_DIR ?? '').trim()
  if (envModelsDir) {
    roots.push({ dir: resolve(envModelsDir), source: 'env' })
  }
  roots.push(
    { dir: join(cwd, 'models'), source: 'workspace' },
    { dir: join(home, 'models'), source: 'home' },
    { dir: join(home, '.cache', 'huggingface', 'hub'), source: 'huggingface' },
    { dir: join(home, '.ollama', 'models', 'manifests'), source: 'ollama' },
    { dir: join(home, '.cache', 'lm-studio', 'models'), source: 'lmstudio' },
  )

  const out: DetectedOfflineModel[] = []
  const seen = new Set<string>()
  const visitedDirs = new Set<string>()
  for (const { dir, source } of roots) {
    if (visitedDirs.has(dir)) continue
    visitedDirs.add(dir)
    scanModelRoot(dir, source, out, seen, opts.minSizeBytes)
  }
  return out
}

let cachedInventory: { value: OfflineInventory; expiresAt: number } | null = null

/** Detect installed local runtimes, on-disk model files, and built-in offline fallback. */
export function detectOfflineModels(opts: OfflineDetectOptions = {}): OfflineInventory {
  const isCustomScan = Boolean(opts.cwd || opts.homeDir || opts.env || opts.minSizeBytes !== undefined)
  if (!isCustomScan && !opts.bypassCache && cachedInventory && Date.now() < cachedInventory.expiresAt) {
    return cachedInventory.value
  }
  const value: OfflineInventory = {
    installedRuntimes: detectLocalRuntimes(opts.env ?? process.env),
    onDiskModels: scanOfflineModelFiles(opts),
    builtIn: BUILT_IN_FALLBACK,
  }
  if (!isCustomScan) {
    cachedInventory = { value, expiresAt: Date.now() + CACHE_TTL_MS }
  }
  return value
}

/** Clear cached offline model scan results (tests / manual refresh). */
export function resetOfflineModelCache(): void {
  cachedInventory = null
}
