/**
 * PITBE — Workload Trust Classification & Isolation Policy
 *
 * Determines whether a workload requires an OS/container isolation boundary,
 * what network egress mode is allowed, and guarantees fail-closed execution
 * whenever a boundary is required.
 */

import { isProduction } from '../auth/dev-mode.js'
import {
  inspectRepositoryProvenance,
  isMiraCoreRepository,
  type RepositoryProvenanceKind,
} from './project-identity.js'
import type { NetworkMode } from './network-policy.js'

export type WorkloadTrustClass =
  'trusted-local' | 'restricted' | 'untrusted' | 'external' | 'self-improvement' | 'production'

export type IsolationProviderKind =
  'sidecar' | 'container' | 'embedded-rootfs' | 'bwrap' | 'scoped-host'

export interface IsolationPolicyDecision {
  trustClass: WorkloadTrustClass
  requiresOsBoundary: boolean
  allowHostFallback: boolean
  preferredProviders: readonly IsolationProviderKind[]
  networkMode: NetworkMode
  reason: string
}

export function isStrictProductionEnv(): boolean {
  return (
    isProduction() ||
    process.env.MIRA_SANDBOX_STRICT === '1' ||
    process.env.MIRA_REQUIRE_OS_ISOLATION === '1'
  )
}

export function classifyWorkloadTrust(input: {
  executionProfile?: 'trusted-local' | 'restricted' | 'isolated-experiment' | 'production'
  repositoryPath?: string
  trustClass?: WorkloadTrustClass
  provenance?: RepositoryProvenanceKind
  trustedOrigin?: boolean
  registered?: boolean
  gitRemote?: string | null
  isExternalRepo?: boolean
  isMiraCoreDev?: boolean
  hasUntrustedInput?: boolean
}): WorkloadTrustClass {
  if (isStrictProductionEnv() || input.executionProfile === 'production') {
    return 'production'
  }
  if (input.trustClass) return input.trustClass
  if (input.isMiraCoreDev) return 'self-improvement'
  if (input.isExternalRepo || input.hasUntrustedInput) return 'external'
  if (input.executionProfile === 'isolated-experiment') return 'untrusted'
  if (input.executionProfile === 'restricted') return 'restricted'

  const provenance =
    input.provenance ??
    (input.repositoryPath
      ? inspectRepositoryProvenance({
          repositoryPath: input.repositoryPath,
          gitRemote: input.gitRemote,
          trustedOrigin: input.trustedOrigin,
          registered: input.registered,
        }).provenance
      : undefined)

  if (provenance === 'external-remote' && !input.trustedOrigin) {
    return 'external'
  }
  if (provenance === 'mira-core' && !input.isMiraCoreDev) {
    return 'restricted'
  }
  if (provenance === 'unverified' && !input.trustedOrigin) {
    return 'restricted'
  }
  if (provenance === 'verified-local' || input.trustedOrigin) {
    return 'trusted-local'
  }

  if (input.repositoryPath && isMiraCoreRepository(input.repositoryPath) && !input.isMiraCoreDev) {
    return 'restricted'
  }

  return 'trusted-local'
}

export function evaluateIsolationPolicy(input: {
  executionProfile?: 'trusted-local' | 'restricted' | 'isolated-experiment' | 'production'
  repositoryPath?: string
  trustClass?: WorkloadTrustClass
  provenance?: RepositoryProvenanceKind
  trustedOrigin?: boolean
  registered?: boolean
  gitRemote?: string | null
  isExternalRepo?: boolean
  isMiraCoreDev?: boolean
  hasUntrustedInput?: boolean
  operation?: 'shell' | 'file'
  allowScopedHostForTestHook?: boolean
}): IsolationPolicyDecision {
  const trustClass = classifyWorkloadTrust(input)
  const operation = input.operation ?? 'shell'

  if (operation === 'shell' && input.allowScopedHostForTestHook && !isStrictProductionEnv()) {
    return {
      trustClass,
      requiresOsBoundary: false,
      allowHostFallback: true,
      preferredProviders: ['scoped-host'],
      networkMode: 'local-proxy',
      reason: 'Unit test harness host execution override',
    }
  }

  switch (trustClass) {
    case 'production':
      return {
        trustClass,
        requiresOsBoundary: true,
        allowHostFallback: false,
        preferredProviders: ['container', 'bwrap'],
        networkMode: 'none',
        reason: 'Production environment requires fail-closed container or OS namespace isolation',
      }
    case 'external':
    case 'untrusted':
      return {
        trustClass,
        requiresOsBoundary: true,
        allowHostFallback: false,
        preferredProviders: ['container', 'bwrap'],
        networkMode: 'none',
        reason: `Workload trust class "${trustClass}" requires OS/container boundary with zero host fallback`,
      }
    case 'restricted':
      return {
        trustClass,
        requiresOsBoundary: true,
        allowHostFallback: false,
        preferredProviders: ['container', 'bwrap'],
        networkMode: 'none',
        reason: 'Restricted or unverified-provenance workload requires OS/container boundary',
      }
    case 'self-improvement':
      if (operation === 'file') {
        return {
          trustClass,
          requiresOsBoundary: false,
          allowHostFallback: false,
          preferredProviders: ['scoped-host'],
          networkMode: 'none',
          reason: 'L5 file inspection/editing confined to dedicated mira/dev-* worktree',
        }
      }
      return {
        trustClass,
        requiresOsBoundary: true,
        allowHostFallback: false,
        preferredProviders: ['container', 'bwrap'],
        networkMode: 'none',
        reason:
          'L5 Mira self-improvement shell execution requires verified container or OS namespace isolation',
      }
    case 'trusted-local':
    default:
      if (operation === 'file') {
        return {
          trustClass: 'trusted-local',
          requiresOsBoundary: false,
          allowHostFallback: !isStrictProductionEnv(),
          preferredProviders: ['scoped-host'],
          networkMode: 'local-proxy',
          reason: 'Trusted local file tools confined to isolated workspace root',
        }
      }
      // Opt-in dev escape hatch: MIRA_ALLOW_HOST_SHELL=1 permits scoped-host
      // shell execution for trusted-local workloads in NON-production only.
      // The default stays fail-closed (OS boundary required); production and
      // strict environments can never relax this, and every host run is still
      // audit-logged (exec_scoped_host) by the execution boundary.
      if (process.env.MIRA_ALLOW_HOST_SHELL === '1' && !isStrictProductionEnv()) {
        return {
          trustClass: 'trusted-local',
          requiresOsBoundary: false,
          allowHostFallback: true,
          preferredProviders: ['scoped-host'],
          networkMode: 'local-proxy',
          reason:
            'MIRA_ALLOW_HOST_SHELL=1 — dev-only trusted-local host shell fallback without an OS boundary (audited)',
        }
      }
      return {
        trustClass: 'trusted-local',
        requiresOsBoundary: true,
        allowHostFallback: false,
        preferredProviders: ['container', 'bwrap'],
        networkMode: 'local-proxy',
        reason:
          'Arbitrary shell execution requires verified container or OS namespace isolation even for trusted-local projects',
      }
  }
}
