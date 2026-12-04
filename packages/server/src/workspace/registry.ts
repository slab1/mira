/**
 * Workspace Registry
 * Durable SQLite-backed persistence (with JSON/in-memory fallback) for registered
 * project workspaces, isolated agent workspaces, and session bindings.
 * Uses BEGIN IMMEDIATE SQLite transactions to prevent concurrent write races.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiraDB } from '../storage/db.js'
import {
  freezeWorkspaceContext,
  type CleanupStatus,
  type ProjectRecord,
  type WorkspaceContext,
  type WorkspaceExecutionProfile,
  type WorkspaceIsolationMode,
  type WorkspaceLifecycleStatus,
  type WorkspaceRolePolicy,
} from './context.js'
import type { AutonomyLevel } from './agent-capabilities.js'
import type { WorkloadTrustClass } from './isolation-policy.js'
import { getGitHeadAndBranch, getGitRemote, resolveCanonicalPath } from './isolation.js'
import {
  inspectRepositoryProvenance,
  type RepositoryProvenanceKind,
} from './project-identity.js'

export class CorruptRegistryError extends Error {
  readonly status = 500
  readonly code = 'CORRUPT_WORKSPACE_REGISTRY'
  constructor(message: string) {
    super(message)
    this.name = 'CorruptRegistryError'
  }
}

export function loadWorkspacesFileStrict(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return []
  const raw = fs.readFileSync(filePath, 'utf-8')
  if (!raw.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new CorruptRegistryError(
      `Corrupt workspace registry file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (!Array.isArray(parsed)) {
    throw new CorruptRegistryError(
      `Corrupt workspace registry file "${filePath}": expected JSON array`,
    )
  }
  return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
}

export function saveWorkspacesFile(filePath: string, paths: string[]): void {
  const dir = path.dirname(filePath)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(paths, null, 2), 'utf-8')
  fs.renameSync(tmp, filePath)
}

export interface WorkspaceRegistryOptions {
  db?: MiraDB
  legacyRegistryFile?: string
}

export class WorkspaceRegistry {
  private readonly db?: MiraDB
  private readonly legacyRegistryFile?: string
  private readonly memoryProjects = new Map<string, ProjectRecord>()
  private readonly memoryWorkspaces = new Map<string, WorkspaceContext>()
  private txDepth = 0

  constructor(opts: WorkspaceRegistryOptions = {}) {
    this.db = opts.db
    this.legacyRegistryFile = opts.legacyRegistryFile
    if (!this.db && this.legacyRegistryFile) {
      this.loadLegacyAgentWorkspaces()
    }
  }

  private withImmediateTx<T>(fn: () => T): T {
    const sqlite = this.db?.sqlite
    if (!sqlite || this.txDepth > 0) return fn()
    this.txDepth++
    sqlite.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      sqlite.exec('COMMIT')
      return result
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK')
      } catch {}
      throw err
    } finally {
      this.txDepth--
    }
  }

  private loadLegacyAgentWorkspaces(): void {
    if (!this.legacyRegistryFile || !fs.existsSync(this.legacyRegistryFile)) return
    const raw = fs.readFileSync(this.legacyRegistryFile, 'utf-8')
    if (!raw.trim()) return
    let list: unknown
    try {
      list = JSON.parse(raw)
    } catch (err) {
      throw new CorruptRegistryError(
        `Corrupt agent workspace registry "${this.legacyRegistryFile}": ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (!Array.isArray(list)) {
      throw new CorruptRegistryError(
        `Corrupt agent workspace registry "${this.legacyRegistryFile}": expected array`,
      )
    }
    for (const item of list) {
      if (item && typeof item === 'object' && 'workspaceId' in item) {
        const ws = item as WorkspaceContext
        this.memoryWorkspaces.set(ws.workspaceId, freezeWorkspaceContext(ws))
      }
    }
  }

  private persistLegacyAgentWorkspaces(): void {
    if (this.db || !this.legacyRegistryFile) return
    const dir = path.dirname(this.legacyRegistryFile)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    const list = Array.from(this.memoryWorkspaces.values())
    const tmp = `${this.legacyRegistryFile}.tmp.${process.pid}.${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf-8')
    fs.renameSync(tmp, this.legacyRegistryFile)
  }

  // ── Project Registry ──────────────────────────────────────────────────────

  registerProject(input: {
    id?: string
    name?: string
    repoPath: string
    gitRemote?: string | null
    ownerId?: string | null
    orgId?: string | null
    source?: 'user' | 'env' | 'system'
    trustedOrigin?: boolean
    metadata?: Record<string, unknown> | null
  }): ProjectRecord {
    const canonicalPath = resolveCanonicalPath(input.repoPath)
    const { branch } = getGitHeadAndBranch(canonicalPath)
    const detectedRemote = input.gitRemote !== undefined ? input.gitRemote : getGitRemote(canonicalPath)
    const source = input.source ?? 'user'
    const prov = inspectRepositoryProvenance({
      repositoryPath: canonicalPath,
      gitRemote: detectedRemote,
      source,
      trustedOrigin: input.trustedOrigin,
      registered: true,
    })
    const now = Date.now()

    return this.withImmediateTx(() => {
      const existing = this.getProjectByPath(canonicalPath)
      const effectiveProv =
        existing && input.gitRemote === undefined && !detectedRemote && existing.gitRemote
          ? inspectRepositoryProvenance({
              repositoryPath: canonicalPath,
              gitRemote: existing.gitRemote,
              source,
              trustedOrigin: input.trustedOrigin,
              registered: true,
            })
          : prov
      if (existing) {
        if (existing.status === 'archived') {
          const restored: ProjectRecord = {
            ...existing,
            name: input.name ?? existing.name,
            repoPath: path.resolve(input.repoPath),
            gitRemote: effectiveProv.gitRemote ?? existing.gitRemote,
            defaultBranch: branch || existing.defaultBranch,
            ownerId: input.ownerId ?? existing.ownerId ?? null,
            orgId: input.orgId ?? existing.orgId ?? null,
            provenance: effectiveProv.provenance,
            metadata: {
              ...(existing.metadata ?? {}),
              ...(input.metadata ?? {}),
              provenance: effectiveProv.provenance,
            },
            status: 'active',
            archivedAt: null,
            updatedAt: now,
          }
          this.saveProjectRow(restored)
          return restored
        }
        const nextProv =
          input.trustedOrigin && !effectiveProv.isMiraCore && effectiveProv.provenance === 'verified-local'
            ? 'verified-local'
            : existing.provenance === 'external-remote' && !input.trustedOrigin
              ? 'external-remote'
              : effectiveProv.provenance
        if (
          existing.provenance !== nextProv ||
          (input.trustedOrigin && existing.provenance !== 'verified-local' && !effectiveProv.isMiraCore)
        ) {
          const updated: ProjectRecord = {
            ...existing,
            gitRemote: effectiveProv.gitRemote ?? existing.gitRemote,
            provenance: nextProv,
            metadata: {
              ...(existing.metadata ?? {}),
              ...(input.metadata ?? {}),
              provenance: nextProv,
            },
            updatedAt: now,
          }
          this.saveProjectRow(updated)
          return updated
        }
        return existing
      }

      const project: ProjectRecord = {
        id:
          input.id ??
          `proj_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        name: input.name ?? (path.basename(canonicalPath) || 'workspace'),
        repoPath: path.resolve(input.repoPath),
        canonicalPath,
        gitRemote: prov.gitRemote,
        defaultBranch: branch || 'main',
        ownerId: input.ownerId ?? null,
        orgId: input.orgId ?? null,
        status: 'active',
        source,
        provenance: prov.provenance,
        metadata: {
          ...(input.metadata ?? {}),
          provenance: prov.provenance,
        },
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      }
      this.saveProjectRow(project)
      return project
    })
  }

  private saveProjectRow(project: ProjectRecord): void {
    const sqlite = this.db?.sqlite
    if (sqlite) {
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO workspace_projects
             (id, name, repo_path, canonical_path, git_remote, default_branch, owner_id, org_id, status, source, metadata, created_at, updated_at, archived_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          project.id,
          project.name,
          project.repoPath,
          project.canonicalPath,
          project.gitRemote ?? null,
          project.defaultBranch,
          project.ownerId ?? null,
          project.orgId ?? null,
          project.status,
          project.source,
          project.metadata ? JSON.stringify(project.metadata) : null,
          project.createdAt,
          project.updatedAt,
          project.archivedAt ?? null,
        )
      return
    }
    this.memoryProjects.set(project.id, project)
  }

  getProject(id: string): ProjectRecord | undefined {
    const sqlite = this.db?.sqlite
    if (sqlite) {
      const row = sqlite
        .prepare(`SELECT * FROM workspace_projects WHERE id = ? LIMIT 1`)
        .get(id) as Record<string, unknown> | undefined
      return row ? this.rowToProject(row) : undefined
    }
    return this.memoryProjects.get(id)
  }

  getProjectByPath(repoPath: string): ProjectRecord | undefined {
    const canonical = resolveCanonicalPath(repoPath)
    const sqlite = this.db?.sqlite
    if (sqlite) {
      const row = sqlite
        .prepare(`SELECT * FROM workspace_projects WHERE canonical_path = ? LIMIT 1`)
        .get(canonical) as Record<string, unknown> | undefined
      return row ? this.rowToProject(row) : undefined
    }
    for (const proj of this.memoryProjects.values()) {
      if (proj.canonicalPath === canonical) return proj
    }
    return undefined
  }

  listProjects(filter?: { includeArchived?: boolean }): ProjectRecord[] {
    const sqlite = this.db?.sqlite
    if (sqlite) {
      const sql = filter?.includeArchived
        ? `SELECT * FROM workspace_projects ORDER BY updated_at DESC`
        : `SELECT * FROM workspace_projects WHERE status = 'active' ORDER BY updated_at DESC`
      const rows = sqlite.prepare(sql).all() as Record<string, unknown>[]
      return rows.map((r) => this.rowToProject(r))
    }
    const all = Array.from(this.memoryProjects.values())
    return filter?.includeArchived ? all : all.filter((p) => p.status === 'active')
  }

  archiveProject(idOrPath: string): boolean {
    const now = Date.now()
    return this.withImmediateTx(() => {
      const proj = this.getProject(idOrPath) ?? this.getProjectByPath(idOrPath)
      if (!proj) return false
      this.saveProjectRow({
        ...proj,
        status: 'archived',
        archivedAt: now,
        updatedAt: now,
      })
      return true
    })
  }

  private rowToProject(r: Record<string, unknown>): ProjectRecord {
    let metadata: Record<string, unknown> | null = null
    if (typeof r.metadata === 'string' && r.metadata.trim()) {
      try {
        metadata = JSON.parse(r.metadata) as Record<string, unknown>
      } catch {
        metadata = null
      }
    }
    const source = (r.source as 'user' | 'env' | 'system') ?? 'user'
    const gitRemote = (r.git_remote as string | null) ?? null
    const metaProvenance =
      typeof metadata?.provenance === 'string'
        ? (metadata.provenance as RepositoryProvenanceKind)
        : undefined
    const provenance =
      metaProvenance ??
      inspectRepositoryProvenance({
        repositoryPath: r.canonical_path as string,
        gitRemote,
        source,
        registered: true,
      }).provenance
    return {
      id: r.id as string,
      name: r.name as string,
      repoPath: r.repo_path as string,
      canonicalPath: r.canonical_path as string,
      gitRemote,
      defaultBranch: (r.default_branch as string) || 'main',
      ownerId: (r.owner_id as string | null) ?? null,
      orgId: (r.org_id as string | null) ?? null,
      status: (r.status as 'active' | 'archived') ?? 'active',
      source,
      provenance,
      metadata,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
      archivedAt: (r.archived_at as number | null) ?? null,
    }
  }

  // ── Agent Workspace Registry ──────────────────────────────────────────────

  saveWorkspace(ctx: WorkspaceContext): WorkspaceContext {
    const mergedMeta =
      ctx.provenance || ctx.metadata
        ? {
            ...(ctx.metadata ?? {}),
            ...(ctx.provenance ? { provenance: ctx.provenance } : {}),
          }
        : undefined
    const frozen = freezeWorkspaceContext({
      ...ctx,
      ...(mergedMeta ? { metadata: mergedMeta } : {}),
    })
    return this.withImmediateTx(() => {
      const sqlite = this.db?.sqlite
      if (sqlite) {
        sqlite
          .prepare(
            `INSERT OR REPLACE INTO agent_workspaces
               (workspace_id, project_id, project_name, parent_workspace_id, session_id, parent_session_id,
                agent_id, mission_id, owner_id, org_id, repository_path, working_directory, branch, commit_hash,
                source_hash, evaluated_source_hash, isolation_mode, role_policy, autonomy_level, trust_class,
                is_mira_core_dev, l5_lease_id, execution_profile, sandbox_verified,
                status, cleanup_status, cleanup_attempts, cleanup_error, expires_at, failure_reason, metadata,
                created_at, updated_at, archived_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            frozen.workspaceId,
            frozen.projectId,
            frozen.projectName || path.basename(frozen.repositoryPath) || frozen.projectId || 'workspace',
            frozen.parentWorkspaceId ?? null,
            frozen.sessionId ?? null,
            frozen.parentSessionId ?? null,
            frozen.agentId ?? null,
            frozen.missionId ?? null,
            frozen.ownerId ?? null,
            frozen.orgId ?? null,
            frozen.repositoryPath,
            frozen.workingDirectory,
            frozen.branch,
            frozen.commitHash,
            frozen.sourceHash,
            frozen.evaluatedSourceHash ?? null,
            frozen.isolationMode,
            frozen.rolePolicy,
            frozen.autonomyLevel ?? 'L2',
            frozen.trustClass ?? 'trusted-local',
            frozen.isMiraCoreDev ? 1 : 0,
            frozen.l5LeaseId ?? null,
            frozen.executionProfile,
            frozen.sandboxVerified ? 1 : 0,
            frozen.status,
            frozen.cleanupStatus,
            frozen.cleanupAttempts,
            frozen.cleanupError ?? null,
            frozen.expiresAt ?? null,
            frozen.failureReason ?? null,
            frozen.metadata ? JSON.stringify(frozen.metadata) : null,
            frozen.createdAt,
            frozen.updatedAt,
            frozen.archivedAt ?? null,
          )
      } else {
        this.memoryWorkspaces.set(frozen.workspaceId, frozen)
        this.persistLegacyAgentWorkspaces()
      }
      return frozen
    })
  }

  updateWorkspace(
    workspaceId: string,
    patch: Partial<Omit<WorkspaceContext, 'workspaceId' | 'createdAt'>>,
  ): WorkspaceContext {
    return this.withImmediateTx(() => {
      const existing = this.getWorkspace(workspaceId)
      if (!existing) {
        throw new Error(`Workspace not found: ${workspaceId}`)
      }
      const next: WorkspaceContext = {
        ...existing,
        ...patch,
        workspaceId: existing.workspaceId,
        createdAt: existing.createdAt,
        updatedAt: patch.updatedAt ?? Date.now(),
      }
      return this.saveWorkspace(next)
    })
  }

  getWorkspace(workspaceId: string): WorkspaceContext | undefined {
    const sqlite = this.db?.sqlite
    if (sqlite) {
      const row = sqlite
        .prepare(`SELECT * FROM agent_workspaces WHERE workspace_id = ? LIMIT 1`)
        .get(workspaceId) as Record<string, unknown> | undefined
      return row ? this.rowToWorkspace(row) : undefined
    }
    return this.memoryWorkspaces.get(workspaceId)
  }

  getWorkspaceBySession(sessionId: string): WorkspaceContext | undefined {
    const sqlite = this.db?.sqlite
    if (sqlite) {
      const row = sqlite
        .prepare(
          `SELECT * FROM agent_workspaces WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(sessionId) as Record<string, unknown> | undefined
      return row ? this.rowToWorkspace(row) : undefined
    }
    for (const ws of this.memoryWorkspaces.values()) {
      if (ws.sessionId === sessionId) return ws
    }
    return undefined
  }

  listWorkspaces(filter?: {
    projectId?: string
    missionId?: string
    sessionId?: string
    status?: WorkspaceLifecycleStatus
    cleanupStatus?: CleanupStatus
    includeArchived?: boolean
  }): WorkspaceContext[] {
    const sqlite = this.db?.sqlite
    if (sqlite) {
      const clauses: string[] = []
      const params: string[] = []
      if (filter?.projectId) {
        clauses.push('project_id = ?')
        params.push(filter.projectId)
      }
      if (filter?.missionId) {
        clauses.push('mission_id = ?')
        params.push(filter.missionId)
      }
      if (filter?.sessionId) {
        clauses.push('session_id = ?')
        params.push(filter.sessionId)
      }
      if (filter?.status) {
        clauses.push('status = ?')
        params.push(filter.status)
      }
      if (filter?.cleanupStatus) {
        clauses.push('cleanup_status = ?')
        params.push(filter.cleanupStatus)
      }
      if (!filter?.includeArchived && !filter?.status) {
        clauses.push(`status != 'archived'`)
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = sqlite
        .prepare(`SELECT * FROM agent_workspaces ${where} ORDER BY created_at DESC`)
        .all(...params) as Record<string, unknown>[]
      return rows.map((r) => this.rowToWorkspace(r))
    }

    let items = Array.from(this.memoryWorkspaces.values())
    if (filter?.projectId) items = items.filter((w) => w.projectId === filter.projectId)
    if (filter?.missionId) items = items.filter((w) => w.missionId === filter.missionId)
    if (filter?.sessionId) items = items.filter((w) => w.sessionId === filter.sessionId)
    if (filter?.status) items = items.filter((w) => w.status === filter.status)
    if (filter?.cleanupStatus) items = items.filter((w) => w.cleanupStatus === filter.cleanupStatus)
    if (!filter?.includeArchived && !filter?.status) {
      items = items.filter((w) => w.status !== 'archived')
    }
    return items
  }

  deleteWorkspace(workspaceId: string): boolean {
    return this.withImmediateTx(() => {
      const sqlite = this.db?.sqlite
      if (sqlite) {
        const res = sqlite
          .prepare(`DELETE FROM agent_workspaces WHERE workspace_id = ?`)
          .run(workspaceId)
        return res.changes > 0
      }
      const deleted = this.memoryWorkspaces.delete(workspaceId)
      if (deleted) this.persistLegacyAgentWorkspaces()
      return deleted
    })
  }

  bindSession(workspaceId: string, sessionId: string): WorkspaceContext {
    return this.withImmediateTx(() => {
      const updated = this.updateWorkspace(workspaceId, { sessionId })
      const sqlite = this.db?.sqlite
      if (sqlite) {
        sqlite
          .prepare(`UPDATE sessions SET workspace_id = ?, cwd = ?, updated_at = ? WHERE id = ?`)
          .run(workspaceId, updated.workingDirectory, Date.now(), sessionId)
      }
      return updated
    })
  }

  private rowToWorkspace(r: Record<string, unknown>): WorkspaceContext {
    let metadata: Record<string, unknown> | undefined
    if (typeof r.metadata === 'string' && r.metadata.trim()) {
      try {
        metadata = JSON.parse(r.metadata) as Record<string, unknown>
      } catch {
        metadata = undefined
      }
    }
    return freezeWorkspaceContext({
      workspaceId: r.workspace_id as string,
      projectId: r.project_id as string,
      projectName: r.project_name as string,
      parentWorkspaceId: (r.parent_workspace_id as string | null) ?? null,
      sessionId: (r.session_id as string | null) ?? null,
      parentSessionId: (r.parent_session_id as string | null) ?? null,
      agentId: (r.agent_id as string | null) ?? null,
      missionId: (r.mission_id as string | null) ?? null,
      ownerId: (r.owner_id as string | null) ?? null,
      orgId: (r.org_id as string | null) ?? null,
      repositoryPath: r.repository_path as string,
      workingDirectory: r.working_directory as string,
      branch: r.branch as string,
      commitHash: r.commit_hash as string,
      sourceHash: r.source_hash as string,
      evaluatedSourceHash: (r.evaluated_source_hash as string | null) ?? null,
      isolationMode: r.isolation_mode as WorkspaceIsolationMode,
      rolePolicy: r.role_policy as WorkspaceRolePolicy,
      autonomyLevel: (r.autonomy_level as AutonomyLevel | undefined) ?? undefined,
      trustClass: (r.trust_class as WorkloadTrustClass | undefined) ?? undefined,
      provenance:
        typeof metadata?.provenance === 'string'
          ? (metadata.provenance as RepositoryProvenanceKind)
          : undefined,
      isMiraCoreDev: Boolean(r.is_mira_core_dev),
      l5LeaseId: (r.l5_lease_id as string | null) ?? null,
      executionProfile: (r.execution_profile as WorkspaceExecutionProfile) ?? 'trusted-local',
      sandboxVerified: Boolean(r.sandbox_verified),
      status: r.status as WorkspaceLifecycleStatus,
      cleanupStatus: (r.cleanup_status as CleanupStatus) ?? 'none',
      cleanupAttempts: Number(r.cleanup_attempts ?? 0),
      cleanupError: (r.cleanup_error as string | null) ?? null,
      expiresAt: (r.expires_at as number | null) ?? null,
      failureReason: (r.failure_reason as string | null) ?? null,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
      archivedAt: (r.archived_at as number | null) ?? null,
      metadata,
    })
  }
}
