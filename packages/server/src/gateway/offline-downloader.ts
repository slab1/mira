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
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, resolve, sep } from 'node:path'
import type { MiraDB } from '../storage/db.js'
import type { MiraConfig } from '../types/index.js'
import { CAPABILITY_SLOTS, type CapabilitySlot, type CapabilitySlotPolicy } from './capabilities.js'
import {
  ALLOWED_GGUF_FILENAME_RE,
  findCatalogEntry,
  getMachineHardwareInfo,
  isAllowedRemoteDownloadUrl,
  resolveModelsDownloadDir,
  resolveModelsSearchDirs,
  type OfflineCatalogEntry,
} from './offline-catalog.js'
import { isLocalBaseUrl, clearModelsCache } from './models.js'
import { resetOfflineModelCache, resolveLocalGgufPath } from './offline-models.js'
import { defaultLocalModelRegistry } from './local-model-registry.js'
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

/** Persistent store for offline download jobs so history/status survive restarts. */
export interface OfflineDownloadJobStore {
  load(): OfflineDownloadJob[]
  save(job: OfflineDownloadJob): void
  delete(id: string): void
}

/** SQLite-backed download job store — marks previously in-flight jobs interrupted on load. */
export function createSqliteOfflineDownloadJobStore(db: MiraDB): OfflineDownloadJobStore {
  const sqlite = db.sqlite
  if (!sqlite) throw new Error('no sqlite handle')
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS offline_download_jobs (
      id TEXT PRIMARY KEY,
      catalog_id TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
  `)
  return {
    load() {
      try {
        const rows = sqlite
          .prepare('SELECT payload FROM offline_download_jobs ORDER BY started_at DESC LIMIT 50')
          .all() as Array<{ payload: string }>
        const out: OfflineDownloadJob[] = []
        for (const r of rows) {
          try {
            const job = JSON.parse(r.payload) as OfflineDownloadJob
            if (
              job.status === 'queued' ||
              job.status === 'downloading' ||
              job.status === 'verifying'
            ) {
              job.status = 'failed'
              job.error = 'interrupted by server restart'
              job.detail = 'Interrupted by server restart — retry to resume download'
              job.updatedAt = Date.now()
            }
            out.push(job)
          } catch {}
        }
        return out
      } catch {
        return []
      }
    },
    save(job) {
      try {
        sqlite
          .prepare(
            `INSERT INTO offline_download_jobs (id, catalog_id, status, started_at, payload)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               status = excluded.status,
               payload = excluded.payload`,
          )
          .run(job.id, job.catalogId, job.status, job.startedAt, JSON.stringify(job))
      } catch {}
    },
    delete(id) {
      try {
        sqlite.prepare('DELETE FROM offline_download_jobs WHERE id = ?').run(id)
      } catch {}
    },
  }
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
  jobStore?: OfflineDownloadJobStore
  customCatalog?: readonly OfflineCatalogEntry[]
}

const ALLOWED_MANAGED_FILE_RE = /^[A-Za-z0-9._-]+\.gguf(?:\.part)?$/
const MAX_REDIRECTS = 5
const MAX_STORED_JOBS = 25
const DEFAULT_OLLAMA_BASE = 'http://127.0.0.1:11434'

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

export function ensureSafeModelsDirectory(baseDir: string): string {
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

export function resolveConfinedPath(baseDir: string, fileName: string): string {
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

export function assertNotSymlinkIfExists(path: string): void {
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

function normalizeTag(value: string): string {
  const lower = value.trim().toLowerCase()
  return lower.endsWith(':latest') ? lower.slice(0, -':latest'.length) : lower
}

export class OfflineModelDownloader {
  private jobs = new Map<string, OfflineDownloadJob>()
  private controllers = new Map<string, AbortController>()
  private lastPersisted = new Map<string, { at: number; pct: number | null }>()

  constructor(private deps: OfflineDownloaderDeps = {}) {
    if (deps.jobStore) {
      for (const job of deps.jobStore.load()) {
        this.jobs.set(job.id, job)
        // Persist recovery transition if an in-flight job was marked interrupted
        deps.jobStore.save(job)
      }
    }
  }

  private persistJob(job: OfflineDownloadJob): void {
    try {
      this.deps.jobStore?.save(job)
      this.lastPersisted.set(job.id, { at: Date.now(), pct: job.progressPct })
    } catch {}
  }

  private persistJobThrottled(job: OfflineDownloadJob): void {
    if (!this.deps.jobStore) return
    const prev = this.lastPersisted.get(job.id)
    const now = Date.now()
    const pctJump =
      job.progressPct !== null && (prev?.pct === null || prev?.pct === undefined || job.progressPct - prev.pct >= 5)
    if (!prev || now - prev.at >= 2_000 || pctJump) {
      this.persistJob(job)
    }
  }

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env
  }

  private home(): string {
    return this.deps.homeDir ?? homedir()
  }

  private configuredModelDirs(): readonly string[] {
    try {
      const dirs = this.deps.getConfig?.()?.routing?.modelDirs
      return Array.isArray(dirs) ? dirs : []
    } catch {
      return []
    }
  }

  private findExistingLocalGguf(
    fileName: string,
  ): { path: string; label: string; sizeBytes: number } | null {
    if (!ALLOWED_GGUF_FILENAME_RE.test(fileName)) return null
    const searchDirs = resolveModelsSearchDirs(
      this.env(),
      this.home(),
      this.configuredModelDirs(),
      this.deps.cwd,
    )
    for (const { dir, label } of searchDirs) {
      if (!existsSync(dir)) continue
      try {
        const dirStat = lstatSync(dir)
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
        const target = resolveConfinedPath(dir, fileName)
        const st = lstatSync(target)
        if (st.isFile() && !st.isSymbolicLink() && st.size > 0) {
          return { path: target, label, sizeBytes: st.size }
        }
      } catch {
        // missing or disallowed in this directory; continue searching
      }
    }
    const nested = resolveLocalGgufPath(fileName, {
      env: this.env(),
      homeDir: this.home(),
      extraDirs: this.configuredModelDirs(),
      cwd: this.deps.cwd,
    })
    if (nested) {
      return { path: nested.path, label: nested.label, sizeBytes: nested.sizeBytes }
    }
    return null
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
      this.lastPersisted.delete(j.id)
      try {
        this.deps.jobStore?.delete(j.id)
      } catch {}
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
      this.persistJob(job)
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
    const entry = findCatalogEntry(input.catalogId, this.deps.customCatalog)
    if (!entry) {
      throw new Error(`unknown catalog model: ${input.catalogId}`)
    }

    const assignSlots = [
      ...new Set(
        (input.assignSlots ?? []).filter((s): s is CapabilitySlot =>
          (CAPABILITY_SLOTS as readonly string[]).includes(s),
        ),
      ),
    ]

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

    const extraDirs = this.configuredModelDirs()
    if (method === 'gguf') {
      const existingFile = this.findExistingLocalGguf(entry.ggufFilename)
      if (existingFile) {
        this.pruneJobs()
        const modelId = `llama-server/${entry.ggufFilename}`
        const jobId = `dl_${entry.id}_${Date.now().toString(36)}`
        let assignWarning: string | undefined
        if (assignSlots.length > 0 && this.deps.saveConfig) {
          try {
            const slotsPatch: Partial<Record<CapabilitySlot, string>> = {}
            const policyPatch: Partial<Record<CapabilitySlot, CapabilitySlotPolicy>> = {}
            for (const slot of assignSlots) {
              slotsPatch[slot] = modelId
              if (input.assignPolicy) policyPatch[slot] = input.assignPolicy
            }
            const merged = await this.deps.saveConfig({
              routing: {
                slots: slotsPatch,
                ...(input.assignPolicy ? { slotPolicy: policyPatch } : {}),
              },
            })
            resetCapabilitiesCache()
            this.deps.onConfigUpdated?.(merged)
          } catch (assignErr) {
            assignWarning = assignErr instanceof Error ? assignErr.message : String(assignErr)
          }
        }
        resetOfflineModelCache()
        clearModelsCache()
        resetCapabilitiesCache()
        const job: OfflineDownloadJob = {
          id: jobId,
          catalogId: entry.id,
          modelName: entry.name,
          method: 'gguf',
          status: 'ready',
          detail: assignWarning
            ? `Reused existing file in ${existingFile.label}, but slot assignment failed: ${assignWarning}`
            : assignSlots.length > 0
              ? `Reused existing file in ${existingFile.label} for ${assignSlots.join(', ')}`
              : `Reused existing local file (${existingFile.label})`,
          bytesDownloaded: existingFile.sizeBytes,
          totalBytes: existingFile.sizeBytes,
          progressPct: 100,
          sha256: null,
          assignedSlots: assignSlots,
          assignedModelId: modelId,
          startedAt: Date.now(),
          updatedAt: Date.now(),
          ...(assignWarning ? { error: `slot assignment failed: ${assignWarning}` } : {}),
        }
        this.jobs.set(jobId, job)
        this.persistJob(job)
        return { ...job }
      }
    }

    const hw = getMachineHardwareInfo({
      env: this.env(),
      homeDir: this.home(),
      extraDirs,
      cwd: this.deps.cwd,
    })
    let reusablePartBytes = 0
    if (method === 'gguf') {
      try {
        const { dir } = resolveModelsDownloadDir(this.env(), this.home(), extraDirs, this.deps.cwd)
        const partPath = resolveConfinedPath(dir, `${entry.ggufFilename}.part`)
        const st = lstatSync(partPath)
        if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size < entry.sizeBytes) {
          reusablePartBytes = st.size
        }
      } catch {
        // no reusable .part file
      }
    }
    const remainingBytes = Math.max(0, entry.sizeBytes - reusablePartBytes)
    if (hw.freeDiskBytes !== null && hw.freeDiskBytes < remainingBytes * 1.05) {
      const needGb = ((remainingBytes * 1.05) / 1024 ** 3).toFixed(1)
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
    this.persistJob(job)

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
      this.persistJob(job)

      if (job.method === 'ollama') {
        await this.pullViaOllama(job, entry, signal)
      } else {
        await this.downloadGgufFile(job, entry, signal)
      }

      if (signal.aborted) {
        job.status = 'cancelled'
        job.detail = 'Download cancelled'
        job.updatedAt = Date.now()
        this.persistJob(job)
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

      let assignWarning: string | undefined
      if (assignSlots.length > 0 && this.deps.saveConfig) {
        try {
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
        } catch (assignErr) {
          // Weights are already downloaded and verified on disk; keep job ready
          // and surface the slot-assignment error clearly.
          assignWarning = assignErr instanceof Error ? assignErr.message : String(assignErr)
        }
      }

      job.status = 'ready'
      job.progressPct = 100
      if (assignWarning) {
        job.error = `slot assignment failed: ${assignWarning}`
        job.detail = `Ready (${modelId}), but slot assignment failed: ${assignWarning}`
      } else {
        job.detail =
          assignSlots.length > 0
            ? `Ready and saved for ${assignSlots.join(', ')}`
            : `Ready (${modelId})`
      }
      job.updatedAt = Date.now()
      this.persistJob(job)
    } catch (err) {
      if (signal.aborted || (err as Error)?.name === 'AbortError') {
        job.status = 'cancelled'
        job.detail = 'Download cancelled'
        job.updatedAt = Date.now()
        this.persistJob(job)
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      job.status = 'failed'
      job.error = message
      job.detail = `Failed: ${message}`
      job.updatedAt = Date.now()
      this.persistJob(job)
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
          this.persistJobThrottled(job)
        }
        nl = buffer.indexOf('\n')
      }
    }
    if (buffer.trim()) {
      this.applyOllamaProgressLine(job, buffer.trim())
      this.persistJobThrottled(job)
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

  private extractSha256Etag(headers: Headers, responseUrl?: URL): string | undefined {
    const host = responseUrl?.hostname.toLowerCase() ?? ''
    const path = responseUrl?.pathname ?? ''
    const isXetBridgeEtag =
      host === 'cdn.hf.co' ||
      host.endsWith('.cdn.hf.co') ||
      host === 'xethub.hf.co' ||
      host.endsWith('.xethub.hf.co') ||
      path.includes('/xet-bridge')
    const candidates = isXetBridgeEtag
      ? [headers.get('x-linked-etag')]
      : [headers.get('x-linked-etag'), headers.get('etag')]
    for (const raw of candidates) {
      if (!raw) continue
      const cleaned = raw
        .trim()
        .replace(/^W\//i, '')
        .replace(/^"+|"+$/g, '')
        .trim()
      if (/^[a-f0-9]{64}$/i.test(cleaned)) {
        return cleaned.toLowerCase()
      }
    }
    return undefined
  }

  private async fetchWithAllowlistedRedirects(
    initialUrl: string,
    signal: AbortSignal,
    rangeStartBytes = 0,
  ): Promise<{ res: Response; discoveredSha256?: string }> {
    let current = initialUrl
    let discoveredSha256: string | undefined
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const check = isAllowedRemoteDownloadUrl(current)
      if (!check.ok) {
        throw new Error(check.reason)
      }
      const headers: Record<string, string> = { 'User-Agent': 'Mira-Offline-Model-Manager/1.0' }
      if (rangeStartBytes > 0) {
        headers.Range = `bytes=${rangeStartBytes}-`
      }
      const res = await this.fetchImpl()(check.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers,
      })
      discoveredSha256 = discoveredSha256 ?? this.extractSha256Etag(res.headers, check.url)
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
      if (!res.ok && res.status !== 416) {
        throw new Error(`download failed with HTTP ${res.status}`)
      }
      return { res, discoveredSha256 }
    }
    throw new Error(`exceeded max redirect limit (${MAX_REDIRECTS})`)
  }

  private async hashExistingPartFile(partPath: string, hash: ReturnType<typeof createHash>): Promise<void> {
    await new Promise<void>((resolveHash, rejectHash) => {
      const stream = createReadStream(partPath)
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('error', rejectHash)
      stream.on('end', () => resolveHash())
    })
  }

  private async downloadGgufFile(
    job: OfflineDownloadJob,
    entry: OfflineCatalogEntry,
    signal: AbortSignal,
  ): Promise<void> {
    const { dir } = resolveModelsDownloadDir(
      this.env(),
      this.home(),
      this.configuredModelDirs(),
      this.deps.cwd,
    )
    const baseDir = ensureSafeModelsDirectory(dir)
    const finalPath = resolveConfinedPath(baseDir, entry.ggufFilename)
    const partPath = resolveConfinedPath(baseDir, `${entry.ggufFilename}.part`)

    // Pre-write symlink check on both targets
    assertNotSymlinkIfExists(finalPath)
    assertNotSymlinkIfExists(partPath)

    const maxAllowedBytes = Math.max(Math.round(entry.sizeBytes * 1.5), 64 * 1024 * 1024)
    let existingPartBytes = 0
    if (existsSync(partPath)) {
      const st = lstatSync(partPath)
      if (st.isFile() && st.size > 0 && st.size < maxAllowedBytes) {
        existingPartBytes = st.size
      } else if (st.isFile() && st.size >= maxAllowedBytes) {
        unlinkSync(partPath)
      }
    }

    let { res, discoveredSha256 } = await this.fetchWithAllowlistedRedirects(
      entry.ggufUrl,
      signal,
      existingPartBytes,
    )
    if (res.status === 416 && existingPartBytes > 0) {
      try {
        await res.body?.cancel()
      } catch {}
      try {
        unlinkSync(partPath)
      } catch {}
      existingPartBytes = 0
      job.bytesDownloaded = 0
      job.progressPct = 0
      job.updatedAt = Date.now()
      this.persistJob(job)
      const retry = await this.fetchWithAllowlistedRedirects(entry.ggufUrl, signal, 0)
      res = retry.res
      discoveredSha256 = retry.discoveredSha256 ?? discoveredSha256
    }

    let resuming = false
    if (existingPartBytes > 0 && res.status === 206) {
      const contentRange = res.headers.get('content-range') ?? ''
      const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
      if (match && Number(match[1]) === existingPartBytes) {
        resuming = true
        const total = match[3] !== '*' ? Number(match[3]) : NaN
        if (Number.isFinite(total) && total > 0) {
          if (total > maxAllowedBytes) {
            try {
              await res.body?.cancel()
            } catch {}
            throw new Error(`remote payload exceeds safety size limit (${total} bytes)`)
          }
          job.totalBytes = total
        }
      }
    }

    if (!resuming) {
      const contentLengthHeader = res.headers.get('content-length')
      const headerTotal = contentLengthHeader ? Number(contentLengthHeader) : NaN
      if (Number.isFinite(headerTotal) && headerTotal > 0) {
        if (headerTotal > maxAllowedBytes) {
          try {
            await res.body?.cancel()
          } catch {}
          throw new Error(`remote payload exceeds safety size limit (${headerTotal} bytes)`)
        }
        job.totalBytes = headerTotal
      }
    }

    if (!res.body) {
      throw new Error('empty response body')
    }

    const hash = createHash('sha256')
    if (resuming) {
      await this.hashExistingPartFile(partPath, hash)
      job.bytesDownloaded = existingPartBytes
      if (job.totalBytes && job.totalBytes > 0) {
        job.progressPct = Math.min(99, Math.round((existingPartBytes / job.totalBytes) * 100))
      }
      job.detail = `Resuming ${entry.ggufFilename}`
    } else {
      job.bytesDownloaded = 0
      job.progressPct = 0
    }

    const writer = createWriteStream(partPath, { mode: 0o644, flags: resuming ? 'a' : 'w' })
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
        job.detail = resuming ? `Resuming ${entry.ggufFilename}` : `Downloading ${entry.ggufFilename}`
        job.updatedAt = Date.now()
        this.persistJobThrottled(job)
      }

      await new Promise<void>((resolveClose, rejectClose) => {
        writer.end((err?: Error | null) => (err ? rejectClose(err) : resolveClose()))
      })
    } catch (err) {
      writer.destroy()
      // Preserve partial data on cancel/abort so the next attempt can resume via HTTP Range.
      const keepPart = signal.aborted || (err as Error)?.name === 'AbortError'
      if (!keepPart) {
        try {
          if (existsSync(partPath)) unlinkSync(partPath)
        } catch {}
      }
      throw err
    }

    job.status = 'verifying'
    job.detail = 'Verifying downloaded file integrity'
    job.updatedAt = Date.now()
    this.persistJob(job)

    const actualSha = hash.digest('hex')
    job.sha256 = actualSha
    const expectedSha = entry.sha256?.toLowerCase() ?? discoveredSha256
    if (expectedSha && actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
      try {
        if (existsSync(partPath)) unlinkSync(partPath)
      } catch {}
      throw new Error(`checksum mismatch for ${entry.ggufFilename}`)
    }

    assertNotSymlinkIfExists(finalPath)
    renameSync(partPath, finalPath)
    try {
      const st = lstatSync(finalPath)
      const registered = defaultLocalModelRegistry.registerFile({
        filename: basename(finalPath),
        stem: basename(finalPath, extname(finalPath)),
        resolvedPath: finalPath,
        source: 'home',
        sourceLabel: resolveModelsDownloadDir(
          this.env(),
          this.home(),
          this.configuredModelDirs(),
          this.deps.cwd,
        ).label,
        format: 'gguf',
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        family: entry.family === 'code' ? 'chat' : entry.family,
        quant: entry.quant,
        sha256: actualSha,
      })
      if (registered) {
        defaultLocalModelRegistry.recordVerifiedSha256(finalPath, actualSha)
      }
    } catch {}
  }

  async deleteModel(opts: {
    id: string
    source?: 'gguf' | 'ollama'
  }): Promise<{ removed: boolean; source: 'gguf' | 'ollama'; clearedSlots: CapabilitySlot[] }> {
    const entry = findCatalogEntry(opts.id, this.deps.customCatalog)
    const ggufName = entry ? entry.ggufFilename : opts.id
    const ollamaTag = entry ? entry.ollamaTag : opts.id

    // Cancel any active download for this model before deleting files/tags so
    // an in-flight writer cannot recreate the file after delete returns.
    const activeIds: string[] = []
    for (const active of this.jobs.values()) {
      const matchesCatalog = entry && active.catalogId === entry.id
      const matchesName =
        active.catalogId.toLowerCase() === opts.id.trim().toLowerCase() ||
        active.assignedModelId?.toLowerCase().endsWith(`/${opts.id.trim().toLowerCase()}`)
      if (
        (matchesCatalog || matchesName) &&
        (active.status === 'queued' || active.status === 'downloading' || active.status === 'verifying')
      ) {
        activeIds.push(active.id)
      }
    }
    for (const id of activeIds) {
      this.cancelJob(id)
    }
    if (activeIds.length > 0) {
      await new Promise((r) => setTimeout(r, 50))
    }

    let removed = false
    let usedSource: 'gguf' | 'ollama' = opts.source ?? 'gguf'

    if (usedSource !== 'ollama' && ALLOWED_GGUF_FILENAME_RE.test(ggufName)) {
      const searchDirs = resolveModelsSearchDirs(
        this.env(),
        this.home(),
        this.configuredModelDirs(),
        this.deps.cwd,
      )
      for (const { dir } of searchDirs) {
        const resolvedBase = resolve(dir)
        if (!existsSync(resolvedBase)) continue
        try {
          const dirStat = lstatSync(resolvedBase)
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
        } catch {
          continue
        }
        const target = resolveConfinedPath(resolvedBase, ggufName)
        assertNotSymlinkIfExists(target)
        if (existsSync(target)) {
          unlinkSync(target)
          removed = true
          usedSource = 'gguf'
        }
        const stalePart = resolveConfinedPath(resolvedBase, `${ggufName}.part`)
        try {
          const partStat = lstatSync(stalePart)
          if (partStat.isFile() && !partStat.isSymbolicLink()) {
            unlinkSync(stalePart)
            removed = true
            usedSource = 'gguf'
          }
        } catch {
          // no stale .part file present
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
      const ggufLower = ggufName.toLowerCase()
      const ggufStem = ggufLower.replace(/\.gguf$/i, '')
      const normalizedOllamaTag = normalizeTag(ollamaTag)
      for (const [slot, val] of Object.entries(slots)) {
        if (!val) continue
        const lower = val.trim().toLowerCase()
        const bare = lower.includes('/') ? lower.slice(lower.indexOf('/') + 1) : lower
        if (
          bare === ggufLower ||
          bare === ggufStem ||
          normalizeTag(bare) === normalizedOllamaTag ||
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
