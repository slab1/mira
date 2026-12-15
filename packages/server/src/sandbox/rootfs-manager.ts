/**
 * Embedded Rootless OCI Rootfs & Sandbox Workspace Directory Manager
 *
 * Manages Mira-owned immutable rootfs trees under `~/.mira/sandbox/rootfs/`
 * (or `MIRA_SANDBOX_DIR`) plus per-workspace cache/home/socket paths so `bwrap`
 * does not need to leak host `/usr` or `/bin` binaries when an embedded rootfs
 * is installed.
 */

import { whichLive } from '../util/which.js'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export interface RootfsManifest {
  preset: string
  sha256: string
  createdAt: number
  runtimeBins: string[]
}

export interface EmbeddedRootfsStatus {
  available: boolean
  bwrapBinary: string | null
  rootfsDir: string | null
  preset: string | null
  sha256: string | null
  reason?: string
}

export interface BwrapProbeResult {
  ok: boolean
  bwrapBinary: string | null
  reason?: string
}

const bwrapProbeCache = new Map<string, BwrapProbeResult>()

export function resetBwrapProbeCache(): void {
  bwrapProbeCache.clear()
}

export function getSandboxBaseDir(): string {
  const override = process.env.MIRA_SANDBOX_DIR?.trim()
  if (override) return resolve(override)
  const miraDir = process.env.MIRA_DIR?.trim()
  if (miraDir) return resolve(miraDir, 'sandbox')
  return join(homedir(), '.mira', 'sandbox')
}

export function getWorkspaceCacheDir(workspaceId: string): string {
  const safeId = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'ephemeral'
  const dir = join(getSandboxBaseDir(), 'cache', safeId)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function getWorkspaceSocketPath(workspaceId: string): string {
  const safeId = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'ephemeral'
  const sockDir = join(getSandboxBaseDir(), 'socks')
  mkdirSync(sockDir, { recursive: true })
  return join(sockDir, `${safeId}.sock`)
}

export function cleanupWorkspaceSandboxDirs(workspaceId: string): void {
  const safeId = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'ephemeral'
  const base = getSandboxBaseDir()
  const targets = [join(base, 'cache', safeId), join(base, 'socks', `${safeId}.sock`)]
  for (const target of targets) {
    try {
      rmSync(target, { recursive: true, force: true })
    } catch {}
  }
}

export function resolveBwrapBinary(): string | null {
  const override = process.env.MIRA_SANDBOX_BWRAP_BIN?.trim()
  if (override && existsSync(override)) return override
  return whichLive('bwrap')
}

/**
 * Perform a harmless live Bubblewrap isolation probe (`--unshare-all --die-with-parent ... sh -c true`)
 * so hosts/containers that ship a `bwrap` binary and `/proc` but block user namespaces
 * or seccomp operations cannot overstate isolation readiness.
 * Results are cached per `(binary path, mtimeMs, size, rootfsDir)` tuple.
 */
export function probeBwrapRuntime(opts?: {
  bwrapBin?: string | null
  rootfsDir?: string | null
  resetCache?: boolean
}): BwrapProbeResult {
  if (opts?.resetCache) {
    bwrapProbeCache.clear()
  }
  const bwrapBinary = opts?.bwrapBin === undefined ? resolveBwrapBinary() : opts.bwrapBin
  if (!bwrapBinary) {
    return {
      ok: false,
      bwrapBinary: null,
      reason: 'Bubblewrap (bwrap) binary not found on PATH.',
    }
  }
  if (!existsSync('/proc')) {
    return {
      ok: false,
      bwrapBinary,
      reason: 'Bubblewrap unavailable (/proc is not mounted).',
    }
  }

  const normalizedRootfs = opts?.rootfsDir ? resolve(opts.rootfsDir) : ''
  let cacheKey = `${bwrapBinary}:missing:${normalizedRootfs}`
  try {
    const st = statSync(bwrapBinary)
    cacheKey = `${bwrapBinary}:${st.mtimeMs}:${st.size}:${normalizedRootfs}`
  } catch {
    return {
      ok: false,
      bwrapBinary,
      reason: `Bubblewrap binary is not accessible: ${bwrapBinary}`,
    }
  }

  const cached = bwrapProbeCache.get(cacheKey)
  if (cached) return cached

  const rootBinds = normalizedRootfs
    ? ['--ro-bind', normalizedRootfs, '/']
    : [
        '--ro-bind',
        '/usr',
        '/usr',
        ...(existsSync('/bin') ? ['--ro-bind', '/bin', '/bin'] : []),
        ...(existsSync('/lib') ? ['--ro-bind', '/lib', '/lib'] : []),
        ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
      ]

  const argv = [
    bwrapBinary,
    '--unshare-all',
    '--die-with-parent',
    ...rootBinds,
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    'sh',
    '-c',
    'true',
  ]

  let result: BwrapProbeResult
  try {
    const res = Bun.spawnSync(argv, {
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: 3000,
    })
    if (res.exitCode === 0) {
      result = { ok: true, bwrapBinary }
    } else {
      const stderr = res.stderr ? new TextDecoder().decode(res.stderr).trim() : ''
      result = {
        ok: false,
        bwrapBinary,
        reason: `Bubblewrap namespace/isolation probe failed: ${stderr || `exit ${res.exitCode}`}`,
      }
    }
  } catch (err) {
    result = {
      ok: false,
      bwrapBinary,
      reason: `Bubblewrap namespace/isolation probe error: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  if (bwrapProbeCache.size >= 32) {
    const oldest = bwrapProbeCache.keys().next().value
    if (oldest !== undefined) bwrapProbeCache.delete(oldest)
  }
  bwrapProbeCache.set(cacheKey, result)
  return result
}

/**
 * Validate a candidate rootfs directory contains basic POSIX structure and
 * optional integrity manifest.
 */
export function validateRootfsDirectory(dir: string): {
  ok: boolean
  manifest?: RootfsManifest
  reason?: string
} {
  const abs = resolve(dir)
  if (!existsSync(abs)) {
    return { ok: false, reason: `Rootfs directory does not exist: ${abs}` }
  }
  const hasBin = existsSync(join(abs, 'bin')) || existsSync(join(abs, 'usr', 'bin'))
  if (!hasBin) {
    return { ok: false, reason: `Rootfs directory missing /bin or /usr/bin: ${abs}` }
  }

  const manifestPath = join(abs, '.mira-rootfs.json')
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) as RootfsManifest
      if (!parsed.preset || !parsed.sha256) {
        return { ok: false, reason: `Malformed rootfs manifest at ${manifestPath}` }
      }
      return { ok: true, manifest: parsed }
    } catch (err) {
      return {
        ok: false,
        reason: `Unreadable rootfs manifest: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  return { ok: true }
}

/**
 * Inspect whether an embedded rootfs + bwrap runtime is ready on this host.
 * Checks `MIRA_SANDBOX_ROOTFS_DIR` first, then `<sandboxDir>/rootfs/<preset>*`.
 */
export function inspectEmbeddedRootfs(preferredPreset = 'base-js'): EmbeddedRootfsStatus {
  const bwrapBinary = resolveBwrapBinary()
  const procMounted = existsSync('/proc')

  if (!bwrapBinary || !procMounted) {
    return {
      available: false,
      bwrapBinary,
      rootfsDir: null,
      preset: null,
      sha256: null,
      reason: !bwrapBinary
        ? 'No bwrap binary available for embedded rootfs'
        : '/proc is not mounted',
    }
  }

  const explicitRootfs = process.env.MIRA_SANDBOX_ROOTFS_DIR?.trim()
  if (explicitRootfs) {
    const check = validateRootfsDirectory(explicitRootfs)
    if (!check.ok) {
      return {
        available: false,
        bwrapBinary,
        rootfsDir: null,
        preset: null,
        sha256: null,
        reason: check.reason,
      }
    }
    const resolvedDir = resolve(explicitRootfs)
    const probe = probeBwrapRuntime({ bwrapBin: bwrapBinary, rootfsDir: resolvedDir })
    if (!probe.ok) {
      return {
        available: false,
        bwrapBinary,
        rootfsDir: resolvedDir,
        preset: check.manifest?.preset ?? preferredPreset,
        sha256: check.manifest?.sha256 ?? null,
        reason: probe.reason,
      }
    }
    return {
      available: true,
      bwrapBinary,
      rootfsDir: resolvedDir,
      preset: check.manifest?.preset ?? preferredPreset,
      sha256: check.manifest?.sha256 ?? null,
    }
  }

  const rootfsBase = join(getSandboxBaseDir(), 'rootfs')
  if (!existsSync(rootfsBase)) {
    return {
      available: false,
      bwrapBinary,
      rootfsDir: null,
      preset: null,
      sha256: null,
      reason: `Embedded rootfs directory not initialized (${rootfsBase})`,
    }
  }

  try {
    const entries = readdirSync(rootfsBase, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
    // Prefer matching preset prefix first
    const sorted = entries.sort((a, b) => {
      const aMatch = a.startsWith(`${preferredPreset}-`) || a === preferredPreset ? 0 : 1
      const bMatch = b.startsWith(`${preferredPreset}-`) || b === preferredPreset ? 0 : 1
      return aMatch - bMatch || a.localeCompare(b)
    })

    for (const name of sorted) {
      const candidate = join(rootfsBase, name)
      const check = validateRootfsDirectory(candidate)
      if (check.ok) {
        const probe = probeBwrapRuntime({ bwrapBin: bwrapBinary, rootfsDir: candidate })
        if (!probe.ok) {
          return {
            available: false,
            bwrapBinary,
            rootfsDir: candidate,
            preset: check.manifest?.preset ?? name,
            sha256: check.manifest?.sha256 ?? null,
            reason: probe.reason,
          }
        }
        return {
          available: true,
          bwrapBinary,
          rootfsDir: candidate,
          preset: check.manifest?.preset ?? name,
          sha256: check.manifest?.sha256 ?? null,
        }
      }
    }
  } catch (err) {
    return {
      available: false,
      bwrapBinary,
      rootfsDir: null,
      preset: null,
      sha256: null,
      reason: err instanceof Error ? err.message : String(err),
    }
  }

  return {
    available: false,
    bwrapBinary,
    rootfsDir: null,
    preset: null,
    sha256: null,
    reason: 'No valid embedded rootfs installed',
  }
}

/**
 * Unpack a SHA-256 verified tarball into `<sandboxDir>/rootfs/<preset>-<shortHash>`
 * or stamp an existing staged rootfs directory with `.mira-rootfs.json`.
 */
export function registerRootfsDirectory(opts: {
  dir: string
  preset: string
  sha256?: string
  runtimeBins?: string[]
}): RootfsManifest {
  const check = validateRootfsDirectory(opts.dir)
  if (!check.ok) {
    throw new Error(check.reason ?? 'Invalid rootfs directory')
  }
  const digest =
    opts.sha256 ??
    createHash('sha256')
      .update(`${opts.preset}:${resolve(opts.dir)}`)
      .digest('hex')
  const manifest: RootfsManifest = {
    preset: opts.preset,
    sha256: digest,
    createdAt: Date.now(),
    runtimeBins: opts.runtimeBins ?? ['sh'],
  }
  writeFileSync(join(resolve(opts.dir), '.mira-rootfs.json'), JSON.stringify(manifest, null, 2))
  return manifest
}

export async function installRootfsFromTarball(opts: {
  tarballPath: string
  preset: string
  expectedSha256: string
}): Promise<{ rootfsDir: string; manifest: RootfsManifest }> {
  const tarAbs = resolve(opts.tarballPath)
  if (!existsSync(tarAbs)) {
    throw new Error(`Rootfs tarball not found: ${tarAbs}`)
  }
  const tarBytes = readFileSync(tarAbs)
  const actualSha = createHash('sha256').update(tarBytes).digest('hex')
  if (actualSha.toLowerCase() !== opts.expectedSha256.toLowerCase()) {
    throw new Error(
      `Rootfs tarball SHA-256 mismatch: expected ${opts.expectedSha256}, got ${actualSha}`,
    )
  }

  const list = Bun.spawnSync(['tar', '-tzf', tarAbs], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (list.exitCode !== 0) {
    const stderr = list.stderr ? new TextDecoder().decode(list.stderr).trim() : ''
    throw new Error(`Failed to inspect rootfs tarball: ${stderr || `exit ${list.exitCode}`}`)
  }
  const entries = new TextDecoder()
    .decode(list.stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  for (const entry of entries) {
    if (entry.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(entry) || /[\0\r]/.test(entry)) {
      throw new Error(`Unsafe archive entry rejected in rootfs tarball: "${entry}"`)
    }
  }

  const shortHash = actualSha.slice(0, 12)
  const safePreset = opts.preset.replace(/[^a-zA-Z0-9_-]/g, '_')
  const targetDir = join(getSandboxBaseDir(), 'rootfs', `${safePreset}-${shortHash}`)
  mkdirSync(targetDir, { recursive: true })

  const extract = Bun.spawnSync(
    ['tar', '--no-same-owner', '--no-same-permissions', '-xzf', tarAbs, '-C', targetDir],
    {
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  if (extract.exitCode !== 0) {
    rmSync(targetDir, { recursive: true, force: true })
    const stderr = extract.stderr ? new TextDecoder().decode(extract.stderr).trim() : ''
    throw new Error(`Failed to extract rootfs tarball: ${stderr || `exit ${extract.exitCode}`}`)
  }

  const manifest = registerRootfsDirectory({
    dir: targetDir,
    preset: safePreset,
    sha256: actualSha,
  })
  return { rootfsDir: targetDir, manifest }
}
