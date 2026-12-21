/**
 * Sandbox Session Manager & Sidecar / Warm Container Providers
 *
 * Keeps one hardened sandbox container alive per active workspace key
 * `(workspaceId, writable, networkMode, image)` so repeated `bash` / `diagnose`
 * calls execute in ~15-40ms via `exec` without losing caches or paying cold
 * container boot penalties. Also supports `mira-sandbox` sidecar execution.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { buildIsolatedMounts } from '../workspace/mount-manager.js'
import { recordIsolationAudit } from '../workspace/isolation-audit.js'
import {
  dockerNetworkFlags,
  resolveNetworkPolicy,
  sandboxProxyEnv,
} from '../workspace/network-policy.js'
import type {
  ProviderProbeResult,
  SandboxExecOutcome,
  SandboxExecRequest,
  SandboxProviderKind,
  SandboxRpcStream,
  SandboxSession,
  SandboxSessionInfo,
  SandboxSessionSpec,
} from './provider.js'
import type { ExecutionProfile } from './isolation.js'
import type { WorkloadTrustClass } from '../workspace/isolation-policy.js'

const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000
const REAP_INTERVAL_MS = 60 * 1000

/**
 * Resolve least-privilege container user flags:
 * - Production or read-only workspaces always enforce `65534:65534` (nobody).
 * - Writable non-production workspaces map host UID/GID (or `--userns=keep-id` on Podman)
 *   so bind-mounted git worktrees are writable without running as UID 0.
 */
export function resolveContainerUserFlags(
  runtime: string,
  profile: ExecutionProfile,
  writable: boolean,
  explicitUser?: string,
): string[] {
  const trimmed = explicitUser?.trim()
  if (trimmed) {
    return ['--user', trimmed]
  }
  if (profile === 'production' || !writable) {
    return ['--user', '65534:65534']
  }
  if (runtime === 'podman') {
    return ['--userns=keep-id']
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 65534
  const gid = typeof process.getgid === 'function' ? process.getgid() : 65534
  if (uid > 0 && gid > 0) {
    return ['--user', `${uid}:${gid}`]
  }
  return ['--user', '65534:65534']
}

export interface SidecarEndpointConfig {
  socketPath?: string
  httpUrl?: string
  token?: string
}

export function resolveSidecarEndpoint(): SidecarEndpointConfig | null {
  const socketPath = process.env.MIRA_SANDBOX_SIDECAR_SOCK?.trim()
  const httpUrl = process.env.MIRA_SANDBOX_SIDECAR_URL?.trim()
  const token = process.env.MIRA_SANDBOX_SIDECAR_TOKEN?.trim()
  if (socketPath && existsSync(socketPath)) {
    return { socketPath, token }
  }
  if (httpUrl) {
    return { httpUrl: httpUrl.replace(/\/+$/, ''), token }
  }
  return null
}

export function isWarmSessionsEnabled(): boolean {
  return process.env.MIRA_SANDBOX_EPHEMERAL !== '1'
}

export function normalizeAllowedHosts(hosts: readonly string[]): string[] {
  return [...new Set(hosts.map((h) => h.trim().toLowerCase()).filter(Boolean))].sort()
}

/**
 * Compute a canonical SHA-256 fingerprint covering every security-relevant
 * policy dimension of a SandboxSessionSpec so incompatible policies never share
 * a warm container session.
 */
export function computePolicyFingerprint(spec: SandboxSessionSpec): string {
  const canonical = JSON.stringify({
    workspaceId: spec.workspaceId,
    workingDirectory: spec.workingDirectory,
    writable: Boolean(spec.writable),
    isMiraCoreDev: Boolean(spec.isMiraCoreDev),
    profile: spec.profile,
    trustClass: spec.trustClass,
    networkMode: spec.networkMode,
    allowedHosts: normalizeAllowedHosts(spec.allowedHosts),
    image: spec.image,
    preset: spec.preset ?? '',
    user: spec.user ?? '65534:65534',
    embeddedRootfsDir: spec.embeddedRootfsDir ?? '',
    hasEgressSocket: Boolean(spec.egressSocketPath),
    memory: spec.memory ?? '',
    cpus: spec.cpus ?? '',
    pids: spec.pids ?? 0,
  })
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

export function makeSessionKey(spec: SandboxSessionSpec): string {
  const digest = computePolicyFingerprint(spec)
  const safeWs = spec.workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 28)
  return `mira-ws-${safeWs}-${digest}`
}

async function spawnProcess(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(argv, {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined

  const onAbort = () => {
    try {
      proc.kill(9)
    } catch {}
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  const timeoutPromise = new Promise<{ stdout: string; stderr: string; exitCode: number }>(
    (resolve) => {
      timeoutHandle = setTimeout(() => {
        try {
          proc.kill(15)
        } catch {}
        setTimeout(() => {
          try {
            proc.kill(9)
          } catch {}
        }, 300)
        resolve({ stdout: '', stderr: 'Execution timed out', exitCode: 124 })
      }, timeoutMs)
    },
  )

  const executionPromise = (async () => {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { stdout, stderr, exitCode }
  })()

  try {
    return await Promise.race([executionPromise, timeoutPromise])
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Warm OCI (`docker` / `podman`) container session kept alive across multiple
 * tool invocations for a single workspace policy key.
 */
export class OciWarmSandboxSession implements SandboxSession {
  public readonly id: string
  public readonly workspaceId: string
  public readonly provider: SandboxProviderKind = 'container'
  public readonly runtime: string
  public readonly image: string
  public readonly startedAt: number
  public lastUsedAt: number
  public execCount = 0
  private readonly instanceId: string
  private readonly ownerPid: number
  private readonly leaseTtlMs: number
  private readonly policyFingerprint: string
  private disposed = false

  constructor(
    private readonly spec: SandboxSessionSpec,
    runtime: string,
    id: string,
    opts?: { instanceId?: string; ownerPid?: number; leaseTtlMs?: number },
  ) {
    this.id = id
    this.workspaceId = spec.workspaceId
    this.runtime = runtime
    this.image = spec.image
    this.startedAt = Date.now()
    this.lastUsedAt = this.startedAt
    this.instanceId = opts?.instanceId ?? 'default'
    this.ownerPid = opts?.ownerPid ?? process.pid
    this.leaseTtlMs = opts?.leaseTtlMs ?? spec.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
    this.policyFingerprint = computePolicyFingerprint(spec)
  }

  async start(): Promise<void> {
    const netPolicy = resolveNetworkPolicy({
      mode: this.spec.networkMode,
      allowedHosts: [...this.spec.allowedHosts],
    })
    const mounts = buildIsolatedMounts({
      workspaceId: this.spec.workspaceId,
      workingDirectory: this.spec.workingDirectory,
      writable: this.spec.writable,
      isMiraCoreDev: this.spec.isMiraCoreDev,
      egressProxySocketPath: this.spec.egressSocketPath,
    })
    const netFlags = dockerNetworkFlags(netPolicy)
    const proxyEnv = sandboxProxyEnv(netPolicy, Boolean(this.spec.egressSocketPath))
    const limitFlags: string[] = []
    if (this.spec.memory) limitFlags.push('--memory', this.spec.memory)
    if (this.spec.cpus) limitFlags.push('--cpus', this.spec.cpus)
    if (this.spec.pids) limitFlags.push('--pids-limit', String(this.spec.pids))

    const envFlags: string[] = ['-e', 'HOME=/home/mira-agent']
    for (const [k, v] of Object.entries(proxyEnv)) {
      envFlags.push('-e', `${k}=${v}`)
    }

    // If a proxy socket is mounted, launch loopback bridge inside warm container.
    // Never silently ignore a missing bridge; exit non-zero when MIRA_EGRESS_PROXY_REQUIRED=1.
    const missingBridgeCmd =
      process.env.MIRA_EGRESS_PROXY_REQUIRED === '1'
        ? 'echo "[mira] egress proxy bridge required but socat or /run/mira-proxy.sock missing" >&2; exit 125'
        : 'echo "[mira] warning: egress proxy bridge unavailable (socat or socket missing); network remains isolated" >&2'
    const entrypointCmd = this.spec.egressSocketPath
      ? `trap "exit 0" TERM INT; if command -v socat >/dev/null 2>&1 && [ -S /run/mira-proxy.sock ]; then socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/mira-proxy.sock >/dev/null 2>&1 & else ${missingBridgeCmd}; fi; while :; do sleep 3600; done`
      : 'trap "exit 0" TERM INT; while :; do sleep 3600; done'

    const userFlags = resolveContainerUserFlags(
      this.runtime,
      this.spec.profile,
      this.spec.writable,
      this.spec.user,
    )

    const argv = [
      this.runtime,
      'run',
      '-d',
      '--rm',
      '--init',
      '--name',
      this.id,
      '--label',
      'mira.sandbox=1',
      '--label',
      `mira.instance=${this.instanceId}`,
      '--label',
      `mira.pid=${this.ownerPid}`,
      '--label',
      `mira.workspace=${this.spec.workspaceId}`,
      '--label',
      'mira.workspace_status=active',
      '--label',
      `mira.policy=${this.policyFingerprint}`,
      '--label',
      `mira.created_at=${this.startedAt}`,
      '--label',
      `mira.lease_until=${this.startedAt + this.leaseTtlMs}`,
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      '--ipc=none',
      ...userFlags,
      ...netFlags,
      ...mounts.dockerMountFlags,
      ...limitFlags,
      '-w',
      '/workspace',
      ...envFlags,
      this.spec.image,
      'sh',
      '-c',
      entrypointCmd,
    ]

    const res = await spawnProcess(argv, this.spec.workingDirectory, {}, 20_000)
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to start warm ${this.runtime} sandbox container "${this.id}": ${res.stderr || res.stdout || `exit ${res.exitCode}`}`,
      )
    }
  }

  async isAlive(): Promise<boolean> {
    if (this.disposed) return false
    const res = Bun.spawnSync([this.runtime, 'inspect', '-f', '{{.State.Running}}', this.id], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 3000,
    })
    return res.exitCode === 0 && new TextDecoder().decode(res.stdout).trim() === 'true'
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecOutcome> {
    if (this.disposed) {
      throw new Error(`Sandbox session "${this.id}" has been disposed`)
    }
    this.lastUsedAt = Date.now()
    this.execCount += 1

    const envFlags: string[] = ['-e', 'HOME=/home/mira-agent']
    for (const [k, v] of Object.entries(req.env)) {
      if (k === 'HOME' || k === 'TMPDIR') continue
      envFlags.push('-e', `${k}=${v}`)
    }
    const netPolicy = resolveNetworkPolicy({
      mode: this.spec.networkMode,
      allowedHosts: [...this.spec.allowedHosts],
    })
    for (const [k, v] of Object.entries(
      sandboxProxyEnv(netPolicy, Boolean(this.spec.egressSocketPath)),
    )) {
      envFlags.push('-e', `${k}=${v}`)
    }

    const argv = [
      this.runtime,
      'exec',
      '-w',
      req.containerWorkdir ?? '/workspace',
      ...envFlags,
      this.id,
      'sh',
      '-c',
      req.command,
    ]
    const res = await spawnProcess(argv, req.cwd, {}, req.timeoutMs, req.signal)
    this.lastUsedAt = Date.now()
    return {
      ...res,
      provider: 'container',
      isolated: true,
      runtime: this.runtime,
      trustClass: this.spec.trustClass,
      sessionId: this.id,
      reusedSession: this.execCount > 1,
    }
  }

  openRpcStream(opts: {
    command: string[]
    env?: Record<string, string>
    containerWorkdir?: string
  }): SandboxRpcStream {
    if (this.disposed) {
      throw new Error(`Sandbox session "${this.id}" has been disposed`)
    }
    this.lastUsedAt = Date.now()
    const envFlags: string[] = ['-e', 'HOME=/home/mira-agent']
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (k === 'HOME' || k === 'TMPDIR') continue
      envFlags.push('-e', `${k}=${v}`)
    }
    const argv = [
      this.runtime,
      'exec',
      '-i',
      '-w',
      opts.containerWorkdir ?? '/workspace',
      ...envFlags,
      this.id,
      ...opts.command,
    ]
    const proc = Bun.spawn(argv, {
      cwd: this.spec.workingDirectory,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const lineHandlers = new Set<(line: string) => void>()
    const errHandlers = new Set<(line: string) => void>()

    const pumpStream = async (
      stream: ReadableStream<Uint8Array> | null | undefined,
      handlers: Set<(line: string) => void>,
    ) => {
      if (!stream) return
      const reader = stream.getReader()
      const dec = new TextDecoder()
      let buf = ''
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let nl = buf.indexOf('\n')
          while (nl !== -1) {
            const line = buf.slice(0, nl).replace(/\r$/, '')
            buf = buf.slice(nl + 1)
            for (const h of handlers) h(line)
            nl = buf.indexOf('\n')
          }
        }
        if (buf.length > 0) {
          for (const h of handlers) h(buf)
        }
      } catch {}
    }

    void pumpStream(proc.stdout, lineHandlers)
    void pumpStream(proc.stderr, errHandlers)

    return {
      exited: proc.exited,
      writeLine(line: string) {
        const text = line.endsWith('\n') ? line : `${line}\n`
        void proc.stdin?.write(text)
      },
      onLine(handler: (line: string) => void) {
        lineHandlers.add(handler)
        return () => lineHandlers.delete(handler)
      },
      onErrorLine(handler: (line: string) => void) {
        errHandlers.add(handler)
        return () => errHandlers.delete(handler)
      },
      async close() {
        try {
          proc.stdin?.end()
        } catch {}
        try {
          proc.kill(15)
        } catch {}
        return await proc.exited
      },
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    try {
      Bun.spawnSync([this.runtime, 'rm', '-f', this.id], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 5000,
      })
    } catch {}
  }

  info(): SandboxSessionInfo {
    return {
      sessionId: this.id,
      workspaceId: this.workspaceId,
      provider: this.provider,
      runtime: this.runtime,
      image: this.image,
      writable: this.spec.writable,
      networkMode: this.spec.networkMode,
      startedAt: this.startedAt,
      lastUsedAt: this.lastUsedAt,
      execCount: this.execCount,
    }
  }
}

/**
 * Sidecar execution client (`mira-sandbox` companion container via Unix socket or HTTP).
 */
export async function execViaSidecar(
  endpoint: SidecarEndpointConfig,
  req: {
    workspaceId: string
    command: string
    cwd: string
    writable: boolean
    networkMode: string
    allowedHosts: readonly string[]
    timeoutMs: number
    trustClass?: WorkloadTrustClass
    preset?: string
    env: Record<string, string>
  },
): Promise<SandboxExecOutcome | null> {
  const targetBase = endpoint.httpUrl ?? 'http://mira-sandbox.local'
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`

  const res = await fetch(`${targetBase}/v1/exec`, {
    method: 'POST',
    headers,
    body: JSON.stringify(req),
    ...(endpoint.socketPath ? ({ unix: endpoint.socketPath } as Record<string, unknown>) : {}),
    signal: AbortSignal.timeout(Math.min(req.timeoutMs + 5000, 125_000)),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Sidecar exec failed (${res.status}): ${text.slice(0, 300)}`)
  }
  const data = (await res.json()) as {
    stdout: string
    stderr: string
    exitCode: number
    runtime?: string
    sessionId?: string
    reusedSession?: boolean
  }
  return {
    stdout: data.stdout ?? '',
    stderr: data.stderr ?? '',
    exitCode: typeof data.exitCode === 'number' ? data.exitCode : 1,
    provider: 'sidecar',
    isolated: true,
    runtime: data.runtime ?? 'mira-sandbox-sidecar',
    trustClass: req.trustClass ?? 'restricted',
    ...(data.sessionId ? { sessionId: data.sessionId } : {}),
    ...(data.reusedSession !== undefined ? { reusedSession: data.reusedSession } : {}),
  }
}

export async function disposeWorkspaceViaSidecar(
  endpoint: SidecarEndpointConfig | null,
  workspaceId: string,
): Promise<number> {
  if (!endpoint) return 0
  try {
    const targetBase = endpoint.httpUrl ?? 'http://mira-sandbox.local'
    const headers: Record<string, string> = {}
    if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`
    const res = await fetch(
      `${targetBase}/v1/sessions/${encodeURIComponent(workspaceId)}/dispose`,
      {
        method: 'POST',
        headers,
        ...(endpoint.socketPath ? ({ unix: endpoint.socketPath } as Record<string, unknown>) : {}),
        signal: AbortSignal.timeout(5000),
      },
    )
    if (!res.ok) return 0
    const data = (await res.json()) as { disposedSessions?: number }
    return typeof data.disposedSessions === 'number' ? data.disposedSessions : 0
  } catch {
    return 0
  }
}

export function probeSidecarEndpoint(endpoint: SidecarEndpointConfig | null): ProviderProbeResult {
  if (!endpoint) {
    return { kind: 'sidecar', available: false, healthy: false, detail: 'No sidecar configured' }
  }
  if (endpoint.socketPath) {
    const ok = existsSync(endpoint.socketPath)
    return {
      kind: 'sidecar',
      available: ok,
      healthy: ok,
      runtime: 'mira-sandbox-sidecar',
      detail: ok ? endpoint.socketPath : `Sidecar socket missing: ${endpoint.socketPath}`,
    }
  }
  return {
    kind: 'sidecar',
    available: Boolean(endpoint.httpUrl),
    healthy: Boolean(endpoint.httpUrl),
    runtime: 'mira-sandbox-sidecar',
    detail: endpoint.httpUrl,
  }
}

export interface OrphanCandidateLabels {
  containerId: string
  containerName?: string
  labels: Record<string, string>
}

export interface OrphanEvaluationContext {
  instanceId: string
  trackedSessionIds: ReadonlySet<string>
  activeWorkspaceIds?: ReadonlySet<string>
  now?: number
  isPidAlive?: (pid: number) => boolean
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function evaluateOrphanCandidate(
  candidate: OrphanCandidateLabels,
  ctx: OrphanEvaluationContext,
): { orphan: boolean; reason: string } {
  const labels = candidate.labels
  if (labels['mira.sandbox'] !== '1') {
    return { orphan: false, reason: 'not a mira sandbox container' }
  }

  const name = candidate.containerName?.replace(/^\/+/, '')
  if (
    ctx.trackedSessionIds.has(candidate.containerId) ||
    (name ? ctx.trackedSessionIds.has(name) : false)
  ) {
    return { orphan: false, reason: 'actively tracked in current session manager' }
  }

  const ownerInstance = labels['mira.instance']?.trim()
  const ownerPid = Number.parseInt(labels['mira.pid'] ?? '', 10)
  const workspaceId = labels['mira.workspace']?.trim()
  const leaseUntil = Number.parseInt(labels['mira.lease_until'] ?? '', 10)
  const now = ctx.now ?? Date.now()
  const pidAliveFn = ctx.isPidAlive ?? isProcessAlive
  const hasValidPid = Number.isInteger(ownerPid) && ownerPid > 0
  const ownerPidAlive = hasValidPid ? pidAliveFn(ownerPid) : false
  const hasLease = Number.isFinite(leaseUntil)
  const leaseExpired = hasLease && leaseUntil <= now

  if (ownerInstance && ownerInstance === ctx.instanceId) {
    return { orphan: true, reason: 'untracked container owned by current instance' }
  }

  if (ownerInstance && ownerInstance !== ctx.instanceId) {
    if (hasLease && !leaseExpired) {
      return { orphan: false, reason: 'foreign instance lease still valid' }
    }
    if (workspaceId && ctx.activeWorkspaceIds?.has(workspaceId) && ownerPidAlive) {
      return { orphan: false, reason: 'foreign instance PID alive for active workspace' }
    }
    if (
      leaseExpired &&
      (!ownerPidAlive ||
        (workspaceId && ctx.activeWorkspaceIds && !ctx.activeWorkspaceIds.has(workspaceId)))
    ) {
      return { orphan: true, reason: 'foreign instance lease expired and owner/workspace inactive' }
    }
    return { orphan: false, reason: 'foreign instance ownership active or unverified' }
  }

  // Legacy container missing mira.instance/lease metadata: only reap when
  // workspace inactivity is explicitly proven and no live owner PID exists.
  if (
    workspaceId &&
    ctx.activeWorkspaceIds &&
    !ctx.activeWorkspaceIds.has(workspaceId) &&
    !ownerPidAlive
  ) {
    return { orphan: true, reason: 'legacy container for inactive workspace with no live owner' }
  }
  return {
    orphan: false,
    reason: 'missing instance ownership and lease metadata; cannot prove orphan',
  }
}

export class SandboxSessionManager {
  private readonly sessions = new Map<string, SandboxSession>()
  private readonly pendingStarts = new Map<string, Promise<SandboxSession>>()
  private reapTimer: ReturnType<typeof setInterval> | null = null
  private readonly idleTtlMs: number
  public readonly instanceId: string

  /** Test seam: replaces container start so policy tests never need a real runtime. */
  private readonly startSession?: (
    runtime: 'docker' | 'podman',
    spec: SandboxSessionSpec,
    key: string,
  ) => Promise<SandboxSession>

  constructor(opts?: {
    idleTtlMs?: number
    enableReapTimer?: boolean
    instanceId?: string
    startSession?: SandboxSessionManager['startSession']
  }) {
    this.startSession = opts?.startSession
    this.idleTtlMs = opts?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
    this.instanceId =
      opts?.instanceId?.trim() ||
      process.env.MIRA_INSTANCE_ID?.trim() ||
      `mira-${process.pid}-${randomUUID().slice(0, 8)}`
    if (opts?.enableReapTimer !== false) {
      this.reapTimer = setInterval(() => {
        void this.disposeIdle()
      }, REAP_INTERVAL_MS)
      if (typeof this.reapTimer.unref === 'function') this.reapTimer.unref()
    }
  }

  async acquireOciSession(
    runtime: 'docker' | 'podman',
    spec: SandboxSessionSpec,
  ): Promise<SandboxSession> {
    const key = makeSessionKey(spec)
    const existing = this.sessions.get(key)
    if (existing) {
      if (await existing.isAlive()) {
        return existing
      }
      this.sessions.delete(key)
      await existing.dispose()
    }

    const inflight = this.pendingStarts.get(key)
    if (inflight) return inflight

    const starter = (async () => {
      if (this.startSession) {
        const injected = await this.startSession(runtime, spec, key)
        this.sessions.set(key, injected)
        return injected
      }
      const session = new OciWarmSandboxSession(spec, runtime, key, {
        instanceId: this.instanceId,
        leaseTtlMs: spec.idleTtlMs ?? this.idleTtlMs,
      })
      await session.start()
      this.sessions.set(key, session)
      recordIsolationAudit({
        category: 'execution-boundary',
        action: 'sandbox_session_started',
        allowed: true,
        workspaceId: spec.workspaceId,
        metadata: {
          sessionId: key,
          instanceId: this.instanceId,
          policyFingerprint: computePolicyFingerprint(spec),
          runtime,
          image: spec.image,
          writable: spec.writable,
          trustClass: spec.trustClass,
          profile: spec.profile,
          networkMode: spec.networkMode,
        },
      })
      return session
    })()

    this.pendingStarts.set(key, starter)
    try {
      return await starter
    } finally {
      this.pendingStarts.delete(key)
    }
  }

  async disposeSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    this.sessions.delete(sessionId)
    await session.dispose()
    return true
  }

  async disposeWorkspace(workspaceId: string): Promise<number> {
    let removed = 0
    const targets: SandboxSession[] = []
    for (const [id, session] of this.sessions.entries()) {
      if (session.workspaceId === workspaceId) {
        this.sessions.delete(id)
        targets.push(session)
      }
    }
    for (const session of targets) {
      await session.dispose()
      removed += 1
    }
    if (removed > 0) {
      recordIsolationAudit({
        category: 'execution-boundary',
        action: 'sandbox_workspace_disposed',
        allowed: true,
        workspaceId,
        metadata: { disposedSessions: removed },
      })
    }
    return removed
  }

  async disposeIdle(now = Date.now()): Promise<number> {
    const expired: SandboxSession[] = []
    for (const [id, session] of this.sessions.entries()) {
      if (now - session.lastUsedAt >= this.idleTtlMs) {
        this.sessions.delete(id)
        expired.push(session)
      }
    }
    for (const s of expired) {
      await s.dispose()
    }
    return expired.length
  }

  async disposeAll(): Promise<void> {
    if (this.reapTimer) {
      clearInterval(this.reapTimer)
      this.reapTimer = null
    }
    const all = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.all(all.map((s) => s.dispose().catch(() => {})))
  }

  /**
   * Prune orphaned `mira-ws-*` containers proven via instance ownership,
   * PID liveness, lease expiry, and workspace lifecycle state so restarting one
   * Mira instance never terminates another instance's active warm containers.
   */
  reapOrphans(
    runtime: 'docker' | 'podman',
    opts?: {
      activeWorkspaceIds?: ReadonlySet<string>
      now?: number
      spawnSyncFn?: typeof Bun.spawnSync
      isPidAlive?: (pid: number) => boolean
    },
  ): number {
    const runSync = opts?.spawnSyncFn ?? Bun.spawnSync
    try {
      const list = runSync([runtime, 'ps', '-aq', '--filter', 'label=mira.sandbox=1'], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 5000,
      })
      if (list.exitCode !== 0) return 0
      const ids = new TextDecoder()
        .decode(list.stdout)
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
      if (ids.length === 0) return 0

      const inspect = runSync(
        [runtime, 'inspect', '--format', '{{.Id}}\t{{.Name}}\t{{json .Config.Labels}}', ...ids],
        { stdout: 'pipe', stderr: 'pipe', timeout: 5000 },
      )
      if (inspect.exitCode !== 0) return 0

      const tracked = new Set(this.sessions.keys())
      const lines = new TextDecoder()
        .decode(inspect.stdout)
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)

      const toRemove: string[] = []
      for (const line of lines) {
        const parts = line.split('\t')
        if (parts.length < 3) continue
        const [containerId, containerName, labelsJson] = parts
        let labels: Record<string, string> = {}
        try {
          const parsed = JSON.parse(labelsJson) as Record<string, string> | null
          if (parsed && typeof parsed === 'object') labels = parsed
        } catch {
          continue
        }
        const verdict = evaluateOrphanCandidate(
          { containerId, containerName, labels },
          {
            instanceId: this.instanceId,
            trackedSessionIds: tracked,
            activeWorkspaceIds: opts?.activeWorkspaceIds,
            now: opts?.now,
            isPidAlive: opts?.isPidAlive,
          },
        )
        if (verdict.orphan) {
          toRemove.push(containerId)
        }
      }

      if (toRemove.length === 0) return 0
      runSync([runtime, 'rm', '-f', ...toRemove], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10_000,
      })
      recordIsolationAudit({
        category: 'execution-boundary',
        action: 'sandbox_orphans_reaped',
        allowed: true,
        metadata: {
          instanceId: this.instanceId,
          reapedCount: toRemove.length,
        },
      })
      return toRemove.length
    } catch {
      return 0
    }
  }

  listSessions(): SandboxSessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info())
  }
}

export const defaultSandboxSessionManager = new SandboxSessionManager()
