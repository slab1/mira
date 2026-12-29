/**
 * Gateway — Safe Offline Model Downloader & Storage Manager
 *
 * Downloads offline model weights from the curated catalog via either:
 *   1. Loopback Ollama daemon (`POST http://127.0.0.1:11434/api/pull`), or
 *   2. Direct verified `.gguf` download into `MIRA_MODELS_DIR` / `~/models`.
 *
 * Security invariants:
 *   - Only catalog IDs defined in `OFFLINE_MODEL_CATALOG` may be fetched
 *     (never accepts arbitrary user URLs or raw filesystem paths).
 *   - Direct downloads enforce HTTPS, an exact CDN host allowlist, manual
 *     redirect inspection (blocks redirects to private/non-allowlisted hosts),
 *     bounded size limits, symlink rejection via `lstatSync`, strict
 *     `resolved.startsWith(baseDir + sep)` path confinement, and atomic
 *     `.part` -> SHA-256 verification -> rename.
 *   - Ollama management is restricted exclusively to loopback endpoints.
 */

import { createHash } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { MiraConfig } from '../types/index.js'
import { CAPABILITY_SLOTS, type CapabilitySlot, type CapabilitySlotPolicy } from './capabilities.js'
import {
  findCatalogEntry,
  getMachineHardwareInfo,
  resolveModelsDownloadDir,
  type OfflineCatalogEntry,
} from './offline-catalog.js'
import { isLocalBaseUrl, clearModelsCache } from './models.js'
import { resetOfflineModelCache } from './offline-models.js'
import { resetCapabilitiesCache } from './capabilities.js'

export type OfflineDownloadMethod = 'auto' | 'ollama' | 'gguf'
export type OfflineDownloadStatus =
  | 'queued'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'failed'
  | 'cancelled'

export interface OfflineDownloadJob {
  id: string
  catalogId: string
  modelName: string
  method: 'ollama' | 'gguf'
  status: OfflineDownloadStatus
  detail: string
  bytesDownloaded: number
  totalBytes: number | null
  progressPct: number | null
  sha256: string | null
  assignedSlots: CapabilitySlot[]
  assignedModelId: string | null
  startedAt: number
  updatedAt: number
  error?: string
}

export interface StartDownloadInput {
  catalogId: string
  method?: OfflineDownloadMethod
  assignSlots?: CapabilitySlot[]
  assignPolicy?: CapabilitySlotPolicy
}

export interface OfflineDownloaderDeps {
  env?: Record<string, string | undefined>
  homeDir?: string
  fetchFn?: typeof fetch
  ollamaBaseURL?: string
  getConfig?: () => MiraConfig
  saveConfig?: (patch: Partial<MiraConfig>) => Promise<MiraConfig>
  onConfigUpdated?: (config: MiraConfig) => void
  cwd?: string
}

const ALLOWED_GGUF_FILENAME_RE = /^[A-Za-z0-9._-]+\.gguf$/
const ALLOWED_MANAGED_FILE_RE = /^[A-Za-z0-9._-]+\.gguf(?:\.part)?$/
const ALLOWED_REMOTE_HOSTS = new Set([
  'huggingface.co',
  'hf.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cdn-lfs-eu-1.huggingface.co',
])
const MAX_REDIRECTS = 5
const MAX_STORED_JOBS = 25
const DEFAULT_OLLAMA_BASE = 'http://127.0.0.1:11434'

function isAllowedRemoteDownloadUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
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
  const isXethubCdn = host.endsWith('.xethub.hf.co') || host.endsWith('.cdn-lfs.huggingface.co')
  if (!ALLOWED_REMOTE_HOSTS.has(host) && !isXethubCdn) {
    return { ok: false, reason: `download host "${host}" is not in the allowlist` }
  }
  return { ok: true, url: parsed }
}

function resolveLoopbackOllamaBase(
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const candidate = (explicit ?? env.OLLAMA_HOST ?? DEFAULT_OLLAMA_BASE).trim().replace(/\/+$/, '')
  const normalized = candidate.startsWith('http://') || candidate.startsWith('https://')
    ? candidate
    : `http://${candidate}`
  if (!isLocalBaseUrl(normalized)) {
    throw new Error(`refusing non-loopback Ollama daemon endpoint: ${normalized}`)
  }
  return normalized
}

function ensureSafeModelsDirectory(baseDir: string): string {
  const resolvedBase = resolve(baseDir)
  if (!existsSync(resolvedBase)) {
    mkdirSync(resolvedBase, { recursive: true, mode: 0o755 })
  }
  const st = lstatSync(resolvedBase)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`models directory must be a real directory, not a symlink`)
  }
  return resolvedBase
}

function resolveConfinedPath(baseDir: string, fileName: string): string {
  if (!ALLOWED_MANAGED_FILE_RE.test(fileName)) {
    throw new Error(`invalid model filename: ${fileName}`)
  }
  const resolvedBase = resolve(baseDir)
  const target = resolve(resolvedBase, fileName)
  if (!target.startsWith(resolvedBase + sep)) {
    throw new Error(`path traversal blocked for filename: ${fileName}`)
  }
  return target
}

function assertNotSymlinkIfExists(path: string): void {
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(path)
  } catch {
    return
  }
  if (st.isSymbolicLink()) {
    throw new Error(`refusing symlink target: ${path}`)
  }
  if (!st.isFile()) {
    throw new Error(`refusing non-regular file target: ${path}`)
  }
}

export class OfflineModelDownloader {
  private jobs = new Map<string, OfflineDownloadJob>()
  private controllers = new Map<string, AbortController>()

  constructor(private deps: OfflineDownloaderDeps = {}) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env
  }

  private home(): string {
    return this.deps.homeDir ?? homedir()
  }

  private fetchImpl(): typeof fetch {
    return this.deps.fetchFn ?? fetch
  }

  private pruneJobs(): void {
    if (this.jobs.size <= MAX_STORED_JOBS) return
    const entries = [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt)
    for (const j of entries) {
      if (this.jobs.size <= MAX_STORED_JOBS) break
      if (j.status === 'downloading' || j.status === 'verifying' || j.status === 'queued') continue
      this.jobs.delete(j.id)
      this.controllers.delete(j.id)
    }
  }

  listJobs(): OfflineDownloadJob[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  getJob(id: string): OfflineDownloadJob | undefined {
    return this.jobs.get(id)
  }

  cancelJob(id: string): OfflineDownloadJob | null {
    const job = this.jobs.get(id)
    if (!job) return null
    const ctrl = this.controllers.get(id)
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort()
    }
    if (job.status === 'queued' || job.status === 'downloading' || job.status === 'verifying') {
      job.status = 'cancelled'
      job.detail = 'Download cancelled by user'
      job.updatedAt = Date.now()
    }
    return { ...job }
  }

  async isOllamaReachable(): Promise<boolean> {
    try {
      const base = resolveLoopbackOllamaBase(this.deps.ollamaBaseURL, this.env())
      const res = await this.fetchImpl()(`${base}/api/tags`, {
        signal: AbortSignal.timeout(800),
      })
      return res.ok
    } catch {
      return false
    }
  }

  async startDownload(input: StartDownloadInput): Promise<OfflineDownloadJob> {
    const entry = findCatalogEntry(input.catalogId)
    if (!entry) {
      throw new Error(`unknown catalog model: ${input.catalogId}`)
    }

    const assignSlots = (input.assignSlots ?? []).filter((s): s is CapabilitySlot =>
      (CAPABILITY_SLOTS as readonly string[]).includes(s),
    )

    let method: 'ollama' | 'gguf'
    if (input.method === 'ollama' || input.method === 'gguf') {
      method = input.method
    } else {
      method = (await this.isOllamaReachable()) ? 'ollama' : 'gguf'
    }

    // Deduplicate concurrent active downloads of the same catalog entry
    for (const existing of this.jobs.values()) {
      if (
        existing.catalogId === entry.id &&
        existing.method === method &&
        (existing.status === 'queued' || existing.status === 'downloading' || existing.status === 'verifying')
      ) {
        return { ...existing }
      }
    }

    const hw = getMachineHardwareInfo({ env: this.env(), homeDir: this.home() })
    if (hw.freeDiskBytes !== null && hw.freeDiskBytes < entry.sizeBytes * 1.05) {
      const needGb = ((entry.sizeBytes * 1.05) / 1024 ** 3).toFixed(1)
      throw new Error(`insufficient free disk space (needs ~${needGb} GB free)`)
    }

    this.pruneJobs()

    const jobId = `dl_${entry.id}_${Date.now().toString(36)}`
    const ctrl = new AbortController()
    const job: OfflineDownloadJob = {
      id: jobId,
      catalogId: entry.id,
      modelName: entry.name,
      method,
      status: 'queued',
      detail: method === 'ollama' ? `Starting Ollama pull (${entry.ollamaTag})` : `Preparing GGUF download (${entry.ggufFilename})`,
      bytesDownloaded: 0,
      totalBytes: entry.sizeBytes,
      progressPct: 0,
      sha256: null,
      assignedSlots: assignSlots,
      assignedModelId: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }
    this.jobs.set(jobId, job)
    this.controllers.set(jobId, ctrl)

    void this.runDownloadJob(job, entry, ctrl.signal, assignSlots, input.assignPolicy)
    return { ...job }
  }

  private async runDownloadJob(
    job: OfflineDownloadJob,
    entry: OfflineCatalogEntry,
    signal: AbortSignal,
    assignSlots: CapabilitySlot[],
    assignPolicy?: CapabilitySlotPolicy,
  ): Promise<void> {
    try {
      job.status = 'downloading'
      job.updatedAt = Date.now()

      if (job.method === 'ollama') {
        await this.pullViaOllama(job, entry, signal)
      } else {
        await this.downloadGgufFile(job, entry, signal)
      }

      if (signal.aborted) {
        job.status = 'cancelled'
        job.detail = 'Download cancelled'
        job.updatedAt = Date.now()
        return
      }

      resetOfflineModelCache()
      clearModelsCache()
      resetCapabilitiesCache()

      const modelId =
        job.method === 'ollama'
          ? `ollama/${entry.ollamaTag}`
          : `llama-server/${entry.ggufFilename}`
      job.assignedModelId = modelId

      if (assignSlots.length > 0 && this.deps.saveConfig) {
        const slotsPatch: Partial<Record<CapabilitySlot, string>> = {}
        const policyPatch: Partial<Record<CapabilitySlot, CapabilitySlotPolicy>> = {}
        for (const slot of assignSlots) {
          slotsPatch[slot] = modelId
          if (assignPolicy) policyPatch[slot] = assignPolicy
        }
        const merged = await this.deps.saveConfig({
          routing: {
            slots: slotsPatch,
            ...(assignPolicy ? { slotPolicy: policyPatch } : {}),
          },
        })
        resetCapabilitiesCache()
        this.deps.onConfigUpdated?.(merged)
      }

      job.status = 'ready'
      job.progressPct = 100
      job.detail =
        assignSlots.length > 0
          ? `Ready and saved for ${assignSlots.join(', ')}`
          : `Ready (${modelId})`
      job.updatedAt = Date.now()
    } catch (err) {
      if (signal.aborted || (err as Error)?.name === 'AbortError') {
        job.status = 'cancelled'
        job.detail = 'Download cancelled'
        job.updatedAt = Date.now()
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      job.status = 'failed'
      job.error = message
      job.detail = `Failed: ${message}`
      job.updatedAt = Date.now()
    } finally {
      this.controllers.delete(job.id)
    }
  }

  private async pullViaOllama(
    job: OfflineDownloadJob,
    entry: OfflineCatalogEntry,
    signal: AbortSignal,
  ): Promise<void> {
    const base = resolveLoopbackOllamaBase(this.deps.ollamaBaseURL, this.env())
    const res = await this.fetchImpl()(`${base}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: entry.ollamaTag, stream: true }),
      signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`Ollama pull returned ${res.status}: ${body.slice(0, 200)}`)
    }
    if (!res.body) {
      return
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl = buffer.indexOf('\n')
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) {
          this.applyOllamaProgressLine(job, line)
        }
        nl = buffer.indexOf('\n')
      }
    }
    if (buffer.trim()) {
      this.applyOllamaProgressLine(job, buffer.trim())
    }
  }

  private applyOllamaProgressLine(job: OfflineDownloadJob, line: string): void {
    let parsed: { status?: string; total?: number; completed?: number; error?: string }
    try {
      parsed = JSON.parse(line) as typeof parsed
    } catch {
      return
    }
    if (parsed.error) {
      throw new Error(parsed.error)
    }
    if (parsed.status) {
      job.detail = parsed.status
    }
    if (typeof parsed.total === 'number' && parsed.total > 0) {
      job.totalBytes = parsed.total
    }
    if (typeof parsed.completed === 'number' && parsed.completed >= 0) {
      job.bytesDownloaded = parsed.completed
      if (job.totalBytes && job.totalBytes > 0) {
        job.progressPct = Math.min(99, Math.round((parsed.completed / job.totalBytes) * 100))
      }
    }
    job.updatedAt = Date.now()
  }

  private async fetchWithAllowlistedRedirects(
    initialUrl: string,
    signal: AbortSignal,
  ): Promise<Response> {
    let current = initialUrl
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const check = isAllowedRemoteDownloadUrl(current)
      if (!check.ok) {
        throw new Error(check.reason)
      }
      const res = await this.fetchImpl()(check.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'User-Agent': 'Mira-Offline-Model-Manager/1.0' },
      })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        try {
          await res.body?.cancel()
        } catch {}
        if (!location) {
          throw new Error(`HTTP ${res.status} redirect missing Location header`)
        }
        current = new URL(location, check.url).toString()
        continue
      }
      if (!res.ok) {
        throw new Error(`download failed with HTTP ${res.status}`)
      }
      return res
    }
    throw new Error(`exceeded max redirect limit (${MAX_REDIRECTS})`)
  }

  private async downloadGgufFile(
    job: OfflineDownloadJob,
    entry: OfflineCatalogEntry,
    signal: AbortSignal,
  ): Promise<void> {
    const { dir } = resolveModelsDownloadDir(this.env(), this.home())
    const baseDir = ensureSafeModelsDirectory(dir)
    const finalPath = resolveConfinedPath(baseDir, entry.ggufFilename)
    const partPath = resolveConfinedPath(baseDir, `${entry.ggufFilename}.part`)

    // Pre-write symlink check on both targets
    assertNotSymlinkIfExists(finalPath)
    assertNotSymlinkIfExists(partPath)

    const res = await this.fetchWithAllowlistedRedirects(entry.ggufUrl, signal)
    const contentLengthHeader = res.headers.get('content-length')
    const headerTotal = contentLengthHeader ? Number(contentLengthHeader) : NaN
    const maxAllowedBytes = Math.max(Math.round(entry.sizeBytes * 1.5), 64 * 1024 * 1024)
    if (Number.isFinite(headerTotal) && headerTotal > 0) {
      if (headerTotal > maxAllowedBytes) {
        try {
          await res.body?.cancel()
        } catch {}
        throw new Error(`remote payload exceeds safety size limit (${headerTotal} bytes)`)
      }
      job.totalBytes = headerTotal
    }

    if (!res.body) {
      throw new Error('empty response body')
    }

    const hash = createHash('sha256')
    const writer = createWriteStream(partPath, { mode: 0o644, flags: 'w' })
    const reader = res.body.getReader()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue

        job.bytesDownloaded += value.byteLength
        if (job.bytesDownloaded > maxAllowedBytes) {
          throw new Error(`downloaded bytes exceeded safety size ceiling (${maxAllowedBytes})`)
        }

        hash.update(value)
        await new Promise<void>((resolveWrite, rejectWrite) => {
          const ok = writer.write(value, (err) => {
            if (err) rejectWrite(err)
          })
          if (ok) resolveWrite()
          else writer.once('drain', resolveWrite)
        })

        if (job.totalBytes && job.totalBytes > 0) {
          job.progressPct = Math.min(99, Math.round((job.bytesDownloaded / job.totalBytes) * 100))
        }
        job.detail = `Downloading ${entry.ggufFilename}`
        job.updatedAt = Date.now()
      }

      await new Promise<void>((resolveClose, rejectClose) => {
        writer.end((err?: Error | null) => (err ? rejectClose(err) : resolveClose()))
      })
    } catch (err) {
      writer.destroy()
      try {
        if (existsSync(partPath)) unlinkSync(partPath)
      } catch {}
      throw err
    }

    job.status = 'verifying'
    job.detail = 'Verifying downloaded file integrity'
    job.updatedAt = Date.now()

    const actualSha = hash.digest('hex')
    job.sha256 = actualSha
    if (entry.sha256 && actualSha.toLowerCase() !== entry.sha256.toLowerCase()) {
      try {
        if (existsSync(partPath)) unlinkSync(partPath)
      } catch {}
      throw new Error(`checksum mismatch for ${entry.ggufFilename}`)
    }

    assertNotSymlinkIfExists(finalPath)
    renameSync(partPath, finalPath)
  }

  async deleteModel(opts: {
    id: string
    source?: 'gguf' | 'ollama'
  }): Promise<{ removed: boolean; source: 'gguf' | 'ollama'; clearedSlots: CapabilitySlot[] }> {
    const entry = findCatalogEntry(opts.id)
    const ggufName = entry ? entry.ggufFilename : opts.id
    const ollamaTag = entry ? entry.ollamaTag : opts.id

    let removed = false
    let usedSource: 'gguf' | 'ollama' = opts.source ?? 'gguf'

    if (usedSource !== 'ollama' && ALLOWED_GGUF_FILENAME_RE.test(ggufName)) {
      const { dir } = resolveModelsDownloadDir(this.env(), this.home())
      const resolvedBase = resolve(dir)
      if (existsSync(resolvedBase)) {
        const target = resolveConfinedPath(resolvedBase, ggufName)
        assertNotSymlinkIfExists(target)
        if (existsSync(target)) {
          unlinkSync(target)
          removed = true
          usedSource = 'gguf'
        }
        const stalePart = resolveConfinedPath(resolvedBase, `${ggufName}.part`)
        if (existsSync(stalePart)) {
          assertNotSymlinkIfExists(stalePart)
          unlinkSync(stalePart)
        }
      }
    }

    if (!removed && (opts.source === 'ollama' || entry)) {
      try {
        const base = resolveLoopbackOllamaBase(this.deps.ollamaBaseURL, this.env())
        const res = await this.fetchImpl()(`${base}/api/delete`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: ollamaTag }),
          signal: AbortSignal.timeout(4000),
        })
        if (res.ok) {
          removed = true
          usedSource = 'ollama'
        }
      } catch {
        // Ollama not running or tag missing
      }
    }

    const clearedSlots: CapabilitySlot[] = []
    if (removed && this.deps.getConfig && this.deps.saveConfig) {
      const cfg = this.deps.getConfig()
      const slots = cfg.routing?.slots ?? {}
      const patchSlots: Partial<Record<CapabilitySlot, string | null>> = {}
      for (const [slot, val] of Object.entries(slots)) {
        if (!val) continue
        const lower = val.trim().toLowerCase()
        const bare = lower.includes('/') ? lower.slice(lower.indexOf('/') + 1) : lower
        if (
          bare === ggufName.toLowerCase() ||
          bare === ollamaTag.toLowerCase() ||
          (entry && bare === entry.id.toLowerCase())
        ) {
          patchSlots[slot as CapabilitySlot] = null
          clearedSlots.push(slot as CapabilitySlot)
        }
      }
      if (clearedSlots.length > 0) {
        const merged = await this.deps.saveConfig({
          routing: { slots: patchSlots as Partial<Record<CapabilitySlot, string>> },
        })
        this.deps.onConfigUpdated?.(merged)
      }
    }

    resetOfflineModelCache()
    clearModelsCache()
    resetCapabilitiesCache()

    return { removed, source: usedSource, clearedSlots }
  }
}

export const defaultOfflineDownloader = new OfflineModelDownloader()
