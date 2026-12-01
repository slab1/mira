/**
 * Workspace Context Model
 * Defines explicit project, repository, checkout, branch, commit, session,
 * agent, candidate workspace, role policy, lifecycle, and mission relationships
 * for Mira agent workspaces.
 */

import type { AutonomyLevel } from './agent-capabilities.js'
import type { WorkloadTrustClass } from './isolation-policy.js'
import type { RepositoryProvenanceKind } from './project-identity.js'

export type WorkspaceIsolationMode = 'worktree' | 'copy' | 'shared-readonly' | 'sandbox'

export type WorkspaceRolePolicy = 'readonly' | 'writable' | 'review-snapshot' | 'candidate'

export type WorkspaceLifecycleStatus =
  | 'requested'
  | 'allocated'
  | 'active'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'under_review'
  | 'approved'
  | 'rejected'
  | 'promoted'
  | 'archived'

export type CleanupStatus = 'none' | 'pending' | 'failed' | 'completed'

export type WorkspaceExecutionProfile =
  | 'trusted-local'
  | 'restricted'
  | 'isolated-experiment'
  | 'production'

export interface ProjectRecord {
  id: string
  name: string
  repoPath: string
  canonicalPath: string
  gitRemote?: string | null
  defaultBranch: string
  ownerId?: string | null
  orgId?: string | null
  status: 'active' | 'archived'
  source: 'user' | 'env' | 'system'
  provenance?: RepositoryProvenanceKind
  metadata?: Record<string, unknown> | null
  createdAt: number
  updatedAt: number
  archivedAt?: number | null
}

export interface WorkspaceContext {
  readonly workspaceId: string
  readonly projectId: string
  readonly projectName: string
  readonly parentWorkspaceId?: string | null
  readonly repositoryPath: string
  readonly workingDirectory: string
  readonly branch: string
  readonly commitHash: string
  readonly sourceHash: string
  readonly evaluatedSourceHash?: string | null
  readonly sessionId?: string | null
  readonly parentSessionId?: string | null
  readonly agentId?: string | null
  readonly missionId?: string | null
  readonly ownerId?: string | null
  readonly orgId?: string | null
  readonly isolationMode: WorkspaceIsolationMode
  readonly rolePolicy: WorkspaceRolePolicy
  readonly autonomyLevel?: AutonomyLevel
  readonly trustClass?: WorkloadTrustClass
  readonly provenance?: RepositoryProvenanceKind
  readonly isMiraCoreDev?: boolean
  readonly l5LeaseId?: string | null
  readonly executionProfile: WorkspaceExecutionProfile
  readonly sandboxVerified: boolean
  readonly status: WorkspaceLifecycleStatus
  readonly cleanupStatus: CleanupStatus
  readonly cleanupAttempts: number
  readonly cleanupError?: string | null
  readonly expiresAt?: number | null
  readonly failureReason?: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly archivedAt?: number | null
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface WorkspaceAllocationOptions {
  projectId: string
  projectName?: string
  repositoryPath: string
  parentWorkspaceId?: string | null
  branch?: string
  commitHash?: string
  sessionId?: string
  parentSessionId?: string
  agentId?: string
  missionId?: string
  isolationMode?: WorkspaceIsolationMode
  rolePolicy?: WorkspaceRolePolicy
  autonomyLevel?: AutonomyLevel
  trustClass?: WorkloadTrustClass
  provenance?: RepositoryProvenanceKind
  trustedOrigin?: boolean
  isMiraCoreDev?: boolean
  l5LeaseId?: string | null
  executionProfile?: WorkspaceExecutionProfile
  ownerId?: string | null
  orgId?: string | null
  ttlMs?: number | null
  metadata?: Record<string, unknown>
}

export interface WorkspaceDiffResult {
  filesChanged: string[]
  diffOutput: string
  isolationMode: WorkspaceIsolationMode
  baseHash: string
  currentHash: string
}

export interface ProvenanceEvent {
  id: string
  workspaceId: string
  projectId: string
  eventType:
    | 'allocated'
    | 'status_changed'
    | 'session_bound'
    | 'review_snapshot_created'
    | 'evaluated'
    | 'promoted'
    | 'cleanup_attempted'
    | 'cleanup_succeeded'
    | 'cleanup_failed'
    | 'recovered'
    | 'escalated'
    | 'l5_revoked'
  fromStatus?: WorkspaceLifecycleStatus | null
  toStatus?: WorkspaceLifecycleStatus | null
  actorId?: string | null
  commitHash?: string | null
  sourceHash?: string | null
  patchHash?: string | null
  evidence?: Record<string, unknown> | null
  note?: string | null
  createdAt: number
}

export const VALID_STATUS_TRANSITIONS: Record<
  WorkspaceLifecycleStatus,
  readonly WorkspaceLifecycleStatus[]
> = {
  requested: ['allocated', 'active', 'failed', 'archived'],
  allocated: ['active', 'paused', 'completed', 'failed', 'under_review', 'archived'],
  active: ['paused', 'completed', 'failed', 'under_review', 'archived'],
  paused: ['active', 'completed', 'failed', 'archived'],
  completed: ['under_review', 'approved', 'rejected', 'archived'],
  failed: ['requested', 'allocated', 'archived'],
  under_review: ['approved', 'rejected', 'active', 'failed', 'archived'],
  approved: ['promoted', 'rejected', 'archived'],
  rejected: ['active', 'archived'],
  promoted: ['archived'],
  archived: [],
}

export const TERMINAL_WORKSPACE_STATUSES = new Set<WorkspaceLifecycleStatus>([
  'completed',
  'failed',
  'promoted',
  'rejected',
  'archived',
])

export function isValidTransition(
  from: WorkspaceLifecycleStatus,
  to: WorkspaceLifecycleStatus,
): boolean {
  if (from === to) return true
  return VALID_STATUS_TRANSITIONS[from]?.includes(to) ?? false
}

export function isWorkspaceWritableStatus(status: WorkspaceLifecycleStatus): boolean {
  return status === 'allocated' || status === 'active' || status === 'paused'
}

const READONLY_AGENTS = new Set([
  'researcher',
  'mira-researcher',
  'explorer',
  'explore',
  'research',
  'ask',
  'plan',
  'architect',
  'mira-architect',
  'docs',
  'security',
  'mira-security',
  'readonly',
  'human-viewer',
])

const REVIEW_AGENTS = new Set(['reviewer', 'mira-reviewer', 'review'])

export function resolveRolePolicyForAgent(agentId?: string | null): WorkspaceRolePolicy {
  const normalized = agentId?.trim().toLowerCase()
  if (!normalized) return 'writable'
  if (REVIEW_AGENTS.has(normalized)) return 'review-snapshot'
  if (READONLY_AGENTS.has(normalized)) return 'readonly'
  return 'writable'
}

export function freezeWorkspaceContext(ctx: WorkspaceContext): WorkspaceContext {
  const metaCopy = ctx.metadata ? Object.freeze({ ...ctx.metadata }) : undefined
  return Object.freeze({
    ...ctx,
    metadata: metaCopy,
  })
}
