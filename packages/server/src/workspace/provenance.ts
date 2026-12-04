/**
 * Workspace Provenance & Tree Hashing
 * Provides deterministic SHA-256 directory/patch hashing and durable provenance
 * records for allocation, transitions, evaluation, review snapshots, and promotion.
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiraDB } from '../storage/db.js'
import type { ProvenanceEvent, WorkspaceLifecycleStatus } from './context.js'

const HASH_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.turbo',
  'coverage',
  '.mira',
  'data',
  '.mira-test-workspaces',
  'workspaces',
])

export function computePatchHash(patch: string): string {
  return createHash('sha256').update(patch, 'utf-8').digest('hex')
}

export function computeDirectoryHash(rootDir: string): string {
  const hash = createHash('sha256')
  const resolvedRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir)
  if (!fs.existsSync(resolvedRoot)) {
    return hash.update('__missing__').digest('hex')
  }

  const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep
  const files: string[] = []

  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (HASH_IGNORED_DIRS.has(entry.name)) continue
      const fullPath = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(fullPath)
          if (real !== resolvedRoot && !real.startsWith(rootWithSep)) continue
        } catch {
          continue
        }
      }
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile()) {
        files.push(fullPath)
      }
    }
  }

  walk(resolvedRoot)
  files.sort((a, b) => a.localeCompare(b))

  for (const file of files) {
    const rel = path.relative(resolvedRoot, file).split(path.sep).join('/')
    try {
      const content = fs.readFileSync(file)
      hash.update(`F:${rel}:${content.byteLength}\0`)
      hash.update(content)
      hash.update('\0')
    } catch {
      hash.update(`U:${rel}\0`)
    }
  }

  return hash.digest('hex')
}

export class WorkspaceProvenanceStore {
  private memoryEvents: ProvenanceEvent[] = []

  constructor(private readonly db?: MiraDB) {}

  record(input: {
    workspaceId: string
    projectId: string
    eventType: ProvenanceEvent['eventType']
    fromStatus?: WorkspaceLifecycleStatus | null
    toStatus?: WorkspaceLifecycleStatus | null
    actorId?: string | null
    commitHash?: string | null
    sourceHash?: string | null
    patchHash?: string | null
    evidence?: Record<string, unknown> | null
    note?: string | null
    createdAt?: number
  }): ProvenanceEvent {
    const event: ProvenanceEvent = {
      id: `prov_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      eventType: input.eventType,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      actorId: input.actorId ?? null,
      commitHash: input.commitHash ?? null,
      sourceHash: input.sourceHash ?? null,
      patchHash: input.patchHash ?? null,
      evidence: input.evidence ?? null,
      note: input.note ?? null,
      createdAt: input.createdAt ?? Date.now(),
    }

    const sqlite = this.db?.sqlite
    if (sqlite) {
      sqlite
        .prepare(
          `INSERT INTO workspace_provenance
             (id, workspace_id, project_id, event_type, from_status, to_status, actor_id, commit_hash, source_hash, patch_hash, evidence, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.id,
          event.workspaceId,
          event.projectId,
          event.eventType,
          event.fromStatus ?? null,
          event.toStatus ?? null,
          event.actorId ?? null,
          event.commitHash ?? null,
          event.sourceHash ?? null,
          event.patchHash ?? null,
          event.evidence ? JSON.stringify(event.evidence) : null,
          event.note ?? null,
          event.createdAt,
        )
    } else {
      this.memoryEvents.push(event)
    }

    return event
  }

  listForWorkspace(workspaceId: string): ProvenanceEvent[] {
    const sqlite = this.db?.sqlite
    if (sqlite) {
      const rows = sqlite
        .prepare(
          `SELECT * FROM workspace_provenance WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC`,
        )
        .all(workspaceId) as Record<string, unknown>[]
      return rows.map((r) => this.rowToEvent(r))
    }
    return this.memoryEvents.filter((e) => e.workspaceId === workspaceId)
  }

  listForProject(projectId: string): ProvenanceEvent[] {
    const sqlite = this.db?.sqlite
    if (sqlite) {
      const rows = sqlite
        .prepare(
          `SELECT * FROM workspace_provenance WHERE project_id = ? ORDER BY created_at ASC, rowid ASC`,
        )
        .all(projectId) as Record<string, unknown>[]
      return rows.map((r) => this.rowToEvent(r))
    }
    return this.memoryEvents.filter((e) => e.projectId === projectId)
  }

  private rowToEvent(r: Record<string, unknown>): ProvenanceEvent {
    let evidence: Record<string, unknown> | null = null
    if (typeof r.evidence === 'string' && r.evidence.trim()) {
      try {
        evidence = JSON.parse(r.evidence) as Record<string, unknown>
      } catch {
        evidence = null
      }
    }
    return {
      id: r.id as string,
      workspaceId: r.workspace_id as string,
      projectId: r.project_id as string,
      eventType: r.event_type as ProvenanceEvent['eventType'],
      fromStatus: (r.from_status as WorkspaceLifecycleStatus | null) ?? null,
      toStatus: (r.to_status as WorkspaceLifecycleStatus | null) ?? null,
      actorId: (r.actor_id as string | null) ?? null,
      commitHash: (r.commit_hash as string | null) ?? null,
      sourceHash: (r.source_hash as string | null) ?? null,
      patchHash: (r.patch_hash as string | null) ?? null,
      evidence,
      note: (r.note as string | null) ?? null,
      createdAt: r.created_at as number,
    }
  }
}
