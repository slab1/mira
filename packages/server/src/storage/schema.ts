/**
 * Drizzle Schema — SQLite (WAL mode)
 * Tables: sessions, messages, parts, todos, file_snapshots, jobs
 * Pragmatism: SQLite over Postgres, Drizzle over Prisma (Mira pattern)
 * Postgres+pgvector is for memory/knowledge-graph (separate DB in prod)
 */
import { sqliteTable, text, integer, real, index, primaryKey } from 'drizzle-orm/sqlite-core'
import { relations } from 'drizzle-orm'
import type { JsonValue } from '../types/index.js'
// Task Verification States (docs/VERIFICATION_STATES_DESIGN.md §2.2) — type-only,
// no runtime dependency on the memory module (same rule as provenance design §2.2).
import type { EvidenceRef } from '../memory/provenance.js'

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull().default('New Session'),
    model: text('model').notNull().default('claude-sonnet-4'),
    provider: text('provider').notNull().default('anthropic'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    parentID: text('parent_id'),
    // Lane-contract agent key ("architect", custom mira.json agents, …)
    agent: text('agent'),
    // Multi-tenant ownership — null on legacy rows (accessible to all authenticated users)
    ownerID: text('owner_id'),
    // Org tenancy (P3.3) — org the session was created under; null = personal/global.
    // Stamped at creation from the creating owner's membership; access rule is
    // owner-match OR same-org (see authorizedSession / list filters).
    orgID: text('org_id'),
    // Token/cost tracking — populated by SessionPrompt.runLoop, migrated via ALTER TABLE if missing
    tokensIn: integer('tokens_in'),
    tokensOut: integer('tokens_out'),
    costUsd: real('cost_usd'),
    cwd: text('cwd'),
    projectId: text('project_id'),
    workspaceId: text('workspace_id'),
    selectedWorkingDirectory: text('selected_working_directory'),
    // Mira Branches metadata — distinguishes conversation forks, research spin-offs, and parallel fan-outs
    branchKind: text('branch_kind', { enum: ['conversation', 'research', 'fanout'] }),
    forkedFromMessageId: text('forked_from_message_id'),
    hypothesisLabel: text('hypothesis_label'),
    mergedIntoSessionId: text('merged_into_session_id'),
    mergedAt: integer('merged_at'),
    mergeSummary: text('merge_summary'),
  },
  (t) => [
    index('sessions_updated_idx').on(t.updatedAt),
    index('sessions_project_id_idx').on(t.projectId),
    index('sessions_workspace_id_idx').on(t.workspaceId),
    index('sessions_org_idx').on(t.orgID),
  ],
)

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['user', 'assistant', 'system'] }).notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('messages_session_idx').on(t.sessionID),
    index('messages_created_idx').on(t.createdAt),
  ],
)

export const parts = sqliteTable(
  'parts',
  {
    id: text('id').primaryKey(),
    messageID: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    sessionID: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    type: text('type', {
      enum: ['text', 'tool-call', 'tool-result', 'reasoning', 'file'],
    }).notNull(),
    text: text('text'),
    tool: text('tool'),
    toolCallID: text('tool_call_id'),
    args: text('args', { mode: 'json' }).$type<Record<string, JsonValue> | null>(),
    result: text('result', { mode: 'json' }).$type<JsonValue>(),
    isError: integer('is_error', { mode: 'boolean' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('parts_message_idx').on(t.messageID), index('parts_session_idx').on(t.sessionID)],
)

export const todos = sqliteTable(
  'todos',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    status: text('status', { enum: ['pending', 'in_progress', 'completed', 'cancelled'] })
      .notNull()
      .default('pending'),
    priority: text('priority', { enum: ['high', 'medium', 'low'] })
      .notNull()
      .default('medium'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('todos_session_idx').on(t.sessionID)],
)

// File snapshots — taken before every mutating tool call, enables /undo
export const fileSnapshots = sqliteTable(
  'file_snapshots',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    messageID: text('message_id'),
    path: text('path').notNull(), // absolute path
    content: text('content'), // null = file did not exist (revert → delete)
    pinned: integer('pinned').notNull().default(0),
    lastAccessedAt: integer('last_accessed_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('file_snapshots_session_idx').on(t.sessionID),
    index('file_snapshots_created_idx').on(t.createdAt),
    index('file_snapshots_lru_idx').on(t.pinned, t.lastAccessedAt, t.createdAt),
  ],
)

// Background subagent jobs — spawned by the `task` tool, pollable by job ID
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    parentSessionID: text('parent_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    // No FK: child sessions are created by the runner and may be ephemeral
    childSessionID: text('child_session_id'),
    workspaceId: text('workspace_id'),
    agent: text('agent'),
    prompt: text('prompt').notNull(),
    status: text('status', { enum: ['running', 'completed', 'failed', 'cancelled', 'skipped'] })
      .notNull()
      .default('running'),
    result: text('result'),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    // Task Verification States (docs/VERIFICATION_STATES_DESIGN.md §2.2).
    // Evidence-based (§3) — only the two terminal writers ever set these (§5).
    verificationState: text('verification_state', {
      enum: ['UNVERIFIED', 'PARTIALLY_VERIFIED', 'VERIFIED', 'FAILED_VERIFICATION'],
    })
      .notNull()
      .default('UNVERIFIED'),
    verificationEvidence: text('verification_evidence', { mode: 'json' })
      .$type<EvidenceRef[]>()
      .notNull()
      .default([]),
    verificationUpdatedAt: integer('verification_updated_at'),
  },
  (t) => [
    index('jobs_parent_session_idx').on(t.parentSessionID),
    index('jobs_status_idx').on(t.status),
    index('jobs_workspace_idx').on(t.workspaceId),
  ],
)

// Structured cross-agent findings — typed team memory (server-native capability)
export const findings = sqliteTable(
  'findings',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id'),
    source: text('source', { enum: ['agent', 'tool', 'user'] })
      .notNull()
      .default('agent'),
    severity: text('severity', { enum: ['info', 'minor', 'major', 'critical'] })
      .notNull()
      .default('info'),
    title: text('title').notNull(),
    evidence: text('evidence'),
    status: text('status', { enum: ['open', 'resolved'] })
      .notNull()
      .default('open'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (t) => [index('findings_status_idx').on(t.status), index('findings_session_idx').on(t.sessionID)],
)

// Durable review completeness manifests (feat/review-completeness contract)
export const reviewCoverageManifests = sqliteTable(
  'review_coverage_manifests',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    manifestJson: text('manifest_json').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('review_coverage_session_updated_idx').on(t.sessionID, t.updatedAt)],
)

// Durable chat streams (CHT-02: resumable streams with event sequencing & terminal recovery)
export const chatStreams = sqliteTable(
  'chat_streams',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    messageID: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    status: text('status', {
      enum: ['running', 'completed', 'failed', 'cancelled', 'interrupted'],
    })
      .notNull()
      .default('running'),
    lastSequence: integer('last_sequence').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    closedAt: integer('closed_at'),
  },
  (t) => [
    index('chat_streams_session_idx').on(t.sessionID, t.status),
    index('chat_streams_updated_idx').on(t.updatedAt),
  ],
)

// Durable online deep research runs (quick-grounded & deep-investigation)
export const researchRuns = sqliteTable(
  'research_runs',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    branchSessionID: text('branch_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    ownerID: text('owner_id'),
    orgID: text('org_id'),
    mode: text('mode', { enum: ['quick-grounded', 'deep-investigation'] })
      .notNull()
      .default('deep-investigation'),
    query: text('query').notNull(),
    status: text('status', {
      enum: ['planning', 'awaiting_approval', 'running', 'completed', 'failed', 'cancelled'],
    })
      .notNull()
      .default('planning'),
    planJson: text('plan_json'),
    stepsJson: text('steps_json').notNull().default('[]'),
    reportMarkdown: text('report_markdown'),
    citationsJson: text('citations_json').notNull().default('[]'),
    error: text('error'),
    provider: text('provider'),
    model: text('model'),
    tokensIn: integer('tokens_in').default(0),
    tokensOut: integer('tokens_out').default(0),
    durationMs: integer('duration_ms').default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    completedAt: integer('completed_at'),
  },
  (t) => [
    index('research_runs_session_idx').on(t.sessionID),
    index('research_runs_branch_idx').on(t.branchSessionID),
    index('research_runs_status_idx').on(t.status),
    index('research_runs_updated_idx').on(t.updatedAt),
  ],
)

// ── Relations (for db.query.*.findMany with: { parts: true }) ──────

export const sessionsRelations = relations(sessions, ({ many }) => ({
  messages: many(messages),
  todos: many(todos),
  reviewCoverageManifests: many(reviewCoverageManifests),
  researchRuns: many(researchRuns),
}))

export const messagesRelations = relations(messages, ({ one, many }) => ({
  session: one(sessions, { fields: [messages.sessionID], references: [sessions.id] }),
  parts: many(parts),
}))

export const partsRelations = relations(parts, ({ one }) => ({
  message: one(messages, { fields: [parts.messageID], references: [messages.id] }),
  session: one(sessions, { fields: [parts.sessionID], references: [sessions.id] }),
}))

export const todosRelations = relations(todos, ({ one }) => ({
  session: one(sessions, { fields: [todos.sessionID], references: [sessions.id] }),
}))

export const jobsRelations = relations(jobs, ({ one }) => ({
  parentSession: one(sessions, { fields: [jobs.parentSessionID], references: [sessions.id] }),
  childSession: one(sessions, { fields: [jobs.childSessionID], references: [sessions.id] }),
}))

export const findingsRelations = relations(findings, ({ one }) => ({
  session: one(sessions, { fields: [findings.sessionID], references: [sessions.id] }),
}))

export const knowledgeEntries = sqliteTable(
  'knowledge_entries',
  {
    id: text('id').primaryKey(),
    // Legacy columns (kept for backward compat with old DBs)
    sessionID: text('session_id'),
    kind: text('kind'),
    ownerID: text('owner_id'),
    orgID: text('org_id'),
    projectID: text('project_id'),
    workspaceID: text('workspace_id'),
    scopeLevel: text('scope_level').notNull().default('quarantined'),
    // Rich memory v2 columns (H2-1)
    tier: text('tier'),
    source: text('source'),
    title: text('title'),
    content: text('content').notNull(),
    tags: text('tags'),
    graphLinks: text('graph_links'),
    embedding: text('embedding'),
    metadata: text('metadata'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at'),
    lastAccessedAt: integer('last_accessed_at'),
    accessCount: integer('access_count'),
    entities: text('entities'),
  },
  (t) => [
    index('knowledge_entries_session_idx').on(t.sessionID),
    index('knowledge_entries_kind_idx').on(t.kind),
    index('knowledge_entries_tier_idx').on(t.tier),
    index('knowledge_entries_source_idx').on(t.source),
    index('knowledge_entries_scope_idx').on(
      t.ownerID,
      t.orgID,
      t.projectID,
      t.workspaceID,
      t.sessionID,
      t.scopeLevel,
    ),
  ],
)

// Audit log — queryable DB mirror of file audit log (Risk 2: file-only audit not queryable)
export const auditEntries = sqliteTable(
  'audit_entries',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id'),
    tool: text('tool').notNull(),
    decision: text('decision', { enum: ['allow', 'deny', 'warn'] }).notNull(),
    reason: text('reason'),
    args: text('args', { mode: 'json' }).$type<JsonValue>(),
    result: text('result', { mode: 'json' }).$type<JsonValue>(),
    // P3.5: post-execution failure text (file mirror had it; the DB was losing it)
    error: text('error'),
    // P3.5: attribution stamped when the owning session is deleted, so audit
    // evidence survives (evidence must not be erasable by deleting a session)
    // while staying org-scopable for compliance reporting.
    ownerID: text('owner_id'),
    orgID: text('org_id'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('audit_entries_session_idx').on(t.sessionID),
    index('audit_entries_tool_idx').on(t.tool),
    index('audit_entries_decision_idx').on(t.decision),
    index('audit_entries_created_idx').on(t.createdAt),
    index('audit_entries_org_idx').on(t.orgID),
  ],
)

// Runtime-issued API keys — persisted via admin routes, loaded on startup
// P3-1 / Option 1 safe: key_hash + key_prefix for DB-dump protection; new rows store
// hash in `key` (key=keyHash) so DB dump ≠ bearer; `key_hash` authoritative, `key` kept for back-compat fallback
// Optional backfill: legacy rows with raw `key` + null key_hash are hashed on load (index.ts) / on next rotation
// Role is now stored per-credential (not per-owner) to prevent credential role confusion.
// Credential lifecycle: expiresAt, revokedAt, lastUsedAt for rotation and audit.
export const apiKeys = sqliteTable(
  'api_keys',
  {
    key: text('key').primaryKey(),
    keyHash: text('key_hash'),
    keyPrefix: text('key_prefix'),
    owner: text('owner').notNull(),
    role: text('role'), // per-credential role: viewer | operator | admin
    expiresAt: integer('expires_at'), // null = never expires
    revokedAt: integer('revoked_at'), // null = not revoked
    lastUsedAt: integer('last_used_at'), // for rotation audit
    createdAt: integer('created_at').notNull(),
    createdBy: text('created_by').notNull().default('default'),
  },
  (t) => [index('api_keys_owner_idx').on(t.owner)],
)

// Lane B: user identity — one row per authenticated owner (MIRA_TOKEN → "default",
// MIRA_API_KEYS → the key's owner). Auto-created on first GET /me with name "user";
// the web onboarding + `mira profile set` personalize it. Lane C injects the name
// into the system prompt so agents address the user by name.
export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    owner: text('owner').notNull().unique(),
    name: text('name').notNull().default('user'),
    profile: text('profile', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('users_owner_idx').on(t.owner)],
)

// ── Org tenancy (P3.3) ────────────────────────────────────────────────────
// An org is a group of owners sharing session visibility: a session created
// under an org is readable (REST + WS) by the owner AND same-org members.
// Single-org-per-owner is enforced by the UNIQUE(owner) constraint below —
// membership is a function owner → {org, role}, which keeps session stamping
// (orgID at creation) and access predicates deterministic.

export const orgs = sqliteTable('orgs', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  createdBy: text('created_by').notNull(),
  createdAt: integer('created_at').notNull(),
})

export const orgMembers = sqliteTable(
  'org_members',
  {
    orgID: text('org_id').notNull(),
    owner: text('owner').notNull().unique(),
    // Org-scoped role — distinct from the platform Role: org admins manage
    // membership; everyone in the org gets session visibility.
    role: text('role').notNull().default('member'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('org_members_org_idx').on(t.orgID)],
)

export const coordinationSequences = sqliteTable('coordination_sequences', {
  resourceKey: text('resource_key').primaryKey(),
  nextToken: integer('next_token').notNull().default(0),
})

export const coordinationLeases = sqliteTable(
  'coordination_leases',
  {
    resourceKind: text('resource_kind', { enum: ['claim', 'lock'] }).notNull(),
    resourceKey: text('resource_key').notNull(),
    holderID: text('holder_id').notNull(),
    fencingToken: integer('fencing_token').notNull(),
    taskID: text('task_id'),
    expiresAt: integer('expires_at').notNull(),
    acquiredAt: integer('acquired_at').notNull(),
    payload: text('payload'),
  },
  (t) => [
    primaryKey({ columns: [t.resourceKind, t.resourceKey] }),
    index('coordination_leases_expires_idx').on(t.expiresAt),
    index('coordination_leases_holder_idx').on(t.holderID),
  ],
)

export const coordinationWrites = sqliteTable('coordination_writes', {
  path: text('path').primaryKey(),
  hash: text('hash').notNull(),
  holderID: text('holder_id').notNull(),
  fencingToken: integer('fencing_token').notNull().default(0),
  updatedAt: integer('updated_at').notNull(),
})

// ── Unified Workspace Execution Model ───────────────────────────────────────

export const workspaceProjects = sqliteTable(
  'workspace_projects',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    repoPath: text('repo_path').notNull(),
    canonicalPath: text('canonical_path').notNull(),
    gitRemote: text('git_remote'),
    defaultBranch: text('default_branch').notNull().default('main'),
    ownerID: text('owner_id'),
    orgID: text('org_id'),
    status: text('status', { enum: ['active', 'archived'] })
      .notNull()
      .default('active'),
    source: text('source', { enum: ['user', 'env', 'system'] })
      .notNull()
      .default('user'),
    metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    archivedAt: integer('archived_at'),
  },
  (t) => [
    index('workspace_projects_canonical_idx').on(t.canonicalPath),
    index('workspace_projects_owner_idx').on(t.ownerID),
    index('workspace_projects_org_idx').on(t.orgID),
    index('workspace_projects_status_idx').on(t.status),
  ],
)

export const agentWorkspaces = sqliteTable(
  'agent_workspaces',
  {
    workspaceId: text('workspace_id').primaryKey(),
    projectId: text('project_id').notNull(),
    projectName: text('project_name').notNull(),
    parentWorkspaceId: text('parent_workspace_id'),
    sessionId: text('session_id'),
    parentSessionId: text('parent_session_id'),
    agentId: text('agent_id'),
    missionId: text('mission_id'),
    ownerId: text('owner_id'),
    orgId: text('org_id'),
    repositoryPath: text('repository_path').notNull(),
    workingDirectory: text('working_directory').notNull(),
    branch: text('branch').notNull(),
    commitHash: text('commit_hash').notNull(),
    sourceHash: text('source_hash').notNull(),
    evaluatedSourceHash: text('evaluated_source_hash'),
    isolationMode: text('isolation_mode', {
      enum: ['worktree', 'copy', 'shared-readonly', 'sandbox'],
    }).notNull(),
    rolePolicy: text('role_policy', {
      enum: ['readonly', 'writable', 'review-snapshot', 'candidate'],
    }).notNull(),
    autonomyLevel: text('autonomy_level').default('L2'),
    trustClass: text('trust_class').default('trusted-local'),
    isMiraCoreDev: integer('is_mira_core_dev', { mode: 'boolean' }).notNull().default(false),
    l5LeaseId: text('l5_lease_id'),
    executionProfile: text('execution_profile').notNull().default('trusted-local'),
    sandboxVerified: integer('sandbox_verified', { mode: 'boolean' }).notNull().default(false),
    status: text('status').notNull().default('requested'),
    cleanupStatus: text('cleanup_status', {
      enum: ['none', 'pending', 'failed', 'completed'],
    })
      .notNull()
      .default('none'),
    cleanupAttempts: integer('cleanup_attempts').notNull().default(0),
    cleanupError: text('cleanup_error'),
    expiresAt: integer('expires_at'),
    failureReason: text('failure_reason'),
    metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    archivedAt: integer('archived_at'),
  },
  (t) => [
    index('agent_workspaces_project_idx').on(t.projectId),
    index('agent_workspaces_session_idx').on(t.sessionId),
    index('agent_workspaces_mission_idx').on(t.missionId),
    index('agent_workspaces_status_idx').on(t.status),
    index('agent_workspaces_owner_idx').on(t.ownerId),
    index('agent_workspaces_expires_idx').on(t.expiresAt),
  ],
)

export const workspaceProvenance = sqliteTable(
  'workspace_provenance',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    projectId: text('project_id').notNull(),
    eventType: text('event_type').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    actorId: text('actor_id'),
    commitHash: text('commit_hash'),
    sourceHash: text('source_hash'),
    patchHash: text('patch_hash'),
    evidence: text('evidence', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    note: text('note'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('workspace_provenance_ws_idx').on(t.workspaceId),
    index('workspace_provenance_proj_idx').on(t.projectId),
  ],
)

export const variantCandidates = sqliteTable(
  'variant_candidates',
  {
    proposalId: text('proposal_id').primaryKey(),
    workspaceId: text('workspace_id'),
    rootDir: text('root_dir').notNull(),
    dir: text('dir').notNull(),
    origin: text('origin', { enum: ['git-worktree', 'copy'] }).notNull(),
    sourceHash: text('source_hash'),
    status: text('status', { enum: ['active', 'disposed', 'cleanup_failed', 'expired'] })
      .notNull()
      .default('active'),
    expiresAt: integer('expires_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('variant_candidates_status_idx').on(t.status),
    index('variant_candidates_expires_idx').on(t.expiresAt),
  ],
)

export const workspaceItems = sqliteTable(
  'workspace_items',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id'),
    projectId: text('project_id'),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull().default('open'),
    priority: text('priority').notNull().default('medium'),
    metadata: text('metadata').notNull().default('{}'),
    provenance: text('provenance').notNull().default('system'),
    freshnessAt: integer('freshness_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('workspace_items_kind_idx').on(t.kind),
    index('workspace_items_status_idx').on(t.status),
    index('workspace_items_ws_idx').on(t.workspaceId),
    index('workspace_items_proj_idx').on(t.projectId),
  ],
)

export const sessionCheckpoints = sqliteTable(
  'session_checkpoints',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    messageID: text('message_id'),
    label: text('label').notNull(),
    note: text('note'),
    kind: text('kind', { enum: ['manual', 'auto', 'pre-restore'] })
      .notNull()
      .default('manual'),
    messageCount: integer('message_count').notNull().default(0),
    todosJson: text('todos_json').notNull().default('[]'),
    filesJson: text('files_json').notNull().default('[]'),
    gitHead: text('git_head'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('session_checkpoints_session_idx').on(t.sessionID, t.createdAt),
  ],
)

export const checkpointBlobs = sqliteTable('checkpoint_blobs', {
  sha256: text('sha256').primaryKey(),
  content: text('content').notNull(),
  bytes: integer('bytes').notNull(),
  createdAt: integer('created_at').notNull(),
})

export const runInbox = sqliteTable(
  'run_inbox',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id').notNull(),
    runID: text('run_id'),
    kind: text('kind', { enum: ['redirect', 'steer', 'cancel', 'note'] }).notNull(),
    text: text('text').notNull().default(''),
    reason: text('reason'),
    sender: text('sender').notNull().default('user'),
    priority: integer('priority').notNull().default(0),
    status: text('status', { enum: ['pending', 'delivered', 'cancelled'] })
      .notNull()
      .default('pending'),
    metadataJson: text('metadata_json').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
    deliveredAt: integer('delivered_at'),
  },
  (t) => [
    index('run_inbox_session_status_idx').on(t.sessionID, t.status, t.createdAt),
    index('run_inbox_run_status_idx').on(t.runID, t.status),
  ],
)

export const followUpQueue = sqliteTable(
  'follow_up_queue',
  {
    id: text('id').primaryKey(),
    sessionID: text('session_id').notNull(),
    parentRunID: text('parent_run_id'),
    parentJobID: text('parent_job_id'),
    workspaceId: text('workspace_id'),
    title: text('title'),
    prompt: text('prompt').notNull(),
    priority: integer('priority').notNull().default(0),
    status: text('status', {
      enum: ['pending', 'claimed', 'completed', 'failed', 'cancelled'],
    })
      .notNull()
      .default('pending'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: integer('lease_expires_at'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    runAfter: integer('run_after').notNull(),
    result: text('result'),
    lastError: text('last_error'),
    metadataJson: text('metadata_json').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    completedAt: integer('completed_at'),
  },
  (t) => [
    index('follow_up_queue_ready_idx').on(t.status, t.priority, t.runAfter, t.createdAt),
    index('follow_up_queue_session_idx').on(t.sessionID, t.status),
    index('follow_up_queue_lease_idx').on(t.leaseExpiresAt),
  ],
)

export const schema = {
  sessions,
  messages,
  parts,
  todos,
  fileSnapshots,
  sessionCheckpoints,
  checkpointBlobs,
  runInbox,
  followUpQueue,
  jobs,
  findings,
  knowledgeEntries,
  auditEntries,
  apiKeys,
  users,
  orgs,
  orgMembers,
  reviewCoverageManifests,
  researchRuns,
  chatStreams,
  coordinationSequences,
  coordinationLeases,
  coordinationWrites,
  workspaceProjects,
  agentWorkspaces,
  workspaceProvenance,
  variantCandidates,
  workspaceItems,
  sessionsRelations,
  messagesRelations,
  partsRelations,
  todosRelations,
  jobsRelations,
  findingsRelations,
}

