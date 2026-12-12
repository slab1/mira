import type { Hono } from 'hono'
import { Glob } from 'bun'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  readdirSync,
} from 'node:fs'
import { isPathAllowed, sanitizePath } from '../guardrails/index.js'
import { dirname, isAbsolute, join, sep } from 'node:path'
import type { MiraDB } from '../storage/db.js'
import { snapshotFile } from '../storage/snapshots.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { defaultWorkspaceManager } from '../workspace/manager.js'
import {
  isBlockedWorkspaceRoot,
  isSensitiveRelativePath,
  resolveConfinedFile,
  resolveEffectiveAllowedRoots,
  resolveWorkspaceCwd,
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
  type WorkspaceActor,
} from '../workspace/permissions.js'
import { CorruptRegistryError } from '../workspace/registry.js'
import { resolveCanonicalPath } from '../workspace/isolation.js'
import { assertMaintainerAuthorizedForL5Action } from '../workspace/credential-broker.js'
import {
  discoverProjects,
  getGitHeadAndBranch,
  inspectProjectManifest,
  isGitRepo,
  isMiraCoreRepository,
  resolveProjectSelection,
  syncConfiguredProjects,
} from '../workspace/index.js'

const MAX_PREVIEW_BYTES = 512 * 1024
const BROWSER_EDITOR_SESSION_ID = '__browser_editor__'

function recordBrowserEditSnapshot(
  db: MiraDB | undefined,
  opts: { cwd: string; absPath: string; existedBefore: boolean; sessionId?: string },
): string | null {
  const sqlite = db?.sqlite
  if (!sqlite) return null
  try {
    let targetSessionId = opts.sessionId?.trim() || BROWSER_EDITOR_SESSION_ID
    const existingSession = sqlite
      .prepare('SELECT id FROM sessions WHERE id = ?')
      .get(targetSessionId) as { id: string } | undefined
    if (!existingSession) {
      targetSessionId = BROWSER_EDITOR_SESSION_ID
      const now = Date.now()
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO sessions (id, title, agent, cwd, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(targetSessionId, 'Browser File Editor', 'human-editor', opts.cwd, now, now)
    }

    if (opts.existedBefore) {
      const snap = snapshotFile(db!, { sessionID: targetSessionId, path: opts.absPath })
      return snap?.id ?? null
    }

    const snapId = `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    sqlite
      .prepare(
        `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(snapId, targetSessionId, null, opts.absPath, Date.now())
    return snapId
  } catch {
    return null
  }
}

const DEFAULT_IGNORES = [
  '.git',
  'node_modules',
  'dist',
  '.turbo',
  'data',
  '*.db',
  '.mira',
  'coverage',
]

function parseGitignoreContent(content: string): string[] {
  const out: string[] = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    out.push(trimmed)
  }
  return out
}

function loadIgnorePatterns(cwd: string): string[] {
  const patterns = [...DEFAULT_IGNORES]
  const seen = new Set<string>()
  const pushPatterns = (list: string[], prefix: string) => {
    for (const pat of list) {
      const isNeg = pat.startsWith('!')
      const raw = isNeg ? pat.slice(1) : pat
      if (!raw) continue
      // For nested .gitignore, prefix slash-containing patterns with their dir
      let effective = pat
      if (prefix && raw.includes('/')) {
        const stripped = raw.replace(/^\//, '')
        effective = (isNeg ? '!' : '') + prefix + '/' + stripped
      }
      if (!seen.has(effective)) {
        seen.add(effective)
        patterns.push(effective)
      }
    }
  }
  try {
    const gitignorePath = `${cwd}/.gitignore`
    if (existsSync(gitignorePath)) {
      const content = readFileSync(gitignorePath, 'utf-8')
      pushPatterns(parseGitignoreContent(content), '')
    }
    // Recurse **/.gitignore (not just root) — manual walk for reliability
    try {
      const walk = (dir: string, relPrefix: string) => {
        let dirents: Array<{ name: string; isDirectory(): boolean }>
        try {
          dirents = readdirSync(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const d of dirents) {
          const name = d.name
          if (d.isDirectory()) {
            if (name === '.git' || name === 'node_modules' || name === '.mira' || name === 'dist')
              continue
            const nextRel = relPrefix ? `${relPrefix}/${name}` : name
            // Check for .gitignore in this subdir
            const giPath = `${dir}/${name}/.gitignore`
            try {
              if (existsSync(giPath)) {
                const content = readFileSync(giPath, 'utf-8')
                pushPatterns(parseGitignoreContent(content), nextRel)
              }
            } catch {}
            walk(`${dir}/${name}`, nextRel)
          }
        }
      }
      walk(cwd, '')
    } catch {}
  } catch {}
  return patterns
}

function matchesPattern(file: string, pat: string): boolean {
  const p = pat.replace(/\/$/, '')
  if (file === p || file.startsWith(p + '/')) return true
  if (p.includes('*')) {
    try {
      const g = new Glob(p)
      if (g.match(file)) return true
      const base = file.split('/').pop() ?? file
      if (g.match(base)) return true
    } catch {}
    if (p.startsWith('*.')) {
      const suffix = p.slice(1)
      if (file.endsWith(suffix)) return true
    }
    return false
  }
  if (!p.includes('/')) {
    const segments = file.split('/')
    if (segments.includes(p)) return true
  }
  return false
}

function isIgnored(file: string, patterns: string[]): boolean {
  let ignored = false
  for (const pat of patterns) {
    if (pat.startsWith('!')) {
      const neg = pat.slice(1).replace(/\/$/, '')
      if (!neg) continue
      if (matchesPattern(file, neg)) ignored = false
    } else {
      if (matchesPattern(file, pat)) ignored = true
    }
  }
  return ignored
}

// ── Workspaces helpers ───────────────────────────────────────────────
export type WorkspaceEntry = {
  id: string
  path: string
  name: string
  addedAt: number
}

function workspacesFilePath(): string {
  const home = process.env.HOME ?? ''
  if (home) return `${home}/.mira/workspaces.json`
  return `${process.cwd()}/.mira/workspaces.json`
}

function workspaceIdForPath(p: string): string {
  // deterministic id: base64url of path
  try {
    return Buffer.from(p).toString('base64url')
  } catch {
    return p.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-')
  }
}

function loadWorkspacesFromFile(): WorkspaceEntry[] {
  const fp = workspacesFilePath()
  if (!existsSync(fp)) return []
  const raw = readFileSync(fp, 'utf-8')
  if (!raw.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new CorruptRegistryError(
      `Corrupt workspace registry "${fp}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (Array.isArray(parsed)) return parsed as WorkspaceEntry[]
  if (parsed && Array.isArray((parsed as { workspaces?: WorkspaceEntry[] }).workspaces)) {
    return (parsed as { workspaces: WorkspaceEntry[] }).workspaces
  }
  throw new CorruptRegistryError(`Invalid workspace registry format in "${fp}"`)
}

async function saveWorkspacesToFile(entries: WorkspaceEntry[]): Promise<void> {
  const fp = workspacesFilePath()
  const dir = fp.slice(0, fp.lastIndexOf('/'))
  try {
    const { mkdir } = await import('node:fs/promises')
    if (dir) await mkdir(dir, { recursive: true })
  } catch {}
  const payload = { workspaces: entries }
  await Bun.write(fp, JSON.stringify(payload, null, 2) + '\n')
}

function envWorkspaces(): WorkspaceEntry[] {
  const out: WorkspaceEntry[] = []
  const single = process.env.MIRA_WORKSPACE?.trim()
  if (single) {
    const p = single.replace(/\/$/, '') || '/'
    out.push({
      id: workspaceIdForPath(p),
      path: p,
      name: p.split('/').pop() || p,
      addedAt: Date.now(),
    })
  }
  const roots = (process.env.MIRA_WORKSPACE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const r of roots) {
    const p = r.replace(/\/$/, '') || '/'
    if (out.some((w) => w.path === p)) continue
    out.push({
      id: workspaceIdForPath(p),
      path: p,
      name: p.split('/').pop() || p,
      addedAt: Date.now(),
    })
  }
  return out
}

export type EnrichedWorkspaceEntry = WorkspaceEntry & {
  projectId?: string
  branch?: string
  isGitRepo?: boolean
  isMiraCore?: boolean
  manifestKind?: string
  source?: 'user' | 'env' | 'system'
}

function allWorkspaces(
  manager?: WorkspaceManager,
  actor?: WorkspaceActor,
): EnrichedWorkspaceEntry[] {
  const file = loadWorkspacesFromFile()
  const env = envWorkspaces()
  const map = new Map<string, EnrichedWorkspaceEntry>()
  for (const w of file) map.set(w.path, { ...w, source: 'user' })
  for (const w of env) {
    if (!map.has(w.path)) map.set(w.path, { ...w, source: 'env' })
  }

  if (manager) {
    syncConfiguredProjects(manager, { actor })
    for (const proj of manager.listProjects({ actor })) {
      const existingByPath = map.get(proj.canonicalPath) ?? map.get(proj.repoPath)
      if (existingByPath) {
        existingByPath.projectId = proj.id
        existingByPath.branch = proj.defaultBranch
        existingByPath.source = proj.source === 'system' ? 'system' : existingByPath.source
      } else {
        map.set(proj.canonicalPath, {
          id: proj.id,
          projectId: proj.id,
          path: proj.canonicalPath,
          name: proj.name,
          addedAt: proj.createdAt,
          branch: proj.defaultBranch,
          source: proj.source,
        })
      }
    }
  }

  const out: EnrichedWorkspaceEntry[] = []
  for (const entry of map.values()) {
    const canonical = existsSync(entry.path) ? resolveCanonicalPath(entry.path) : entry.path
    const registered =
      manager?.getProject(entry.projectId ?? canonical) ?? manager?.getProject(canonical)
    const git = existsSync(canonical) ? isGitRepo(canonical) : false
    const branch = entry.branch ?? (git ? getGitHeadAndBranch(canonical).branch : 'main')
    const manifest = existsSync(canonical) ? inspectProjectManifest(canonical) : {}
    out.push({
      ...entry,
      projectId: registered?.id ?? entry.projectId ?? entry.id,
      branch,
      isGitRepo: git,
      isMiraCore: isMiraCoreRepository(canonical),
      ...(manifest.kind ? { manifestKind: manifest.kind } : {}),
    })
  }
  return out.sort((a, b) => b.addedAt - a.addedAt)
}

export interface WorkspaceRouteDeps {
  db?: MiraDB
  workspaceManager?: WorkspaceManager
  resolveOwner?: (token: string) => string | undefined
  orgOfOwner?: (owner: string | null | undefined) => string | undefined
  resolveRole?: (token: string) => string | undefined
  bearerOf?: (authHeader?: string) => string
  OWNERSHIP_ENABLED?: boolean | (() => boolean)
}

export function mountWorkspaceRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps?: WorkspaceRouteDeps,
) {
  const manager = deps?.workspaceManager ?? defaultWorkspaceManager

  const extractBearer = (c: { req: { header: (name: string) => string | undefined } }): string => {
    const raw = c.req.header('Authorization')
    if (deps?.bearerOf) return deps.bearerOf(raw)
    if (!raw) return ''
    return raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw.trim()
  }

  const actorFromReq = (c: {
    req: { header: (name: string) => string | undefined }
  }): WorkspaceActor | undefined => {
    const bearer = extractBearer(c)
    const resolvedOwner = deps?.resolveOwner?.(bearer)
    const resolvedOrg = resolvedOwner ? deps?.orgOfOwner?.(resolvedOwner) : undefined
    const resolvedRole = deps?.resolveRole?.(bearer)
    const ownershipEnabled =
      typeof deps?.OWNERSHIP_ENABLED === 'function'
        ? deps.OWNERSHIP_ENABLED()
        : Boolean(deps?.OWNERSHIP_ENABLED)

    if (!resolvedOwner && !resolvedOrg && !resolvedRole && !ownershipEnabled) {
      return undefined
    }
    return {
      ownerId: resolvedOwner ?? null,
      orgId: resolvedOrg ?? null,
      role: resolvedRole ?? null,
      ownershipEnabled,
    }
  }

  const handleWorkspaceErr = (c: any, err: unknown) => {
    if (
      err instanceof WorkspaceAuthorizationError ||
      err instanceof WorkspaceConfinementError ||
      err instanceof WorkspaceLifecycleError ||
      err instanceof CorruptRegistryError
    ) {
      return c.json({ error: err.message, code: err.code }, err.status as 403 | 404 | 409 | 500)
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500)
  }

  // ── Workspaces CRUD ──────────────────────────────────────────────
  app.get('/workspaces', async (c) => {
    try {
      const actor = actorFromReq(c)
      const workspaces = allWorkspaces(manager, actor)
      return c.json({ workspaces })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.get('/workspaces/projects', async (c) => {
    try {
      const actor = actorFromReq(c)
      const rootsParam = c.req.query('roots')
      const roots = rootsParam
        ? rootsParam
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined
      const projects = discoverProjects({ manager, actor, roots })
      return c.json({ projects })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/projects/discover', async (c) => {
    let body: { roots?: string[] } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {}
    try {
      const actor = actorFromReq(c)
      const projects = discoverProjects({
        manager,
        actor,
        roots: Array.isArray(body.roots) ? body.roots : undefined,
      })
      return c.json({ projects })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/projects/resolve', async (c) => {
    let body: {
      projectId?: string
      projectName?: string
      workspaceId?: string
      cwd?: string
      targetFolder?: string
      repositoryPath?: string
    } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400)
    }
    try {
      const actor = actorFromReq(c)
      const resolved = resolveProjectSelection(manager, {
        projectId: body.projectId,
        projectName: body.projectName,
        workspaceId: body.workspaceId,
        cwd: body.cwd,
        targetFolder: body.targetFolder,
        repositoryPath: body.repositoryPath,
        actor,
      })
      return c.json({
        ok: true,
        project: resolved.project,
        repositoryRoot: resolved.repositoryRoot,
        selectedWorkingDirectory: resolved.selectedWorkingDirectory,
        selectedSubpath: resolved.selectedSubpath ?? null,
        workspace: resolved.workspace ?? null,
        matchedBy: resolved.matchedBy,
      })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces', async (c) => {
    let body: { path?: string; name?: string } = {}
    try {
      body = (await c.req.json()) as { path?: string; name?: string }
    } catch {
      return c.json({ error: 'invalid JSON' }, 400)
    }
    const rawPath = body.path?.trim()
    if (!rawPath) return c.json({ error: 'path required' }, 400)

    const sanitized = sanitizePath(rawPath)
    if (!sanitized.ok) {
      return c.json({ error: `invalid path: ${sanitized.reason}` }, 400)
    }
    let absPath = sanitized.sanitized ?? rawPath
    if (!isAbsolute(absPath)) absPath = join(process.cwd(), absPath)
    absPath = absPath.replace(/\/+/g, '/').replace(/\/$/, '') || '/'

    try {
      if (!existsSync(absPath)) return c.json({ error: `path not found: ${absPath}` }, 404)
      const st = statSync(absPath)
      if (!st.isDirectory()) return c.json({ error: `not a directory: ${absPath}` }, 400)
    } catch (e) {
      return c.json({ error: `invalid path: ${String(e)}` }, 400)
    }

    if (isBlockedWorkspaceRoot(absPath)) {
      return c.json({ error: `path not allowed by guardrails: ${absPath}` }, 403)
    }
    const allowedRoots = resolveEffectiveAllowedRoots(absPath)
    if (allowedRoots.length > 0 && !isPathAllowed(absPath, allowedRoots, absPath)) {
      return c.json({ error: `path not allowed by guardrails: ${absPath}` }, 403)
    }

    let existing: WorkspaceEntry[]
    try {
      existing = loadWorkspacesFromFile()
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }

    const actor = actorFromReq(c)
    const canonical = resolveCanonicalPath(absPath)
    if (existing.some((w) => w.path === absPath || resolveCanonicalPath(w.path) === canonical)) {
      const found = existing.find(
        (w) => w.path === absPath || resolveCanonicalPath(w.path) === canonical,
      )!
      const proj = manager.registerProject({
        id: found.id,
        name: found.name,
        repoPath: absPath,
        ownerId: actor?.ownerId ?? null,
        orgId: actor?.orgId ?? null,
        source: 'user',
      })
      return c.json(
        {
          workspace: { ...found, projectId: proj.id },
          project: proj,
          workspaces: allWorkspaces(manager, actor),
        },
        200,
      )
    }
    const entry: WorkspaceEntry = {
      id: workspaceIdForPath(absPath),
      path: absPath,
      name: body.name?.trim() || absPath.split('/').pop() || absPath,
      addedAt: Date.now(),
    }
    const next = [...existing, entry]
    await saveWorkspacesToFile(next)
    const proj = manager.registerProject({
      id: entry.id,
      name: entry.name,
      repoPath: absPath,
      ownerId: actor?.ownerId ?? null,
      orgId: actor?.orgId ?? null,
      source: 'user',
    })
    return c.json(
      {
        workspace: { ...entry, projectId: proj.id },
        project: proj,
        workspaces: allWorkspaces(manager, actor),
      },
      201,
    )
  })

  app.delete('/workspaces/:id', async (c) => {
    const id = c.req.param('id')
    if (!id) return c.json({ error: 'id required' }, 400)
    const decoded = (() => {
      try {
        return Buffer.from(id, 'base64url').toString('utf-8')
      } catch {
        return null
      }
    })()

    let existing: WorkspaceEntry[]
    try {
      existing = loadWorkspacesFromFile()
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }

    const actor = actorFromReq(c)
    const idx = existing.findIndex(
      (w) => w.id === id || w.path === id || (decoded && w.path === decoded),
    )
    if (idx === -1) {
      const env = envWorkspaces()
      if (env.some((w) => w.id === id || w.path === id || (decoded && w.path === decoded))) {
        return c.json(
          { error: 'cannot delete env workspace (MIRA_WORKSPACE/MIRA_WORKSPACE_ROOTS)' },
          403,
        )
      }
      try {
        if (manager.removeProject(id, actor)) {
          return c.json({ ok: true, removed: { id }, workspaces: allWorkspaces(manager, actor) })
        }
      } catch (err) {
        return handleWorkspaceErr(c, err)
      }
      return c.json({ error: 'workspace not found' }, 404)
    }
    const removed = existing[idx]
    try {
      manager.removeProject(removed.path, actor)
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
    const next = existing.filter((_, i) => i !== idx)
    await saveWorkspacesToFile(next)
    return c.json({ ok: true, removed, workspaces: allWorkspaces(manager, actor) })
  })

  // ── Isolated Agent Workspace Lifecycle Routes ────────────────────
  app.get('/workspaces/agents', async (c) => {
    try {
      const actor = actorFromReq(c)
      const list = manager.listWorkspaces(
        {
          projectId: c.req.query('projectId') || undefined,
          missionId: c.req.query('missionId') || undefined,
          sessionId: c.req.query('sessionId') || undefined,
          status: (c.req.query('status') as any) || undefined,
          includeArchived: c.req.query('includeArchived') === '1',
        },
        actor,
      )
      return c.json({ workspaces: list })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/allocate', async (c) => {
    let body: {
      projectId?: string
      projectName?: string
      repositoryPath?: string
      agentId?: string
      sessionId?: string
      missionId?: string
      isolationMode?: 'worktree' | 'copy' | 'shared-readonly' | 'sandbox'
      rolePolicy?: 'readonly' | 'writable' | 'review-snapshot' | 'candidate'
      executionProfile?: 'trusted-local' | 'restricted' | 'isolated-experiment' | 'production'
      ttlMs?: number
    } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400)
    }
    if (!body.repositoryPath) {
      return c.json({ error: 'repositoryPath is required' }, 400)
    }
    const cwdRes = resolveWorkspaceCwd(body.repositoryPath)
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    try {
      const actor = actorFromReq(c)
      const proj = manager.registerProject({
        id: body.projectId,
        name: body.projectName,
        repoPath: cwdRes.cwdReal,
        ownerId: actor?.ownerId ?? null,
        orgId: actor?.orgId ?? null,
      })
      const ws = manager.createWorkspace({
        projectId: proj.id,
        projectName: proj.name,
        repositoryPath: proj.canonicalPath,
        agentId: body.agentId,
        sessionId: body.sessionId,
        missionId: body.missionId,
        isolationMode: body.isolationMode,
        rolePolicy: body.rolePolicy,
        executionProfile: body.executionProfile,
        ownerId: actor?.ownerId ?? null,
        orgId: actor?.orgId ?? null,
        ttlMs: body.ttlMs,
      })
      return c.json({ workspace: ws }, 201)
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.get('/workspaces/agents/:id', async (c) => {
    try {
      const ws = manager.getWorkspace(c.req.param('id'), actorFromReq(c))
      if (!ws) return c.json({ error: 'workspace not found' }, 404)
      return c.json({ workspace: ws, provenance: manager.getProvenance(ws.workspaceId) })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.get('/workspaces/agents/:id/attestation', async (c) => {
    try {
      const attestation = manager.getAttestation(c.req.param('id'), actorFromReq(c))
      if (!attestation) return c.json({ error: 'workspace not found' }, 404)
      return c.json({ attestation })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.get('/workspaces/agents/:id/diff', async (c) => {
    try {
      const diff = manager.getDiff(c.req.param('id'), actorFromReq(c))
      return c.json(diff)
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/agents/:id/review-snapshot', async (c) => {
    try {
      const actor = actorFromReq(c)
      const snapshot = manager.createReviewSnapshot(c.req.param('id'), { actor })
      return c.json({ workspace: snapshot }, 201)
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/agents/:id/evaluate', async (c) => {
    let body: { expectedSourceHash?: string; evidence?: Record<string, unknown> } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {}
    try {
      const ws = manager.recordEvaluation(c.req.param('id'), {
        expectedSourceHash: body.expectedSourceHash,
        evidence: body.evidence,
        actor: actorFromReq(c),
      })
      return c.json({ workspace: ws })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/agents/:id/escalate', async (c) => {
    let body: {
      requestedLevel?: 'L1' | 'L2' | 'L3' | 'L4' | 'L5'
      reason?: string
      initiatedByAgent?: boolean
    } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {}
    try {
      const actor = actorFromReq(c)
      const ws = manager.escalateWorkspaceForWrite(c.req.param('id'), {
        requestedLevel: body.requestedLevel ?? 'L2',
        reason: body.reason,
        actor,
        initiatedByAgent: body.initiatedByAgent,
      })
      return c.json({ workspace: ws })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/agents/:id/approve', async (c) => {
    let body: { reason?: string } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {}
    try {
      const actor = actorFromReq(c)
      if (!actor?.ownerId) {
        return c.json(
          {
            error: 'Authenticated independent reviewer identity required to approve workspace',
            code: 'WORKSPACE_FORBIDDEN',
          },
          403,
        )
      }
      const ws = manager.updateStatus(c.req.param('id'), 'approved', {
        actor,
        actorId: actor.ownerId,
        reason: body.reason,
      })
      return c.json({ workspace: ws })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/agents/:id/promote', async (c) => {
    let body: { expectedBaseHash?: string; requireApproved?: boolean } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {}
    if (body.requireApproved === false) {
      return c.json(
        {
          error: 'requireApproved=false bypass is forbidden; independent approval is mandatory',
          code: 'WORKSPACE_FORBIDDEN',
        },
        403,
      )
    }
    try {
      const actor = actorFromReq(c)
      if (!actor?.ownerId) {
        return c.json(
          {
            error: 'Authenticated independent promoter identity required',
            code: 'WORKSPACE_FORBIDDEN',
          },
          403,
        )
      }
      const res = manager.promoteWorkspace(c.req.param('id'), {
        actor,
        actorId: actor.ownerId,
        actorRole: actor.role ?? null,
        expectedBaseHash: body.expectedBaseHash,
      })
      if (!res.ok) {
        return c.json({ error: res.error ?? 'promotion failed' }, 409)
      }
      return c.json(res)
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/mira-dev', async (c) => {
    let body: { branch?: string; optIn?: boolean; ttlMs?: number; sessionId?: string } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {}
    try {
      const actor = actorFromReq(c)
      const bearer = extractBearer(c)
      const out = manager.createMiraDevWorkspace({
        maintainerToken: bearer || undefined,
        actorId: actor?.ownerId ?? null,
        actorRole: actor?.role ?? null,
        branch: body.branch,
        optIn: body.optIn,
        ttlMs: body.ttlMs,
        sessionId: body.sessionId,
      })
      return c.json(out, 201)
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/mira-dev/:id/revoke', async (c) => {
    let body: { reason?: string } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {}
    try {
      const actor = actorFromReq(c)
      const bearer = extractBearer(c)
      assertMaintainerAuthorizedForL5Action({
        maintainerToken: bearer || undefined,
        actorId: actor?.ownerId ?? null,
        actorRole: actor?.role ?? null,
        action: 'l5_revoke_denied_unauthorized',
      })
      const revoked = manager.revokeMiraDevWorkspace(
        c.req.param('id'),
        body.reason ?? 'revoked by maintainer',
      )
      if (!revoked) return c.json({ error: 'L5 workspace or lease not found' }, 404)
      return c.json({ ok: true, revoked: true })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.delete('/workspaces/agents/:id', async (c) => {
    try {
      const id = c.req.param('id')
      const actor = actorFromReq(c)
      const existing = manager.getWorkspace(id, actor)
      if (!existing) return c.json({ error: 'workspace not found' }, 404)
      const ok = manager.removeWorkspace(id, actor)
      if (!ok) return c.json({ error: 'failed to dispose workspace', cleanupFailed: true }, 500)
      return c.json({ ok: true, workspaceId: id })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/recover', async (c) => {
    try {
      const actor = actorFromReq(c)
      if (actor && actor.role !== 'admin') {
        return c.json({ error: 'admin role required', code: 'WORKSPACE_FORBIDDEN' }, 403)
      }
      const report = manager.recoverOnStartup()
      return c.json({ ok: true, report })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.get('/workspace/tree', async (c) => {
    const cwdQuery = c.req.query('cwd')
    const projectId = c.req.query('projectId')
    const limitStr = c.req.query('limit')
    const cursor = c.req.query('cursor')
    const includeDirsStr = c.req.query('includeDirs')

    const cwdRes = resolveWorkspaceCwd(cwdQuery, projectId, { workspaceManager: manager })
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    const { cwdReal, isExplicitCwd, allowedRoots } = cwdRes

    // Parse limit
    let limit = 500
    if (limitStr) {
      const n = parseInt(limitStr, 10)
      if (!isNaN(n) && n > 0) limit = Math.min(n, 1000)
      else if (limitStr) {
        return c.json({ error: 'invalid limit' }, 400)
      }
    }
    const includeDirs = includeDirsStr === 'true' || includeDirsStr === '1'

    const patterns = loadIgnorePatterns(cwdReal)
    const glob = new Glob('**/*')
    const rootWithSep = cwdReal.endsWith(sep) ? cwdReal : cwdReal + sep

    // Collect files — dot:true to include .env.example while enforcing sensitive-path & symlink confinement
    const allFiles: string[] = []
    try {
      for await (const file of glob.scan({ cwd: cwdReal, dot: true, onlyFiles: !includeDirs })) {
        const sanitized = sanitizePath(file)
        if (!sanitized.ok) continue
        if (isSensitiveRelativePath(file)) continue
        const absFile = join(cwdReal, file)
        try {
          const realFile = realpathSync(absFile)
          if (realFile !== cwdReal && !realFile.startsWith(rootWithSep)) continue
        } catch {
          continue
        }
        if (
          !isExplicitCwd &&
          allowedRoots.length > 0 &&
          !isPathAllowed(absFile, allowedRoots, cwdReal)
        )
          continue
        if (isIgnored(file, patterns)) continue
        allFiles.push(file)
        if (allFiles.length >= 5000) break
      }
    } catch {}
    allFiles.sort()

    // Handle cursor pagination: cursor can be offset number or last path string
    let startIdx = 0
    if (cursor) {
      const n = parseInt(cursor, 10)
      if (!isNaN(n) && String(n) === cursor) {
        startIdx = Math.max(0, n)
      } else {
        const idx = allFiles.indexOf(cursor)
        startIdx = idx >= 0 ? idx + 1 : 0
      }
    }

    const sliced = allFiles.slice(startIdx, startIdx + limit)
    const truncated = allFiles.length > startIdx + limit
    const nextCursor = truncated ? (sliced[sliced.length - 1] ?? null) : null

    // Build file objects with stat
    const files = sliced.map((relPath) => {
      const absPath = join(cwdReal, relPath)
      let isDir = false
      let size = 0
      let mtime = 0
      try {
        const st = statSync(absPath)
        isDir = st.isDirectory()
        size = isDir ? 0 : st.size
        mtime = st.mtimeMs
      } catch {}
      return { path: relPath, isDir, size, mtime }
    })

    return c.json({
      files,
      truncated,
      cwd: cwdReal,
      nextCursor,
    })
  })

  // GET /workspace/file?path=...&cwd=... — confined read-only text preview
  app.get('/workspace/file', async (c) => {
    const cwdRes = resolveWorkspaceCwd(c.req.query('cwd'), c.req.query('projectId'), {
      workspaceManager: manager,
    })
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    const reqPath = c.req.query('path') ?? ''
    const fileRes = resolveConfinedFile(cwdRes.cwdReal, reqPath, false)
    if (!fileRes.ok) {
      return c.json({ error: fileRes.error }, fileRes.status as 400 | 403 | 404)
    }
    try {
      const st = statSync(fileRes.resolvedPath)
      if (!st.isFile()) {
        return c.json({ error: 'target is not a regular file' }, 400)
      }
      if (st.size > MAX_PREVIEW_BYTES) {
        return c.json({
          ok: true,
          path: fileRes.relPath,
          cwd: cwdRes.cwdReal,
          size: st.size,
          mtime: st.mtimeMs,
          binary: false,
          tooLarge: true,
          content: null,
          lines: 0,
        })
      }
      const buf = readFileSync(fileRes.resolvedPath)
      const sampleLen = Math.min(buf.length, 8192)
      let isBinary = false
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          isBinary = true
          break
        }
      }
      if (isBinary) {
        return c.json({
          ok: true,
          path: fileRes.relPath,
          cwd: cwdRes.cwdReal,
          size: st.size,
          mtime: st.mtimeMs,
          binary: true,
          tooLarge: false,
          content: null,
          lines: 0,
        })
      }
      const content = buf.toString('utf-8')
      return c.json({
        ok: true,
        path: fileRes.relPath,
        cwd: cwdRes.cwdReal,
        size: st.size,
        mtime: st.mtimeMs,
        binary: false,
        tooLarge: false,
        content,
        lines: content.length === 0 ? 0 : content.split('\n').length,
      })
    } catch (e) {
      return c.json({ error: `failed to read file: ${String(e)}` }, 500)
    }
  })

  // Shared handler for PUT (save/create) and POST (create new file)
  const writeWorkspaceFile = async (c: any, createOnly: boolean) => {
    let body: {
      path?: string
      content?: string
      cwd?: string
      projectId?: string
      sessionId?: string
    }
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400)
    }
    const cwdRes = resolveWorkspaceCwd(body.cwd, body.projectId, { workspaceManager: manager })
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    if (typeof body.content !== 'string') {
      return c.json({ error: 'content string is required' }, 400)
    }
    if (body.content.includes('\0')) {
      return c.json({ error: 'binary null bytes are not allowed in text files' }, 400)
    }
    if (Buffer.byteLength(body.content, 'utf8') > MAX_PREVIEW_BYTES) {
      return c.json({ error: `file exceeds ${MAX_PREVIEW_BYTES / 1024} KB edit limit` }, 413)
    }
    const fileRes = resolveConfinedFile(cwdRes.cwdReal, body.path ?? '', true)
    if (!fileRes.ok) {
      return c.json({ error: fileRes.error }, fileRes.status as 400 | 403 | 404)
    }
    const existedBefore = existsSync(fileRes.resolvedPath)
    if (createOnly && existedBefore) {
      return c.json({ error: `file already exists: ${fileRes.relPath}` }, 409)
    }
    if (existedBefore) {
      try {
        const st = statSync(fileRes.resolvedPath)
        if (!st.isFile()) {
          return c.json({ error: 'target is a directory, not a file' }, 400)
        }
      } catch {}
    }

    const snapshotId = recordBrowserEditSnapshot(deps?.db, {
      cwd: cwdRes.cwdReal,
      absPath: fileRes.resolvedPath,
      existedBefore,
      sessionId: body.sessionId,
    })

    try {
      mkdirSync(dirname(fileRes.resolvedPath), { recursive: true })
      writeFileSync(fileRes.resolvedPath, body.content, 'utf-8')
      const st = statSync(fileRes.resolvedPath)
      return c.json({
        ok: true,
        path: fileRes.relPath,
        cwd: cwdRes.cwdReal,
        size: st.size,
        mtime: st.mtimeMs,
        created: !existedBefore,
        snapshotId,
      })
    } catch (e) {
      return c.json({ error: `failed to write file: ${String(e)}` }, 500)
    }
  }

  app.put('/workspace/file', (c) => writeWorkspaceFile(c, false))
  app.post('/workspace/file', (c) => writeWorkspaceFile(c, true))

  // GET /workspace/git-status?cwd=... — porcelain status + current branch
  app.get('/workspace/git-status', async (c) => {
    const cwdRes = resolveWorkspaceCwd(c.req.query('cwd'), c.req.query('projectId'), {
      workspaceManager: manager,
    })
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    try {
      const statusProc = Bun.spawnSync(
        ['git', '-C', cwdRes.cwdReal, 'status', '--porcelain=v1', '-uall'],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      if (statusProc.exitCode !== 0) {
        return c.json({ isGitRepo: false, branch: null, files: {} })
      }
      const branchProc = Bun.spawnSync(
        ['git', '-C', cwdRes.cwdReal, 'rev-parse', '--abbrev-ref', 'HEAD'],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      const branch =
        branchProc.exitCode === 0
          ? new TextDecoder().decode(branchProc.stdout).trim() || null
          : null

      const raw = new TextDecoder().decode(statusProc.stdout)
      const files: Record<string, string> = {}
      for (const line of raw.split('\n')) {
        if (line.length < 4) continue
        const xy = line.slice(0, 2)
        let rel = line.slice(3).trim()
        if (rel.includes(' -> ')) {
          rel = rel.split(' -> ').pop()?.trim() ?? rel
        }
        if (rel.startsWith('"') && rel.endsWith('"')) {
          rel = rel.slice(1, -1)
        }
        if (!rel) continue
        let badge = 'M'
        if (xy === '??') badge = '?'
        else if (xy.includes('A')) badge = 'A'
        else if (xy.includes('D')) badge = 'D'
        else if (xy.includes('R')) badge = 'R'
        files[rel] = badge
      }
      return c.json({ isGitRepo: true, branch, files })
    } catch {
      return c.json({ isGitRepo: false, branch: null, files: {} })
    }
  })
}
