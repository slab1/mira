/**
 * Gateway — Offline Model & Local Runtime Detector
 *
 * Discovers offline AI capability on the current machine without loading
 * multi-GB weights into RAM or spawning untrusted processes:
 *   1. Installed local runtime binaries on `PATH` and well-known host install
 *      directories (stat + execute bit only).
 *   2. On-disk model artifacts (`.gguf`, `.safetensors`, `.onnx`, `.mlx`,
 *      `.bin`, Ollama manifests, and HuggingFace Hub repo directories) across
 *      bounded, well-known host locations across Linux, macOS, and Windows,
 *      plus user-configured paths (`MIRA_MODELS_DIR`, `MIRA_MODELS_DIRS`,
 *      `routing.modelDirs`, `OLLAMA_MODELS`, `HF_HUB_CACHE`, `HF_HOME`,
 *      `LMSTUDIO_HOME`, `LLAMA_CACHE`).
 *   3. Mira's built-in rule-based fallback (`offline/mira-local`), which is
 *      always ready with zero downloads or API keys.
 *
 * Security & performance rules:
 *   - Never follows symlinks during directory walks.
 *   - Caps recursion depth, directory entries scanned, custom dirs, and models returned.
 *   - Never reads model weight bytes (metadata is inferred from names/sizes).
 *   - Never exposes raw absolute host paths or usernames in serialized output.
 */

import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, extname, join, resolve } from 'node:path'
import { resolveManagedLlamaServerPath } from './runtime-installer.js'
import {
  computeGgufRegistryId,
  defaultLocalModelRegistry,
  isConfinedToRoots,
  isOpaqueLocalModelId,
  type ScannedGgufInput,
} from './local-model-registry.js'
import { ALLOWED_GGUF_FILENAME_RE } from './offline-catalog.js'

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
  | 'config'
  | 'workspace'
  | 'home'
  | 'huggingface'
  | 'ollama'
  | 'lmstudio'
  | 'llamacpp'
  | 'gpt4all'
  | 'jan'
  | 'system'

export type OfflineModelFamily = 'embed' | 'vision' | 'reasoning' | 'chat'

export interface InstalledLocalRuntime {
  id: string
  bin: string
  installed: boolean
}

export interface DetectedOfflineModel {
  id?: string
  name: string
  format: OfflineModelFormat
  source: OfflineModelSource
  family: OfflineModelFamily
  status: 'on-disk'
  sizeBytes: number | null
  quant?: string
  architecture?: string
  contextLength?: number
  embeddingLength?: number
  isEmbedding?: boolean
  hasChatTemplate?: boolean
  dedupedFromCount?: number
  suggestedRuntime: string
}

export interface OfflineScanSourceSummary {
  source: OfflineModelSource
  /** Redacted human-readable label (never contains usernames or raw custom paths). */
  label: string
  origin: 'default' | 'env' | 'config'
  exists: boolean
  modelCount: number
}

export interface OfflineInventory {
  installedRuntimes: InstalledLocalRuntime[]
  onDiskModels: DetectedOfflineModel[]
  scanSources?: OfflineScanSourceSummary[]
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
  /** Additional host directories to scan (e.g. `routing.modelDirs` from config). */
  extraDirs?: readonly string[]
  /** Platform override for deterministic tests. */
  platform?: NodeJS.Platform
  /** Include well-known OS binary directories in addition to PATH. Defaults to true when `env` is not overridden. */
  includeSystemBinDirs?: boolean
  /** Minimum byte size for weight files (default 1 MB for .bin/.safetensors, 1 B for .gguf/.onnx/.mlx). */
  minSizeBytes?: number
  /** Bypass the short memoization cache (useful in tests or manual refreshes). */
  bypassCache?: boolean
  /** Force syncing discovered GGUFs into the persistent local model registry. */
  syncRegistry?: boolean
}

const RUNTIME_BINS: ReadonlyArray<{ id: string; bin: string }> = [
  { id: 'ollama', bin: 'ollama' },
  { id: 'llama-server', bin: 'llama-server' },
  { id: 'llama-cli', bin: 'llama-cli' },
  { id: 'vllm', bin: 'vllm' },
  { id: 'colibri', bin: 'coli' },
  { id: 'mlx-lm', bin: 'mlx_lm.server' },
  { id: 'lmstudio', bin: 'lms' },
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
const MAX_EXTRA_DIRS = 20
const MAX_PATH_LENGTH = 500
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

/** Expand a leading `~`, `~/`, or `~\` prefix against the provided home directory. */
export function expandHomePath(raw: string, home: string = homedir()): string {
  const trimmed = raw.trim().replace(/^"(.*)"$/, '$1').trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2))
  }
  return trimmed
}

/** Validate and normalize a user-supplied model directory path. Returns null if invalid. */
export function normalizeModelDirPath(
  raw: string,
  opts?: { homeDir?: string; cwd?: string },
): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^"(.*)"$/, '$1').trim()
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return null
  if (/[\0\r\n]/.test(trimmed)) return null
  const home = resolve(opts?.homeDir ?? homedir())
  const cwd = resolve(opts?.cwd ?? process.cwd())
  const expanded = expandHomePath(trimmed, home)
  if (!expanded) return null
  return resolve(cwd, expanded)
}

/** Parse a delimiter-separated list of model directories from an env var (`:` on POSIX, `;` on Windows). */
export function parseModelDirsEnv(
  value: string | undefined,
  opts?: { homeDir?: string; cwd?: string; platform?: NodeJS.Platform },
): string[] {
  if (!value || !value.trim()) return []
  const sep = opts?.platform ? (opts.platform === 'win32' ? ';' : ':') : delimiter
  const parts = value
    .split(sep)
    .map((p) => normalizeModelDirPath(p, opts))
    .filter((p): p is string => Boolean(p))
  return [...new Set(parts)].slice(0, MAX_EXTRA_DIRS)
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

function getSystemBinDirs(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  home: string,
): string[] {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    const programFiles = env.ProgramFiles?.trim()
    const dirs: string[] = [join(home, '.local', 'bin'), join(home, '.lmstudio', 'bin')]
    if (localAppData) {
      dirs.push(join(localAppData, 'Programs', 'Ollama'))
      dirs.push(join(localAppData, 'Microsoft', 'WinGet', 'Links'))
    }
    if (programFiles) {
      dirs.push(join(programFiles, 'Ollama'))
    }
    return dirs
  }
  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.ollama', 'bin'),
    join(home, '.lmstudio', 'bin'),
  ]
  if (platform === 'darwin') {
    dirs.push('/Applications/Ollama.app/Contents/Resources')
  }
  return dirs
}

function findExecutableInDirs(
  bin: string,
  dirs: string[],
  opts: { platform: NodeJS.Platform; pathExt?: string },
): string | null {
  const names = candidateBinNames(bin, opts.platform, opts.pathExt)
  const seen = new Set<string>()
  for (const dir of dirs) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, '$1')
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    for (const name of names) {
      const candidate = join(trimmed, name)
      try {
        const st = statSync(candidate)
        if (!st.isFile()) continue
        if (opts.platform !== 'win32') {
          accessSync(candidate, constants.X_OK)
        }
        return candidate
      } catch {
        // not present or not executable here
      }
    }
  }
  return null
}

function isExecutableInDirs(
  bin: string,
  dirs: string[],
  opts: { platform: NodeJS.Platform; pathExt?: string },
): boolean {
  return findExecutableInDirs(bin, dirs, opts) !== null
}

/**
 * Resolve the full executable path for a known local runtime ID by scanning PATH
 * and (by default) well-known OS install directories without spawning processes.
 */
export function resolveLocalRuntimeExecutable(
  runtimeId: string,
  env: Record<string, string | undefined> = process.env,
  opts?: {
    platform?: NodeJS.Platform
    homeDir?: string
    includeSystemBinDirs?: boolean
    includeManagedRuntime?: boolean
  },
): string | null {
  const entry = RUNTIME_BINS.find((r) => r.id === runtimeId)
  if (!entry) return null
  const platform = opts?.platform ?? process.platform
  const home = resolve(opts?.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir())
  if (runtimeId === 'llama-server' && (opts?.includeManagedRuntime ?? true)) {
    const managed = resolveManagedLlamaServerPath(env, home, platform)
    if (managed) return managed
  }
  const sep = platform === 'win32' ? ';' : ':'
  const pathEnv = env.PATH ?? env.Path ?? ''
  const pathExt = env.PATHEXT ?? env.Pathext
  const dirs = pathEnv ? pathEnv.split(sep) : []
  if (opts?.includeSystemBinDirs ?? true) {
    dirs.push(...getSystemBinDirs(platform, env, home))
  }
  return findExecutableInDirs(entry.bin, dirs, { platform, pathExt })
}

/** Detect installed local LLM runtime binaries by scanning PATH (and optional host install dirs) without spawning processes. */
export function detectLocalRuntimes(
  env: Record<string, string | undefined> = process.env,
  opts?: {
    platform?: NodeJS.Platform
    homeDir?: string
    includeSystemBinDirs?: boolean
    includeManagedRuntime?: boolean
  },
): InstalledLocalRuntime[] {
  const platform = opts?.platform ?? process.platform
  const home = resolve(opts?.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir())
  const sep = platform === 'win32' ? ';' : ':'
  const pathEnv = env.PATH ?? env.Path ?? ''
  const pathExt = env.PATHEXT ?? env.Pathext
  const dirs = pathEnv ? pathEnv.split(sep) : []
  if (opts?.includeSystemBinDirs) {
    dirs.push(...getSystemBinDirs(platform, env, home))
  }
  const includeManaged =
    opts?.includeManagedRuntime ??
    (Boolean(opts?.includeSystemBinDirs) || Boolean(env.MIRA_RUNTIME_DIR) || env === process.env)
  const managedLlama = includeManaged
    ? resolveManagedLlamaServerPath(env, home, platform)
    : null
  return RUNTIME_BINS.map(({ id, bin }) => ({
    id,
    bin,
    installed:
      (id === 'llama-server' && Boolean(managedLlama)) ||
      isExecutableInDirs(bin, dirs, { platform, pathExt }),
  }))
}

function isDirectory(dir: string): boolean {
  try {
    return Boolean(dir) && existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function scanModelRoot(
  rootDir: string,
  source: OfflineModelSource,
  sourceLabel: string,
  out: DetectedOfflineModel[],
  ggufInputs: ScannedGgufInput[],
  seen: Set<string>,
  minSizeOverride?: number,
  useRegistryCache = true,
): { exists: boolean; modelCount: number } {
  if (!isDirectory(rootDir)) return { exists: false, modelCount: 0 }
  if (out.length >= MAX_MODELS) return { exists: true, modelCount: 0 }

  const before = out.length
  let visited = 0
  const looksLikeOllamaManifests =
    source === 'ollama' || basename(rootDir).toLowerCase() === 'manifests'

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
        // HuggingFace Hub layout: models--<org>--<repo>/snapshots/... (works in custom dirs too)
        if (depth === 0 && entry.name.startsWith('models--')) {
          const modelName = entry.name.slice('models--'.length).replace(/--/g, '/')
          const effectiveSource: OfflineModelSource =
            source === 'huggingface' ? 'huggingface' : source
          const key = `hf:${modelName.toLowerCase()}`
          if (modelName && !seen.has(key)) {
            seen.add(key)
            const quant = inferQuant(modelName)
            out.push({
              name: modelName,
              format: 'hf-repo',
              source: effectiveSource,
              family: inferFamily(modelName),
              status: 'on-disk',
              sizeBytes: null,
              ...(quant ? { quant } : {}),
              suggestedRuntime: suggestRuntime('hf-repo', effectiveSource),
            })
          }
          continue
        }
        walk(fullPath, depth + 1)
        continue
      }

      if (!entry.isFile()) continue

      // Ollama manifest layout: manifests/<registry>/<namespace>/<model>/<tag>
      if (looksLikeOllamaManifests) {
        const rel = fullPath.slice(rootDir.length).replace(/^[/\\]+/, '')
        const parts = rel.split(/[/\\]/).filter(Boolean)
        if (parts.length >= 4) {
          const tag = parts[parts.length - 1]
          const model = parts[parts.length - 2]
          const namespace = parts[parts.length - 3]
          const label = namespace === 'library' ? `${model}:${tag}` : `${namespace}/${model}:${tag}`
          const key = `ollama:${label.toLowerCase()}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push({
              name: label,
              format: 'ollama-manifest',
              source: 'ollama',
              family: inferFamily(label),
              status: 'on-disk',
              sizeBytes: null,
              suggestedRuntime: 'ollama',
            })
          }
        }
        if (source === 'ollama') continue
      }

      const ext = extname(entry.name).toLowerCase()
      const format = FORMAT_BY_EXT[ext]
      if (!format) continue

      let sizeBytes = 0
      let mtimeMs = 0
      try {
        const st = statSync(fullPath)
        sizeBytes = st.size
        mtimeMs = st.mtimeMs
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
      if (format === 'gguf') {
        const inspected = useRegistryCache
          ? defaultLocalModelRegistry.inspectFile(fullPath, sizeBytes, mtimeMs, stem)
          : { fingerprint: `${sizeBytes}:${entry.name.toLowerCase()}`, header: null }
        const header = inspected.header
        const family: OfflineModelFamily = header?.family ?? inferFamily(stem)
        const quant = header?.quant ?? inferQuant(stem)
        ggufInputs.push({
          filename: entry.name,
          stem,
          resolvedPath: resolve(fullPath),
          source,
          sourceLabel,
          format,
          sizeBytes,
          mtimeMs,
          header,
          family,
          quant,
        })
        continue
      }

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
  return { exists: true, modelCount: out.length - before }
}

export interface ScanRootSpec {
  dir: string
  source: OfflineModelSource
  label: string
  origin: 'default' | 'env' | 'config'
}

/**
 * Single canonical list of local model scan roots shared by discovery,
 * the SQLite registry, the downloader, and `LocalModelRunner`.
 * Labels are always redacted and never expose raw host paths or usernames.
 */
export function resolveAllLocalScanRoots(
  opts: OfflineDetectOptions & { includeOllamaManifests?: boolean } = {},
): ScanRootSpec[] {
  const roots = buildScanRoots(opts)
  const seenDirs = new Set<string>()
  const deduped: ScanRootSpec[] = []
  for (const spec of roots) {
    if (opts.includeOllamaManifests === false && spec.source === 'ollama') continue
    const norm = resolve(spec.dir)
    if (seenDirs.has(norm)) continue
    seenDirs.add(norm)
    deduped.push({ ...spec, dir: norm })
  }
  return deduped
}

function buildScanRoots(opts: OfflineDetectOptions): ScanRootSpec[] {
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const cwd = resolve(opts.cwd ?? process.cwd())
  const home = resolve(opts.homeDir ?? homedir())
  const normOpts = { homeDir: home, cwd, platform }

  const roots: ScanRootSpec[] = []

  // 1. Explicit env dirs (support delimiter-separated multiple paths)
  const envSingleDirs = parseModelDirsEnv(env.MIRA_MODELS_DIR, normOpts)
  envSingleDirs.forEach((dir, idx) => {
    roots.push({
      dir,
      source: 'env',
      label: envSingleDirs.length === 1 ? 'MIRA_MODELS_DIR' : `MIRA_MODELS_DIR[${idx + 1}]`,
      origin: 'env',
    })
  })

  const envMultiDirs = parseModelDirsEnv(env.MIRA_MODELS_DIRS, normOpts)
  envMultiDirs.forEach((dir, idx) => {
    roots.push({
      dir,
      source: 'env',
      label: `MIRA_MODELS_DIRS[${idx + 1}]`,
      origin: 'env',
    })
  })

  // 2. Persisted / caller-supplied custom paths (e.g. routing.modelDirs)
  const extraDirs = (opts.extraDirs ?? [])
    .slice(0, MAX_EXTRA_DIRS)
    .map((p) => normalizeModelDirPath(p, normOpts))
    .filter((p): p is string => Boolean(p))
  extraDirs.forEach((dir, idx) => {
    roots.push({
      dir,
      source: 'config',
      label: `custom[${idx + 1}]`,
      origin: 'config',
    })
  })

  // 3. Runtime-specific env overrides
  const envHfHubCache = normalizeModelDirPath(env.HF_HUB_CACHE ?? '', normOpts)
  const envHfHome = normalizeModelDirPath(env.HF_HOME ?? '', normOpts)
  if (envHfHubCache) {
    roots.push({ dir: envHfHubCache, source: 'huggingface', label: 'HF_HUB_CACHE', origin: 'env' })
  } else if (envHfHome) {
    roots.push({
      dir: join(envHfHome, 'hub'),
      source: 'huggingface',
      label: 'HF_HOME/hub',
      origin: 'env',
    })
  }

  const envOllamaModels = normalizeModelDirPath(env.OLLAMA_MODELS ?? '', normOpts)
  if (envOllamaModels) {
    const manifestDir =
      basename(envOllamaModels).toLowerCase() === 'manifests'
        ? envOllamaModels
        : join(envOllamaModels, 'manifests')
    roots.push({ dir: manifestDir, source: 'ollama', label: 'OLLAMA_MODELS', origin: 'env' })
  }

  const envLmStudio = normalizeModelDirPath(
    env.LM_STUDIO_MODELS ?? env.LMSTUDIO_MODELS ?? '',
    normOpts,
  )
  if (envLmStudio) {
    roots.push({ dir: envLmStudio, source: 'lmstudio', label: 'LM_STUDIO_MODELS', origin: 'env' })
  } else {
    const envLmStudioHome = normalizeModelDirPath(env.LMSTUDIO_HOME ?? '', normOpts)
    if (envLmStudioHome) {
      roots.push({
        dir: join(envLmStudioHome, 'models'),
        source: 'lmstudio',
        label: 'LMSTUDIO_HOME/models',
        origin: 'env',
      })
    }
  }

  const envLlamaCache = normalizeModelDirPath(env.LLAMA_CACHE ?? '', normOpts)
  if (envLlamaCache) {
    roots.push({ dir: envLlamaCache, source: 'llamacpp', label: 'LLAMA_CACHE', origin: 'env' })
  }

  const envXdgCache = normalizeModelDirPath(env.XDG_CACHE_HOME ?? '', normOpts)
  if (envXdgCache) {
    roots.push({
      dir: join(envXdgCache, 'huggingface', 'hub'),
      source: 'huggingface',
      label: 'XDG_CACHE_HOME/huggingface/hub',
      origin: 'env',
    })
    roots.push({
      dir: join(envXdgCache, 'llama.cpp'),
      source: 'llamacpp',
      label: 'XDG_CACHE_HOME/llama.cpp',
      origin: 'env',
    })
  }

  // 4. Standard workspace & home locations across Linux, macOS, and Windows
  roots.push(
    { dir: join(cwd, 'models'), source: 'workspace', label: './models', origin: 'default' },
    { dir: join(home, 'models'), source: 'home', label: '~/models', origin: 'default' },
    {
      dir: join(home, '.local', 'share', 'models'),
      source: 'home',
      label: '~/.local/share/models',
      origin: 'default',
    },
    {
      dir: join(home, '.cache', 'huggingface', 'hub'),
      source: 'huggingface',
      label: '~/.cache/huggingface/hub',
      origin: 'default',
    },
    {
      dir: join(home, '.ollama', 'models', 'manifests'),
      source: 'ollama',
      label: '~/.ollama/models/manifests',
      origin: 'default',
    },
    {
      dir: join(home, '.cache', 'lm-studio', 'models'),
      source: 'lmstudio',
      label: '~/.cache/lm-studio/models',
      origin: 'default',
    },
    {
      dir: join(home, '.lmstudio', 'models'),
      source: 'lmstudio',
      label: '~/.lmstudio/models',
      origin: 'default',
    },
    {
      dir: join(home, '.cache', 'llama.cpp'),
      source: 'llamacpp',
      label: '~/.cache/llama.cpp',
      origin: 'default',
    },
    {
      dir: join(home, '.local', 'share', 'nomic.ai', 'GPT4All'),
      source: 'gpt4all',
      label: '~/.local/share/nomic.ai/GPT4All',
      origin: 'default',
    },
    {
      dir: join(home, 'jan', 'models'),
      source: 'jan',
      label: '~/jan/models',
      origin: 'default',
    },
    {
      dir: join(home, '.local', 'share', 'Jan', 'data', 'models'),
      source: 'jan',
      label: '~/.local/share/Jan/data/models',
      origin: 'default',
    },
  )

  if (platform === 'darwin') {
    roots.push(
      {
        dir: join(home, 'Library', 'Caches', 'llama.cpp'),
        source: 'llamacpp',
        label: '~/Library/Caches/llama.cpp',
        origin: 'default',
      },
      {
        dir: join(home, 'Library', 'Application Support', 'nomic.ai', 'GPT4All'),
        source: 'gpt4all',
        label: '~/Library/Application Support/nomic.ai/GPT4All',
        origin: 'default',
      },
      {
        dir: join(home, 'Library', 'Application Support', 'Jan', 'data', 'models'),
        source: 'jan',
        label: '~/Library/Application Support/Jan/data/models',
        origin: 'default',
      },
    )
  }

  if (platform === 'win32') {
    const localAppData = normalizeModelDirPath(env.LOCALAPPDATA ?? '', normOpts)
    const appData = normalizeModelDirPath(env.APPDATA ?? '', normOpts)
    if (localAppData) {
      roots.push(
        {
          dir: join(localAppData, 'llama.cpp'),
          source: 'llamacpp',
          label: '%LOCALAPPDATA%/llama.cpp',
          origin: 'default',
        },
        {
          dir: join(localAppData, 'nomic.ai', 'GPT4All'),
          source: 'gpt4all',
          label: '%LOCALAPPDATA%/nomic.ai/GPT4All',
          origin: 'default',
        },
      )
    }
    if (appData) {
      roots.push({
        dir: join(appData, 'Jan', 'data', 'models'),
        source: 'jan',
        label: '%APPDATA%/Jan/data/models',
        origin: 'default',
      })
    }
  }

  // Only include global system paths when not running an isolated synthetic home/env scan
  const isSyntheticScan = Boolean(opts.homeDir && !opts.env)
  if (platform === 'linux' && !isSyntheticScan && !opts.homeDir) {
    roots.push(
      {
        dir: '/usr/share/ollama/.ollama/models/manifests',
        source: 'ollama',
        label: '/usr/share/ollama/.ollama/models/manifests',
        origin: 'default',
      },
      {
        dir: '/opt/models',
        source: 'system',
        label: '/opt/models',
        origin: 'default',
      },
    )
  }

  return roots
}

const GGUF_SOURCE_PRIORITY: Record<string, number> = {
  env: 100,
  config: 90,
  home: 80,
  workspace: 70,
  llamacpp: 60,
  lmstudio: 50,
  huggingface: 40,
  jan: 30,
  gpt4all: 20,
  system: 10,
}

function scanWithSummary(opts: OfflineDetectOptions = {}, syncRegistry = false): {
  models: DetectedOfflineModel[]
  scanSources: OfflineScanSourceSummary[]
  ggufInputs: ScannedGgufInput[]
} {
  const roots = resolveAllLocalScanRoots(opts)
  const models: DetectedOfflineModel[] = []
  const ggufInputs: ScannedGgufInput[] = []
  const scanSources: OfflineScanSourceSummary[] = []
  const seen = new Set<string>()
  const countBySourceLabel = new Map<string, number>()

  for (const spec of roots) {
    const beforeGguf = ggufInputs.length
    const { exists, modelCount } = scanModelRoot(
      spec.dir,
      spec.source,
      spec.label,
      models,
      ggufInputs,
      seen,
      opts.minSizeBytes,
      true,
    )
    const ggufAdded = ggufInputs.length - beforeGguf
    countBySourceLabel.set(spec.label, modelCount + ggufAdded)
    scanSources.push({
      source: spec.source,
      label: spec.label,
      origin: spec.origin,
      exists,
      modelCount: modelCount + ggufAdded,
    })
  }

  if (syncRegistry) {
    const synced = defaultLocalModelRegistry.syncFromScan(ggufInputs)
    for (const entry of synced) {
      models.push({
        id: entry.id,
        name: entry.stem,
        format: 'gguf',
        source: entry.source as OfflineModelSource,
        family: entry.family,
        status: 'on-disk',
        sizeBytes: entry.sizeBytes,
        ...(entry.quant ? { quant: entry.quant } : {}),
        ...(entry.architecture ? { architecture: entry.architecture } : {}),
        ...(entry.contextLength !== null ? { contextLength: entry.contextLength } : {}),
        ...(entry.embeddingLength !== null ? { embeddingLength: entry.embeddingLength } : {}),
        isEmbedding: entry.isEmbedding,
        hasChatTemplate: entry.hasChatTemplate,
        ...(entry.dedupedFromCount > 1 ? { dedupedFromCount: entry.dedupedFromCount } : {}),
        suggestedRuntime: suggestRuntime('gguf', entry.source as OfflineModelSource),
      })
    }
  } else {
    // Deduplicate across roots using content fingerprint without mutating global registry
    const dedupedGguf = new Map<string, { input: ScannedGgufInput; id: string; count: number }>()
    for (const item of ggufInputs) {
      const inspected = defaultLocalModelRegistry.inspectFile(
        item.resolvedPath,
        item.sizeBytes,
        item.mtimeMs,
        item.stem,
      )
      const id = computeGgufRegistryId(inspected.fingerprint, item.sizeBytes, item.stem)
      const existing = dedupedGguf.get(id)
      if (!existing) {
        dedupedGguf.set(id, { input: item, id, count: 1 })
      } else {
        existing.count += 1
        const newRank = GGUF_SOURCE_PRIORITY[item.source] ?? 0
        const oldRank = GGUF_SOURCE_PRIORITY[existing.input.source] ?? 0
        if (
          newRank > oldRank ||
          (newRank === oldRank && item.resolvedPath.length < existing.input.resolvedPath.length)
        ) {
          existing.input = item
        }
      }
    }
    for (const { input, id, count } of dedupedGguf.values()) {
      const header = input.header
      models.push({
        id,
        name: input.stem,
        format: 'gguf',
        source: input.source as OfflineModelSource,
        family: header?.family ?? input.family,
        status: 'on-disk',
        sizeBytes: input.sizeBytes,
        ...(input.quant ? { quant: input.quant } : {}),
        ...(header?.architecture ? { architecture: header.architecture } : {}),
        ...(header?.contextLength ? { contextLength: header.contextLength } : {}),
        ...(header?.embeddingLength ? { embeddingLength: header.embeddingLength } : {}),
        isEmbedding: Boolean(header?.isEmbedding || input.family === 'embed'),
        hasChatTemplate: Boolean(header?.hasChatTemplate),
        ...(count > 1 ? { dedupedFromCount: count } : {}),
        suggestedRuntime: suggestRuntime('gguf', input.source as OfflineModelSource),
      })
    }
  }

  return { models: models.slice(0, MAX_MODELS), scanSources, ggufInputs }
}

/**
 * Safely resolve a local `.gguf` model identifier (opaque `lm_...` ID,
 * filename, bare stem, or `llama-server/<file>`) across all canonical scan
 * roots, including nested subdirectories (LM Studio, Jan, HF, etc.).
 * Enforces symlink rejection and strict root-prefix confinement.
 */
export function resolveLocalGgufPath(
  identifier: string,
  opts: OfflineDetectOptions = {},
): { path: string; label: string; sizeBytes: number; id?: string } | null {
  const raw = identifier.trim()
  if (!raw) return null
  const slash = raw.indexOf('/')
  const bare =
    slash > 0 && /^(llama-server|llama-embed|mlx-lm)$/i.test(raw.slice(0, slash).trim())
      ? raw.slice(slash + 1).trim()
      : raw

  const isOpaque = isOpaqueLocalModelId(bare)
  if (!isOpaque) {
    const withExt = bare.toLowerCase().endsWith('.gguf') ? bare : `${bare}.gguf`
    if (!ALLOWED_GGUF_FILENAME_RE.test(withExt)) return null
  }

  const roots = resolveAllLocalScanRoots({ ...opts, includeOllamaManifests: false })
  const allowedDirs = roots.map((r) => r.dir)

  // 1. Check persisted/in-memory registry first (confined to active scan roots)
  const fromRegistry = defaultLocalModelRegistry.resolveConfinedPath(bare, allowedDirs)
  if (fromRegistry) {
    try {
      const st = statSync(fromRegistry)
      const matchedRoot = roots.find((r) => isConfinedToRoots(fromRegistry, [r.dir]))
      const entry = defaultLocalModelRegistry.find(bare)
      return {
        path: fromRegistry,
        label: matchedRoot?.label ?? entry?.sourceLabel ?? '~/models',
        sizeBytes: st.size,
        id: entry?.id,
      }
    } catch {
      // Fall through to live scan if file disappeared
    }
  }

  const targetLower = bare.toLowerCase()
  const targetWithExtLower = targetLower.endsWith('.gguf') ? targetLower : `${targetLower}.gguf`
  const targetStemLower = targetLower.replace(/\.gguf$/i, '')

  // 2. Bounded safe recursive scan across all canonical roots
  for (const spec of roots) {
    if (!isDirectory(spec.dir)) continue
    let visited = 0
    const walk = (dir: string, depth: number): { path: string; sizeBytes: number } | null => {
      if (depth > MAX_DEPTH || visited >= MAX_ENTRIES_PER_ROOT) return null
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return null
      }
      for (const entry of entries) {
        if (visited >= MAX_ENTRIES_PER_ROOT) return null
        visited++
        if (entry.isSymbolicLink()) continue
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          const found = walk(fullPath, depth + 1)
          if (found) return found
          continue
        }
        if (!entry.isFile()) continue
        if (extname(entry.name).toLowerCase() !== '.gguf') continue
        const nameLower = entry.name.toLowerCase()
        const stemLower = basename(entry.name, '.gguf').toLowerCase()
        if (!isOpaque) {
          if (nameLower !== targetWithExtLower && stemLower !== targetStemLower) continue
        }
        if (!isConfinedToRoots(fullPath, [spec.dir])) continue
        try {
          const st = statSync(fullPath)
          if (st.size <= 0) continue
          if (isOpaque) {
            const inspected = defaultLocalModelRegistry.inspectFile(
              fullPath,
              st.size,
              st.mtimeMs,
              stemLower,
            )
            if (computeGgufRegistryId(inspected.fingerprint, st.size, stemLower).toLowerCase() !== targetLower) {
              continue
            }
          }
          return { path: resolve(fullPath), sizeBytes: st.size }
        } catch {
          continue
        }
      }
      return null
    }

    const found = walk(spec.dir, 0)
    if (found) {
      const regEntry = defaultLocalModelRegistry.registerFile({
        filename: basename(found.path),
        stem: basename(found.path, '.gguf'),
        resolvedPath: found.path,
        source: spec.source,
        sourceLabel: spec.label,
        format: 'gguf',
        sizeBytes: found.sizeBytes,
        mtimeMs: statSync(found.path).mtimeMs,
        family: inferFamily(basename(found.path, '.gguf')),
        quant: inferQuant(basename(found.path, '.gguf')),
      })
      return {
        path: found.path,
        label: spec.label,
        sizeBytes: found.sizeBytes,
        id: regEntry?.id,
      }
    }
  }

  return null
}

/** Scan bounded local directories for offline model files without reading weight bytes. */
export function scanOfflineModelFiles(opts: OfflineDetectOptions = {}): DetectedOfflineModel[] {
  return scanWithSummary(opts, Boolean(opts.syncRegistry)).models
}

let cachedInventory: { value: OfflineInventory; expiresAt: number } | null = null

/** Detect installed local runtimes, on-disk model files, and built-in offline fallback. */
export function detectOfflineModels(opts: OfflineDetectOptions = {}): OfflineInventory {
  const isCustomScan = Boolean(
    opts.cwd ||
      opts.homeDir ||
      opts.env ||
      (opts.extraDirs && opts.extraDirs.length > 0) ||
      opts.platform ||
      opts.includeSystemBinDirs !== undefined ||
      opts.minSizeBytes !== undefined,
  )
  if (!isCustomScan && !opts.bypassCache && cachedInventory && Date.now() < cachedInventory.expiresAt) {
    return cachedInventory.value
  }
  const shouldSyncRegistry = opts.syncRegistry ?? !isCustomScan
  const { models, scanSources } = scanWithSummary(opts, shouldSyncRegistry)
  const value: OfflineInventory = {
    installedRuntimes: detectLocalRuntimes(opts.env ?? process.env, {
      platform: opts.platform,
      homeDir: opts.homeDir,
      includeSystemBinDirs: opts.includeSystemBinDirs ?? !opts.env,
    }),
    onDiskModels: models,
    scanSources,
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
