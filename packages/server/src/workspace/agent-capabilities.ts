/**
 * PITBE — Agent Capabilities & L0–L5 Autonomy Classification
 *
 * Enforces explicit autonomy ceilings per role, prevents self-escalation,
 * clamps child-agent permissions <= parent permissions, and separates L5 Mira
 * self-improvement from all L0–L4 user-project work.
 */

export type AutonomyLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | 'L5'

export type CapabilityRolePolicy = 'readonly' | 'writable' | 'review-snapshot' | 'candidate'

export const AUTONOMY_RANK: Readonly<Record<AutonomyLevel, number>> = {
  L0: 0, // Observe and understand (no mutations)
  L1: 1, // Modify isolated project workspace
  L2: 2, // Build, test, debug and iterate inside isolation boundary
  L3: 3, // Submit & prepare project integration (review required)
  L4: 4, // Apply consequential/production changes (explicit authorization)
  L5: 5, // Modify Mira itself (separate maintainer governance)
}

const READONLY_ROLES = new Set([
  'researcher',
  'mira-researcher',
  'explorer',
  'explore',
  'research',
  'planner',
  'plan',
  'ask',
  'architect',
  'mira-architect',
  'docs',
  'security',
  'mira-security',
  'readonly',
  'human-viewer',
])

const REVIEW_ROLES = new Set(['reviewer', 'mira-reviewer', 'review'])
const INTEGRATOR_ROLES = new Set(['integrator', 'mira-integrator'])
const MAINTAINER_ROLES = new Set(['mira-maintainer', 'maintainer'])

export function isValidAutonomyLevel(value: unknown): value is AutonomyLevel {
  return typeof value === 'string' && value in AUTONOMY_RANK
}

export function minAutonomyLevel(a: AutonomyLevel, b: AutonomyLevel): AutonomyLevel {
  return AUTONOMY_RANK[a] <= AUTONOMY_RANK[b] ? a : b
}

export function maxAutonomyForRole(
  agentId?: string | null,
  opts?: { allowL5?: boolean },
): AutonomyLevel {
  const norm = agentId?.trim().toLowerCase() ?? ''
  if (!norm) return 'L2'
  if (READONLY_ROLES.has(norm) || REVIEW_ROLES.has(norm)) return 'L0'
  if (INTEGRATOR_ROLES.has(norm)) return 'L4'
  if (MAINTAINER_ROLES.has(norm)) {
    return opts?.allowL5 ? 'L5' : 'L0'
  }
  return 'L2'
}

export function defaultAutonomyForPolicy(
  rolePolicy: CapabilityRolePolicy,
  isMiraCoreDev = false,
): AutonomyLevel {
  if (isMiraCoreDev) return rolePolicy === 'readonly' || rolePolicy === 'review-snapshot' ? 'L0' : 'L5'
  if (rolePolicy === 'readonly' || rolePolicy === 'review-snapshot') return 'L0'
  if (rolePolicy === 'candidate') return 'L3'
  return 'L2'
}

export function canMutateAtAutonomy(level: AutonomyLevel): boolean {
  return AUTONOMY_RANK[level] >= AUTONOMY_RANK.L1
}

export function canExecuteShellAtAutonomy(level: AutonomyLevel): boolean {
  return AUTONOMY_RANK[level] >= AUTONOMY_RANK.L2
}

/**
 * Clamp a spawned child agent's autonomy so it can NEVER exceed either:
 * 1) its parent agent's effective autonomy, or
 * 2) its own role ceiling.
 * User-project children are always capped at <= L4 (never inherit L5 implicitly).
 */
export function clampChildAutonomy(
  parentLevel: AutonomyLevel,
  childAgentId?: string | null,
  opts?: { allowL5?: boolean },
): AutonomyLevel {
  const childMax = maxAutonomyForRole(childAgentId, opts)
  const boundedParent = !opts?.allowL5 && parentLevel === 'L5' ? 'L4' : parentLevel
  return minAutonomyLevel(boundedParent, childMax)
}

/**
 * Reject any agent attempt to self-escalate privileges or grant L5 access.
 */
export function assertNoPrivilegeEscalation(input: {
  currentLevel: AutonomyLevel
  requestedLevel: AutonomyLevel
  initiatedByAgent?: boolean
  l5Authorized?: boolean
}): void {
  if (input.initiatedByAgent && AUTONOMY_RANK[input.requestedLevel] > AUTONOMY_RANK[input.currentLevel]) {
    throw new Error(
      `Agent privilege self-escalation forbidden: cannot elevate ${input.currentLevel} -> ${input.requestedLevel}`,
    )
  }
  if (input.requestedLevel === 'L5' && !input.l5Authorized) {
    throw new Error(
      'L5 Mira maintainer authorization is required and cannot be granted inside a user-project session',
    )
  }
}
