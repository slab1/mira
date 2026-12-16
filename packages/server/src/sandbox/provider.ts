/**
 * Unified Sandbox Provider & Warm Session Contracts
 *
 * Consolidates ContainerSandbox and PITBE ExecutionBoundary behind a common
 * provider/session abstraction supporting warm per-workspace containers,
 * embedded immutable OCI rootfs (`bwrap`), and remote sidecar runners.
 */

import type { WorkloadTrustClass } from '../workspace/isolation-policy.js'
import type { NetworkMode } from '../workspace/network-policy.js'
import type { ExecutionProfile } from './isolation.js'

export type SandboxProviderKind =
  'sidecar' | 'container' | 'embedded-rootfs' | 'bwrap' | 'scoped-host'

export interface SandboxExecRequest {
  command: string
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  signal?: AbortSignal
  containerWorkdir?: string
}

export interface SandboxExecOutcome {
  stdout: string
  stderr: string
  exitCode: number
  provider: SandboxProviderKind
  isolated: boolean
  runtime?: string
  trustClass: WorkloadTrustClass
  sessionId?: string
  reusedSession?: boolean
}

export interface SandboxSessionSpec {
  workspaceId: string
  workingDirectory: string
  writable: boolean
  isMiraCoreDev?: boolean
  profile: ExecutionProfile
  trustClass: WorkloadTrustClass
  networkMode: NetworkMode
  allowedHosts: readonly string[]
  image: string
  preset?: string
  memory?: string
  cpus?: string
  pids?: number
  user?: string
  egressSocketPath?: string
  embeddedRootfsDir?: string
  idleTtlMs?: number
}

export interface SandboxSessionInfo {
  sessionId: string
  workspaceId: string
  provider: SandboxProviderKind
  runtime: string
  image: string
  writable: boolean
  networkMode: NetworkMode
  startedAt: number
  lastUsedAt: number
  execCount: number
}

export interface SandboxRpcStream {
  writeLine(line: string): void
  onLine(handler: (line: string) => void): () => void
  onErrorLine(handler: (line: string) => void): () => void
  close(): Promise<number>
  /** Resolves with the exit code when the underlying process ends (any cause). Lets callers fail fast instead of waiting on a dead stream. */
  readonly exited?: Promise<number>
}

export interface SandboxSession {
  readonly id: string
  readonly workspaceId: string
  readonly provider: SandboxProviderKind
  readonly runtime: string
  readonly image: string
  readonly startedAt: number
  lastUsedAt: number
  execCount: number
  isAlive(): Promise<boolean>
  exec(req: SandboxExecRequest): Promise<SandboxExecOutcome>
  openRpcStream?(opts: {
    command: string[]
    env?: Record<string, string>
    containerWorkdir?: string
  }): SandboxRpcStream
  dispose(): Promise<void>
  info(): SandboxSessionInfo
}

export interface ProviderProbeResult {
  kind: SandboxProviderKind
  available: boolean
  healthy: boolean
  runtime?: string
  detail?: string
}

export interface SandboxProvider {
  readonly kind: SandboxProviderKind
  probe(): ProviderProbeResult
  acquireSession(spec: SandboxSessionSpec): Promise<SandboxSession>
}
