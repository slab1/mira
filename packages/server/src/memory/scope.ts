import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { MiraDB } from '../storage/db.js'

/** Trusted identity facts derived from a persisted session or authenticated owner. */
export interface MemoryScope {
  ownerID: string
  orgID: string | null
  projectID: string | null
  workspaceID: string | null
  sessionID: string | null
}

/** Visibility is explicit; absence of a level never means global access. */
export type MemoryVisibility =
  'session' | 'workspace' | 'project' | 'owner' | 'org' | 'system' | 'quarantined'

export interface ScopedMemoryIdentity extends MemoryScope {
  visibility: MemoryVisibility
}

export interface MemoryReadPredicate {
  sql: string
  params: Array<string | null>
}

export const SYSTEM_MEMORY_SCOPE: MemoryScope = Object.freeze({
  ownerID: '__mira_system__',
  orgID: null,
  projectID: null,
  workspaceID: null,
  sessionID: null,
})

export function workspaceScopeID(cwd: string | null | undefined): string | null {
  if (!cwd?.trim()) return null
  const canonical = resolve(cwd.trim())
  return `workspace:${createHash('sha256').update(canonical).digest('hex')}`
}

export function createSessionMemoryScope(row: {
  id: string
  ownerID: string | null
  orgID?: string | null
  projectID?: string | null
  cwd?: string | null
}): MemoryScope {
  const ownerID = row.ownerID?.trim()
  const sessionID = row.id?.trim()
  if (!ownerID || !sessionID) {
    throw new Error('Memory access requires a persisted session with an explicit owner')
  }
  return {
    ownerID,
    orgID: row.orgID?.trim() || null,
    projectID: row.projectID?.trim() || null,
    workspaceID: workspaceScopeID(row.cwd),
    sessionID,
  }
}

export function createOwnerMemoryScope(ownerID: string, orgID?: string | null): MemoryScope {
  const owner = ownerID.trim()
  if (!owner) throw new Error('Memory access requires an authenticated owner')
  return {
    ownerID: owner,
    orgID: orgID?.trim() || null,
    projectID: null,
    workspaceID: null,
    sessionID: null,
  }
}

export function validateMemoryVisibility(scope: MemoryScope, visibility: MemoryVisibility): void {
  if (!scope.ownerID.trim()) throw new Error('Memory scope ownerID is required')
  if (visibility === 'session' && !scope.sessionID) {
    throw new Error('Session-visible memory requires a sessionID')
  }
  if (visibility === 'workspace' && !scope.workspaceID) {
    throw new Error('Workspace-visible memory requires a workspaceID')
  }
  if (visibility === 'project' && !scope.projectID) {
    throw new Error('Project-visible memory requires a projectID')
  }
  if (visibility === 'org' && !scope.orgID) {
    throw new Error('Org-visible memory requires a verified orgID')
  }
  if (visibility === 'system' && scope.ownerID !== SYSTEM_MEMORY_SCOPE.ownerID) {
    throw new Error('System-visible memory requires the system principal')
  }
  if (visibility === 'quarantined') {
    throw new Error('Quarantined memory cannot be written through the public API')
  }
}

function sameNullable(a: string | null, b: string | null): boolean {
  return a === b
}

/**
 * Check visibility at every read/graph hop. System rows are usable only by the
 * exact system principal; legacy quarantined rows are never returned.
 */
export function canReadMemory(memory: ScopedMemoryIdentity, reader: MemoryScope): boolean {
  if (!reader.ownerID) return false
  if (memory.visibility === 'system') {
    return (
      reader.ownerID === SYSTEM_MEMORY_SCOPE.ownerID &&
      sameMemoryScope(memory, { ...SYSTEM_MEMORY_SCOPE, visibility: 'system' })
    )
  }
  if (memory.visibility === 'quarantined') return false
  switch (memory.visibility) {
    case 'session':
      return (
        memory.ownerID === reader.ownerID &&
        sameNullable(memory.orgID, reader.orgID) &&
        sameNullable(memory.projectID, reader.projectID) &&
        sameNullable(memory.workspaceID, reader.workspaceID) &&
        !!reader.sessionID &&
        memory.sessionID === reader.sessionID
      )
    case 'workspace':
      return (
        memory.ownerID === reader.ownerID &&
        sameNullable(memory.orgID, reader.orgID) &&
        !!reader.workspaceID &&
        memory.workspaceID === reader.workspaceID
      )
    case 'project':
      return (
        memory.ownerID === reader.ownerID &&
        sameNullable(memory.orgID, reader.orgID) &&
        !!reader.projectID &&
        memory.projectID === reader.projectID
      )
    case 'owner':
      return memory.ownerID === reader.ownerID
    case 'org':
      return !!reader.orgID && memory.orgID === reader.orgID
    default:
      return false
  }
}

/** Build a prepared-statement predicate equivalent to canReadMemory for row reads. */
export function memoryReadPredicate(
  reader: MemoryScope,
  visibilityColumn: 'visibility' | 'scope_level' = 'visibility',
): MemoryReadPredicate {
  const column = visibilityColumn === 'scope_level' ? 'scope_level' : 'visibility'
  if (!reader.ownerID) return { sql: '0', params: [] }
  const clauses = [`(${column} = 'owner' AND owner_id = ?)`]
  const params: Array<string | null> = [reader.ownerID]
  if (reader.sessionID) {
    clauses.push(
      `(${column} = 'session' AND owner_id = ? AND org_id IS ? AND project_id IS ? AND workspace_id IS ? AND session_id = ?)`,
    )
    params.push(
      reader.ownerID,
      reader.orgID,
      reader.projectID,
      reader.workspaceID,
      reader.sessionID,
    )
  }
  if (reader.workspaceID) {
    clauses.push(`(${column} = 'workspace' AND owner_id = ? AND org_id IS ? AND workspace_id = ?)`)
    params.push(reader.ownerID, reader.orgID, reader.workspaceID)
  }
  if (reader.projectID) {
    clauses.push(`(${column} = 'project' AND owner_id = ? AND org_id IS ? AND project_id = ?)`)
    params.push(reader.ownerID, reader.orgID, reader.projectID)
  }
  if (reader.orgID) {
    clauses.push(`(${column} = 'org' AND org_id = ?)`)
    params.push(reader.orgID)
  }
  if (
    reader.ownerID === SYSTEM_MEMORY_SCOPE.ownerID &&
    reader.orgID === null &&
    reader.projectID === null &&
    reader.workspaceID === null &&
    reader.sessionID === null
  ) {
    clauses.push(
      `(${column} = 'system' AND owner_id = ? AND org_id IS NULL AND project_id IS NULL AND workspace_id IS NULL AND session_id IS NULL)`,
    )
    params.push(SYSTEM_MEMORY_SCOPE.ownerID)
  }
  return { sql: `(${clauses.join(' OR ')})`, params }
}

export function sameMemoryScope(a: ScopedMemoryIdentity, b: ScopedMemoryIdentity): boolean {
  return (
    a.visibility === b.visibility &&
    a.ownerID === b.ownerID &&
    a.orgID === b.orgID &&
    a.projectID === b.projectID &&
    a.workspaceID === b.workspaceID &&
    a.sessionID === b.sessionID
  )
}

/** Resolve identity from the server-owned session row; never accept scope IDs from tool args. */
export function resolveSessionMemoryScope(db: MiraDB | undefined, sessionID: string): MemoryScope {
  if (!db?.sqlite) throw new Error('Memory access requires a session database')
  const row = db.sqlite
    .prepare('SELECT id, owner_id, org_id, project_id, cwd FROM sessions WHERE id = ?')
    .get(sessionID) as
    | {
        id: string
        owner_id: string | null
        org_id: string | null
        project_id: string | null
        cwd: string | null
      }
    | null
    | undefined
  if (!row) throw new Error('Memory access requires an existing session')
  const scope = createSessionMemoryScope({
    id: row.id,
    ownerID: row.owner_id,
    orgID: row.org_id,
    projectID: row.project_id,
    cwd: row.cwd,
  })
  if (scope.orgID) {
    // Session org metadata is an immutable historical stamp, not proof of
    // current membership. Revalidate before exposing org-shared memory.
    const membership = db.sqlite
      .prepare('SELECT org_id FROM org_members WHERE owner = ?')
      .get(scope.ownerID) as { org_id: string } | undefined
    if (membership?.org_id !== scope.orgID) return { ...scope, orgID: null }
  }
  return scope
}

/**
 * Reader scope for a persisted session, or undefined when the session has no
 * owner (legacy/unauthenticated). Callers treat undefined as "unscoped" and
 * must not fabricate an owner.
 */
export function sessionScopeFromDb(
  db: { sqlite: { prepare(sql: string): { get(...a: unknown[]): unknown } } } | undefined,
  sessionID: string | undefined,
): MemoryScope | undefined {
  if (!db || !sessionID) return undefined
  try {
    const row = db.sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionID) as
      | {
          id: string
          owner_id?: string | null
          org_id?: string | null
          project_id?: string | null
          cwd?: string | null
        }
      | undefined
    if (!row?.owner_id) return undefined
    return createSessionMemoryScope({
      id: row.id,
      ownerID: row.owner_id,
      orgID: row.org_id ?? null,
      projectID: row.project_id ?? null,
      cwd: row.cwd ?? null,
    })
  } catch {
    return undefined
  }
}
