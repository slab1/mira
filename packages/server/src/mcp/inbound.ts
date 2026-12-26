/**
 * Bounded Inbound MCP Server (JSON-RPC 2.0)
 *
 * Allows external MCP clients / agent coordinators to inspect Mira sessions
 * and dispatch bounded background subagent tasks while enforcing Mira's
 * bearer auth, viewer RBAC, session ownership, WorkspaceConfinement, and MissionBudget.
 */
import type { Context } from 'hono'
import { desc } from 'drizzle-orm'
import { z } from 'zod'
import type { MiraDB } from '../storage/db.js'
import { sessions } from '../storage/schema.js'
import type { Bus } from '../bus/index.js'
import type { SessionPrompt } from '../session/prompt.js'
import type { Role } from '../auth/roles.js'
import { sessionVisibleTo } from '../auth/session-access.js'
import { getJob, cancelJobsForParent, taskTool } from '../tools/task.js'
import { cancelOrchestrateJobsForParent } from '../tools/orchestrate.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { ToolContext } from '../tools/registry.js'
import { codeGraphFor } from '../codegraph/index.js'
import { ensureCodeGraphBuilt } from '../tools/codegraph.js'
import { sanitizePath } from '../guardrails/index.js'
import {
  canAccessWorkspace,
  resolveWorkspaceCwd,
  workspaceActorFromRequest,
  WorkspaceAuthorizationError,
} from '../workspace/permissions.js'

export interface InboundMcpDeps {
  db: MiraDB
  bus: Bus
  prompt: SessionPrompt
  authorizedSession: (
    id: string,
    c: Context,
  ) => Promise<{
    id: string
    title: string
    model?: string
    provider?: string
    agent?: string | null
    ownerID?: string | null
    orgID?: string | null
    projectId?: string | null
    workspaceId?: string | null
    updatedAt?: number
  } | null>
  resolveOwner?: (token: string) => string | undefined
  resolveRole?: (token: string) => Role
  bearerOf?: (h?: string) => string
  orgOfOwner?: (owner: string | null | undefined) => string | undefined
  OWNERSHIP_ENABLED?: boolean | (() => boolean)
  workspaceManager?: WorkspaceManager
}

const jsonRpcSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1).max(100),
  params: z.record(z.string(), z.unknown()).optional(),
})

const toolsCallSchema = z.object({
  name: z.string().min(1).max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
})

const listSessionsArgsSchema = z.object({
  limit: z.number().int().min(1).max(50).default(20),
})

const getTranscriptArgsSchema = z.object({
  sessionID: z.string().min(1).max(120),
  limit: z.number().int().min(1).max(50).default(20),
})

const getJobArgsSchema = z.object({
  jobID: z.string().min(1).max(120),
})

const dispatchTaskArgsSchema = z.object({
  sessionID: z.string().min(1).max(120),
  description: z.string().min(1).max(120),
  prompt: z.string().min(1).max(8000),
  agent: z.string().min(1).max(60).optional(),
  projectId: z.string().min(1).max(120).optional(),
  workspaceId: z.string().min(1).max(120).optional(),
})

const abortSessionArgsSchema = z.object({
  sessionID: z.string().min(1).max(120),
})

const repoMapArgsSchema = z.object({
  projectId: z.string().min(1).max(120).optional(),
  focusFiles: z.array(z.string().min(1).max(240)).max(20).optional(),
  maxTokens: z.number().int().min(200).max(8000).default(1800),
})

const impactArgsSchema = z.object({
  file: z.string().min(1).max(240),
  projectId: z.string().min(1).max(120).optional(),
})

export const INBOUND_MCP_TOOLS = [
  {
    name: 'mira_list_sessions',
    description: 'List recent Mira sessions visible to the caller (bounded to max 50).',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: 'mira_get_transcript',
    description: 'Fetch bounded recent messages for an authorized Mira session.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        sessionID: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      required: ['sessionID'],
    },
  },
  {
    name: 'mira_get_job',
    description: 'Poll status and verification state of a background subagent job.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        jobID: { type: 'string' },
      },
      required: ['jobID'],
    },
  },
  {
    name: 'mira_dispatch_task',
    description:
      'Dispatch a bounded background subagent task within an authorized session and isolated workspace.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        sessionID: { type: 'string' },
        description: { type: 'string' },
        prompt: { type: 'string' },
        agent: { type: 'string' },
        projectId: { type: 'string' },
        workspaceId: { type: 'string' },
      },
      required: ['sessionID', 'description', 'prompt'],
    },
  },
  {
    name: 'mira_abort_session',
    description: 'Abort active streams and background jobs for an authorized Mira session.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        sessionID: { type: 'string' },
      },
      required: ['sessionID'],
    },
  },
  {
    name: 'mira_codegraph_repo_map',
    description: 'Return Personalized PageRank Repository Map ranked by structural centrality and focus files.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        focusFiles: { type: 'array', items: { type: 'string' } },
        maxTokens: { type: 'integer', minimum: 200, maximum: 8000, default: 1800 },
      },
    },
  },
  {
    name: 'mira_codegraph_impact',
    description: 'Analyze transitive production and test blast radius for a target file.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        projectId: { type: 'string' },
      },
      required: ['file'],
    },
  },
] as const

const MUTATING_MCP_TOOLS = new Set(['mira_dispatch_task', 'mira_abort_session'])

function rpcOk(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: '2.0' as const, id: id ?? null, result }
}

function rpcErr(id: string | number | null | undefined, code: number, message: string) {
  return { jsonrpc: '2.0' as const, id: id ?? null, error: { code, message } }
}

function wrapToolResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  }
}

export async function handleInboundMcpRequest(
  c: Context,
  rawBody: unknown,
  deps: InboundMcpDeps,
): Promise<{ status: 200 | 400 | 403 | 404; body: Record<string, unknown> }> {
  const parsedRpc = jsonRpcSchema.safeParse(rawBody)
  if (!parsedRpc.success) {
    return {
      status: 400,
      body: rpcErr(null, -32600, 'Invalid JSON-RPC 2.0 request'),
    }
  }
  const { id, method, params } = parsedRpc.data

  if (method === 'initialize') {
    return {
      status: 200,
      body: rpcOk(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mira-inbound-mcp', version: '0.1.0' },
      }),
    }
  }

  if (method === 'notifications/initialized' || method === 'ping') {
    return { status: 200, body: rpcOk(id, {}) }
  }

  if (method === 'tools/list') {
    return { status: 200, body: rpcOk(id, { tools: INBOUND_MCP_TOOLS }) }
  }

  if (method !== 'tools/call') {
    return { status: 200, body: rpcErr(id, -32601, `Method not found: ${method}`) }
  }

  const parsedCall = toolsCallSchema.safeParse(params ?? {})
  if (!parsedCall.success) {
    return { status: 200, body: rpcErr(id, -32602, 'Invalid tools/call params') }
  }

  const { name, arguments: rawArgs } = parsedCall.data
  const bearer = deps.bearerOf ? deps.bearerOf(c.req.header('Authorization')) : ''
  const role = deps.resolveRole && bearer ? deps.resolveRole(bearer) : 'operator'
  if (role === 'viewer' && MUTATING_MCP_TOOLS.has(name)) {
    return {
      status: 403,
      body: rpcErr(id, -32003, `Forbidden: viewer role cannot invoke mutating tool "${name}"`),
    }
  }

  const isOwnershipEnabled =
    typeof deps.OWNERSHIP_ENABLED === 'function'
      ? deps.OWNERSHIP_ENABLED()
      : Boolean(deps.OWNERSHIP_ENABLED)
  const actor = workspaceActorFromRequest(c.req, deps)

  if (name === 'mira_list_sessions') {
    const args = listSessionsArgsSchema.safeParse(rawArgs ?? {})
    if (!args.success) return { status: 200, body: rpcErr(id, -32602, 'Invalid arguments') }
    const owner =
      isOwnershipEnabled && deps.resolveOwner ? deps.resolveOwner(bearer) : undefined
    const rows = await deps.db.query.sessions.findMany({
      orderBy: desc(sessions.updatedAt),
      limit: args.data.limit * 2,
    })
    const visible = owner
      ? rows.filter((s) =>
          sessionVisibleTo(
            { ownerID: s.ownerID ?? null, orgID: s.orgID ?? null },
            owner,
            deps.orgOfOwner ?? (() => undefined),
          ),
        )
      : rows
    const sliced = visible.slice(0, args.data.limit).map((s) => ({
      id: s.id,
      title: s.title,
      model: s.model,
      agent: s.agent,
      projectId: s.projectId,
      workspaceId: s.workspaceId,
      updatedAt: s.updatedAt,
    }))
    return { status: 200, body: rpcOk(id, wrapToolResult({ sessions: sliced })) }
  }

  if (name === 'mira_get_transcript') {
    const args = getTranscriptArgsSchema.safeParse(rawArgs ?? {})
    if (!args.success) return { status: 200, body: rpcErr(id, -32602, 'Invalid arguments') }
    const sess = await deps.authorizedSession(args.data.sessionID, c)
    if (!sess) return { status: 404, body: rpcErr(id, -32004, 'Session not found or forbidden') }
    const msgs = await deps.prompt.getMessages(sess.id)
    const bounded = msgs.slice(-args.data.limit).map((m) => {
      const textParts = (m.parts ?? [])
        .filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text ?? '')
        .join('\n')
      return {
        id: m.id,
        role: m.role,
        content: textParts.slice(0, 4000),
        createdAt: m.createdAt,
      }
    })
    return {
      status: 200,
      body: rpcOk(id, wrapToolResult({ sessionID: sess.id, total: msgs.length, messages: bounded })),
    }
  }

  if (name === 'mira_get_job') {
    const args = getJobArgsSchema.safeParse(rawArgs ?? {})
    if (!args.success) return { status: 200, body: rpcErr(id, -32602, 'Invalid arguments') }
    const job = await getJob(deps.db, args.data.jobID)
    if (!job) return { status: 404, body: rpcErr(id, -32004, 'Job not found') }
    const parent = await deps.authorizedSession(job.parentSessionID, c)
    if (!parent) return { status: 404, body: rpcErr(id, -32004, 'Job not found or forbidden') }
    return {
      status: 200,
      body: rpcOk(
        id,
        wrapToolResult({
          id: job.id,
          parentSessionID: job.parentSessionID,
          childSessionID: job.childSessionID,
          agent: job.agent,
          status: job.status,
          verificationState: job.verificationState,
          result: job.result ? job.result.slice(0, 4000) : null,
          error: job.error,
          updatedAt: job.updatedAt,
        }),
      ),
    }
  }

  if (name === 'mira_dispatch_task') {
    const args = dispatchTaskArgsSchema.safeParse(rawArgs ?? {})
    if (!args.success) return { status: 200, body: rpcErr(id, -32602, 'Invalid arguments') }
    const parent = await deps.authorizedSession(args.data.sessionID, c)
    if (!parent) return { status: 404, body: rpcErr(id, -32004, 'Session not found or forbidden') }
    const effectiveActor =
      actor ??
      (parent.ownerID
        ? {
            ownerId: parent.ownerID,
            orgId: parent.orgID ?? null,
            ownershipEnabled: isOwnershipEnabled,
          }
        : undefined)
    const targetProjectId = args.data.projectId ?? parent.projectId ?? undefined
    if (targetProjectId && deps.workspaceManager && effectiveActor) {
      const targetProject = deps.workspaceManager.getProject(targetProjectId)
      if (targetProject && !canAccessWorkspace(targetProject, effectiveActor)) {
        return { status: 403, body: rpcErr(id, -32003, 'Access denied to project') }
      }
    }
    if (args.data.workspaceId && deps.workspaceManager && effectiveActor) {
      try {
        deps.workspaceManager.getWorkspace(args.data.workspaceId, effectiveActor)
      } catch (e) {
        if (e instanceof WorkspaceAuthorizationError) {
          return { status: 403, body: rpcErr(id, -32003, e.message) }
        }
        throw e
      }
    }
    let wsCtx: ToolContext['workspaceContext'] = undefined
    if (deps.workspaceManager && parent.workspaceId) {
      try {
        wsCtx = deps.workspaceManager.getWorkspace(parent.workspaceId, effectiveActor)
      } catch (e) {
        if (e instanceof WorkspaceAuthorizationError) {
          return { status: 403, body: rpcErr(id, -32003, e.message) }
        }
        throw e
      }
    }
    const toolCtx: ToolContext = {
      sessionID: parent.id,
      messageID: `mcp-${crypto.randomUUID().slice(0, 8)}`,
      db: deps.db,
      bus: deps.bus,
      workspaceManager: deps.workspaceManager,
      workspaceContext: wsCtx,
      ownerId: parent.ownerID ?? effectiveActor?.ownerId ?? wsCtx?.ownerId ?? null,
      orgId: parent.orgID ?? effectiveActor?.orgId ?? wsCtx?.orgId ?? null,
      actor: effectiveActor,
      projectId: targetProjectId,
      subagentRunner: (subOpts) => deps.prompt.runSubagent(subOpts),
    }
    try {
      const out = await taskTool.execute(
        {
          description: args.data.description,
          prompt: args.data.prompt,
          subagent_type: args.data.agent ?? 'general',
          background: true,
          ...(args.data.projectId ? { projectId: args.data.projectId } : {}),
          ...(args.data.workspaceId ? { workspaceId: args.data.workspaceId } : {}),
        },
        toolCtx,
      )
      return { status: 200, body: rpcOk(id, wrapToolResult(out)) }
    } catch (e) {
      return {
        status: 200,
        body: rpcErr(id, -32000, e instanceof Error ? e.message : String(e)),
      }
    }
  }

  if (name === 'mira_abort_session') {
    const args = abortSessionArgsSchema.safeParse(rawArgs ?? {})
    if (!args.success) return { status: 200, body: rpcErr(id, -32602, 'Invalid arguments') }
    const sess = await deps.authorizedSession(args.data.sessionID, c)
    if (!sess) return { status: 404, body: rpcErr(id, -32004, 'Session not found or forbidden') }
    const abortedStreams = deps.prompt.abortSession(sess.id)
    const cancelledTaskJobs = await cancelJobsForParent(deps.db, sess.id, deps.bus)
    const cancelledOrchJobs = await cancelOrchestrateJobsForParent(deps.db, sess.id, deps.bus)
    return {
      status: 200,
      body: rpcOk(
        id,
        wrapToolResult({
          ok: true,
          sessionID: sess.id,
          abortedStreams,
          cancelledJobs: cancelledTaskJobs + cancelledOrchJobs,
        }),
      ),
    }
  }

  if (name === 'mira_codegraph_repo_map') {
    const args = repoMapArgsSchema.safeParse(rawArgs ?? {})
    if (!args.success) return { status: 200, body: rpcErr(id, -32602, 'Invalid arguments') }
    const resolved = resolveWorkspaceCwd(undefined, args.data.projectId, {
      workspaceManager: deps.workspaceManager,
      actor,
    })
    if (!resolved.ok) {
      const status = resolved.status === 404 ? 404 : resolved.status === 403 ? 403 : 400
      return {
        status,
        body: rpcErr(id, resolved.status === 403 ? -32003 : -32004, resolved.error),
      }
    }
    const graph = codeGraphFor(deps.db)
    await ensureCodeGraphBuilt(graph, resolved.cwdReal)
    const map = graph.generateRepoMap({
      focusFiles: args.data.focusFiles,
      maxTokens: args.data.maxTokens,
    })
    return { status: 200, body: rpcOk(id, wrapToolResult(map)) }
  }

  if (name === 'mira_codegraph_impact') {
    const args = impactArgsSchema.safeParse(rawArgs ?? {})
    if (!args.success) return { status: 200, body: rpcErr(id, -32602, 'Invalid arguments') }
    const san = sanitizePath(args.data.file)
    if (!san.ok) return { status: 200, body: rpcErr(id, -32602, `Invalid file path: ${san.reason}`) }
    const resolved = resolveWorkspaceCwd(undefined, args.data.projectId, {
      workspaceManager: deps.workspaceManager,
      actor,
    })
    if (!resolved.ok) {
      const status = resolved.status === 404 ? 404 : resolved.status === 403 ? 403 : 400
      return {
        status,
        body: rpcErr(id, resolved.status === 403 ? -32003 : -32004, resolved.error),
      }
    }
    const graph = codeGraphFor(deps.db)
    await ensureCodeGraphBuilt(graph, resolved.cwdReal)
    const impact = graph.analyzeImpact(args.data.file)
    return { status: 200, body: rpcOk(id, wrapToolResult(impact)) }
  }

  return { status: 200, body: rpcErr(id, -32602, `Unknown tool: ${name}`) }
}
