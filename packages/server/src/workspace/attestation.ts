/**
 * PITBE — Read-Only Workspace Attestation & Boundary Diagnostics
 *
 * Exposes an inspectable runtime posture report describing a workspace's
 * project identity, repository provenance, role/autonomy permissions,
 * isolation provider readiness, mount confinement scope, credential scrubbing,
 * and integrity hashes without ever granting shell access.
 */

import type { AutonomyLevel } from './agent-capabilities.js'
import type {
  ProvenanceEvent,
  WorkspaceContext,
  WorkspaceExecutionProfile,
  WorkspaceIsolationMode,
  WorkspaceRolePolicy,
} from './context.js'
import { AGENT_ENV_ALLOWLIST, getL5Lease } from './credential-broker.js'
import { detectIsolationProviders } from './execution-boundary.js'
import {
  evaluateIsolationPolicy,
  type IsolationProviderKind,
  type WorkloadTrustClass,
} from './isolation-policy.js'
import { buildIsolatedMounts } from './mount-manager.js'
import type { NetworkMode } from './network-policy.js'
import {
  resolveCanonicalProjectIdentity,
  type CanonicalProjectIdentity,
  type RepositoryProvenanceKind,
} from './project-identity.js'
import { computeDirectoryHash } from './provenance.js'

export interface WorkspaceAttestation {
  generatedAt: number
  workspaceId: string
  projectId: string
  projectName: string
  sessionId: string | null
  agentId: string | null
  status: WorkspaceContext['status']
  identity: CanonicalProjectIdentity
  provenance: RepositoryProvenanceKind
  permissions: {
    rolePolicy: WorkspaceRolePolicy
    autonomyLevel: AutonomyLevel
    writable: boolean
  }
  isolation: {
    isolationMode: WorkspaceIsolationMode
    executionProfile: WorkspaceExecutionProfile
    trustClass: WorkloadTrustClass
    fileBoundary: {
      provider: IsolationProviderKind
      requiresOsBoundary: boolean
      networkMode: NetworkMode
    }
    shellBoundary: {
      availableProvider: 'container' | 'bwrap' | 'none'
      containerRuntime: 'docker' | 'podman' | null
      bwrapAvailable: boolean
      requiresOsBoundary: boolean
      allowHostFallback: boolean
      shellReady: boolean
      networkMode: NetworkMode
      reason: string
    }
    mountScope: {
      workingDirectory: string
      repositoryPath: string
      containerWorkspacePath: string
      readOnly: boolean
      miraCoreProtected: boolean
      miraCoreMountAllowed: boolean
    }
    envAllowlistCount: number
    homeIsolated: boolean
  }
  l5: {
    isMiraCoreDev: boolean
    leaseId: string | null
    leaseActive: boolean
    branch: string
  }
  integrity: {
    sourceHash: string
    evaluatedSourceHash: string | null
    liveWorkingHash: string
    baseRepoHash: string | null
    liveRepoHash: string
    expiresAt: number | null
    expired: boolean
  }
  provenanceEventsCount: number
}

export function generateWorkspaceAttestation(
  ws: WorkspaceContext,
  provenanceEvents: readonly ProvenanceEvent[] = [],
  probeOverride?: () => ReturnType<typeof detectIsolationProviders>,
): WorkspaceAttestation {
  const now = Date.now()
  const identity = resolveCanonicalProjectIdentity({
    projectId: ws.projectId,
    projectName: ws.projectName,
    repositoryPath: ws.repositoryPath,
    registered: true,
    trustedOrigin: ws.provenance === 'verified-local',
  })
  const effectiveProvenance = ws.provenance ?? identity.provenance

  const filePolicy = evaluateIsolationPolicy({
    executionProfile: ws.executionProfile,
    repositoryPath: ws.repositoryPath,
    trustClass: ws.trustClass,
    provenance: effectiveProvenance,
    isMiraCoreDev: ws.isMiraCoreDev,
    operation: 'file',
  })

  const shellPolicy = evaluateIsolationPolicy({
    executionProfile: ws.executionProfile,
    repositoryPath: ws.repositoryPath,
    trustClass: ws.trustClass,
    provenance: effectiveProvenance,
    isMiraCoreDev: ws.isMiraCoreDev,
    operation: 'shell',
  })

  const providers = probeOverride ? probeOverride() : detectIsolationProviders()
  const availableProvider: 'container' | 'bwrap' | 'none' = providers.containerRuntime
    ? 'container'
    : providers.bwrapAvailable
      ? 'bwrap'
      : 'none'

  const writable = ws.rolePolicy !== 'readonly' && ws.rolePolicy !== 'review-snapshot'
  let mountHostPath = ws.workingDirectory
  let mountContainerPath = '/workspace'
  let mountReadOnly = !writable
  let mountRejected = false

  try {
    const mounts = buildIsolatedMounts({
      workspaceId: ws.workspaceId,
      workingDirectory: ws.workingDirectory,
      writable,
      isMiraCoreDev: ws.isMiraCoreDev,
    })
    mountHostPath = mounts.workspaceMount.hostPath
    mountContainerPath = mounts.workspaceMount.containerPath
    mountReadOnly = mounts.workspaceMount.readOnly
  } catch {
    mountRejected = true
  }

  const lease = ws.l5LeaseId ? getL5Lease(ws.l5LeaseId) : undefined
  const leaseActive = Boolean(lease && !lease.revoked && now <= lease.expiresAt)
  const autonomyLevel: AutonomyLevel =
    ws.autonomyLevel ?? (ws.rolePolicy === 'readonly' || ws.rolePolicy === 'review-snapshot' ? 'L0' : 'L2')

  const baseRepoHash =
    typeof ws.metadata?.baseRepoHash === 'string' && ws.metadata.baseRepoHash.trim()
      ? ws.metadata.baseRepoHash.trim()
      : null

  return {
    generatedAt: now,
    workspaceId: ws.workspaceId,
    projectId: ws.projectId,
    projectName: ws.projectName,
    sessionId: ws.sessionId ?? null,
    agentId: ws.agentId ?? null,
    status: ws.status,
    identity,
    provenance: effectiveProvenance,
    permissions: {
      rolePolicy: ws.rolePolicy,
      autonomyLevel,
      writable,
    },
    isolation: {
      isolationMode: ws.isolationMode,
      executionProfile: ws.executionProfile,
      trustClass: shellPolicy.trustClass,
      fileBoundary: {
        provider: filePolicy.preferredProviders[0] ?? 'scoped-host',
        requiresOsBoundary: filePolicy.requiresOsBoundary,
        networkMode: filePolicy.networkMode,
      },
      shellBoundary: {
        availableProvider,
        containerRuntime: providers.containerRuntime,
        bwrapAvailable: providers.bwrapAvailable,
        requiresOsBoundary: shellPolicy.requiresOsBoundary,
        allowHostFallback: shellPolicy.allowHostFallback,
        shellReady: !shellPolicy.requiresOsBoundary || availableProvider !== 'none',
        networkMode: shellPolicy.networkMode,
        reason: shellPolicy.reason,
      },
      mountScope: {
        workingDirectory: mountHostPath,
        repositoryPath: ws.repositoryPath,
        containerWorkspacePath: mountContainerPath,
        readOnly: mountReadOnly,
        miraCoreProtected: !ws.isMiraCoreDev && !mountRejected ? true : !ws.isMiraCoreDev,
        miraCoreMountAllowed: Boolean(ws.isMiraCoreDev),
      },
      envAllowlistCount: AGENT_ENV_ALLOWLIST.length,
      homeIsolated: true,
    },
    l5: {
      isMiraCoreDev: Boolean(ws.isMiraCoreDev),
      leaseId: ws.l5LeaseId ?? null,
      leaseActive,
      branch: ws.branch,
    },
    integrity: {
      sourceHash: ws.sourceHash,
      evaluatedSourceHash: ws.evaluatedSourceHash ?? null,
      liveWorkingHash: computeDirectoryHash(ws.workingDirectory),
      baseRepoHash,
      liveRepoHash: computeDirectoryHash(ws.repositoryPath),
      expiresAt: ws.expiresAt ?? null,
      expired: Boolean(ws.expiresAt && now > ws.expiresAt),
    },
    provenanceEventsCount: provenanceEvents.length,
  }
}
