import type { Hono } from 'hono'
import { mountWorkspaceFileRoutes } from './workspace-files.js'
import type { WorkspaceEntry } from './workspace-registry-file.js'
import {
  allWorkspaces,
  envWorkspaces,
  loadWorkspacesFromFile,
  saveWorkspacesToFile,
  workspaceIdForPath,
} from './workspace-registry-file.js'
export type { EnrichedWorkspaceEntry, WorkspaceEntry } from './workspace-registry-file.js'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isPathAllowed, sanitizePath } from '../guardrails/index.js'
import { isAbsolute, join } from 'node:path'
import type { MiraDB } from '../storage/db.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { defaultWorkspaceManager } from '../workspace/manager.js'
import {
  isBlockedWorkspaceRoot,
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
import { ExecutionBoundary } from '../workspace/execution-boundary.js'
import { defaultEgressProxyRegistry } from '../workspace/egress-proxy.js'
import {
  defaultSandboxSessionManager,
  disposeWorkspaceViaSidecar,
  resolveSidecarEndpoint,
} from '../sandbox/session-manager.js'
import { cleanupWorkspaceSandboxDirs } from '../sandbox/rootfs-manager.js'
import { discoverProjects, resolveProjectSelection } from '../workspace/index.js'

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

    const expandedPath =
      rawPath === '~'
        ? homedir()
        : rawPath.startsWith('~/')
          ? join(homedir(), rawPath.slice(2))
          : rawPath

    const sanitized = sanitizePath(expandedPath)
    if (!sanitized.ok) {
      return c.json({ error: `invalid path: ${sanitized.reason}` }, 400)
    }
    let absPath = sanitized.sanitized ?? expandedPath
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

  app.get('/workspaces/mira-dev', async (c) => {
    try {
      const actor = actorFromReq(c)
      const bearer = extractBearer(c)
      assertMaintainerAuthorizedForL5Action({
        maintainerToken: bearer || undefined,
        actorId: actor?.ownerId ?? null,
        actorRole: actor?.role ?? null,
        action: 'l5_list_denied_unauthorized',
      })
      const includeRevoked = c.req.query('includeRevoked') === '1' || c.req.query('all') === '1'
      const leases = manager.listMiraDevLeases({ includeRevoked })
      return c.json({ ok: true, count: leases.length, leases })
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

  app.post('/workspaces/mira-dev/:id/renew', async (c) => {
    let body: { ttlMs?: number } = {}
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
        action: 'l5_renew_denied_unauthorized',
      })
      const ttlMs =
        typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined
      const out = manager.renewMiraDevWorkspace(c.req.param('id'), {
        ttlMs,
        actorId: actor?.ownerId ?? 'maintainer',
      })
      return c.json({ ok: true, lease: out.lease, workspace: out.workspace })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/workspaces/agents/:id/renew', async (c) => {
    let body: { ttlMs?: number } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {}
    try {
      const actor = actorFromReq(c)
      if (actor?.role === 'viewer') {
        return c.json({ error: 'forbidden: viewer role cannot renew workspace lease' }, 403)
      }
      const ttlMs =
        typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined
      const ws = manager.renewWorkspaceLease(c.req.param('id'), { ttlMs, actor })
      return c.json({ ok: true, workspace: ws })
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

  app.get('/sandbox/status', async (c) => {
    try {
      const report = ExecutionBoundary.getCapabilityReport()
      return c.json({
        ok: true,
        ...report,
        egressProxies: defaultEgressProxyRegistry.listActive(),
      })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  app.post('/sandbox/sessions/:workspaceId/dispose', async (c) => {
    try {
      const workspaceId = c.req.param('workspaceId')
      const actor = actorFromReq(c)
      const ws = manager.getWorkspace(workspaceId, actor)
      if (!ws && actor && actor.role !== 'admin') {
        return c.json({ error: 'workspace not found or forbidden' }, 404)
      }
      const localDisposed = await defaultSandboxSessionManager.disposeWorkspace(workspaceId)
      const sidecarDisposed = await disposeWorkspaceViaSidecar(resolveSidecarEndpoint(), workspaceId)
      await defaultEgressProxyRegistry.disposeWorkspace(workspaceId)
      cleanupWorkspaceSandboxDirs(workspaceId)
      return c.json({ ok: true, workspaceId, disposedSessions: localDisposed + sidecarDisposed })
    } catch (err) {
      return handleWorkspaceErr(c, err)
    }
  })

  mountWorkspaceFileRoutes(app, { db: deps?.db, manager })
}
