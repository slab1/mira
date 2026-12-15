/**
 * Mira Sandbox Runner Sidecar (`mira-sandbox`)
 *
 * Companion daemon intended to run alongside the main Mira server container in
 * `docker-compose.yml` so the main server stays `read_only: true`, non-root, and
 * free of `/var/run/docker.sock` while still providing real OS/container isolation
 * over an authenticated Unix domain socket.
 */

import { Hono } from 'hono'
import { timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defaultSandboxSessionManager } from './session-manager.js'
import { cleanupWorkspaceSandboxDirs } from './rootfs-manager.js'
import { TERMINAL_WORKSPACE_STATUSES, type WorkspaceContext } from '../workspace/context.js'
import { defaultEgressProxyRegistry } from '../workspace/egress-proxy.js'
import { ExecutionBoundary } from '../workspace/execution-boundary.js'
import { isBlockedWorkspaceRoot } from '../workspace/errors.js'
import { isWithinDirectory } from '../workspace/isolation.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { sanitizeCommand } from '../guardrails/index.js'

const VALID_WORKSPACE_ID_RE = /^[a-zA-Z0-9_.-]{1,128}$/

function tokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf-8')
  const b = Buffer.from(expected, 'utf-8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export interface SandboxSidecarOptions {
  token?: string
  allowUnauthenticatedForTests?: boolean
  workspaceManager?: WorkspaceManager
  resolveWorkspace?: (workspaceId: string) => WorkspaceContext | undefined
  workspacesRoot?: string
}

export function createSandboxSidecarApp(opts?: SandboxSidecarOptions) {
  const app = new Hono()
  const requiredToken = (opts?.token ?? process.env.MIRA_SANDBOX_SIDECAR_TOKEN ?? '').trim()
  const allowUnauth =
    opts?.allowUnauthenticatedForTests === true && process.env.NODE_ENV !== 'production'

  if (!requiredToken && !allowUnauth) {
    throw new Error(
      'MIRA_SANDBOX_SIDECAR_TOKEN is required to start the sandbox sidecar (unauthenticated mode is forbidden outside isolated tests).',
    )
  }

  const workspaceResolver =
    opts?.resolveWorkspace ??
    (opts?.workspaceManager
      ? (workspaceId: string) => opts.workspaceManager!.getWorkspace(workspaceId)
      : undefined)
  const workspacesRoot =
    opts?.workspacesRoot?.trim() || process.env.MIRA_WORKSPACES_DIR?.trim() || undefined

  app.use('*', async (c, next) => {
    if (c.req.path === '/healthz') return next()
    if (!requiredToken && allowUnauth) return next()
    const auth = c.req.header('Authorization') ?? ''
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (!bearer || !tokensMatch(bearer, requiredToken)) {
      return c.json({ error: 'Unauthorized sidecar caller' }, 401)
    }
    return next()
  })

  app.get('/healthz', (c) => {
    const report = ExecutionBoundary.getCapabilityReport()
    return c.json({ ok: report.compliantForUntrusted, report })
  })

  app.post('/v1/exec', async (c) => {
    let body: {
      workspaceId?: string
      command?: string
      cwd?: string
      writable?: boolean
      timeoutMs?: number
      trustClass?: unknown
      preset?: string
      env?: Record<string, string>
    }
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400)
    }

    const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId || workspaceId === 'ephemeral' || !VALID_WORKSPACE_ID_RE.test(workspaceId)) {
      return c.json({ error: 'A valid allocated workspaceId is required' }, 400)
    }
    if (!body?.command || !body?.cwd) {
      return c.json({ error: 'command and cwd are required' }, 400)
    }
    const resolvedCwd = resolve(body.cwd)
    if (isBlockedWorkspaceRoot(resolvedCwd)) {
      return c.json({ error: `Refusing blocked workspace cwd: ${resolvedCwd}` }, 403)
    }
    const sanitized = sanitizeCommand(body.command)
    if (!sanitized.ok) {
      return c.json({ error: `Command rejected: ${sanitized.reason}` }, 403)
    }

    let resolvedWorkspace: WorkspaceContext | undefined
    if (workspaceResolver) {
      resolvedWorkspace = workspaceResolver(workspaceId)
      if (!resolvedWorkspace) {
        return c.json({ error: `Unknown or unallocated workspace "${workspaceId}"` }, 403)
      }
      if (TERMINAL_WORKSPACE_STATUSES.has(resolvedWorkspace.status)) {
        return c.json(
          { error: `Workspace "${workspaceId}" is in terminal status "${resolvedWorkspace.status}"` },
          403,
        )
      }
      if (!isWithinDirectory(resolvedCwd, resolvedWorkspace.workingDirectory)) {
        return c.json(
          { error: `Refusing cwd outside allocated workspace "${workspaceId}"` },
          403,
        )
      }
    } else if (workspacesRoot) {
      const rootAbs = resolve(workspacesRoot)
      if (!isWithinDirectory(resolvedCwd, rootAbs) || resolvedCwd === rootAbs) {
        return c.json(
          { error: `Refusing cwd outside configured MIRA_WORKSPACES_DIR for workspace "${workspaceId}"` },
          403,
        )
      }
    } else {
      return c.json(
        {
          error:
            'Sidecar cannot verify workspace ownership without a server-side workspace resolver or MIRA_WORKSPACES_DIR',
        },
        403,
      )
    }

    // Never trust caller-supplied trustClass or escalate writable beyond the
    // trusted server-side workspace rolePolicy.
    let effectiveWritable = false
    if (resolvedWorkspace) {
      const serverAllowsWrite =
        resolvedWorkspace.rolePolicy !== 'readonly' &&
        resolvedWorkspace.rolePolicy !== 'review-snapshot'
      if (body.writable === true && !serverAllowsWrite) {
        return c.json(
          {
            error: `Refusing writable execution for ${resolvedWorkspace.rolePolicy} workspace "${workspaceId}"`,
          },
          403,
        )
      }
      effectiveWritable = serverAllowsWrite ? body.writable !== false : false
    } else if (body.writable === true) {
      return c.json(
        {
          error: `Refusing writable escalation for workspace "${workspaceId}" without verified server-side role policy`,
        },
        403,
      )
    }

    try {
      const outcome = await ExecutionBoundary.runShell({
        command: body.command,
        cwd: resolvedCwd,
        writable: effectiveWritable,
        timeoutMs: body.timeoutMs,
        ...(resolvedWorkspace
          ? { workspaceContext: resolvedWorkspace }
          : { trustClass: 'restricted' as const }),
        preset: body.preset,
        skipSidecar: true,
      })
      return c.json({
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        exitCode: outcome.exitCode,
        runtime: outcome.runtime ?? outcome.provider,
        isolated: outcome.isolated,
        trustClass: outcome.trustClass,
        writable: effectiveWritable,
        sessionId: outcome.sessionId,
        reusedSession: outcome.reusedSession,
        preset: outcome.preset,
      })
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        403,
      )
    }
  })

  app.post('/v1/sessions/:workspaceId/dispose', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!workspaceId || !VALID_WORKSPACE_ID_RE.test(workspaceId)) {
      return c.json({ error: 'Invalid workspaceId' }, 400)
    }
    const disposedSessions = await defaultSandboxSessionManager.disposeWorkspace(workspaceId)
    await defaultEgressProxyRegistry.disposeWorkspace(workspaceId)
    cleanupWorkspaceSandboxDirs(workspaceId)
    return c.json({ ok: true, workspaceId, disposedSessions })
  })

  return app
}

if (import.meta.main) {
  const { createDatabase, migrate } = await import('../storage/db.js')
  const { WorkspaceManager } = await import('../workspace/manager.js')

  const dbPath = process.env.MIRA_DB?.trim() || './data/mira.db'
  const db = createDatabase(dbPath)
  await migrate(db)
  const workspaceManager = new WorkspaceManager({
    db,
    storageDir: process.env.MIRA_WORKSPACES_DIR?.trim() || undefined,
  })

  const socketPath = process.env.MIRA_SANDBOX_SIDECAR_SOCK?.trim()
  const port = Number.parseInt(process.env.MIRA_SANDBOX_SIDECAR_PORT ?? '4097', 10)
  const app = createSandboxSidecarApp({ workspaceManager })

  if (socketPath) {
    mkdirSync(dirname(socketPath), { recursive: true })
    if (existsSync(socketPath)) {
      try {
        rmSync(socketPath, { force: true })
      } catch {}
    }
    Bun.serve({
      unix: socketPath,
      fetch: app.fetch,
    })
  } else {
    Bun.serve({
      hostname: '0.0.0.0',
      port,
      fetch: app.fetch,
    })
  }
}
