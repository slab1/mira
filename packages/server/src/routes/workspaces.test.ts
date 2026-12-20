import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { mountWorkspacesRoutes } from './workspaces.js'

// Workspace endpoints. Two of these were placeholders or contract mismatches:
//   GET /changes  — returned 4 fields while the web UI renders 12, so agent /
//                   before / verification / snapshot / rollback rendered as
//                   literally "undefined" in the Changes workspace.
//   GET /memory   — returned [] unconditionally, so the Intelligence page's
//                   Memory section never rendered at all.

let db: MiraDB
let server: { stop: (c?: boolean) => void; port: number | undefined }
let BASE: string

beforeEach(async () => {
  db = createDatabase(':memory:')
  await migrate(db)
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountWorkspacesRoutes(app, { db })
  server = Bun.serve({ port: 0, fetch: app.fetch })
  BASE = `http://127.0.0.1:${server.port}`
})

afterEach(() => {
  try {
    server.stop(true)
  } catch {}
})

const seedSession = (id: string, agent: string | null) =>
  db.sqlite
    .prepare(
      `INSERT OR IGNORE INTO sessions (id, title, model, provider, created_at, updated_at, agent)
       VALUES (?,?,?,?,?,?,?)`,
    )
    .run(id, id, 'm', 'p', Date.now(), Date.now(), agent)

/** verification_state lives on jobs (VERIFICATION_STATES_DESIGN §2.2). */
const seedJobVerification = (sessionID: string, state: string) =>
  db.sqlite
    .prepare(
      `INSERT INTO jobs (id, parent_session_id, prompt, status, result, created_at, updated_at, verification_state)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(
      `job_${sessionID}_${state}`,
      sessionID,
      'do the work',
      'completed',
      'ok',
      Date.now(),
      Date.now(),
      state,
    )

const seedSnapshot = (id: string, sessionID: string, path: string, content: string | null) =>
  db.sqlite
    .prepare(
      'INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at) VALUES (?,?,?,?,?,?)',
    )
    .run(id, sessionID, 'msg1', path, content, Date.now())

describe('GET /changes — full contract', () => {
  test('returns every field the Changes UI renders', async () => {
    seedSession('s1', 'reviewer')
    seedJobVerification('s1', 'VERIFIED')
    seedSnapshot('snap1', 's1', '/repo/a.ts', 'before content\n')

    const res = await fetch(`${BASE}/changes`)
    expect(res.status).toBe(200)
    const items = (await res.json()) as Array<Record<string, unknown>>
    expect(items.length).toBe(1)
    const c = items[0]

    // fields the UI declares on ChangeEntry
    for (const key of [
      'id',
      'type',
      'path',
      'diff',
      'agent',
      'before',
      'after',
      'tests',
      'verification',
      'snapshot',
      'rollback',
      'approval',
      'createdAt',
    ]) {
      expect(Object.hasOwn(c, key)).toBe(true)
    }
    // no field may be literally undefined (that is what rendered as "undefined")
    for (const v of Object.values(c)) expect(v).not.toBeUndefined()
  })

  test('joins real agent + verification state from the session', async () => {
    seedSession('s1', 'reviewer')
    seedJobVerification('s1', 'VERIFIED')
    seedSnapshot('snap1', 's1', '/repo/a.ts', 'x\n')
    const items = (await (await fetch(`${BASE}/changes`)).json()) as Array<Record<string, unknown>>
    expect(items[0].agent).toBe('reviewer')
    expect(items[0].verification).toBe('VERIFIED')
  })

  test('"before" is the snapshot content; a created file has empty before', async () => {
    seedSession('s1', null)
    seedSnapshot('snap1', 's1', '/repo/a.ts', 'original body\n')
    seedSnapshot('snap2', 's1', '/repo/new.ts', null) // null = file did not exist
    const items = (await (await fetch(`${BASE}/changes`)).json()) as Array<Record<string, unknown>>
    const updated = items.find((i) => i.id === 'snap1')
    const created = items.find((i) => i.id === 'snap2')
    expect(updated?.before).toBe('original body\n')
    expect(created?.before).toBe('')
    expect(created?.type).toBe('create')
    expect(updated?.type).toBe('update')
  })

  test('unrecorded facts are null, never fabricated', async () => {
    seedSession('s1', null)
    seedSnapshot('snap1', 's1', '/repo/a.ts', 'x\n')
    const items = (await (await fetch(`${BASE}/changes`)).json()) as Array<Record<string, unknown>>
    // no session agent / verification recorded
    expect(items[0].agent).toBeNull()
    expect(items[0].verification).toBeNull()
    // these are genuinely not tracked per snapshot
    expect(items[0].tools).toBeNull()
    expect(items[0].tests).toBeNull()
    expect(items[0].approval).toBeNull()
    // a snapshot always exists → rollback is available
    expect(items[0].rollback).toBe('available')
  })
})

describe('GET /memory — real knowledge entries', () => {
  const seedMemory = (
    id: string,
    tier: string,
    title: string,
    content: string,
    tags: string | null,
    metadata: string | null,
  ) =>
    db.sqlite
      .prepare(
        `INSERT INTO knowledge_entries (id, tier, source, title, content, tags, metadata, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(id, tier, 'user', title, content, tags, metadata, Date.now(), Date.now())

  test('returns stored memories instead of an empty array', async () => {
    seedMemory(
      'k1',
      'procedural',
      'Commit style',
      'Conventional commits.',
      JSON.stringify(['git', 'convention']),
      JSON.stringify({ provenance: 'human-verified', confidence: 0.9 }),
    )
    const res = await fetch(`${BASE}/memory`)
    expect(res.status).toBe(200)
    const items = (await res.json()) as Array<Record<string, unknown>>
    expect(items.length).toBe(1)
    expect(items[0].title).toBe('Commit style')
    expect(items[0].tier).toBe('procedural')
    expect(items[0].content).toBe('Conventional commits.')
    expect(items[0].tags).toEqual(['git', 'convention'])
    expect(items[0].provenance).toBe('human-verified')
    expect(items[0].confidence).toBe(0.9)
  })

  test('empty database → empty array (not an error)', async () => {
    const res = await fetch(`${BASE}/memory`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })

  test('defaults provenance/confidence when metadata is absent', async () => {
    seedMemory('k2', 'semantic', 'T', 'C', null, null)
    const items = (await (await fetch(`${BASE}/memory`)).json()) as Array<Record<string, unknown>>
    expect(items[0].provenance).toBe('unverified')
    expect(items[0].confidence).toBe(0.5)
    expect(items[0].tags).toEqual([])
  })

  test('tier filter is applied', async () => {
    seedMemory('k3', 'episodic', 'E', 'C', null, null)
    seedMemory('k4', 'semantic', 'S', 'C', null, null)
    const items = (await (await fetch(`${BASE}/memory?tier=episodic`)).json()) as Array<
      Record<string, unknown>
    >
    expect(items.length).toBe(1)
    expect(items[0].tier).toBe('episodic')
  })

  test('enforces MemoryScope isolation when ownership is enabled', async () => {
    const scopedApp = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspacesRoutes(scopedApp, {
      db,
      OWNERSHIP_ENABLED: true,
      resolveOwner: (tok) => (tok === 'alice-tok' ? 'alice' : tok === 'bob-tok' ? 'bob' : undefined),
    })
    seedMemory(
      'k-alice',
      'semantic',
      'Alice secret',
      'private',
      null,
      JSON.stringify({
        __scope: {
          scope: { ownerID: 'alice' },
          visibility: 'owner',
        },
      }),
    )
    seedMemory('k-global', 'semantic', 'Shared note', 'public', null, JSON.stringify({}))

    const aliceRes = await scopedApp.fetch(
      new Request('http://x/memory', { headers: { Authorization: 'Bearer alice-tok' } }),
    )
    const aliceItems = (await aliceRes.json()) as Array<{ id: string }>
    expect(aliceItems.map((i) => i.id).sort()).toEqual(['k-alice', 'k-global'])

    const bobRes = await scopedApp.fetch(
      new Request('http://x/memory', { headers: { Authorization: 'Bearer bob-tok' } }),
    )
    const bobItems = (await bobRes.json()) as Array<{ id: string }>
    expect(bobItems.map((i) => i.id)).toEqual(['k-global'])

    const anonRes = await scopedApp.fetch(new Request('http://x/memory'))
    expect(await anonRes.json()).toEqual([])
  })
})

describe('GET /artifacts — real workspace artifacts', () => {
  test('empty database returns empty array', async () => {
    const res = await fetch(`${BASE}/artifacts`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })

  test('aggregates file parts, file snapshots, and research reports with type filtering', async () => {
    const now = Date.now()
    seedSession('s1', 'coder')
    db.sqlite
      .prepare('INSERT INTO messages (id, session_id, role, created_at) VALUES (?,?,?,?)')
      .run('m1', 's1', 'assistant', now)
    db.sqlite
      .prepare(
        `INSERT INTO parts (id, message_id, session_id, type, text, args, created_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        'part-file-1',
        'm1',
        's1',
        'file',
        'console.log(1)',
        JSON.stringify({ name: 'output.ts', mimeType: 'text/typescript', size: 14, kind: 'file' }),
        now + 10,
      )
    seedSnapshot('snap-art-1', 's1', '/repo/main.ts', 'export const x = 1\n')
    db.sqlite
      .prepare(
        `INSERT INTO research_runs (id, session_id, mode, query, status, report_markdown, created_at, updated_at, completed_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        'rr-1',
        's1',
        'deep-investigation',
        'Investigate eval pipeline',
        'completed',
        '# Findings\nAll checks pass.',
        now,
        now + 20,
        now + 20,
      )

    const all = (await (await fetch(`${BASE}/artifacts`)).json()) as Array<Record<string, unknown>>
    expect(all.length).toBe(3)
    expect(all.map((a) => a.type).sort()).toEqual(['file', 'report', 'snapshot'])

    const reports = (await (await fetch(`${BASE}/artifacts?type=report`)).json()) as Array<
      Record<string, unknown>
    >
    expect(reports).toHaveLength(1)
    expect(reports[0].name).toBe('Investigate eval pipeline')
    expect(reports[0].mimeType).toBe('text/markdown')

    const files = (await (await fetch(`${BASE}/artifacts?type=file`)).json()) as Array<
      Record<string, unknown>
    >
    expect(files).toHaveLength(1)
    expect(files[0].name).toBe('output.ts')
    expect(files[0].size).toBe(14)
  })
})

describe('GET /cost — persisted session + mission cost aggregation', () => {
  test('empty database returns zeroed cost payload', async () => {
    const res = await fetch(`${BASE}/cost`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      total: 0,
      tokensIn: 0,
      tokensOut: 0,
      sessions: 0,
      missions: 0,
      breakdown: [],
    })
  })

  test('aggregates session spend, tokens, model breakdown, and mission count', async () => {
    const now = Date.now()
    db.sqlite
      .prepare(
        `INSERT INTO sessions (id, title, model, provider, created_at, updated_at, tokens_in, tokens_out, cost_usd)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run('s-root', 'Main', 'claude-sonnet-4', 'anthropic', now, now, 1000, 500, 0.25)
    db.sqlite
      .prepare(
        `INSERT INTO sessions (id, title, model, provider, parent_id, created_at, updated_at, tokens_in, tokens_out, cost_usd)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('s-child', 'Sub', 'gpt-4o-mini', 'openai', 's-root', now, now, 200, 100, 0.05)
    db.sqlite
      .prepare(
        `INSERT INTO jobs (id, parent_session_id, child_session_id, prompt, status, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run('job-1', 's-root', 's-child', 'run checks', 'completed', now, now)

    const body = (await (await fetch(`${BASE}/cost`)).json()) as {
      total: number
      tokensIn: number
      tokensOut: number
      sessions: number
      missions: number
      breakdown: Array<{ model: string; provider: string; costUSD: number; sessions: number }>
    }

    expect(body.total).toBeCloseTo(0.3, 5)
    expect(body.tokensIn).toBe(1200)
    expect(body.tokensOut).toBe(600)
    expect(body.sessions).toBe(2)
    expect(body.missions).toBe(1)
    expect(body.breakdown).toHaveLength(2)
    expect(body.breakdown[0].model).toBe('claude-sonnet-4')
    expect(body.breakdown[0].costUSD).toBeCloseTo(0.25, 5)
  })
})

describe('GET /missions — real multi-agent mission rollups', () => {
  test('empty database returns empty array', async () => {
    const res = await fetch(`${BASE}/missions`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })

  test('aggregates jobs, child sessions, cost, and worst-case verification state', async () => {
    const now = Date.now()
    db.sqlite
      .prepare(
        `INSERT INTO sessions (id, title, model, provider, agent, created_at, updated_at, tokens_in, tokens_out, cost_usd)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('mission-1', 'Audit auth flow', 'claude-sonnet-4', 'anthropic', 'architect', now, now + 50, 500, 200, 0.12)
    db.sqlite
      .prepare(
        `INSERT INTO sessions (id, title, model, provider, parent_id, created_at, updated_at, tokens_in, tokens_out, cost_usd)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('mission-1-child', 'Inspect tokens', 'claude-sonnet-4', 'anthropic', 'mission-1', now, now + 40, 300, 100, 0.08)
    // Standalone non-mission session should not appear in /missions
    seedSession('standalone-1', null)

    db.sqlite
      .prepare(
        `INSERT INTO jobs (id, parent_session_id, child_session_id, agent, prompt, status, verification_state, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run('j1', 'mission-1', 'mission-1-child', 'reviewer', 'verify jwt', 'completed', 'VERIFIED', now, now + 30)
    db.sqlite
      .prepare(
        `INSERT INTO jobs (id, parent_session_id, agent, prompt, status, verification_state, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run('j2', 'mission-1', 'coder', 'fix guard', 'running', 'PARTIALLY_VERIFIED', now, now + 45)

    const items = (await (await fetch(`${BASE}/missions`)).json()) as Array<Record<string, unknown>>
    expect(items).toHaveLength(1)
    const m = items[0]
    expect(m.id).toBe('mission-1')
    expect(m.title).toBe('Audit auth flow')
    expect(m.status).toBe('running')
    expect(m.verification).toBe('PARTIALLY_VERIFIED')
    expect(m.jobCount).toBe(2)
    expect(m.activeJobs).toBe(1)
    expect(m.completedJobs).toBe(1)
    expect(m.childCount).toBe(1)
    expect(m.costUSD).toBeCloseTo(0.2, 5)
    expect(m.tokensIn).toBe(800)
    expect(m.tokensOut).toBe(300)

    const completedOnly = (await (await fetch(`${BASE}/missions?status=completed`)).json()) as Array<
      Record<string, unknown>
    >
    expect(completedOnly).toEqual([])
  })
})

describe('GET /changes diffs, filters & POST /changes/:id/revert', () => {
  test('computes real unified diffs and after content across created and updated files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-changes-'))
    try {
      const updatedPath = join(dir, 'mod.ts')
      const createdPath = join(dir, 'fresh.ts')
      writeFileSync(updatedPath, 'const a = 1\nconst b = 3\n', 'utf-8')
      writeFileSync(createdPath, 'export const fresh = true\n', 'utf-8')

      const now = Date.now()
      db.sqlite
        .prepare(
          `INSERT INTO sessions (id, title, model, provider, agent, cwd, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run('s-real', 'Real session', 'm', 'p', 'coder', dir, now, now)

      // 1st edit to mod.ts: v0 -> v1
      db.sqlite
        .prepare(
          `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('snap-u1', 's-real', 'm1', updatedPath, 'const a = 0\nconst b = 2\n', now)
      // 2nd edit to mod.ts: v1 -> current on disk
      db.sqlite
        .prepare(
          `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('snap-u2', 's-real', 'm2', updatedPath, 'const a = 1\nconst b = 2\n', now + 10)
      // Newly created file
      db.sqlite
        .prepare(
          `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('snap-c1', 's-real', 'm3', createdPath, null, now + 20)

      const res = await fetch(`${BASE}/changes`)
      expect(res.status).toBe(200)
      const items = (await res.json()) as Array<Record<string, unknown>>
      const u1 = items.find((i) => i.id === 'snap-u1')!
      const u2 = items.find((i) => i.id === 'snap-u2')!
      const c1 = items.find((i) => i.id === 'snap-c1')!

      // Chain resolution: u1's after comes from u2's pre-image
      expect(u1.after).toBe('const a = 1\nconst b = 2\n')
      expect(String(u1.diff)).toContain('-const a = 0')
      expect(String(u1.diff)).toContain('+const a = 1')

      // Latest edit: u2's after comes from on-disk current file
      expect(u2.after).toBe('const a = 1\nconst b = 3\n')
      expect(String(u2.diff)).toContain('-const b = 2')
      expect(String(u2.diff)).toContain('+const b = 3')

      // Created file: never falsely marked '- file deleted'
      expect(c1.type).toBe('create')
      expect(c1.before).toBe('')
      expect(c1.after).toBe('export const fresh = true\n')
      expect(String(c1.diff)).toContain('+export const fresh = true')
      expect(String(c1.diff)).not.toContain('- file deleted')

      // Query filters work
      const onlyCreates = (await (await fetch(`${BASE}/changes?type=create`)).json()) as Array<
        Record<string, unknown>
      >
      expect(onlyCreates.map((i) => i.id)).toEqual(['snap-c1'])

      const searchMod = (await (await fetch(`${BASE}/changes?q=mod.ts`)).json()) as Array<
        Record<string, unknown>
      >
      expect(searchMod).toHaveLength(2)

      // Single GET /changes/:id
      const singleRes = await fetch(`${BASE}/changes/snap-u2`)
      expect(singleRes.status).toBe(200)
      const single = (await singleRes.json()) as Record<string, unknown>
      expect(single.id).toBe('snap-u2')
      expect(single.after).toBe('const a = 1\nconst b = 3\n')

      // POST /changes/:id/revert restores pre-image for updates and removes created files
      const revUpdate = await fetch(`${BASE}/changes/snap-u2/revert`, { method: 'POST' })
      expect(revUpdate.status).toBe(200)
      const revUpdateBody = (await revUpdate.json()) as Record<string, unknown>
      expect(revUpdateBody.ok).toBe(true)
      expect(revUpdateBody.action).toBe('restored')
      expect(readFileSync(updatedPath, 'utf-8')).toBe('const a = 1\nconst b = 2\n')

      const revCreate = await fetch(`${BASE}/changes/snap-c1/revert`, { method: 'POST' })
      expect(revCreate.status).toBe(200)
      const revCreateBody = (await revCreate.json()) as Record<string, unknown>
      expect(revCreateBody.ok).toBe(true)
      expect(revCreateBody.action).toBe('deleted')
      expect(existsSync(createdPath)).toBe(false)

      // Reverted snapshots are removed from /changes
      const afterRevert = (await (await fetch(`${BASE}/changes`)).json()) as Array<
        Record<string, unknown>
      >
      expect(afterRevert.map((i) => i.id)).toEqual(['snap-u1'])

      // Missing ID returns 404
      const missingRes = await fetch(`${BASE}/changes/does-not-exist/revert`, { method: 'POST' })
      expect(missingRes.status).toBe(404)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('enforces viewer RBAC on POST /changes/:id/revert', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-changes-rbac-'))
    try {
      const target = join(dir, 'guarded.ts')
      writeFileSync(target, 'v2\n', 'utf-8')
      const now = Date.now()
      db.sqlite
        .prepare(
          `INSERT INTO sessions (id, title, model, provider, cwd, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .run('s-rbac', 'RBAC', 'm', 'p', dir, now, now)
      db.sqlite
        .prepare(
          `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('snap-rbac', 's-rbac', 'm1', target, 'v1\n', now)

      const rbacApp = new Hono<{ Variables: { requestId: string } }>()
      mountWorkspacesRoutes(rbacApp, {
        db,
        bearerOf: (h) => (h?.startsWith('Bearer ') ? h.slice(7) : ''),
        resolveRole: (tok) => (tok === 'viewer-tok' ? 'viewer' : tok === 'editor-tok' ? 'editor' : undefined),
      })

      const viewerRes = await rbacApp.fetch(
        new Request('http://x/changes/snap-rbac/revert', {
          method: 'POST',
          headers: { Authorization: 'Bearer viewer-tok' },
        }),
      )
      expect(viewerRes.status).toBe(403)
      expect(readFileSync(target, 'utf-8')).toBe('v2\n')

      const editorRes = await rbacApp.fetch(
        new Request('http://x/changes/snap-rbac/revert', {
          method: 'POST',
          headers: { Authorization: 'Bearer editor-tok' },
        }),
      )
      expect(editorRes.status).toBe(200)
      expect(readFileSync(target, 'utf-8')).toBe('v1\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('returns 409 on out-of-order revert unless force: true is passed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-changes-order-'))
    try {
      const file = join(dir, 'seq.ts')
      writeFileSync(file, 'v3\n', 'utf-8')
      const now = Date.now()
      db.sqlite
        .prepare(
          `INSERT INTO sessions (id, title, model, provider, cwd, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .run('s-ord', 'Order', 'm', 'p', dir, now, now)
      db.sqlite
        .prepare(
          `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('snap-o1', 's-ord', 'm1', file, 'v1\n', now)
      db.sqlite
        .prepare(
          `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('snap-o2', 's-ord', 'm2', file, 'v2\n', now + 10)

      const blocked = await fetch(`${BASE}/changes/snap-o1/revert`, { method: 'POST' })
      expect(blocked.status).toBe(409)
      const blockedBody = (await blocked.json()) as Record<string, unknown>
      expect(blockedBody.code).toBe('NEWER_SNAPSHOT_EXISTS')
      expect(blockedBody.newerSnapshotId).toBe('snap-o2')
      expect(readFileSync(file, 'utf-8')).toBe('v3\n')

      const forced = await fetch(`${BASE}/changes/snap-o1/revert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
      expect(forced.status).toBe(200)
      expect(readFileSync(file, 'utf-8')).toBe('v1\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('does not mislabel a snapshot as deleted when a later snapshot has null content and file exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-changes-recreate-'))
    try {
      const file = join(dir, 'recreated.ts')
      writeFileSync(file, 'recreated content\n', 'utf-8')
      const now = Date.now()
      db.sqlite
        .prepare(
          `INSERT INTO sessions (id, title, model, provider, cwd, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .run('s-rec', 'Recreate', 'm', 'p', dir, now, now)
      db.sqlite
        .prepare(
          `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('snap-r1', 's-rec', 'm1', file, 'original content\n', now)
      // Later snapshot recorded file absent pre-recreation (content = null)
      db.sqlite
        .prepare(
          `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('snap-r2', 's-rec', 'm2', file, null, now + 10)

      const items = (await (await fetch(`${BASE}/changes`)).json()) as Array<Record<string, unknown>>
      const r1 = items.find((i) => i.id === 'snap-r1')!
      expect(r1.after).toBe('recreated content\n')
      expect(String(r1.diff)).toContain('+recreated content')
      expect(String(r1.diff)).not.toContain('+++ /dev/null')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})


