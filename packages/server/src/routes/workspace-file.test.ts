import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { mountWorkspaceRoutes } from './workspace.js'
import { mountWorkspacesRoutes } from './workspaces.js'

let db: MiraDB
let server: { stop: (c?: boolean) => void; port: number | undefined }
let BASE: string
let workDir: string
let outsideDir: string

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'mira-ws-test-'))
  outsideDir = mkdtempSync(join(tmpdir(), 'mira-ws-outside-'))
  mkdirSync(join(workDir, 'src'), { recursive: true })
  writeFileSync(join(workDir, 'src/hello.ts'), 'export const greet = () => "hi"\n', 'utf-8')
  writeFileSync(join(workDir, '.env'), 'SECRET=topsecret\n', 'utf-8')
  writeFileSync(join(workDir, '.env.example'), 'SECRET=\n', 'utf-8')
  writeFileSync(join(workDir, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]))
  writeFileSync(join(outsideDir, 'leak.txt'), 'nope\n', 'utf-8')

  db = createDatabase(':memory:')
  await migrate(db)
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountWorkspaceRoutes(app, { db })
  mountWorkspacesRoutes(app, { db })
  server = Bun.serve({ port: 0, fetch: app.fetch })
  BASE = `http://127.0.0.1:${server.port}`
})

afterEach(() => {
  try {
    server.stop(true)
  } catch {}
  try {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  } catch {}
})

describe('Workspace file & git-status routes', () => {
  test('GET /workspace/file reads allowed text files inside workspace', async () => {
    const res = await fetch(
      `${BASE}/workspace/file?cwd=${encodeURIComponent(workDir)}&path=${encodeURIComponent('src/hello.ts')}`,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.ok).toBe(true)
    expect(body.content).toContain('export const greet')
    expect(body.binary).toBe(false)
    expect(body.lines).toBe(2)
  })

  test('GET /workspace/file allows .env.example but blocks .env and traversal', async () => {
    const exampleRes = await fetch(
      `${BASE}/workspace/file?cwd=${encodeURIComponent(workDir)}&path=.env.example`,
    )
    expect(exampleRes.status).toBe(200)

    const envRes = await fetch(
      `${BASE}/workspace/file?cwd=${encodeURIComponent(workDir)}&path=.env`,
    )
    expect(envRes.status).toBe(403)

    const travRes = await fetch(
      `${BASE}/workspace/file?cwd=${encodeURIComponent(workDir)}&path=${encodeURIComponent('../leak.txt')}`,
    )
    expect(travRes.status).toBe(400)

    const gitRes = await fetch(
      `${BASE}/workspace/file?cwd=${encodeURIComponent(workDir)}&path=${encodeURIComponent('.git/config')}`,
    )
    expect(gitRes.status).toBe(403)
  })

  test('GET /workspace/file detects binary files without dumping raw bytes', async () => {
    const res = await fetch(
      `${BASE}/workspace/file?cwd=${encodeURIComponent(workDir)}&path=binary.bin`,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.binary).toBe(true)
    expect(body.content).toBeNull()
  })

  test('GET /workspace/file blocks symlinks escaping workspace root', async () => {
    symlinkSync(join(outsideDir, 'leak.txt'), join(workDir, 'escape.txt'))
    const res = await fetch(
      `${BASE}/workspace/file?cwd=${encodeURIComponent(workDir)}&path=escape.txt`,
    )
    expect(res.status).toBe(403)
  })

  test('PUT and POST /workspace/file write/create files and record snapshots for /changes', async () => {
    // Update existing file
    const putRes = await fetch(`${BASE}/workspace/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cwd: workDir,
        path: 'src/hello.ts',
        content: 'export const greet = () => "updated"\n',
      }),
    })
    expect(putRes.status).toBe(200)
    const putBody = (await putRes.json()) as any
    expect(putBody.ok).toBe(true)
    expect(putBody.created).toBe(false)
    expect(typeof putBody.snapshotId).toBe('string')
    expect(readFileSync(join(workDir, 'src/hello.ts'), 'utf-8')).toContain('updated')

    // Create new file via POST
    const postRes = await fetch(`${BASE}/workspace/file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cwd: workDir,
        path: 'src/nested/newFile.ts',
        content: 'export const n = 1\n',
      }),
    })
    expect(postRes.status).toBe(200)
    const postBody = (await postRes.json()) as any
    expect(postBody.created).toBe(true)

    // POST on existing file fails with 409
    const conflictRes = await fetch(`${BASE}/workspace/file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cwd: workDir,
        path: 'src/nested/newFile.ts',
        content: 'overwrite?',
      }),
    })
    expect(conflictRes.status).toBe(409)

    // Verify /changes captured both browser edit snapshots
    const changesRes = await fetch(`${BASE}/changes`)
    expect(changesRes.status).toBe(200)
    const changes = (await changesRes.json()) as Array<Record<string, unknown>>
    expect(changes.length).toBeGreaterThanOrEqual(2)
  })

  test('GET /workspace/git-status returns structured status on git and non-git dirs', async () => {
    const nonGitRes = await fetch(`${BASE}/workspace/git-status?cwd=${encodeURIComponent(workDir)}`)
    expect(nonGitRes.status).toBe(200)
    const nonGit = (await nonGitRes.json()) as any
    expect(nonGit.isGitRepo).toBe(false)
    expect(nonGit.files).toEqual({})

    Bun.spawnSync(['git', 'init'], { cwd: workDir })
    const gitRes = await fetch(`${BASE}/workspace/git-status?cwd=${encodeURIComponent(workDir)}`)
    expect(gitRes.status).toBe(200)
    const gitBody = (await gitRes.json()) as any
    expect(gitBody.isGitRepo).toBe(true)
    expect(gitBody.files['src/hello.ts']).toBe('?')
  })
})

describe('Workspace file routes multi-tenant ownership', () => {
  test('denies cross-owner access across tree, file read/write/create, and git-status while allowing owner and same-org', async () => {
    const { WorkspaceManager } = await import('../workspace/manager.js')
    const tenantDb = createDatabase(':memory:')
    await migrate(tenantDb)
    const regDir = mkdtempSync(join(tmpdir(), 'mira-ws-reg-'))
    const bobDir = mkdtempSync(join(tmpdir(), 'mira-ws-bob-'))
    const bobSubDir = join(bobDir, 'sub')
    const aliceDir = mkdtempSync(join(tmpdir(), 'mira-ws-alice-'))
    mkdirSync(bobSubDir, { recursive: true })
    writeFileSync(join(bobDir, 'secret.txt'), 'bob-only\n', 'utf-8')
    writeFileSync(join(bobSubDir, 'nested.txt'), 'bob-sub\n', 'utf-8')

    const manager = new WorkspaceManager({ db: tenantDb, registryDir: regDir })
    const bobProj = manager.registerProject({
      id: 'proj-bob',
      name: 'Bob Project',
      repoPath: bobDir,
      ownerId: 'bob',
      orgId: 'org-bob',
    })
    manager.registerProject({
      id: 'proj-alice',
      name: 'Alice Project',
      repoPath: aliceDir,
      ownerId: 'alice',
      orgId: 'org-alice',
    })

    const tokens: Record<string, { owner: string; org: string }> = {
      'tok-alice': { owner: 'alice', org: 'org-alice' },
      'tok-bob': { owner: 'bob', org: 'org-bob' },
      'tok-carol': { owner: 'carol', org: 'org-bob' },
    }
    const tenantApp = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(tenantApp, {
      db: tenantDb,
      workspaceManager: manager,
      resolveOwner: (t) => tokens[t]?.owner,
      orgOfOwner: (o) => Object.values(tokens).find((v) => v.owner === o)?.org,
      resolveRole: () => 'operator',
      OWNERSHIP_ENABLED: true,
    })
    const tenantSrv = Bun.serve({ port: 0, fetch: tenantApp.fetch })
    const tenantBase = `http://127.0.0.1:${tenantSrv.port}`

    try {
      const auth = (tok: string) => ({ Authorization: `Bearer ${tok}` })

      // Alice denied across all 5 endpoints on Bob's project (by projectId, path, and subdir)
      expect(
        (await fetch(`${tenantBase}/workspace/tree?projectId=${bobProj.id}`, { headers: auth('tok-alice') })).status,
      ).toBe(403)
      expect(
        (await fetch(`${tenantBase}/workspace/file?projectId=${bobProj.id}&path=secret.txt`, { headers: auth('tok-alice') })).status,
      ).toBe(403)
      expect(
        (await fetch(`${tenantBase}/workspace/file?cwd=${encodeURIComponent(bobSubDir)}&path=nested.txt`, { headers: auth('tok-alice') })).status,
      ).toBe(403)
      expect(
        (
          await fetch(`${tenantBase}/workspace/file`, {
            method: 'PUT',
            headers: { ...auth('tok-alice'), 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: bobProj.id, path: 'secret.txt', content: 'pwned' }),
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await fetch(`${tenantBase}/workspace/file`, {
            method: 'POST',
            headers: { ...auth('tok-alice'), 'Content-Type': 'application/json' },
            body: JSON.stringify({ cwd: bobSubDir, path: 'evil.txt', content: 'pwned' }),
          })
        ).status,
      ).toBe(403)
      expect(
        (await fetch(`${tenantBase}/workspace/git-status?projectId=${bobProj.id}`, { headers: auth('tok-alice') })).status,
      ).toBe(403)
      expect(readFileSync(join(bobDir, 'secret.txt'), 'utf-8')).toBe('bob-only\n')

      // Owner Bob and same-org Carol are allowed
      expect(
        (await fetch(`${tenantBase}/workspace/tree?projectId=${bobProj.id}`, { headers: auth('tok-bob') })).status,
      ).toBe(200)
      expect(
        (await fetch(`${tenantBase}/workspace/file?cwd=${encodeURIComponent(bobSubDir)}&path=nested.txt`, { headers: auth('tok-carol') })).status,
      ).toBe(200)
      expect(
        (
          await fetch(`${tenantBase}/workspace/file`, {
            method: 'POST',
            headers: { ...auth('tok-carol'), 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: bobProj.id, path: 'shared.txt', content: 'ok' }),
          })
        ).status,
      ).toBe(200)
      expect(
        (await fetch(`${tenantBase}/workspace/git-status?projectId=${bobProj.id}`, { headers: auth('tok-carol') })).status,
      ).toBe(200)
    } finally {
      tenantSrv.stop(true)
      rmSync(regDir, { recursive: true, force: true })
      rmSync(bobDir, { recursive: true, force: true })
      rmSync(aliceDir, { recursive: true, force: true })
    }
  })

  test('denies cross-owner access on /workspace/symbol, /workspace/repo-map, /workspace/impact, and POST /workspaces/allocate', async () => {
    const { WorkspaceManager } = await import('../workspace/manager.js')
    const { mountSymbolRoutes } = await import('./symbol.js')
    const tenantDb = createDatabase(':memory:')
    await migrate(tenantDb)
    const regDir = mkdtempSync(join(tmpdir(), 'mira-sym-reg-'))
    const bobDir = mkdtempSync(join(tmpdir(), 'mira-sym-bob-'))
    mkdirSync(join(bobDir, 'src'), { recursive: true })
    writeFileSync(join(bobDir, 'src/a.ts'), 'export const bobVal = 1\n', 'utf-8')

    const manager = new WorkspaceManager({ db: tenantDb, registryDir: regDir })
    const bobProj = manager.registerProject({
      id: 'proj-bob',
      name: 'Bob Project',
      repoPath: bobDir,
      ownerId: 'bob',
      orgId: 'org-bob',
    })

    const tokens: Record<string, { owner: string; org: string }> = {
      'tok-alice': { owner: 'alice', org: 'org-alice' },
      'tok-bob': { owner: 'bob', org: 'org-bob' },
      'tok-carol': { owner: 'carol', org: 'org-bob' },
    }
    const ownershipDeps = {
      resolveOwner: (t: string) => tokens[t]?.owner,
      orgOfOwner: (o: string | null | undefined) =>
        Object.values(tokens).find((v) => v.owner === o)?.org,
      resolveRole: () => 'operator',
      OWNERSHIP_ENABLED: true,
    }
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app, { db: tenantDb, workspaceManager: manager, ...ownershipDeps })
    mountSymbolRoutes(app, { workspaceManager: manager, ...ownershipDeps })

    try {
      const auth = (tok: string) => ({ Authorization: `Bearer ${tok}` })

      // Alice denied with 403 on symbol, repo-map, impact, and allocate
      expect(
        (await app.request(`/workspace/symbol?projectId=${bobProj.id}&file=src/a.ts`, { headers: auth('tok-alice') })).status,
      ).toBe(403)
      expect(
        (await app.request(`/workspace/repo-map?cwd=${encodeURIComponent(bobDir)}`, { headers: auth('tok-alice') })).status,
      ).toBe(403)
      expect(
        (await app.request(`/workspace/impact?projectId=${bobProj.id}&file=src/a.ts`, { headers: auth('tok-alice') })).status,
      ).toBe(403)
      expect(
        (
          await app.request('/workspaces/allocate', {
            method: 'POST',
            headers: { ...auth('tok-alice'), 'Content-Type': 'application/json' },
            body: JSON.stringify({ repositoryPath: bobDir }),
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await app.request('/workspaces/allocate', {
            method: 'POST',
            headers: { ...auth('tok-alice'), 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: bobProj.id, repositoryPath: join(bobDir, 'src') }),
          })
        ).status,
      ).toBe(403)

      // Owner Bob and same-org Carol are allowed
      expect(
        (await app.request(`/workspace/symbol?projectId=${bobProj.id}&file=src/a.ts`, { headers: auth('tok-bob') })).status,
      ).toBe(200)
      expect(
        (await app.request(`/workspace/repo-map?projectId=${bobProj.id}`, { headers: auth('tok-carol') })).status,
      ).toBe(200)
      expect(
        (await app.request(`/workspace/impact?projectId=${bobProj.id}&file=src/a.ts`, { headers: auth('tok-carol') })).status,
      ).toBe(200)
    } finally {
      rmSync(regDir, { recursive: true, force: true })
      rmSync(bobDir, { recursive: true, force: true })
    }
  })
})


