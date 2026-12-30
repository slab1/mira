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

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { ALLOWED_GGUF_FILENAME_RE, resolveModelsDownloadDir } from './offline-catalog.js'
import {
  assertNotSymlinkIfExists,
  ensureSafeModelsDirectory,
  resolveConfinedPath,
} from './offline-downloader.js'
import { detectLocalRuntimes } from './offline-models.js'
import { clearModelsCache } from './models.js'
import { resetCapabilitiesCache } from './capabilities.js'

export type LocalRunnerRuntime = 'llama-server' | 'mlx-lm'

export interface LocalRunnerStartOptions {
  runtime: LocalRunnerRuntime
  model: string
  host?: string
  port?: number
  ctxSize?: number
  threads?: number
  gpuLayers?: number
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
  stderr?: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
}

export interface LocalModelRunnerDeps {
  env?: Record<string, string | undefined>
  homeDir?: string
  fetchFn?: typeof fetch
  spawnFn?: (
    command: string,
    args: string[],
    options: { shell: false; stdio: ['ignore', 'ignore', 'pipe'] },
  ) => LocalRunnerSpawnedProcess
  detectBinaryFn?: (runtime: LocalRunnerRuntime) => boolean
  defaultPort?: number
  stopTimeoutMs?: number
}

const RUNTIME_BIN: Record<LocalRunnerRuntime, string> = {
  'llama-server': 'llama-server',
  'mlx-lm': 'mlx_lm.server',
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const MLX_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/
const DEFAULT_PORT = 8080
const DEFAULT_STOP_TIMEOUT_MS = 3_000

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
  private lastError: string | null = null

  constructor(private deps: LocalModelRunnerDeps = {}) {
    this.port = validatePort(deps.defaultPort, DEFAULT_PORT)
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

  private isRuntimeInstalled(runtime: LocalRunnerRuntime): boolean {
    if (this.deps.detectBinaryFn) return this.deps.detectBinaryFn(runtime)
    const detected = detectLocalRuntimes(this.env())
    return Boolean(detected.find((r) => r.id === runtime)?.installed)
  }

  private buildBaseUrl(host = this.host, port = this.port): string {
    const formattedHost = host.includes(':') ? `[${host}]` : host
    return `http://${formattedHost}:${port}`
  }

  private async probeHealth(baseURL: string): Promise<boolean> {
    const fetchFn = this.fetchImpl()
    for (const path of ['/health', '/v1/models']) {
      try {
        const res = await fetchFn(`${baseURL}${path}`, {
          signal: AbortSignal.timeout(500),
        })
        if (res.ok) return true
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
    if (!this.isRuntimeInstalled(opts.runtime)) {
      throw new Error(`runtime binary "${RUNTIME_BIN[opts.runtime]}" is not installed on PATH`)
    }

    const host = validateHost(opts.host)
    const port = validatePort(opts.port, this.port)
    const model = opts.model.trim()
    if (!model || model.startsWith('-') || /[\r\n\0]/.test(model)) {
      throw new Error('invalid model identifier')
    }

    const args: string[] = []
    if (opts.runtime === 'llama-server') {
      if (!ALLOWED_GGUF_FILENAME_RE.test(model)) {
        throw new Error(`invalid GGUF filename: ${model}`)
      }
      const { dir } = resolveModelsDownloadDir(this.env(), this.home())
      const baseDir = ensureSafeModelsDirectory(dir)
      const modelPath = resolveConfinedPath(baseDir, model)
      assertNotSymlinkIfExists(modelPath)
      if (!existsSync(modelPath)) {
        throw new Error(`model file not found in ${dir}: ${model}`)
      }
      const st = lstatSync(modelPath)
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(`refusing non-regular model file: ${model}`)
      }

      args.push('-m', modelPath, '--host', host, '--port', String(port))
      const ctxSize = validateIntOption('ctxSize', opts.ctxSize, 512, 131_072)
      const threads = validateIntOption('threads', opts.threads, 1, 128)
      const gpuLayers = validateIntOption('gpuLayers', opts.gpuLayers, 0, 256)
      if (ctxSize !== undefined) args.push('-c', String(ctxSize))
      if (threads !== undefined) args.push('-t', String(threads))
      if (gpuLayers !== undefined) args.push('-ngl', String(gpuLayers))
      return {
        bin: RUNTIME_BIN['llama-server'],
        args,
        host,
        port,
        resolvedModelLabel: model,
      }
    }

    // mlx-lm
    if (!MLX_MODEL_RE.test(model) || model.includes('..')) {
      throw new Error(`invalid MLX model identifier: ${model}`)
    }
    args.push('--model', model, '--host', host, '--port', String(port))
    return {
      bin: RUNTIME_BIN['mlx-lm'],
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
    const spawnImpl =
      this.deps.spawnFn ??
      ((command, spawnArgs, spawnOpts) =>
        spawn(command, spawnArgs, spawnOpts) as unknown as ChildProcess as LocalRunnerSpawnedProcess)

    const child = spawnImpl(bin, args, {
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    })

    this.proc = child
    this.runtime = opts.runtime
    this.model = resolvedModelLabel
    this.host = host
    this.port = port
    this.startedAt = Date.now()

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text) {
        this.lastError = text.slice(-300)
      }
    })
    child.on('error', (err: Error) => {
      this.lastError = err.message.slice(0, 300)
      if (this.proc === child) {
        this.proc = null
      }
    })
    child.on('exit', (code: number | null) => {
      if (code !== 0 && code !== null && !this.lastError) {
        this.lastError = `${bin} exited with code ${code}`
      }
      if (this.proc === child) {
        this.proc = null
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
      if (current.healthy) return current
    }
    await this.start(opts)
    const deadline = Date.now() + Math.max(250, Math.min(opts.readyTimeoutMs ?? 3_000, 15_000))
    const baseURL = this.buildBaseUrl()
    while (Date.now() < deadline) {
      if (!this.proc || this.proc.exitCode !== null || this.proc.killed) break
      if (await this.probeHealth(baseURL)) {
        return this.status({ probe: true })
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    return this.status({ probe: true })
  }

  async stop(): Promise<LocalRunnerStatus> {
    const current = this.proc
    if (current && current.exitCode === null && !current.killed) {
      const timeoutMs = this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
      await new Promise<void>((resolveStop) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolveStop()
        }
        const timer = setTimeout(() => {
          try {
            current.kill('SIGKILL')
          } catch {}
          done()
        }, timeoutMs)
        current.on('exit', () => done())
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
    clearModelsCache()
    resetCapabilitiesCache()
    return this.status({ probe: false })
  }
}

export const defaultLocalModelRunner = new LocalModelRunner()
