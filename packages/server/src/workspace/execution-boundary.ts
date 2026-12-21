/**
 * PITBE — Execution Boundary Dispatcher
 *
 * Routes shell commands across ordered isolation providers:
 *   Sidecar (`mira-sandbox`) -> Warm/Ephemeral Docker/Podman container ->
 *   Embedded immutable OCI rootfs (`bwrap`) -> Host-bound Bubblewrap ->
 *   Scoped Host (trusted-local non-prod fallback only).
 * Fails closed whenever a required OS boundary is unavailable.
 */

import { whichLive } from '../util/which.js'
import { existsSync } from 'node:fs'
import {
  defaultRuntimeProbe,
  EXECUTION_PROFILES,
  type ExecutionProfile,
} from '../sandbox/isolation.js'
import {
  listSandboxPresets,
  resolveSandboxPreset,
  type SandboxPresetSpec,
} from '../sandbox/presets.js'
import type { SandboxSessionInfo } from '../sandbox/provider.js'
import {
  inspectEmbeddedRootfs,
  probeBwrapRuntime,
  resolveBwrapBinary,
  type EmbeddedRootfsStatus,
} from '../sandbox/rootfs-manager.js'
import {
  defaultSandboxSessionManager,
  execViaSidecar,
  isWarmSessionsEnabled,
  probeSidecarEndpoint,
  resolveContainerUserFlags,
  resolveSidecarEndpoint,
} from '../sandbox/session-manager.js'
import { buildAgentExecutionEnv } from './credential-broker.js'
import { defaultEgressProxyRegistry } from './egress-proxy.js'
import { assertShellCommandSafeForCore } from './integrity-monitor.js'
import { SandboxIsolationError } from './isolation.js'
import { recordIsolationAudit } from './isolation-audit.js'
import {
  evaluateIsolationPolicy,
  type IsolationProviderKind,
  type WorkloadTrustClass,
} from './isolation-policy.js'
import { buildIsolatedMounts } from './mount-manager.js'
import {
  dockerNetworkFlags,
  resolveNetworkPolicy,
  sandboxProxyEnv,
  wrapCommandWithProxyBridge,
} from './network-policy.js'
import type { WorkspaceContext } from './context.js'
import { containerInstallHint } from '../workflow/container.js'

export interface ExecutionRequest {
  command: string
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
  workspaceContext?: WorkspaceContext
  trustClass?: WorkloadTrustClass
  isExternalRepo?: boolean
  writable?: boolean
  preset?: string
  skipSidecar?: boolean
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
  sessionId?: string
  reusedSession?: boolean
  preset?: string
}

export interface ProviderAvailability {
  containerRuntime: 'docker' | 'podman' | null
  bwrapAvailable: boolean
  sidecarAvailable?: boolean
  embeddedRootfsAvailable?: boolean
}

export function probeBwrapIsolation(opts?: { resetCache?: boolean }): boolean {
  return probeBwrapRuntime({ resetCache: opts?.resetCache }).ok
}

export function detectIsolationProviders(): ProviderAvailability {
  let containerRuntime: 'docker' | 'podman' | null = null
  if (whichLive('docker')) containerRuntime = 'docker'
  else if (whichLive('podman')) containerRuntime = 'podman'
  const bwrapAvailable = probeBwrapIsolation()
  const sidecarProbe = probeSidecarEndpoint(resolveSidecarEndpoint())
  const rootfsStatus = inspectEmbeddedRootfs()
  return {
    containerRuntime,
    bwrapAvailable,
    sidecarAvailable: sidecarProbe.healthy,
    embeddedRootfsAvailable: rootfsStatus.available,
  }
}

export interface IsolationCapabilityReport {
  containerRuntime: 'docker' | 'podman' | null
  containerHealthy: boolean
  containerDetail?: string
  bwrapAvailable: boolean
  sidecarAvailable: boolean
  embeddedRootfsAvailable: boolean
  embeddedRootfs?: EmbeddedRootfsStatus
  warmSessionsEnabled: boolean
  activeSessions: SandboxSessionInfo[]
  presets: SandboxPresetSpec[]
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

    const sidecarProbe = probeOverride
      ? { healthy: Boolean(availability.sidecarAvailable) }
      : probeSidecarEndpoint(resolveSidecarEndpoint())
    const sidecarAvailable = Boolean(sidecarProbe.healthy)

    const rootfsStatus: EmbeddedRootfsStatus = probeOverride
      ? {
          available: Boolean(availability.embeddedRootfsAvailable),
          bwrapBinary: availability.bwrapAvailable ? 'bwrap' : null,
          rootfsDir: null,
          preset: null,
          sha256: null,
        }
      : inspectEmbeddedRootfs()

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
      remediation.push(
        `Install Docker or Podman for rootless read-only container isolation. ${containerInstallHint()}`,
      )
    }

    if (!availability.bwrapAvailable) {
      const bwrapProbe = probeOverride ? null : probeBwrapRuntime()
      diagnostics.push(
        bwrapProbe?.reason ??
          (procMounted
            ? 'Bubblewrap (bwrap) binary not found or failed namespace isolation probe.'
            : 'Bubblewrap unavailable (/proc missing or bwrap not installed).'),
      )
      remediation.push(
        'Install bubblewrap (`bwrap`) with user-namespace permissions and /proc mounted for OS namespace fallback isolation.',
      )
    }

    if (!rootfsStatus.available) {
      diagnostics.push(
        `Embedded OCI rootfs not initialized (${rootfsStatus.reason ?? 'no rootfs installed'}).`,
      )
      remediation.push(
        'Configure an embedded OCI rootfs under ~/.mira/sandbox/rootfs or connect the mira-sandbox sidecar.',
      )
    }

    const preferredProvider: IsolationProviderKind = sidecarAvailable
      ? 'sidecar'
      : containerHealthy
        ? 'container'
        : rootfsStatus.available
          ? 'embedded-rootfs'
          : availability.bwrapAvailable
            ? 'bwrap'
            : 'scoped-host'

    return {
      containerRuntime: availability.containerRuntime,
      containerHealthy,
      ...(containerDetail ? { containerDetail } : {}),
      bwrapAvailable: availability.bwrapAvailable,
      sidecarAvailable,
      embeddedRootfsAvailable: rootfsStatus.available,
      embeddedRootfs: rootfsStatus,
      warmSessionsEnabled: isWarmSessionsEnabled(),
      activeSessions: defaultSandboxSessionManager.listSessions(),
      presets: listSandboxPresets(),
      procMounted,
      compliantForUntrusted:
        sidecarAvailable ||
        containerHealthy ||
        rootfsStatus.available ||
        availability.bwrapAvailable,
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
    const writable =
      req.writable ??
      (ws ? ws.rolePolicy !== 'readonly' && ws.rolePolicy !== 'review-snapshot' : true)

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
    const workspaceId = ws?.workspaceId ?? 'ephemeral'
    const { env, agentHome } = buildAgentExecutionEnv({ workspaceId })
    const timeoutMs = Math.min(req.timeoutMs ?? 30_000, 120_000)

    const profile: ExecutionProfile =
      ws?.executionProfile ??
      (policy.trustClass === 'production' ? 'production' : 'isolated-experiment')
    const profilePolicy = EXECUTION_PROFILES[profile]
    const resolvedPreset = resolveSandboxPreset({
      preset: req.preset,
      profile,
    })

    const wsAllowedHosts = Array.isArray(ws?.metadata?.allowedHosts)
      ? (ws.metadata.allowedHosts as unknown[]).filter((h): h is string => typeof h === 'string')
      : undefined
    const netPolicy = resolveNetworkPolicy({
      mode: policy.networkMode,
      allowedHosts: wsAllowedHosts,
    })
    let egressSocketPath: string | undefined
    if (policy.networkMode !== 'none' && !probeOverride) {
      try {
        egressSocketPath = await defaultEgressProxyRegistry.acquire({
          workspaceId,
          sessionId: ws?.sessionId ?? null,
          policy: netPolicy,
        })
      } catch (err) {
        if (process.env.MIRA_EGRESS_PROXY_REQUIRED === '1') {
          throw new SandboxIsolationError(
            `Required egress proxy failed to start (fail closed): ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        // If proxy socket bind fails, stay strictly network-isolated (never direct network)
        egressSocketPath = undefined
      }
    }

    // 1. Try Sidecar provider first when configured & healthy (Dockerized Mira deployments)
    const sidecarEndpoint = probeOverride || req.skipSidecar ? null : resolveSidecarEndpoint()
    if (
      sidecarEndpoint &&
      (availability.sidecarAvailable || probeSidecarEndpoint(sidecarEndpoint).healthy) &&
      policy.preferredProviders.includes('container')
    ) {
      const outcome = await execViaSidecar(sidecarEndpoint, {
        workspaceId,
        command: req.command,
        cwd: req.cwd,
        writable,
        networkMode: policy.networkMode,
        allowedHosts: netPolicy.allowedHosts,
        timeoutMs,
        trustClass: policy.trustClass,
        preset: resolvedPreset.presetId,
        env,
      })
      if (outcome) {
        recordIsolationAudit({
          category: 'execution-boundary',
          action: 'exec_sidecar',
          allowed: true,
          workspaceId: ws?.workspaceId ?? null,
          sessionId: ws?.sessionId ?? null,
          autonomyLevel: ws?.autonomyLevel ?? null,
          metadata: { runtime: outcome.runtime, trustClass: policy.trustClass },
        })
        return {
          ...outcome,
          trustClass: policy.trustClass,
          preset: resolvedPreset.presetId,
        }
      }
    }

    // 2. Try OCI container provider (warm session reuse unless ephemeral)
    if (policy.preferredProviders.includes('container') && availability.containerRuntime) {
      const runtime = availability.containerRuntime
      const runtimeHealth = defaultRuntimeProbe(runtime)
      if (runtimeHealth.ok) {
        if (isWarmSessionsEnabled() && !probeOverride) {
          const session = await defaultSandboxSessionManager.acquireOciSession(runtime, {
            workspaceId,
            workingDirectory: req.cwd,
            writable,
            isMiraCoreDev: ws?.isMiraCoreDev,
            profile,
            trustClass: policy.trustClass,
            networkMode: policy.networkMode,
            allowedHosts: netPolicy.allowedHosts,
            image: resolvedPreset.image,
            preset: resolvedPreset.presetId,
            memory: profilePolicy.limits.memory,
            cpus: profilePolicy.limits.cpus,
            pids: profilePolicy.limits.pids,
            egressSocketPath,
          })
          const outcome = await session.exec({
            command: req.command,
            cwd: req.cwd,
            env,
            timeoutMs,
            signal: req.signal,
          })
          recordIsolationAudit({
            category: 'execution-boundary',
            action: outcome.reusedSession ? 'exec_container_warm' : 'exec_container',
            allowed: true,
            workspaceId: ws?.workspaceId ?? null,
            sessionId: ws?.sessionId ?? null,
            autonomyLevel: ws?.autonomyLevel ?? null,
            metadata: {
              runtime,
              trustClass: policy.trustClass,
              sandboxSessionId: outcome.sessionId,
              reused: outcome.reusedSession,
              preset: resolvedPreset.presetId,
            },
          })
          return {
            ...outcome,
            preset: resolvedPreset.presetId,
          }
        }

        // Ephemeral fallback (`MIRA_SANDBOX_EPHEMERAL=1` or mocked test runs)
        const mounts = buildIsolatedMounts({
          workspaceId,
          workingDirectory: req.cwd,
          writable,
          isMiraCoreDev: ws?.isMiraCoreDev,
          egressProxySocketPath: egressSocketPath,
        })
        const netFlags = dockerNetworkFlags(netPolicy)
        const proxyEnv = sandboxProxyEnv(netPolicy, Boolean(egressSocketPath))
        const extraEnvFlags: string[] = []
        for (const [k, v] of Object.entries(proxyEnv)) {
          extraEnvFlags.push('-e', `${k}=${v}`)
        }
        const userFlags = resolveContainerUserFlags(runtime, profile, writable)
        const argv = [
          runtime,
          'run',
          '--rm',
          '--read-only',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges:true',
          '--ipc=none',
          ...userFlags,
          ...netFlags,
          ...mounts.dockerMountFlags,
          '-w',
          '/workspace',
          '-e',
          'HOME=/home/mira-agent',
          ...extraEnvFlags,
          resolvedPreset.image,
          'sh',
          '-c',
          wrapCommandWithProxyBridge(req.command, Boolean(egressSocketPath)),
        ]
        const res = await spawnAndCollect(argv, req.cwd, env, timeoutMs, req.signal)
        recordIsolationAudit({
          category: 'execution-boundary',
          action: 'exec_container',
          allowed: true,
          workspaceId: ws?.workspaceId ?? null,
          sessionId: ws?.sessionId ?? null,
          autonomyLevel: ws?.autonomyLevel ?? null,
          metadata: { runtime, trustClass: policy.trustClass, preset: resolvedPreset.presetId },
        })
        return {
          ...res,
          provider: 'container',
          isolated: true,
          runtime,
          trustClass: policy.trustClass,
          preset: resolvedPreset.presetId,
        }
      }
    }

    // 3. Try Embedded Rootfs (bwrap + Mira immutable rootfs) or host-bound bwrap fallback
    const rootfsStatus = !probeOverride ? inspectEmbeddedRootfs(req.preset ?? 'base-js') : null
    if (
      policy.preferredProviders.includes('bwrap') &&
      (availability.bwrapAvailable || rootfsStatus?.available)
    ) {
      const useEmbeddedRootfs = Boolean(rootfsStatus?.available && rootfsStatus.rootfsDir)
      const mounts = buildIsolatedMounts({
        workspaceId,
        workingDirectory: req.cwd,
        writable,
        isMiraCoreDev: ws?.isMiraCoreDev,
        embeddedRootfsDir: useEmbeddedRootfs ? rootfsStatus!.rootfsDir! : undefined,
        egressProxySocketPath: egressSocketPath,
      })
      const bwrapBin =
        useEmbeddedRootfs && rootfsStatus?.bwrapBinary
          ? rootfsStatus.bwrapBinary
          : (resolveBwrapBinary() ?? 'bwrap')
      const proxyEnv = sandboxProxyEnv(netPolicy, Boolean(egressSocketPath))
      const proxyEnvFlags: string[] = []
      for (const [k, v] of Object.entries(proxyEnv)) {
        proxyEnvFlags.push('--setenv', k, v)
      }
      const shellBin =
        useEmbeddedRootfs && !existsSync(`${rootfsStatus!.rootfsDir}/bin/bash`) ? 'sh' : 'bash'
      const argv = [
        bwrapBin,
        // Always unshare the network namespace for isolated modes (never fall back to host network).
        '--unshare-net',
        ...mounts.bwrapMountFlags,
        '--setenv',
        'HOME',
        '/home/mira-agent',
        ...proxyEnvFlags,
        shellBin,
        '-c',
        wrapCommandWithProxyBridge(req.command, Boolean(egressSocketPath)),
      ]
      const res = await spawnAndCollect(argv, req.cwd, env, timeoutMs, req.signal)
      const providerKind: IsolationProviderKind = useEmbeddedRootfs ? 'embedded-rootfs' : 'bwrap'
      recordIsolationAudit({
        category: 'execution-boundary',
        action: useEmbeddedRootfs ? 'exec_embedded_rootfs' : 'exec_bwrap',
        allowed: true,
        workspaceId: ws?.workspaceId ?? null,
        sessionId: ws?.sessionId ?? null,
        autonomyLevel: ws?.autonomyLevel ?? null,
        metadata: {
          runtime: bwrapBin,
          trustClass: policy.trustClass,
          preset: useEmbeddedRootfs ? rootfsStatus!.preset : undefined,
        },
      })
      return {
        ...res,
        provider: providerKind,
        isolated: true,
        runtime: useEmbeddedRootfs ? `bwrap:${rootfsStatus!.preset ?? 'rootfs'}` : 'bwrap',
        trustClass: policy.trustClass,
        preset: useEmbeddedRootfs ? (rootfsStatus!.preset ?? undefined) : undefined,
      }
    }

    // 4. Fail closed whenever an OS/container boundary is required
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

    // 5. Scoped host fallback permitted ONLY for explicit trusted-local non-prod workloads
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
