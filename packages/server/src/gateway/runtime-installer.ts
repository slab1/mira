/**
 * Gateway — Managed, Checksum-Verified `llama-server` Runtime Installer
 *
 * Downloads and installs a pinned official `ggml-org/llama.cpp` release binary
 * into Mira's managed runtime directory (`MIRA_RUNTIME_DIR` or
 * `~/.local/share/mira/bin` on POSIX, `%LOCALAPPDATA%\mira\bin` on Windows) so
 * users can chat with downloaded `.gguf` models without manually installing
 * `llama-server` on PATH.
 *
 * Security invariants:
 *   - No arbitrary URLs: only pinned release assets in `LLAMA_CPP_RUNTIME_ASSETS`.
 *   - Strict HTTPS allowlist on initial URL and every redirect hop (`github.com`,
 *     `objects.githubusercontent.com`, `release-assets.githubusercontent.com`).
 *   - Streaming size limit and exact SHA-256 verification before extraction.
 *   - Safe archive listing & path/symlink confinement before and after extract.
 *   - No shell invocation (`execFile(..., { shell: false })` only).
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { resetCapabilitiesCache } from './capabilities.js'
import { clearModelsCache } from './models.js'
import { resetOfflineModelCache, resolveLocalRuntimeExecutable } from './offline-models.js'

const execFileAsync = promisify(execFile)

export const LLAMA_CPP_RELEASE_TAG = 'b13815'

export type RuntimeArchiveType = 'tar.gz' | 'zip'

export interface RuntimeReleaseAsset {
  platform: NodeJS.Platform
  arch: string
  filename: string
  url: string
  sizeBytes: number
  sha256: string
  archiveType: RuntimeArchiveType
}

/**
 * Live-verified official `ggml-org/llama.cpp` release assets (`b13815`) with
 * pinned SHA-256 digests from GitHub Releases API.
 */
export const LLAMA_CPP_RUNTIME_ASSETS: readonly RuntimeReleaseAsset[] = [
  {
    platform: 'linux',
    arch: 'x64',
    filename: 'llama-b13815-bin-ubuntu-x64.tar.gz',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-b13815-bin-ubuntu-x64.tar.gz',
    sizeBytes: 24880840,
    sha256: 'db354ecef7315d0533835cd1c39cbd8ae2fece6976b3e6af6a8f0871075920ec',
    archiveType: 'tar.gz',
  },
  {
    platform: 'linux',
    arch: 'arm64',
    filename: 'llama-b13815-bin-ubuntu-arm64.tar.gz',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-b13815-bin-ubuntu-arm64.tar.gz',
    sizeBytes: 20311506,
    sha256: '0cdfc997c07bfb9beca1ce1ec54362fb06014a7a712aa81c7238ccc5784a55ab',
    archiveType: 'tar.gz',
  },
  {
    platform: 'darwin',
    arch: 'arm64',
    filename: 'llama-b13815-bin-macos-arm64.tar.gz',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-b13815-bin-macos-arm64.tar.gz',
    sizeBytes: 17971710,
    sha256: '85c001c5f5dd957c597183fc436972e905a36fdd80bf6c7cf28655ac91af54c0',
    archiveType: 'tar.gz',
  },
  {
    platform: 'win32',
    arch: 'x64',
    filename: 'llama-b13815-bin-win-cpu-x64.zip',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-b13815-bin-win-cpu-x64.zip',
    sizeBytes: 27823951,
    sha256: '2c92dcb51639d40a952dacadcb2b14f92a65e2521663626fe9dc83024a391f71',
    archiveType: 'zip',
  },
  {
    platform: 'win32',
    arch: 'arm64',
    filename: 'llama-b13815-bin-win-cpu-arm64.zip',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-b13815-bin-win-cpu-arm64.zip',
    sizeBytes: 15645371,
    sha256: '07bbc1f740d6552cd6f506fbf7e4880e2fb53a37f2082cea7441e4e25688fa2b',
    archiveType: 'zip',
  },
]

const ALLOWED_RUNTIME_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])
const MAX_REDIRECTS = 5
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const MAX_ARCHIVE_ENTRIES = 1_000
const MAX_EXTRACT_DEPTH = 4

export type RuntimeInstallSource = 'managed' | 'system' | null
export type RuntimeInstallJobState = 'idle' | 'downloading' | 'verifying' | 'extracting' | 'ready' | 'failed'

export interface RuntimeInstallJob {
  id: string
  status: RuntimeInstallJobState
  detail: string
  bytesDownloaded: number
  totalBytes: number | null
  progressPct: number | null
  sha256: string | null
  startedAt: number
  updatedAt: number
  error?: string
}

export interface ManagedRuntimeStatus {
  supported: boolean
  platform: NodeJS.Platform
  arch: string
  releaseTag: string
  asset: { filename: string; sizeBytes: number } | null
  installed: boolean
  source: RuntimeInstallSource
  job: RuntimeInstallJob | null
}

/** Validate that a runtime download URL uses HTTPS on an allowlisted GitHub release host. */
export function isAllowedRuntimeDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (!host || isIP(host) !== 0) return false
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false
    return ALLOWED_RUNTIME_HOSTS.has(host)
  } catch {
    return false
  }
}

/** Find the pinned `llama-server` release asset for the given platform and CPU architecture. */
export function findRuntimeAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): RuntimeReleaseAsset | null {
  return LLAMA_CPP_RUNTIME_ASSETS.find((a) => a.platform === platform && a.arch === arch) ?? null
}

/** Resolve Mira's managed runtime bin directory without creating it. */
export function resolveManagedRuntimeDir(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.MIRA_RUNTIME_DIR?.trim()
  if (override && !/[\0\r\n]/.test(override)) {
    return resolve(override)
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    if (localAppData && !/[\0\r\n]/.test(localAppData)) {
      return resolve(join(localAppData, 'mira', 'bin'))
    }
    return resolve(join(homeDir, 'AppData', 'Local', 'mira', 'bin'))
  }
  const xdgData = env.XDG_DATA_HOME?.trim()
  if (xdgData && !/[\0\r\n]/.test(xdgData) && isAbsolute(xdgData)) {
    return resolve(join(xdgData, 'mira', 'bin'))
  }
  return resolve(join(homeDir, '.local', 'share', 'mira', 'bin'))
}

function llamaBinaryName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'llama-server.exe' : 'llama-server'
}

/** Ensure the managed runtime directory exists and is not a symlink. */
function ensureSafeRuntimeDir(dir: string): string {
  const resolved = resolve(dir)
  if (existsSync(resolved)) {
    const st = lstatSync(resolved)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('managed runtime directory must be a real directory (not a symlink)')
    }
    return resolved
  }
  mkdirSync(resolved, { recursive: true, mode: 0o755 })
  const st = lstatSync(resolved)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('managed runtime directory could not be verified as a real directory')
  }
  return resolved
}

function findBinaryInDir(dir: string, binName: string, depth: number): string | null {
  if (depth > MAX_EXTRACT_DEPTH) return null
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  // Prefer direct hit at current level.
  for (const entry of entries) {
    if (entry.name === binName && !entry.isSymbolicLink()) {
      const candidate = join(dir, entry.name)
      try {
        const st = lstatSync(candidate)
        if (st.isFile() && !st.isSymbolicLink()) return candidate
      } catch {
        // ignore unreadable entry
      }
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const found = findBinaryInDir(join(dir, entry.name), binName, depth + 1)
    if (found) return found
  }
  return null
}

/**
 * Resolve the path to Mira's managed `llama-server` executable if installed.
 * Supports both direct placement in `dir/llama-server` and a single extracted
 * release subdirectory. Never follows symlinks.
 */
export function resolveManagedLlamaServerPath(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dir = resolveManagedRuntimeDir(env, homeDir, platform)
  if (!existsSync(dir)) return null
  try {
    const dirStat = lstatSync(dir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
  } catch {
    return null
  }
  const found = findBinaryInDir(dir, llamaBinaryName(platform), 0)
  if (!found) return null
  if (!found.startsWith(dir + sep)) return null
  if (platform !== 'win32') {
    try {
      const st = lstatSync(found)
      if ((st.mode & 0o111) === 0) return null
    } catch {
      return null
    }
  }
  return found
}

/** Validate archive entry paths to block absolute paths, traversal, and control characters. */
export function validateArchiveEntryPaths(entries: readonly string[]): void {
  if (entries.length === 0) {
    throw new Error('runtime archive is empty')
  }
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`runtime archive contains too many entries (${entries.length})`)
  }
  for (const raw of entries) {
    const entry = raw.replace(/\r$/, '')
    if (!entry) continue
    if (/[\0\r\n]/.test(entry)) {
      throw new Error('runtime archive contains invalid control characters in entry path')
    }
    if (entry.startsWith('/') || entry.startsWith('\\') || /^[A-Za-z]:/.test(entry)) {
      throw new Error(`runtime archive contains unsafe absolute path: ${entry.slice(0, 120)}`)
    }
    const normalized = entry.replace(/\\/g, '/')
    const segments = normalized.split('/')
    if (segments.some((seg) => seg === '..')) {
      throw new Error(`runtime archive contains path traversal entry: ${entry.slice(0, 120)}`)
    }
  }
}

/** Validate verbose `tar -tvzf` lines to block device/fifo/hardlink/escaping-symlink entries. */
export function validateTarListing(output: string): void {
  const lines = output
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
  if (lines.length === 0) {
    throw new Error('runtime archive listing is empty')
  }
  if (lines.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`runtime archive contains too many entries (${lines.length})`)
  }
  const paths: string[] = []
  for (const line of lines) {
    const typeChar = line[0]
    if (typeChar === 'h' || typeChar === 'b' || typeChar === 'c' || typeChar === 'p') {
      throw new Error(`runtime archive contains disallowed entry type "${typeChar}"`)
    }
    if (typeChar === 'l') {
      const arrowIdx = line.lastIndexOf(' -> ')
      if (arrowIdx === -1) {
        throw new Error('runtime archive contains unparseable symlink entry')
      }
      const target = line.slice(arrowIdx + 4).trim()
      if (
        !target ||
        target.startsWith('/') ||
        target.startsWith('\\') ||
        /^[A-Za-z]:/.test(target) ||
        target.replace(/\\/g, '/').split('/').some((seg) => seg === '..')
      ) {
        throw new Error(`runtime archive contains unsafe symlink target: ${target.slice(0, 120)}`)
      }
      // Extract link path token right before " -> "
      const head = line.slice(0, arrowIdx)
      const tokens = head.trim().split(/\s+/)
      const linkPath = tokens[tokens.length - 1] ?? ''
      paths.push(linkPath)
      continue
    }
    const tokens = line.trim().split(/\s+/)
    const timeIdx = tokens.findIndex((t) => /^\d{1,2}:\d{2}(:\d{2})?$/.test(t))
    const entryPath =
      timeIdx >= 0 && timeIdx + 1 < tokens.length
        ? tokens.slice(timeIdx + 1).join(' ')
        : tokens.slice(5).join(' ')
    if (entryPath) paths.push(entryPath)
  }
  validateArchiveEntryPaths(paths)
}

/** Verify exact lowercase hex SHA-256 digest using constant-time comparison. */
export function verifySha256Hex(actualHex: string, expectedHex: string): boolean {
  const a = Buffer.from(actualHex.trim().toLowerCase(), 'utf8')
  const b = Buffer.from(expectedHex.trim().toLowerCase(), 'utf8')
  if (a.length !== b.length || a.length !== 64) return false
  return timingSafeEqual(a, b)
}

async function defaultExtractArchive(
  archivePath: string,
  destDir: string,
  archiveType: RuntimeArchiveType,
): Promise<void> {
  if (archiveType === 'tar.gz') {
    const { stdout: listing } = await execFileAsync('tar', ['-tvzf', archivePath], {
      shell: false,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    })
    validateTarListing(listing)
    await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir, '--no-same-owner'], {
      shell: false,
      timeout: 60_000,
    })
    return
  }

  // zip archive: validate entry names with unzip -Z1 first
  const { stdout: listing } = await execFileAsync('unzip', ['-Z1', archivePath], {
    shell: false,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30_000,
  })
  const entries = listing
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  validateArchiveEntryPaths(entries)
  await execFileAsync('unzip', ['-q', '-o', archivePath, '-d', destDir], {
    shell: false,
    timeout: 60_000,
  })
}

function shouldCopyRuntimeSupportFile(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower === 'llama-server' ||
    lower === 'llama-server.exe' ||
    lower.endsWith('.so') ||
    /\.so\.\d+/.test(lower) ||
    lower.endsWith('.dylib') ||
    lower.endsWith('.dll') ||
    lower.startsWith('license')
  )
}

/**
 * Copy the extracted `llama-server` executable and sibling shared libraries
 * into the managed runtime directory, skipping any unsafe symlink targets.
 */
function installFromStagingDir(
  stagingDir: string,
  targetDir: string,
  platform: NodeJS.Platform,
): string {
  const binName = llamaBinaryName(platform)
  const stagedBin = findBinaryInDir(stagingDir, binName, 0)
  if (!stagedBin) {
    throw new Error(`downloaded archive did not contain "${binName}"`)
  }
  const sourceDir = dirname(stagedBin)
  const resolvedSource = resolve(sourceDir)
  const resolvedStaging = resolve(stagingDir)
  if (resolvedSource !== resolvedStaging && !resolvedSource.startsWith(resolvedStaging + sep)) {
    throw new Error('extracted runtime directory escaped staging location')
  }

  const safeTarget = ensureSafeRuntimeDir(targetDir)
  const stageInstall = mkdtempSync(join(safeTarget, '.install-'))
  try {
    const entries = readdirSync(resolvedSource, { withFileTypes: true })
    const copiedRegular = new Set<string>()
    const pendingSymlinks: Array<{ name: string; target: string }> = []

    for (const entry of entries) {
      if (!shouldCopyRuntimeSupportFile(entry.name)) continue
      const srcPath = join(resolvedSource, entry.name)
      const st = lstatSync(srcPath)
      if (st.isSymbolicLink()) {
        pendingSymlinks.push({ name: entry.name, target: '' })
        continue
      }
      if (!st.isFile()) continue
      const dstPath = join(stageInstall, entry.name)
      copyFileSync(srcPath, dstPath)
      copiedRegular.add(entry.name)
      if (platform !== 'win32' && entry.name === binName) {
        chmodSync(dstPath, 0o755)
      }
    }

    // Re-read symlink targets safely via readlinkSync only for intra-dir library aliases.
    // Loop in multiple passes so chained aliases (e.g. libllama.so -> libllama.so.1 -> libllama.so.1.2.0)
    // succeed regardless of directory entry order.
    if (pendingSymlinks.length > 0 && platform !== 'win32') {
      const remaining = [...pendingSymlinks]
      let progressed = true
      while (progressed && remaining.length > 0) {
        progressed = false
        for (let i = remaining.length - 1; i >= 0; i--) {
          const link = remaining[i]
          const srcPath = join(resolvedSource, link.name)
          const target = readlinkSync(srcPath)
          // Allow strictly flat relative aliases pointing to a file in the same directory.
          if (
            !target ||
            target.includes('/') ||
            target.includes('\\') ||
            target === '..' ||
            target.startsWith('.')
          ) {
            remaining.splice(i, 1)
            continue
          }
          if (existsSync(join(stageInstall, target)) || copiedRegular.has(target)) {
            symlinkSync(target, join(stageInstall, link.name))
            remaining.splice(i, 1)
            progressed = true
          }
        }
      }
    }

    // Move staged files into targetDir, replacing prior managed files cleanly.
    const stagedFiles = readdirSync(stageInstall, { withFileTypes: true })
    for (const entry of stagedFiles) {
      const dst = join(safeTarget, entry.name)
      rmSync(dst, { force: true })
      const src = join(stageInstall, entry.name)
      if (entry.isSymbolicLink()) {
        symlinkSync(readlinkSync(src), dst)
      } else if (entry.isFile()) {
        copyFileSync(src, dst)
        if (platform !== 'win32' && entry.name === binName) {
          chmodSync(dst, 0o755)
        }
      }
    }
    return join(safeTarget, binName)
  } finally {
    rmSync(stageInstall, { recursive: true, force: true })
  }
}

export interface ManagedRuntimeInstallerDeps {
  env?: Record<string, string | undefined>
  homeDir?: string
  platform?: NodeJS.Platform
  arch?: string
  fetchFn?: typeof fetch
  extractFn?: (
    archivePath: string,
    destDir: string,
    archiveType: RuntimeArchiveType,
  ) => Promise<void>
  assets?: readonly RuntimeReleaseAsset[]
  onInstalled?: () => void
}

export class ManagedRuntimeInstaller {
  private currentJob: RuntimeInstallJob | null = null
  private activePromise: Promise<void> | null = null

  constructor(private deps: ManagedRuntimeInstallerDeps = {}) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env
  }

  private home(): string {
    return this.deps.homeDir ?? homedir()
  }

  private platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform
  }

  private arch(): string {
    return this.deps.arch ?? process.arch
  }

  private asset(): RuntimeReleaseAsset | null {
    const list = this.deps.assets ?? LLAMA_CPP_RUNTIME_ASSETS
    return list.find((a) => a.platform === this.platform() && a.arch === this.arch()) ?? null
  }

  private detectSource(): RuntimeInstallSource {
    if (resolveManagedLlamaServerPath(this.env(), this.home(), this.platform())) {
      return 'managed'
    }
    const sysPath = resolveLocalRuntimeExecutable('llama-server', this.env(), {
      platform: this.platform(),
      homeDir: this.home(),
      includeSystemBinDirs: true,
      includeManagedRuntime: false,
    })
    return sysPath ? 'system' : null
  }

  getStatus(): ManagedRuntimeStatus {
    const asset = this.asset()
    const source = this.detectSource()
    return {
      supported: asset !== null,
      platform: this.platform(),
      arch: this.arch(),
      releaseTag: LLAMA_CPP_RELEASE_TAG,
      asset: asset ? { filename: asset.filename, sizeBytes: asset.sizeBytes } : null,
      installed: source !== null,
      source,
      job: this.currentJob ? { ...this.currentJob } : null,
    }
  }

  /** Wait for an active background install job (primarily for tests). */
  async waitForIdle(): Promise<void> {
    if (this.activePromise) {
      await this.activePromise
    }
  }

  private updateJob(patch: Partial<RuntimeInstallJob>): void {
    if (!this.currentJob) return
    this.currentJob = {
      ...this.currentJob,
      ...patch,
      updatedAt: Date.now(),
    }
  }

  private async fetchWithAllowlistedRedirects(initialUrl: string): Promise<Response> {
    const fetchFn = this.deps.fetchFn ?? fetch
    let currentUrl = initialUrl
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isAllowedRuntimeDownloadUrl(currentUrl)) {
        throw new Error(`blocked disallowed runtime download URL: ${currentUrl.slice(0, 120)}`)
      }
      const res = await fetchFn(currentUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) {
          throw new Error(`runtime download redirect (${res.status}) missing Location header`)
        }
        const nextUrl = new URL(location, currentUrl).toString()
        currentUrl = nextUrl
        continue
      }
      if (!res.ok) {
        throw new Error(`runtime download failed with HTTP ${res.status}`)
      }
      return res
    }
    throw new Error('runtime download exceeded maximum redirects')
  }

  /**
   * Start downloading and verifying the pinned `llama-server` binary for this
   * host. Idempotent if an installation job is already active.
   */
  startInstall(): { status: ManagedRuntimeStatus; job: RuntimeInstallJob } {
    if (
      this.currentJob &&
      (this.currentJob.status === 'downloading' ||
        this.currentJob.status === 'verifying' ||
        this.currentJob.status === 'extracting')
    ) {
      return { status: this.getStatus(), job: { ...this.currentJob } }
    }

    const asset = this.asset()
    if (!asset) {
      throw new Error(
        `no prebuilt llama-server runtime is available for ${this.platform()}/${this.arch()}`,
      )
    }

    const now = Date.now()
    this.currentJob = {
      id: `rt-${randomUUID().slice(0, 8)}`,
      status: 'downloading',
      detail: `Downloading ${asset.filename}`,
      bytesDownloaded: 0,
      totalBytes: asset.sizeBytes,
      progressPct: 0,
      sha256: null,
      startedAt: now,
      updatedAt: now,
    }

    this.activePromise = this.runInstall(asset).finally(() => {
      this.activePromise = null
    })

    return { status: this.getStatus(), job: { ...this.currentJob } }
  }

  private async runInstall(asset: RuntimeReleaseAsset): Promise<void> {
    const tempRoot = mkdtempSync(join(tmpdir(), 'mira-llama-rt-'))
    const archivePath = join(tempRoot, asset.filename)
    const extractDir = join(tempRoot, 'extract')
    mkdirSync(extractDir, { recursive: true })

    try {
      const res = await this.fetchWithAllowlistedRedirects(asset.url)
      const headerLen = Number(res.headers.get('content-length') ?? '')
      const totalBytes =
        Number.isFinite(headerLen) && headerLen > 0 ? headerLen : asset.sizeBytes
      if (totalBytes > MAX_ARCHIVE_BYTES) {
        throw new Error(`runtime archive exceeds maximum allowed size (${totalBytes} bytes)`)
      }

      const hash = createHash('sha256')
      const chunks: Buffer[] = []
      let downloaded = 0

      if (!res.body) {
        throw new Error('runtime download response has empty body')
      }
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        downloaded += value.byteLength
        if (downloaded > MAX_ARCHIVE_BYTES) {
          await reader.cancel().catch(() => {})
          throw new Error('runtime archive exceeded maximum allowed size while downloading')
        }
        const buf = Buffer.from(value)
        hash.update(buf)
        chunks.push(buf)
        const pct = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : null
        this.updateJob({ bytesDownloaded: downloaded, totalBytes, progressPct: pct })
      }

      this.updateJob({
        status: 'verifying',
        detail: 'Verifying SHA-256 checksum',
        bytesDownloaded: downloaded,
        progressPct: 100,
      })

      const actualSha = hash.digest('hex')
      if (!verifySha256Hex(actualSha, asset.sha256)) {
        throw new Error('runtime archive SHA-256 checksum mismatch; refusing to install')
      }

      writeFileSync(archivePath, Buffer.concat(chunks), { mode: 0o600 })

      this.updateJob({
        status: 'extracting',
        detail: 'Extracting verified runtime binary',
        sha256: actualSha,
      })

      const extractFn = this.deps.extractFn ?? defaultExtractArchive
      await extractFn(archivePath, extractDir, asset.archiveType)

      const targetDir = resolveManagedRuntimeDir(this.env(), this.home(), this.platform())
      installFromStagingDir(extractDir, targetDir, this.platform())

      resetOfflineModelCache()
      clearModelsCache()
      resetCapabilitiesCache()
      try {
        this.deps.onInstalled?.()
      } catch {
        // non-fatal callback error
      }

      this.updateJob({
        status: 'ready',
        detail: `Installed llama-server (${LLAMA_CPP_RELEASE_TAG})`,
        progressPct: 100,
        sha256: actualSha,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.updateJob({
        status: 'failed',
        detail: msg,
        error: msg,
      })
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  }
}

export const defaultRuntimeInstaller = new ManagedRuntimeInstaller()
