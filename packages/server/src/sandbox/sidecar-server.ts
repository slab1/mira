/**
 * Mira Sandbox Runner Sidecar (`mira-sandbox`)
 *
 * Companion daemon intended to run alongside the main Mira server container in
 * `docker-compose.yml` so the main server stays `read_only: true`, non-root, and
 * free of `/var/run/docker.sock` while still providing real OS/container isolation
 * over an authenticated Unix domain socket.
 */

import { Hono } from 'hono'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defaultSandboxSessionManager } from './session-manager.js'
import { cleanupWorkspaceSandboxDirs } from './rootfs-manager.js'
import { defaultEgressProxyRegistry } from '../workspace/egress-proxy.js'
import { ExecutionBoundary } from '../workspace/execution-boundary.js'
import { isBlockedWorkspaceRoot } from '../workspace/errors.js'
import type { WorkloadTrustClass } from '../workspace/isolation-policy.js'
import { sanitizeCommand } from '../guardrails/index.js'

const VALID_TRUST_CLASSES = new Set<WorkloadTrustClass>([
  'trusted-local',
  'restricted',
  'untrusted',
  'external',
  'self-improvement',
  'production',
])

export function createSandboxSidecarApp(opts?: { token?: string }) {
  const app = new Hono()
  const requiredToken = opts?.token ?? process.env.MIRA_SANDBOX_SIDECAR_TOKEN?.trim()

  app.use('*', async (c, next) => {
    if (c.req.path === '/healthz') return next()
    if (requiredToken) {
      const auth = c.req.header('Authorization') ?? ''
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : auth.trim()
      if (bearer !== requiredToken) {
        return c.json({ error: 'Unauthorized sidecar caller' }, 401)
      }
    }
    return next()
  })

  app.get('/healthz', (c) => {
    const report = ExecutionBoundary.getCapabilityReport()
    return c.json({ ok: report.compliantForUntrusted, report })
  })

  app.post('/v1/exec', async (c) => {
    const body = (await c.req.json()) as {
      workspaceId?: string
      command: string
      cwd: string
      writable?: boolean
      timeoutMs?: number
      trustClass?: WorkloadTrustClass
      preset?: string
      env?: Record<string, string>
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

    const trustClass: WorkloadTrustClass =
      body.trustClass && VALID_TRUST_CLASSES.has(body.trustClass)
        ? body.trustClass
        : 'restricted'

    try {
      const outcome = await ExecutionBoundary.runShell({
        command: body.command,
        cwd: resolvedCwd,
        writable: body.writable,
        timeoutMs: body.timeoutMs,
        trustClass,
        preset: body.preset,
        skipSidecar: true,
      })
      return c.json({
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        exitCode: outcome.exitCode,
        runtime: outcome.runtime ?? outcome.provider,
        isolated: outcome.isolated,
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
    const disposedSessions = await defaultSandboxSessionManager.disposeWorkspace(workspaceId)
    await defaultEgressProxyRegistry.disposeWorkspace(workspaceId)
    cleanupWorkspaceSandboxDirs(workspaceId)
    return c.json({ ok: true, workspaceId, disposedSessions })
  })

  return app
}

if (import.meta.main) {
  const socketPath = process.env.MIRA_SANDBOX_SIDECAR_SOCK?.trim()
  const port = Number.parseInt(process.env.MIRA_SANDBOX_SIDECAR_PORT ?? '4097', 10)
  const app = createSandboxSidecarApp()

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
