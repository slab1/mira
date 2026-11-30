/**
 * PITBE — Workload Trust Classification & Isolation Policy
 *
 * Determines whether a workload requires an OS/container isolation boundary,
 * what network egress mode is allowed, and guarantees fail-closed execution
 * whenever a boundary is required.
 */

import { isMiraCoreRepository } from './project-identity.js'
import type { NetworkMode } from './network-policy.js'

export type WorkloadTrustClass =
  | 'trusted-local'
  | 'restricted'
  | 'untrusted'
  | 'external'
  | 'self-improvement'
  | 'production'

export type IsolationProviderKind = 'container' | 'bwrap' | 'scoped-host'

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
    process.env.NODE_ENV === 'production' ||
    process.env.MIRA_SANDBOX_STRICT === '1' ||
    process.env.MIRA_REQUIRE_OS_ISOLATION === '1'
  )
}

export function classifyWorkloadTrust(input: {
  executionProfile?: 'trusted-local' | 'restricted' | 'isolated-experiment' | 'production'
  repositoryPath?: string
  trustClass?: WorkloadTrustClass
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

  if (input.repositoryPath && isMiraCoreRepository(input.repositoryPath) && !input.isMiraCoreDev) {
    return 'restricted'
  }

  return 'trusted-local'
}

export function evaluateIsolationPolicy(input: {
  executionProfile?: 'trusted-local' | 'restricted' | 'isolated-experiment' | 'production'
  repositoryPath?: string
  trustClass?: WorkloadTrustClass
  isExternalRepo?: boolean
  isMiraCoreDev?: boolean
  hasUntrustedInput?: boolean
}): IsolationPolicyDecision {
  const trustClass = classifyWorkloadTrust(input)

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
        reason: 'Restricted profile requires OS/container boundary',
      }
    case 'self-improvement':
      return {
        trustClass,
        requiresOsBoundary: isStrictProductionEnv(),
        allowHostFallback: !isStrictProductionEnv(),
        preferredProviders: isStrictProductionEnv()
          ? ['container', 'bwrap']
          : ['container', 'bwrap', 'scoped-host'],
        networkMode: 'none',
        reason: 'L5 Mira self-improvement runs isolated on dedicated feature branch',
      }
    case 'trusted-local':
    default:
      return {
        trustClass: 'trusted-local',
        requiresOsBoundary: false,
        allowHostFallback: !isStrictProductionEnv(),
        preferredProviders: ['container', 'bwrap', 'scoped-host'],
        networkMode: 'local-proxy',
        reason: 'Trusted local non-production workload with scrubbed environment and path guards',
      }
  }
}
