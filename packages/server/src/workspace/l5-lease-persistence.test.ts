import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase, migrate } from '../storage/db.js'
import {
  attachL5LeaseStore,
  authorizeAndIssueL5Lease,
  getL5Lease,
  listL5LeaseAudit,
  resetL5LeaseStoreForTests,
  revokeL5Lease,
  verifyL5LeaseActive,
} from './credential-broker.js'
import { WorkspaceAuthorizationError } from './errors.js'

const ENV_KEYS = ['MIRA_L5_DEV_ENABLED', 'MIRA_MAINTAINER_TOKEN', 'MIRA_ADMIN_TOKEN', 'MIRA_TOKEN'] as const
let savedEnv: Record<string, string | undefined> = {}
let tempDir = ''

function openDbAt(dbPath: string) {
  return createDatabase(dbPath)
}

describe('SEC-2: Persistent SQLite L5 maintainer leases & revocation', () => {
  beforeEach(() => {
    savedEnv = {}
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    process.env.MIRA_L5_DEV_ENABLED = '1'
    process.env.MIRA_MAINTAINER_TOKEN = 'maint-secret-token'
    tempDir = mkdtempSync(join(tmpdir(), 'mira-l5-lease-test-'))
    resetL5LeaseStoreForTests({ clearMemory: true })
  })

  afterEach(() => {
    resetL5LeaseStoreForTests({ clearMemory: true })
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {}
  })

  test('SEC2-01 & SEC2-03: revoked lease and audit trail survive simulated server restart', async () => {
    const dbPath = join(tempDir, 'mira.db')
    const db1 = openDbAt(dbPath)
    await migrate(db1)
    attachL5LeaseStore(db1)

    const lease = authorizeAndIssueL5Lease({
      maintainerToken: 'maint-secret-token',
      actorId: 'alice',
      actorRole: 'maintainer',
      branch: 'mira/dev-sec2',
      sessionId: 'sess-alpha',
      capabilities: ['mira-core-dev', 'worktree-write'],
    })
    expect(lease.grantingAuthority).toBe('maintainer-token')
    expect(verifyL5LeaseActive(lease.leaseId, { branch: 'mira/dev-sec2', sessionId: 'sess-alpha' }).leaseId).toBe(
      lease.leaseId,
    )

    expect(revokeL5Lease(lease.leaseId, 'incident-42', 'op-bob')).toBe(true)
    db1.sqlite.close()

    // Simulate full process restart: clear in-memory state and reopen SQLite DB.
    resetL5LeaseStoreForTests({ clearMemory: true })
    const db2 = openDbAt(dbPath)
    attachL5LeaseStore(db2)

    expect(() => verifyL5LeaseActive(lease.leaseId)).toThrow(WorkspaceAuthorizationError)
    const persisted = getL5Lease(lease.leaseId)
    expect(persisted?.revoked).toBe(true)
    expect(persisted?.revokedBy).toBe('op-bob')
    expect(persisted?.revokedReason).toBe('incident-42')
    expect(persisted?.actorId).toBe('alice')
    expect(persisted?.capabilities).toEqual(['mira-core-dev', 'worktree-write'])

    const audit = listL5LeaseAudit(lease.leaseId)
    expect(audit.map((a) => a.eventType)).toEqual(['issued', 'revoked'])
    expect(audit[1]?.actorId).toBe('op-bob')
    expect(audit[1]?.reason).toBe('incident-42')
    db2.sqlite.close()
  })

  test('SEC2-02: expired lease stays expired and audited after restart', async () => {
    const dbPath = join(tempDir, 'mira-exp.db')
    const db1 = openDbAt(dbPath)
    await migrate(db1)
    attachL5LeaseStore(db1)

    const lease = authorizeAndIssueL5Lease({
      maintainerToken: 'maint-secret-token',
      actorId: 'alice',
      branch: 'mira/dev-expire',
      ttlMs: 1000,
    })
    // Force expiry timestamp into the past in SQLite
    db1.sqlite
      .prepare('UPDATE l5_maintainer_leases SET expires_at = ? WHERE lease_id = ?')
      .run(Date.now() - 5000, lease.leaseId)

    expect(() => verifyL5LeaseActive(lease.leaseId)).toThrow(/expired/i)
    db1.sqlite.close()

    resetL5LeaseStoreForTests({ clearMemory: true })
    const db2 = openDbAt(dbPath)
    attachL5LeaseStore(db2)
    expect(() => verifyL5LeaseActive(lease.leaseId)).toThrow(/expired/i)
    expect(getL5Lease(lease.leaseId)?.revoked).toBe(true)
    expect(listL5LeaseAudit(lease.leaseId).some((a) => a.eventType === 'expired')).toBe(true)
    db2.sqlite.close()
  })

  test('SEC2-04: fails closed when attached SQLite DB is unavailable or corrupted', async () => {
    const dbPath = join(tempDir, 'mira-broken.db')
    const db = openDbAt(dbPath)
    await migrate(db)
    attachL5LeaseStore(db)

    const lease = authorizeAndIssueL5Lease({
      maintainerToken: 'maint-secret-token',
      actorId: 'alice',
      branch: 'mira/dev-broken',
    })
    // Drop the lease table to simulate DB unavailability / schema failure
    db.sqlite.exec('DROP TABLE l5_maintainer_leases')

    expect(() => verifyL5LeaseActive(lease.leaseId)).toThrow(WorkspaceAuthorizationError)
    expect(() =>
      authorizeAndIssueL5Lease({
        maintainerToken: 'maint-secret-token',
        actorId: 'alice',
        branch: 'mira/dev-broken2',
      }),
    ).toThrow(WorkspaceAuthorizationError)
    expect(() => revokeL5Lease(lease.leaseId, 'test')).toThrow(WorkspaceAuthorizationError)
    db.sqlite.close()
  })

  test('SEC2-05: rejects replaying a scoped lease against another branch or session', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    attachL5LeaseStore(db)

    const lease = authorizeAndIssueL5Lease({
      maintainerToken: 'maint-secret-token',
      actorId: 'alice',
      branch: 'mira/dev-one',
      sessionId: 'sess-one',
    })

    expect(() => verifyL5LeaseActive(lease.leaseId, { branch: 'mira/dev-two' })).toThrow(
      /branch mismatch/i,
    )
    expect(() =>
      verifyL5LeaseActive(lease.leaseId, { branch: 'mira/dev-one', sessionId: 'sess-two' }),
    ).toThrow(/session mismatch/i)
    expect(verifyL5LeaseActive(lease.leaseId, { branch: 'mira/dev-one', sessionId: 'sess-one' }).leaseId).toBe(
      lease.leaseId,
    )
    db.sqlite.close()
  })

  test('SEC2-06: concurrent revoke prevents subsequent verify', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    attachL5LeaseStore(db)

    const lease = authorizeAndIssueL5Lease({
      maintainerToken: 'maint-secret-token',
      actorId: 'alice',
      branch: 'mira/dev-race',
    })

    revokeL5Lease(lease.leaseId, 'race-revoke', 'sec-ops')
    const results = await Promise.allSettled([
      Promise.resolve().then(() => verifyL5LeaseActive(lease.leaseId)),
      Promise.resolve().then(() => verifyL5LeaseActive(lease.leaseId)),
    ])
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    db.sqlite.close()
  })

  test('SEC2-07: idempotent migration on legacy DB preserves existing tables', async () => {
    const dbPath = join(tempDir, 'legacy.db')
    const db = openDbAt(dbPath)
    db.sqlite.exec('CREATE TABLE legacy_marker (id TEXT PRIMARY KEY); INSERT INTO legacy_marker VALUES (\'ok\');')

    attachL5LeaseStore(db)
    // Calling attach twice must remain idempotent
    attachL5LeaseStore(db)

    const row = db.sqlite.prepare('SELECT id FROM legacy_marker WHERE id = ?').get('ok') as
      | { id: string }
      | undefined
    expect(row?.id).toBe('ok')
    expect(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='l5_maintainer_leases'").get()).toBeTruthy()
    db.sqlite.close()
  })

  test('SEC2-08: two independent SQLite connections observe revoked lease immediately and closed DB fails closed', async () => {
    const dbPath = join(tempDir, 'multi-conn.db')
    const writer = openDbAt(dbPath)
    const reader = openDbAt(dbPath)
    attachL5LeaseStore(writer)
    const lease = authorizeAndIssueL5Lease({
      maintainerToken: 'maint-secret-token',
      actorId: 'alice',
      branch: 'mira/dev-multi',
    })

    // Revoke via writer connection, verify reader connection sees revocation
    revokeL5Lease(lease.leaseId, 'multi-conn-revoke', 'sec-ops')
    attachL5LeaseStore(reader)
    expect(() => verifyL5LeaseActive(lease.leaseId)).toThrow(/revoked/i)

    // Closed DB must fail closed (never fall back to in-memory cache)
    reader.sqlite.close()
    expect(() => verifyL5LeaseActive(lease.leaseId)).toThrow()
    writer.sqlite.close()
  })

  test('SEC2-09: omitting scope on a scoped lease fails closed and ToolRegistry.execute blocks cross-branch/session replay', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    attachL5LeaseStore(db)

    const lease = authorizeAndIssueL5Lease({
      maintainerToken: 'maint-secret-token',
      actorId: 'alice',
      branch: 'mira/dev-bound',
      sessionId: 'sess-bound',
    })

    // Omitting scope on a bound lease must fail closed
    expect(() => verifyL5LeaseActive(lease.leaseId)).toThrow(/branch mismatch/i)
    expect(() => verifyL5LeaseActive(lease.leaseId, { branch: 'mira/dev-bound' })).toThrow(
      /session mismatch/i,
    )
    expect(
      verifyL5LeaseActive(lease.leaseId, { branch: 'mira/dev-bound', sessionId: 'sess-bound' })
        .leaseId,
    ).toBe(lease.leaseId)

    // ToolRegistry.execute must deny cross-session and cross-branch replay
    const { ToolRegistry } = await import('../tools/registry.js')
    const { Bus } = await import('../bus/index.js')
    const { PermissionManager } = await import('../permission/index.js')
    const { z } = await import('zod')
    const reg = new ToolRegistry({
      db,
      bus: new Bus(),
      permissions: new PermissionManager({ '*': 'allow' }),
      gateway: {
        stream: () => Promise.resolve((async function* () {})()),
        complete: async () => ({ text: '' }),
        summarize: async () => '',
        listModels: async () => [],
        stats: () => ({
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUSD: 0,
          avgLatencyMs: 0,
          byModel: {},
        }),
      },
    })
    reg.register({
      name: 'noop',
      description: 'noop',
      category: 'other',
      schema: z.object({}),
      execute: async () => 'ok',
    })

    const baseWs = {
      workspaceId: 'ws-l5',
      projectId: 'p1',
      projectName: 'Mira',
      repositoryPath: tempDir,
      workingDirectory: tempDir,
      branch: 'mira/dev-bound',
      isolationMode: 'worktree',
      rolePolicy: 'writable',
      status: 'active',
      autonomyLevel: 'L5',
      trustClass: 'trusted-local',
      executionProfile: 'trusted-local',
      isMiraCoreDev: true,
      l5LeaseId: lease.leaseId,
      sessionId: 'sess-bound',
      metadata: {},
    } as never

    await expect(
      reg.execute('noop', {}, {
        sessionID: 'sess-other',
        messageID: 'm1',
        signal: new AbortController().signal,
        cwd: tempDir,
        workspaceContext: baseWs,
      }),
    ).rejects.toThrow(/session mismatch/i)

    await expect(
      reg.execute('noop', {}, {
        sessionID: 'sess-bound',
        messageID: 'm2',
        signal: new AbortController().signal,
        cwd: tempDir,
        workspaceContext: { ...(baseWs as object), branch: 'mira/dev-other' } as never,
      }),
    ).rejects.toThrow(/branch mismatch/i)

    db.sqlite.close()
  })

  test('SEC2-10: GET /workspaces/mira-dev requires maintainer auth and lists active/revoked L5 leases', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    const { WorkspaceManager } = await import('./manager.js')
    const { mountWorkspaceRoutes } = await import('../routes/workspace.js')
    const { Hono } = await import('hono')

    const mgr = new WorkspaceManager({ db, registryDir: tempDir })
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, {
      db,
      workspaceManager: mgr,
      resolveOwner: (t) => (t === 'maint-secret-token' ? 'alice' : t === 'viewer-tok' ? 'bob' : undefined),
      resolveRole: (t) => (t === 'maint-secret-token' ? 'maintainer' : t === 'viewer-tok' ? 'viewer' : 'viewer'),
    })

    const unauth = await app.request('/workspaces/mira-dev')
    expect(unauth.status).toBe(403)

    const viewer = await app.request('/workspaces/mira-dev', {
      headers: { Authorization: 'Bearer viewer-tok' },
    })
    expect(viewer.status).toBe(403)

    const created = mgr.createMiraDevWorkspace({
      maintainerToken: 'maint-secret-token',
      actorId: 'alice',
      actorRole: 'maintainer',
      branch: 'mira/dev-list',
      sessionId: 'sess-list',
    })

    const listed = await app.request('/workspaces/mira-dev', {
      headers: { Authorization: 'Bearer maint-secret-token' },
    })
    expect(listed.status).toBe(200)
    const listedBody = (await listed.json()) as {
      ok: boolean
      count: number
      leases: Array<{ leaseId: string; branch: string; workspaceId: string | null; revoked: boolean }>
    }
    expect(listedBody.ok).toBe(true)
    expect(listedBody.count).toBe(1)
    expect(listedBody.leases[0]?.leaseId).toBe(created.lease.leaseId)
    expect(listedBody.leases[0]?.workspaceId).toBe(created.workspace.workspaceId)
    expect(listedBody.leases[0]?.revoked).toBe(false)

    const revRes = await app.request(
      `/workspaces/mira-dev/${encodeURIComponent(created.workspace.workspaceId)}/revoke`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer maint-secret-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'done' }),
      },
    )
    expect(revRes.status).toBe(200)

    const activeAfter = await app.request('/workspaces/mira-dev', {
      headers: { Authorization: 'Bearer maint-secret-token' },
    })
    expect(((await activeAfter.json()) as { count: number }).count).toBe(0)

    const allAfter = await app.request('/workspaces/mira-dev?all=1', {
      headers: { Authorization: 'Bearer maint-secret-token' },
    })
    const allBody = (await allAfter.json()) as {
      count: number
      leases: Array<{ revoked: boolean; revokedReason?: string }>
    }
    expect(allBody.count).toBe(1)
    expect(allBody.leases[0]?.revoked).toBe(true)
    expect(allBody.leases[0]?.revokedReason).toBe('done')

    db.sqlite.close()
  })
})

