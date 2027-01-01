/**
 * Gateway — Managed Loopback Local Model Runner
 *
 * Manages a single loopback-only `llama-server` or `mlx_lm.server` child
 * process so users can run downloaded `.gguf` (or MLX) models locally without
 * leaving Mira.
 *
 * Security invariants:
 *   - No shell interpolation (`spawn(..., { shell: false })` only).
 *   - Strictly binds to `127.0.0.1` on an unprivileged port (`1024..65535`).
 *   - `llama-server` model filenames must pass `ALLOWED_GGUF_FILENAME_RE`,
 *     strict directory confinement (`resolved.startsWith(baseDir + sep)`),
 *     and symlink/non-regular-file rejection via `lstatSync`.
 *   - Runtime binaries are resolved strictly from `PATH` execute-bit checks.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { freemem, homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute } from 'node:path'
import { ALLOWED_GGUF_FILENAME_RE, resolveModelsSearchDirs } from './offline-catalog.js'
import {
  assertNotSymlinkIfExists,
  resolveConfinedPath,
} from './offline-downloader.js'
import { resolveLocalGgufPath, resolveLocalRuntimeExecutable } from './offline-models.js'
import { defaultLocalModelRegistry, isOpaqueLocalModelId } from './local-model-registry.js'
import { clearModelsCache } from './models.js'
import { resetCapabilitiesCache } from './capabilities.js'

export type LocalRunnerRuntime = 'llama-server' | 'mlx-lm'
export type LocalRunnerSlot = 'slm' | 'embed'
export type LocalRunnerKvCacheType = 'f16' | 'q8_0' | 'q4_0'
export type FlashAttnFlagStyle = 'value' | 'flag' | 'none'
export interface LlamaReasoningFlagSupport {
  hasReasoningFormat: boolean
  hasReasoningPreserve: boolean
}

export interface LocalRunnerStartOptions {
  runtime: LocalRunnerRuntime
  model: string
  host?: string
  port?: number
  ctxSize?: number
  threads?: number
  gpuLayers?: number
  kvCacheType?: LocalRunnerKvCacheType
  flashAttn?: boolean
  /** Start llama-server in embedding-only mode (`--embedding`). */
  embeddingMode?: boolean
  /** Optional configured custom model scan directories (`routing.modelDirs`). */
  extraDirs?: readonly string[]
}

export interface LocalRunnerStatus {
  running: boolean
  runtime: LocalRunnerRuntime | null
  model: string | null
  host: string
  port: number
  baseURL: string
  pid: number | null
  startedAt: number | null
  lastUsedAt: number | null
  idleTimeoutMs: number
  nCtx: number | null
  supportsTools: boolean | null
  healthy: boolean
  lastError: string | null
  availableRuntimes: Record<LocalRunnerRuntime, boolean>
}

export interface LocalRunnerSpawnedProcess {
  pid?: number
  exitCode: number | null
  killed: boolean
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  removeListener?(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this
  stderr?: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
}

export interface LocalModelRunnerDeps {
  env?: Record<string, string | undefined>
  homeDir?: string
  fetchFn?: typeof fetch
  spawnFn?: (
    command: string,
    args: string[],
    options: { shell: false; stdio: ['ignore', 'ignore', 'pipe']; env?: NodeJS.ProcessEnv },
  ) => LocalRunnerSpawnedProcess
  detectBinaryFn?: (runtime: LocalRunnerRuntime) => boolean
  detectFlashAttnStyleFn?: (binPath: string) => FlashAttnFlagStyle
  detectReasoningFlagsFn?: (binPath: string) => LlamaReasoningFlagSupport
  freeMemFn?: () => number
  minFreeRamBytes?: number
  idleTimeoutMs?: number
  defaultPort?: number
  stopTimeoutMs?: number
  cwd?: string
  getExtraModelDirs?: () => readonly string[]
}

const RUNTIME_BIN: Record<LocalRunnerRuntime, string> = {
  'llama-server': 'llama-server',
  'mlx-lm': 'mlx_lm.server',
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const VALID_KV_CACHE_TYPES = new Set<LocalRunnerKvCacheType>(['f16', 'q8_0', 'q4_0'])
const MLX_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/
/** Dedicated conflict-free loopback ports (deliberately avoids common :8080 and :8081). */
export const DEFAULT_SLM_PORT = 11450
export const DEFAULT_EMBED_PORT = 11451
export const DEFAULT_SLM_IDLE_TIMEOUT_MS = 10 * 60_000
export const DEFAULT_EMBED_IDLE_TIMEOUT_MS = 30 * 60_000
export const DEFAULT_MIN_FREE_RAM_BYTES = 256 * 1024 * 1024
const DEFAULT_STOP_TIMEOUT_MS = 3_000

const flashAttnStyleCache = new Map<string, FlashAttnFlagStyle>()
const reasoningFlagsCache = new Map<string, LlamaReasoningFlagSupport>()

/** Detect whether a `llama-server` binary supports `--reasoning-format` and `--no-reasoning-preserve`. */
export function detectLlamaReasoningFlags(binPath: string): LlamaReasoningFlagSupport {
  const cached = reasoningFlagsCache.get(binPath)
  if (cached) return cached
  let support: LlamaReasoningFlagSupport = {
    hasReasoningFormat: false,
    hasReasoningPreserve: false,
  }
  try {
    const out = execFileSync(binPath, ['--help'], {
      encoding: 'utf8',
      timeout: 1_500,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    support = {
      hasReasoningFormat: /--reasoning-format\b/i.test(out),
      hasReasoningPreserve: /--no-reasoning-preserve\b|--reasoning-preserve\b/i.test(out),
    }
  } catch {
    support = { hasReasoningFormat: false, hasReasoningPreserve: false }
  }
  reasoningFlagsCache.set(binPath, support)
  return support
}

/** Detect whether a `llama-server` binary expects `-fa on` (value), bare `-fa` (flag), or lacks `-fa`. */
export function detectLlamaFlashAttnStyle(binPath: string): FlashAttnFlagStyle {
  const cached = flashAttnStyleCache.get(binPath)
  if (cached) return cached
  let style: FlashAttnFlagStyle = 'value'
  try {
    const out = execFileSync(binPath, ['--help'], {
      encoding: 'utf8',
      timeout: 1_500,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (/-fa\b[^\n]*\[?\s*(?:on|off|auto)\b/i.test(out) || /--flash-attn\s+(?:on|off|auto|\[)/i.test(out)) {
      style = 'value'
    } else if (/-fa\b|--flash-attn\b/i.test(out)) {
      style = 'flag'
    } else {
      style = 'none'
    }
  } catch {
    style = 'value'
  }
  flashAttnStyleCache.set(binPath, style)
  return style
}

/** Recommended low-memory llama-server flags for 20–208 MB micro-models. */
export function getMicroRunnerDefaults(
  model: string,
  slot: LocalRunnerSlot = 'slm',
): Pick<LocalRunnerStartOptions, 'ctxSize' | 'kvCacheType' | 'embeddingMode'> {
  const lower = model.toLowerCase()
  const isEmbed = slot === 'embed' || /embed|bge-|minilm|gte-small/.test(lower)
  const isMicro = /135m|200m|270m|300m|350m|360m|micro|minilm|arctic-embed-xs|bge-small|gte-small/.test(lower)
  if (isEmbed) {
    return { ctxSize: 2048, kvCacheType: 'q8_0', embeddingMode: true }
  }
  return isMicro ? { ctxSize: 4096, kvCacheType: 'q8_0' } : {}
}

function validatePort(port: number | undefined, fallback: number): number {
  const value = port ?? fallback
  if (!Number.isInteger(value) || value < 1024 || value > 65535) {
    throw new Error(`port must be an integer between 1024 and 65535 (got ${String(value)})`)
  }
  return value
}

function validateHost(host: string | undefined): string {
  const candidate = (host ?? '127.0.0.1').trim().toLowerCase()
  if (!LOOPBACK_HOSTS.has(candidate)) {
    throw new Error(`refusing non-loopback bind host "${candidate}" (only 127.0.0.1 is allowed)`)
  }
  return candidate === 'localhost' ? '127.0.0.1' : candidate
}

function validateIntOption(
  name: string,
  val: number | undefined,
  min: number,
  max: number,
): number | undefined {
  if (val === undefined) return undefined
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return val
}

export class LocalModelRunner {
  private proc: LocalRunnerSpawnedProcess | null = null
  private runtime: LocalRunnerRuntime | null = null
  private model: string | null = null
  private host = '127.0.0.1'
  private port: number
  private startedAt: number | null = null
  private lastUsedAt: number | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimeoutMs: number
  private requestedCtxSize: number | null = null
  private probedNCtx: number | null = null
  private probedSupportsTools: boolean | null = null
  private lastError: string | null = null

  constructor(private deps: LocalModelRunnerDeps = {}) {
    this.port = validatePort(deps.defaultPort, DEFAULT_SLM_PORT)
    this.idleTimeoutMs =
      deps.idleTimeoutMs !== undefined && Number.isFinite(deps.idleTimeoutMs) && deps.idleTimeoutMs >= 0
        ? Math.floor(deps.idleTimeoutMs)
        : DEFAULT_SLM_IDLE_TIMEOUT_MS
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  /** Record runner usage and reset the idle auto-unload timer (no-op when disabled). */
  touch(): void {
    this.lastUsedAt = Date.now()
    this.clearIdleTimer()
    if (this.idleTimeoutMs <= 0) return
    const running = Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed)
    if (!running) return
    const timer = setTimeout(() => {
      if (this.idleTimer !== timer) return
      this.idleTimer = null
      const stillRunning = Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed)
      if (stillRunning) {
        void this.stop()
      }
    }, this.idleTimeoutMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    this.idleTimer = timer
  }

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env
  }

  private home(): string {
    return this.deps.homeDir ?? homedir()
  }

  private fetchImpl(): typeof fetch {
    return this.deps.fetchFn ?? fetch
  }

  private resolveExecutable(runtime: LocalRunnerRuntime): string | null {
    if (this.deps.detectBinaryFn) {
      return this.deps.detectBinaryFn(runtime) ? RUNTIME_BIN[runtime] : null
    }
    return resolveLocalRuntimeExecutable(runtime, this.env(), {
      homeDir: this.home(),
      includeSystemBinDirs: true,
    })
  }

  private isRuntimeInstalled(runtime: LocalRunnerRuntime): boolean {
    return this.resolveExecutable(runtime) !== null
  }

  private buildBaseUrl(host = this.host, port = this.port): string {
    const formattedHost = host.includes(':') ? `[${host}]` : host
    return `http://${formattedHost}:${port}`
  }

  private async probeProps(baseURL: string): Promise<void> {
    if (this.probedNCtx !== null || this.probedSupportsTools !== null) return
    const fetchFn = this.fetchImpl()
    try {
      const res = await fetchFn(`${baseURL}/props`, {
        signal: AbortSignal.timeout(400),
      })
      if (!res.ok) return
      const data = (await res.json()) as {
        default_generation_settings?: { n_ctx?: number }
        chat_template_caps?: { supports_tools?: boolean }
      }
      const nCtx = data?.default_generation_settings?.n_ctx
      if (typeof nCtx === 'number' && Number.isFinite(nCtx) && nCtx > 0) {
        this.probedNCtx = nCtx
      }
      const supportsTools = data?.chat_template_caps?.supports_tools
      if (typeof supportsTools === 'boolean') {
        this.probedSupportsTools = supportsTools
      }
    } catch {
      // Optional endpoint; ignore when runner or mock does not expose /props
    }
  }

  private async probeHealth(baseURL: string): Promise<boolean> {
    if (this.env().MIRA_DISABLE_LOCAL_PROBE === '1' && !this.proc && !this.deps.fetchFn) {
      return false
    }
    const fetchFn = this.fetchImpl()
    for (const path of ['/health', '/v1/models']) {
      try {
        const res = await fetchFn(`${baseURL}${path}`, {
          signal: AbortSignal.timeout(500),
        })
        if (res.ok) {
          await this.probeProps(baseURL)
          return true
        }
      } catch {
        // try next endpoint
      }
    }
    return false
  }

  private validateAndBuildArgs(opts: LocalRunnerStartOptions): {
    bin: string
    args: string[]
    host: string
    port: number
    resolvedModelLabel: string
  } {
    if (opts.runtime !== 'llama-server' && opts.runtime !== 'mlx-lm') {
      throw new Error(`unsupported runtime: ${String(opts.runtime)}`)
    }
    const resolvedBin = this.resolveExecutable(opts.runtime)
    if (!resolvedBin) {
      throw new Error(
        `runtime binary "${RUNTIME_BIN[opts.runtime]}" is not installed on PATH or standard install directories`,
      )
    }

    const host = validateHost(opts.host)
    const port = validatePort(opts.port, this.port)
    const model = opts.model.trim()
    if (!model || model.startsWith('-') || /[\r\n\0]/.test(model)) {
      throw new Error('invalid model identifier')
    }

    const args: string[] = []
    if (opts.runtime === 'llama-server') {
      const isOpaqueId = isOpaqueLocalModelId(model)
      if (!isOpaqueId && !ALLOWED_GGUF_FILENAME_RE.test(model)) {
        throw new Error(`invalid GGUF filename: ${model}`)
      }
      const extraDirs = opts.extraDirs ?? this.deps.getExtraModelDirs?.() ?? []
      const searchDirs = resolveModelsSearchDirs(
        this.env(),
        this.home(),
        extraDirs,
        this.deps.cwd,
      )
      let modelPath: string | null = null
      if (!isOpaqueId) {
        for (const { dir } of searchDirs) {
          if (!existsSync(dir)) continue
          try {
            const dirStat = lstatSync(dir)
            if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
          } catch {
            continue
          }
          const candidate = resolveConfinedPath(dir, model)
          assertNotSymlinkIfExists(candidate)
          if (!existsSync(candidate)) continue
          const candidateStat = lstatSync(candidate)
          if (!candidateStat.isFile() || candidateStat.isSymbolicLink()) {
            throw new Error(`refusing non-regular model file: ${model}`)
          }
          modelPath = candidate
          break
        }
      }
      if (!modelPath) {
        const nested = resolveLocalGgufPath(model, {
          env: this.env(),
          homeDir: this.home(),
          extraDirs,
          cwd: this.deps.cwd,
        })
        if (nested) {
          assertNotSymlinkIfExists(nested.path)
          modelPath = nested.path
        }
      }
      if (!modelPath) {
        const searchedLabels = searchDirs.slice(0, 4).map((d) => d.label).join(', ')
        throw new Error(`model file not found in ${searchedLabels || '~/models'}: ${model}`)
      }
      const st = lstatSync(modelPath)
      const aliasName = isOpaqueId ? basename(modelPath) : model
      if (!ALLOWED_GGUF_FILENAME_RE.test(aliasName)) {
        throw new Error(`invalid GGUF alias filename: ${aliasName}`)
      }

      // Pre-flight free-RAM guard to avoid OOM-crashing the host when loading larger GGUFs.
      const freeMemBytes = (this.deps.freeMemFn ?? freemem)()
      const baseMinRam = this.deps.minFreeRamBytes ?? DEFAULT_MIN_FREE_RAM_BYTES
      const requiredRamBytes = Math.max(baseMinRam, Math.round(st.size * 1.25))
      if (Number.isFinite(freeMemBytes) && freeMemBytes < requiredRamBytes) {
        const needMb = Math.ceil(requiredRamBytes / (1024 * 1024))
        const haveMb = Math.floor(freeMemBytes / (1024 * 1024))
        throw new Error(
          `insufficient free memory to start "${aliasName}" (need ~${needMb} MB free, have ~${haveMb} MB available)`,
        )
      }

      args.push('-m', modelPath, '--alias', aliasName, '--host', host, '--port', String(port), '-np', '1')
      const headerCtx = defaultLocalModelRegistry.find(aliasName)?.contextLength
      const defaultCtxFromHeader =
        opts.ctxSize === undefined && typeof headerCtx === 'number' && headerCtx >= 512
          ? Math.min(headerCtx, 8192)
          : undefined
      const ctxSize = validateIntOption('ctxSize', opts.ctxSize ?? defaultCtxFromHeader, 512, 131_072)
      const threads = validateIntOption('threads', opts.threads, 1, 128)
      const gpuLayers = validateIntOption('gpuLayers', opts.gpuLayers, 0, 256)
      if (opts.kvCacheType !== undefined && !VALID_KV_CACHE_TYPES.has(opts.kvCacheType)) {
        throw new Error(`kvCacheType must be one of: f16, q8_0, q4_0`)
      }
      this.requestedCtxSize = ctxSize ?? null
      if (ctxSize !== undefined) args.push('-c', String(ctxSize))
      if (threads !== undefined) args.push('-t', String(threads))
      if (gpuLayers !== undefined) args.push('-ngl', String(gpuLayers))
      if (opts.kvCacheType !== undefined) {
        args.push('-ctk', opts.kvCacheType, '-ctv', opts.kvCacheType)
      }
      if (opts.embeddingMode === true) {
        args.push('--embedding')
      } else {
        const reasoningFlags = this.deps.detectReasoningFlagsFn
          ? this.deps.detectReasoningFlagsFn(resolvedBin)
          : this.deps.spawnFn
            ? { hasReasoningFormat: false, hasReasoningPreserve: false }
            : detectLlamaReasoningFlags(resolvedBin)
        if (reasoningFlags.hasReasoningFormat) {
          args.push('--reasoning-format', 'deepseek')
        }
        if (reasoningFlags.hasReasoningPreserve) {
          args.push('--no-reasoning-preserve')
        }
      }
      if (opts.flashAttn === true) {
        const faStyle = this.deps.detectFlashAttnStyleFn
          ? this.deps.detectFlashAttnStyleFn(resolvedBin)
          : this.deps.spawnFn
            ? 'value'
            : detectLlamaFlashAttnStyle(resolvedBin)
        if (faStyle === 'value') args.push('-fa', 'on')
        else if (faStyle === 'flag') args.push('-fa')
      }
      return {
        bin: resolvedBin,
        args,
        host,
        port,
        resolvedModelLabel: aliasName,
      }
    }

    // mlx-lm
    if (!MLX_MODEL_RE.test(model) || model.includes('..')) {
      throw new Error(`invalid MLX model identifier: ${model}`)
    }
    args.push('--model', model, '--host', host, '--port', String(port))
    return {
      bin: resolvedBin,
      args,
      host,
      port,
      resolvedModelLabel: model,
    }
  }

  async status(opts?: { probe?: boolean }): Promise<LocalRunnerStatus> {
    const running = Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed)
    const baseURL = this.buildBaseUrl()
    const healthy = opts?.probe !== false ? await this.probeHealth(baseURL) : running
    return {
      running,
      runtime: this.runtime,
      model: this.model,
      host: this.host,
      port: this.port,
      baseURL,
      pid: running ? (this.proc?.pid ?? null) : null,
      startedAt: running ? this.startedAt : null,
      lastUsedAt: this.lastUsedAt,
      idleTimeoutMs: this.idleTimeoutMs,
      nCtx: this.probedNCtx ?? this.requestedCtxSize,
      supportsTools: this.probedSupportsTools,
      healthy,
      lastError: this.lastError,
      availableRuntimes: {
        'llama-server': this.isRuntimeInstalled('llama-server'),
        'mlx-lm': this.isRuntimeInstalled('mlx-lm'),
      },
    }
  }

  async start(opts: LocalRunnerStartOptions): Promise<LocalRunnerStatus> {
    const { bin, args, host, port, resolvedModelLabel } = this.validateAndBuildArgs(opts)
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      await this.stop()
    }

    this.lastError = null
    this.probedNCtx = null
    this.probedSupportsTools = null
    const spawnImpl =
      this.deps.spawnFn ??
      ((command, spawnArgs, spawnOpts) =>
        spawn(command, spawnArgs, spawnOpts) as unknown as ChildProcess as LocalRunnerSpawnedProcess)

    const spawnOpts: {
      shell: false
      stdio: ['ignore', 'ignore', 'pipe']
      env?: NodeJS.ProcessEnv
    } = {
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    }
    if (opts.runtime === 'llama-server' && isAbsolute(bin)) {
      const binDir = dirname(bin)
      if (process.platform === 'linux') {
        const baseEnv: NodeJS.ProcessEnv = { ...this.env() }
        baseEnv.LD_LIBRARY_PATH = baseEnv.LD_LIBRARY_PATH
          ? `${binDir}${delimiter}${baseEnv.LD_LIBRARY_PATH}`
          : binDir
        spawnOpts.env = baseEnv
      } else if (process.platform === 'darwin') {
        const baseEnv: NodeJS.ProcessEnv = { ...this.env() }
        baseEnv.DYLD_LIBRARY_PATH = baseEnv.DYLD_LIBRARY_PATH
          ? `${binDir}${delimiter}${baseEnv.DYLD_LIBRARY_PATH}`
          : binDir
        spawnOpts.env = baseEnv
      }
    }

    const child = spawnImpl(bin, args, spawnOpts)

    this.proc = child
    this.runtime = opts.runtime
    this.model = resolvedModelLabel
    this.host = host
    this.port = port
    this.startedAt = Date.now()
    if (opts.runtime === 'llama-server') {
      defaultLocalModelRegistry.touch(resolvedModelLabel)
    }
    this.touch()

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text) {
        this.lastError = text.slice(-300)
      }
    })
    child.on('error', (err: Error) => {
      this.lastError = err.message.slice(0, 300)
      if (this.proc === child) {
        this.clearIdleTimer()
        this.proc = null
        this.runtime = null
        this.model = null
        this.startedAt = null
      }
    })
    child.on('exit', (code: number | null) => {
      if (code !== 0 && code !== null && !this.lastError) {
        this.lastError = `${bin} exited with code ${code}`
      }
      if (this.proc === child) {
        this.clearIdleTimer()
        this.proc = null
        this.runtime = null
        this.model = null
        this.startedAt = null
        clearModelsCache()
        resetCapabilitiesCache()
      }
    })

    clearModelsCache()
    resetCapabilitiesCache()
    return this.status({ probe: false })
  }

  /**
   * Idempotently ensure the local runner is running and serving `opts.model`.
   * If the exact runtime/model pair is already running and healthy, returns immediately;
   * otherwise starts it and waits briefly for loopback health readiness.
   */
  async ensureRunning(
    opts: LocalRunnerStartOptions & { readyTimeoutMs?: number },
  ): Promise<LocalRunnerStatus> {
    const running = Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed)
    if (running && this.runtime === opts.runtime && this.model === opts.model.trim()) {
      const current = await this.status({ probe: true })
      if (current.healthy) {
        this.touch()
        return current
      }
    }
    await this.start(opts)
    const deadline = Date.now() + Math.max(250, Math.min(opts.readyTimeoutMs ?? 10_000, 20_000))
    const baseURL = this.buildBaseUrl()
    while (Date.now() < deadline) {
      if (!this.proc || this.proc.exitCode !== null || this.proc.killed) break
      if (await this.probeHealth(baseURL)) {
        this.lastError = null
        return this.status({ probe: true })
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    return this.status({ probe: true })
  }

  async stop(): Promise<LocalRunnerStatus> {
    this.clearIdleTimer()
    const current = this.proc
    if (current && current.exitCode === null && !current.killed) {
      const timeoutMs = this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
      await new Promise<void>((resolveStop) => {
        let settled = false
        const onExit = () => done()
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          current.removeListener?.('exit', onExit)
          resolveStop()
        }
        const timer = setTimeout(() => {
          try {
            current.kill('SIGKILL')
          } catch {}
          done()
        }, timeoutMs)
        current.on('exit', onExit)
        try {
          current.kill('SIGTERM')
        } catch {
          done()
        }
      })
    }
    this.proc = null
    this.runtime = null
    this.model = null
    this.startedAt = null
    this.requestedCtxSize = null
    this.probedNCtx = null
    this.probedSupportsTools = null
    clearModelsCache()
    resetCapabilitiesCache()
    return this.status({ probe: false })
  }
}

export interface DualSlotRunnerStatus {
  slots: Record<LocalRunnerSlot, LocalRunnerStatus>
}

/**
 * Manages two independent loopback runner slots simultaneously:
 *   - `slm`   (default port 11450) for compact generative/tool-routing SLMs
 *   - `embed` (default port 11451) for tiny 19–37 MiB embedding models
 * Deliberately avoids common developer ports (:8080, :8081).
 */
export class DualSlotLocalModelRunner {
  readonly slm: LocalModelRunner
  readonly embed: LocalModelRunner

  constructor(deps: Omit<LocalModelRunnerDeps, 'defaultPort'> & { slmPort?: number; embedPort?: number } = {}) {
    const { slmPort = DEFAULT_SLM_PORT, embedPort = DEFAULT_EMBED_PORT, ...shared } = deps
    if (slmPort === embedPort) {
      throw new Error(`slmPort and embedPort must differ (both were ${slmPort})`)
    }
    this.slm = new LocalModelRunner({
      ...shared,
      defaultPort: slmPort,
      idleTimeoutMs: shared.idleTimeoutMs ?? DEFAULT_SLM_IDLE_TIMEOUT_MS,
    })
    this.embed = new LocalModelRunner({
      ...shared,
      defaultPort: embedPort,
      idleTimeoutMs: shared.idleTimeoutMs ?? DEFAULT_EMBED_IDLE_TIMEOUT_MS,
    })
  }

  runnerFor(slot: LocalRunnerSlot): LocalModelRunner {
    return slot === 'embed' ? this.embed : this.slm
  }

  async status(opts?: { probe?: boolean }): Promise<DualSlotRunnerStatus> {
    const [slm, embed] = await Promise.all([this.slm.status(opts), this.embed.status(opts)])
    return { slots: { slm, embed } }
  }

  async start(opts: LocalRunnerStartOptions & { slot?: LocalRunnerSlot }): Promise<LocalRunnerStatus> {
    const slot: LocalRunnerSlot = opts.slot ?? (opts.embeddingMode ? 'embed' : 'slm')
    const micro = getMicroRunnerDefaults(opts.model, slot)
    const target = this.runnerFor(slot)
    return target.start({
      ...opts,
      ctxSize: opts.ctxSize ?? micro.ctxSize,
      kvCacheType: opts.kvCacheType ?? micro.kvCacheType,
      embeddingMode: opts.embeddingMode ?? (slot === 'embed' ? true : undefined),
    })
  }

  async ensureRunning(
    opts: LocalRunnerStartOptions & { slot?: LocalRunnerSlot; readyTimeoutMs?: number },
  ): Promise<LocalRunnerStatus> {
    const slot: LocalRunnerSlot = opts.slot ?? (opts.embeddingMode ? 'embed' : 'slm')
    const micro = getMicroRunnerDefaults(opts.model, slot)
    const target = this.runnerFor(slot)
    return target.ensureRunning({
      ...opts,
      ctxSize: opts.ctxSize ?? micro.ctxSize,
      kvCacheType: opts.kvCacheType ?? micro.kvCacheType,
      embeddingMode: opts.embeddingMode ?? (slot === 'embed' ? true : undefined),
    })
  }

  async stop(slot?: LocalRunnerSlot): Promise<DualSlotRunnerStatus> {
    if (slot) {
      await this.runnerFor(slot).stop()
    } else {
      await Promise.all([this.slm.stop(), this.embed.stop()])
    }
    return this.status({ probe: false })
  }
}

export const defaultDualLocalModelRunner = new DualSlotLocalModelRunner()
export const defaultLocalModelRunner = defaultDualLocalModelRunner.slm
