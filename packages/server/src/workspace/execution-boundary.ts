/**
 * PITBE — Execution Boundary Dispatcher
 *
 * Routes shell commands across ordered isolation providers (Docker/Podman
 * container -> Bubblewrap OS namespace -> Scoped Host for trusted-local only)
 * with fail-closed refusal whenever a required OS boundary is unavailable.
 */

import { existsSync } from 'node:fs'
import { defaultRuntimeProbe } from '../sandbox/isolation.js'
import { buildAgentExecutionEnv } from './credential-broker.js'
import {
  assertShellCommandSafeForCore,
} from './integrity-monitor.js'
import { SandboxIsolationError } from './isolation.js'
import { recordIsolationAudit } from './isolation-audit.js'
import {
  evaluateIsolationPolicy,
  type IsolationProviderKind,
  type WorkloadTrustClass,
} from './isolation-policy.js'
import { buildIsolatedMounts } from './mount-manager.js'
import { dockerNetworkFlags, resolveNetworkPolicy } from './network-policy.js'
import type { WorkspaceContext } from './context.js'

export interface ExecutionRequest {
  command: string
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
  workspaceContext?: WorkspaceContext
  trustClass?: WorkloadTrustClass
  isExternalRepo?: boolean
  writable?: boolean
  allowHostBypassForMockSandboxTest?: boolean
}

export interface ExecutionOutcome {
  stdout: string
  stderr: string
  exitCode: number
  provider: IsolationProviderKind
  isolated: boolean
  runtime?: string
  trustClass: WorkloadTrustClass
}

export interface ProviderAvailability {
  containerRuntime: 'docker' | 'podman' | null
  bwrapAvailable: boolean
}

export function detectIsolationProviders(): ProviderAvailability {
  let containerRuntime: 'docker' | 'podman' | null = null
  if (Bun.which('docker')) containerRuntime = 'docker'
  else if (Bun.which('podman')) containerRuntime = 'podman'
  const bwrapAvailable = Boolean(Bun.which('bwrap')) && existsSync('/proc')
  return { containerRuntime, bwrapAvailable }
}

export interface IsolationCapabilityReport {
  containerRuntime: 'docker' | 'podman' | null
  containerHealthy: boolean
  containerDetail?: string
  bwrapAvailable: boolean
  procMounted: boolean
  compliantForUntrusted: boolean
  preferredProvider: IsolationProviderKind
  diagnostics: string[]
  remediation: string[]
}

export class ExecutionBoundary {
  static getCapabilityReport(
    probeOverride?: () => ProviderAvailability,
    runtimeHealthOverride?: (runtime: string) => { ok: boolean; reason?: string },
  ): IsolationCapabilityReport {
    const availability = probeOverride ? probeOverride() : detectIsolationProviders()
    const procMounted = existsSync('/proc')
    const diagnostics: string[] = []
    const remediation: string[] = []

    let containerHealthy = false
    let containerDetail: string | undefined
    if (availability.containerRuntime) {
      const probe = runtimeHealthOverride ?? defaultRuntimeProbe
      const health = probe(availability.containerRuntime)
      containerHealthy = health.ok
      containerDetail = health.reason
      if (!health.ok) {
        diagnostics.push(
          `${availability.containerRuntime} binary found, but daemon/health check failed: ${health.reason ?? 'unreachable'}`,
        )
        remediation.push(
          `Start or fix the ${availability.containerRuntime} daemon before running isolated/untrusted workloads.`,
        )
      }
    } else {
      diagnostics.push('No container runtime (docker or podman) found on PATH.')
      remediation.push('Install Docker or Podman for rootless read-only container isolation.')
    }

    if (!availability.bwrapAvailable) {
      diagnostics.push(
        procMounted
          ? 'Bubblewrap (bwrap) binary not found on PATH.'
          : 'Bubblewrap unavailable (/proc missing or bwrap not installed).',
      )
      remediation.push('Install bubblewrap (`bwrap`) with /proc mounted for OS namespace fallback isolation.')
    }

    const preferredProvider: IsolationProviderKind = containerHealthy
      ? 'container'
      : availability.bwrapAvailable
        ? 'bwrap'
        : 'scoped-host'

    return {
      containerRuntime: availability.containerRuntime,
      containerHealthy,
      ...(containerDetail ? { containerDetail } : {}),
      bwrapAvailable: availability.bwrapAvailable,
      procMounted,
      compliantForUntrusted: containerHealthy || availability.bwrapAvailable,
      preferredProvider,
      diagnostics,
      remediation,
    }
  }

  static async runShell(
    req: ExecutionRequest,
    probeOverride?: () => ProviderAvailability,
  ): Promise<ExecutionOutcome> {
    const ws = req.workspaceContext
    const writable = req.writable ?? (ws ? ws.rolePolicy !== 'readonly' && ws.rolePolicy !== 'review-snapshot' : true)

    // Pre-execution Mira Core & path-escape check
    assertShellCommandSafeForCore(req.command, ws)

    const policy = evaluateIsolationPolicy({
      executionProfile: ws?.executionProfile,
      repositoryPath: ws?.repositoryPath ?? req.cwd,
      trustClass: req.trustClass ?? ws?.trustClass,
      provenance: ws?.provenance,
      isExternalRepo: req.isExternalRepo,
      isMiraCoreDev: ws?.isMiraCoreDev,
      operation: 'shell',
      allowScopedHostForTestHook: req.allowHostBypassForMockSandboxTest && !ws,
    })

    const availability = probeOverride ? probeOverride() : detectIsolationProviders()
    const { env, agentHome } = buildAgentExecutionEnv({ workspaceId: ws?.workspaceId })
    const timeoutMs = Math.min(req.timeoutMs ?? 30_000, 120_000)

    // Try container provider first if preferred
    if (policy.preferredProviders.includes('container') && availability.containerRuntime) {
      const runtime = availability.containerRuntime
      const runtimeHealth = defaultRuntimeProbe(runtime)
      if (runtimeHealth.ok) {
        const mounts = buildIsolatedMounts({
          workspaceId: ws?.workspaceId ?? 'ephemeral',
          workingDirectory: req.cwd,
          writable,
          isMiraCoreDev: ws?.isMiraCoreDev,
        })
        const netFlags = dockerNetworkFlags(resolveNetworkPolicy({ mode: policy.networkMode }))
        const image = process.env.MIRA_SANDBOX_IMAGE?.trim() || 'node:22-alpine'
        const argv = [
          runtime,
          'run',
          '--rm',
          '--read-only',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges:true',
          '--ipc=none',
          '--user',
          '65534:65534',
          ...netFlags,
          ...mounts.dockerMountFlags,
          '-w',
          '/workspace',
          '-e',
          'HOME=/home/mira-agent',
          image,
          'sh',
          '-c',
          req.command,
        ]
        const res = await spawnAndCollect(argv, req.cwd, env, timeoutMs, req.signal)
        recordIsolationAudit({
          category: 'execution-boundary',
          action: 'exec_container',
          allowed: true,
          workspaceId: ws?.workspaceId ?? null,
          sessionId: ws?.sessionId ?? null,
          autonomyLevel: ws?.autonomyLevel ?? null,
          metadata: { runtime, trustClass: policy.trustClass },
        })
        return {
          ...res,
          provider: 'container',
          isolated: true,
          runtime,
          trustClass: policy.trustClass,
        }
      }
    }

    // Try Bubblewrap OS namespace provider next if available
    if (policy.preferredProviders.includes('bwrap') && availability.bwrapAvailable) {
      const mounts = buildIsolatedMounts({
        workspaceId: ws?.workspaceId ?? 'ephemeral',
        workingDirectory: req.cwd,
        writable,
        isMiraCoreDev: ws?.isMiraCoreDev,
      })
      const argv = [
        'bwrap',
        ...(policy.networkMode === 'none' ? ['--unshare-net'] : []),
        ...mounts.bwrapMountFlags,
        '--setenv',
        'HOME',
        '/home/mira-agent',
        'bash',
        '-c',
        req.command,
      ]
      const res = await spawnAndCollect(argv, req.cwd, env, timeoutMs, req.signal)
      recordIsolationAudit({
        category: 'execution-boundary',
        action: 'exec_bwrap',
        allowed: true,
        workspaceId: ws?.workspaceId ?? null,
        sessionId: ws?.sessionId ?? null,
        autonomyLevel: ws?.autonomyLevel ?? null,
        metadata: { runtime: 'bwrap', trustClass: policy.trustClass },
      })
      return {
        ...res,
        provider: 'bwrap',
        isolated: true,
        runtime: 'bwrap',
        trustClass: policy.trustClass,
      }
    }

    // Fail closed whenever an OS/container boundary is required
    if (policy.requiresOsBoundary || !policy.allowHostFallback) {
      recordIsolationAudit({
        category: 'execution-boundary',
        action: 'exec_denied_missing_isolation',
        allowed: false,
        workspaceId: ws?.workspaceId ?? null,
        sessionId: ws?.sessionId ?? null,
        autonomyLevel: ws?.autonomyLevel ?? null,
        reason: policy.reason,
        metadata: { trustClass: policy.trustClass },
      })
      throw new SandboxIsolationError(
        `Execution blocked (fail-closed): ${policy.reason}. No compliant container or OS namespace runtime is available.`,
      )
    }

    // Scoped host fallback permitted ONLY for explicit trusted-local non-prod workloads
    const res = await spawnAndCollect(
      ['bash', '-c', req.command],
      req.cwd,
      { ...env, HOME: agentHome },
      timeoutMs,
      req.signal,
    )
    recordIsolationAudit({
      category: 'execution-boundary',
      action: 'exec_scoped_host',
      allowed: true,
      workspaceId: ws?.workspaceId ?? null,
      sessionId: ws?.sessionId ?? null,
      autonomyLevel: ws?.autonomyLevel ?? null,
      metadata: { trustClass: policy.trustClass },
    })
    return {
      ...res,
      provider: 'scoped-host',
      isolated: false,
      trustClass: policy.trustClass,
    }
  }
}

async function spawnAndCollect(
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
  let timeoutHandle: any = undefined

  const onAbort = () => {
    try {
      proc.kill(9)
    } catch {}
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  const timeoutPromise = new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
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
  })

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
