import { describe, expect, test } from 'bun:test'
import {
  canReadMemory,
  createSessionMemoryScope,
  sameMemoryScope,
  SYSTEM_MEMORY_SCOPE,
  validateMemoryVisibility,
  workspaceScopeID,
} from './scope.js'
import { createDatabase, migrate } from '../storage/db.js'

const alice = createSessionMemoryScope({
  id: 's-alice-1',
  ownerID: 'alice',
  orgID: 'org-1',
  projectID: 'project-1',
  cwd: '/work/project-1',
})

const aliceOtherSession = createSessionMemoryScope({
  id: 's-alice-2',
  ownerID: 'alice',
  orgID: 'org-1',
  projectID: 'project-1',
  cwd: '/work/project-1',
})

const bob = createSessionMemoryScope({
  id: 's-bob-1',
  ownerID: 'bob',
  orgID: 'org-1',
  projectID: 'project-1',
  cwd: '/work/project-1',
})

const memory = (
  scope: typeof alice,
  visibility: 'session' | 'workspace' | 'project' | 'owner' | 'org',
) => ({
  ...scope,
  visibility,
})

describe('memory scope contract', () => {
  test('session memories require the exact trusted owner, org, project, workspace, and session', () => {
    expect(canReadMemory(memory(alice, 'session'), alice)).toBe(true)
    expect(canReadMemory(memory(alice, 'session'), aliceOtherSession)).toBe(false)
    expect(canReadMemory(memory(alice, 'session'), bob)).toBe(false)
  })

  test('workspace and project visibility require explicit matching owner-bound scope', () => {
    expect(canReadMemory(memory(alice, 'workspace'), aliceOtherSession)).toBe(true)
    expect(canReadMemory(memory(alice, 'workspace'), bob)).toBe(false)
    expect(canReadMemory(memory(alice, 'project'), aliceOtherSession)).toBe(true)
    expect(canReadMemory(memory(alice, 'project'), bob)).toBe(false)
  })

  test('org visibility requires a verified matching org, while owner visibility stays owner-private', () => {
    expect(canReadMemory(memory(alice, 'org'), bob)).toBe(true)
    expect(canReadMemory(memory(alice, 'owner'), bob)).toBe(false)
    const otherOrg = createSessionMemoryScope({
      id: 's-carol',
      ownerID: 'carol',
      orgID: 'org-2',
      projectID: null,
      cwd: null,
    })
    expect(canReadMemory(memory(alice, 'org'), otherOrg)).toBe(false)
  })

  test('system and quarantined records are never user-readable', () => {
    const system = { ...SYSTEM_MEMORY_SCOPE, visibility: 'system' as const }
    const legacy = {
      ...SYSTEM_MEMORY_SCOPE,
      ownerID: '',
      visibility: 'quarantined' as const,
    }
    expect(canReadMemory(system, alice)).toBe(false)
    expect(canReadMemory(legacy, alice)).toBe(false)
  })

  test('missing owner/session and underspecified wider scopes fail closed', () => {
    expect(() => createSessionMemoryScope({ id: 'legacy', ownerID: null })).toThrow(
      /explicit owner/,
    )
    expect(() => validateMemoryVisibility({ ...alice, sessionID: null }, 'session')).toThrow(
      /sessionID/,
    )
    expect(() => validateMemoryVisibility({ ...alice, workspaceID: null }, 'workspace')).toThrow(
      /workspaceID/,
    )
    expect(() => validateMemoryVisibility({ ...alice, projectID: null }, 'project')).toThrow(
      /projectID/,
    )
    expect(() => validateMemoryVisibility({ ...alice, orgID: null }, 'org')).toThrow(/orgID/)
  })

  test('workspace identifiers are deterministic but do not expose paths', () => {
    const workspace = workspaceScopeID('/work/project-1')
    expect(workspace).toBe(workspaceScopeID('/work/project-1'))
    expect(workspace).toMatch(/^workspace:[a-f0-9]{64}$/)
    expect(workspace).not.toContain('/work/project-1')
  })

  test('persisted session org scope is revalidated against live membership', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    const now = Date.now()
    db.sqlite
      .prepare(
        'INSERT INTO sessions (id, owner_id, org_id, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('member-session', 'alice', 'org-1', '/work/project-1', now, now)
    db.sqlite
      .prepare('INSERT INTO org_members (org_id, owner, role, created_at) VALUES (?, ?, ?, ?)')
      .run('org-1', 'alice', 'member', now)

    const { resolveSessionMemoryScope } = await import('./scope.js')
    expect(resolveSessionMemoryScope(db, 'member-session').orgID).toBe('org-1')

    db.sqlite.prepare('DELETE FROM org_members WHERE owner = ?').run('alice')
    expect(resolveSessionMemoryScope(db, 'member-session').orgID).toBeNull()
    db.sqlite.close()
  })

  test('scope identity comparison includes every dimension and the visibility level', () => {
    expect(sameMemoryScope(memory(alice, 'session'), memory(alice, 'session'))).toBe(true)
    expect(sameMemoryScope(memory(alice, 'session'), memory(aliceOtherSession, 'session'))).toBe(
      false,
    )
    expect(sameMemoryScope(memory(alice, 'session'), memory(alice, 'workspace'))).toBe(false)
  })
})
