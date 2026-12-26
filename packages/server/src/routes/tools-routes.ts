import type { Hono, Context } from 'hono'
import type { ToolRegistry } from '../tools/registry.js'
import type { PermissionManager } from '../permission/index.js'
import type { GuardrailsManager } from '../guardrails/index.js'
import type { Gateway } from '../gateway/index.js'
import { GlobalBus, type Bus } from '../bus/index.js'
import { getAgentTemplates, AGENT_TEMPLATES } from '../agents/templates.js'
import type { JsonValue, MiraConfig } from '../types/index.js'
import { getConfig } from '../config/index.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { WorkspaceActorDeps } from '../workspace/permissions.js'
import { z } from 'zod'

const BUILTIN_AGENT_KEYS: Record<string, true> = Object.fromEntries(
  Object.keys(AGENT_TEMPLATES).map((k) => [k, true as const]),
)

const completeSchema = z.object({
  prefix: z.string().max(4000).optional(),
  suffix: z.string().max(4000).optional(),
  context: z.string().max(4000).optional(),
  filePath: z.string().max(500).optional(),
  model: z.string().min(1).optional(),
  maxTokens: z.number().int().positive().max(512).optional(),
})

export function mountToolsRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: WorkspaceActorDeps & {
    tools: ToolRegistry
    permissions: PermissionManager
    guardrails: GuardrailsManager
    gateway: Gateway
    bus?: Bus
    workspaceManager?: WorkspaceManager
    authorizedSession?: (id: string, c: Context) => Promise<unknown | null>
  },
) {
  const { tools, permissions, guardrails, gateway } = deps
  const bus = deps.bus ?? GlobalBus

  // Skills — [{ name, description }] (web client also accepts legacy string[])
  app.get('/skills', async (c: Context) => {
    const { listSkillIndex } = await import('../skills/loader.js')
    return c.json(await listSkillIndex())
  })

  // Skill loader diagnostics — provenance, trustTier, SHA-256 contentHash, warnings, quarantined packs
  // (raw server filesystem sourcePath is omitted to avoid leaking host paths)
  app.get('/skills/diagnostics', async (c: Context) => {
    const rawCwd = c.req.query('cwd')?.trim()
    const projectId = c.req.query('projectId')?.trim()
    let targetCwd = process.cwd()
    if (rawCwd || projectId) {
      const { resolveWorkspaceCwd, workspaceActorFromRequest } = await import(
        '../workspace/permissions.js'
      )
      const resolved = resolveWorkspaceCwd(rawCwd, projectId, {
        workspaceManager: deps.workspaceManager,
        actor: workspaceActorFromRequest(c.req, deps),
      })
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404)
      }
      targetCwd = resolved.cwdReal
    }

    const { loadSkillsWithDiagnostics } = await import('../skills/loader.js')
    const diag = await loadSkillsWithDiagnostics(targetCwd)

    const skills = Object.values(diag.skills)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((pack) => ({
        name: pack.name,
        description: pack.description,
        version: pack.version,
        trustTier: pack.trustTier,
        origin: pack.provenance.origin,
        sourceKind: pack.provenance.sourceKind,
        contentHash: pack.contentHash,
        triggers: pack.triggers,
        dependsOn: pack.dependsOn,
        conflictsWith: pack.conflictsWith,
        scanPassed: pack.scanReport.passed,
        findingsCount: pack.scanReport.findings.length,
      }))

    const quarantined = diag.quarantined.map((q) => ({
      name: q.name,
      reasons: q.reasons,
      findings: q.scanReport.findings.map((f) => ({
        ruleId: f.ruleId,
        asi: f.asi,
        severity: f.severity,
        message: f.message,
      })),
    }))

    const warnings = diag.warnings.map((w) => ({
      skillName: w.skillName,
      code: w.code,
      ...(w.asi ? { asi: w.asi } : {}),
      severity: w.severity,
      message: w.message,
    }))

    return c.json({
      skills,
      quarantined,
      warnings,
      loadedAt: diag.loadedAt,
    })
  })

  app.get('/commands', async (c: Context) => {
    const { loadCommands } = await import('../commands/loader.js')
    const commands = await loadCommands()
    return c.json(commands)
  })

  // Tools list (for TUI introspection)
  app.get('/tools', (c: Context) => c.json(tools.list()))

  // Agent catalog — built-in lane templates + mira.json custom agents
  app.get('/agents', (c: Context) => {
    const registry = getAgentTemplates()
    return c.json(
      Object.entries(registry).map(([name, tpl]) => ({
        name,
        description: tpl.description,
        tools: [...tpl.tools],
        permissions: tpl.permissions,
        model: (tpl as { model?: string }).model ?? null,
        custom: !(name in BUILTIN_AGENT_KEYS),
      })),
    )
  })

  // Permissions check (for TUI preflight + Settings dry-run)
  app.post('/permission/check', async (c: Context) => {
    const req = (await c.req.json()) as {
      tool: string
      args?: JsonValue
      sessionID?: string
      agent?: string
    }
    if (req.agent) {
      const tpl = getAgentTemplates()[req.agent]
      if (tpl) {
        const allow = new Set<string>(tpl.tools ?? [])
        const isAllowedByLane = tpl.tools?.length ? allow.has(req.tool) : true
        if (!isAllowedByLane) {
          return c.json({
            action: 'deny',
            reason: `lane contract: agent "${req.agent}" — tool "${req.tool}" not in allowlist [${[...allow].join(', ')}]`,
            lane: {
              agent: req.agent,
              allowed: [...allow],
              blocked: true,
              permissions: tpl.permissions,
            },
          })
        }
        if (tpl.permissions === 'readonly') {
          const mutating = new Set(['write', 'edit', 'patch', 'todowrite'])
          if (mutating.has(req.tool)) {
            return c.json({
              action: 'deny',
              reason: `lane contract: agent "${req.agent}" is readonly — ${req.tool} blocked`,
              lane: { agent: req.agent, permissions: tpl.permissions, blocked: true },
            })
          }
          if (req.tool === 'bash' && req.args && typeof req.args === 'object') {
            const cmd = (req.args as Record<string, JsonValue>).command as string | undefined
            if (cmd) {
              const { classifyBashArity } = await import('../permission/index.js')
              const { level } = classifyBashArity(cmd)
              if (level > 0)
                return c.json({
                  action: 'deny',
                  reason: `lane contract: readonly agent "${req.agent}" — bash level ${level} blocked (${cmd.slice(0, 60)})`,
                  lane: {
                    agent: req.agent,
                    permissions: tpl.permissions,
                    blocked: true,
                    arity: level,
                  },
                })
            }
          }
        }
      }
    }
    const decision = await permissions.check({
      tool: req.tool,
      args: (req.args as Record<string, JsonValue>) ?? {},
      sessionID: req.sessionID ?? 'preview',
    } as import('../types/index.js').PermissionRequest)
    if (req.agent) {
      const tpl = getAgentTemplates()[req.agent]
      if (tpl)
        return c.json({
          ...decision,
          lane: { agent: req.agent, permissions: tpl.permissions, allowed: [...(tpl.tools ?? [])] },
        })
    }
    return c.json(decision)
  })

  // Pending permission prompts (reconcile on reconnect / reload)
  app.get('/permission/pending', async (c: Context) => {
    const sessionID = c.req.query('sessionID') || undefined
    if (sessionID && deps.authorizedSession) {
      if (!(await deps.authorizedSession(sessionID, c))) {
        return c.json({ error: 'not found' }, 404)
      }
      return c.json({ pending: bus.listPendingPermissions(sessionID) })
    }
    const items = bus.listPendingPermissions(sessionID)
    if (!deps.authorizedSession) {
      return c.json({ pending: items })
    }
    const visible: typeof items = []
    const cache = new Map<string, boolean>()
    for (const item of items) {
      if (!item.sessionID) continue
      let allowed = cache.get(item.sessionID)
      if (allowed === undefined) {
        allowed = Boolean(await deps.authorizedSession(item.sessionID, c))
        cache.set(item.sessionID, allowed)
      }
      if (allowed) visible.push(item)
    }
    return c.json({ pending: visible })
  })

  // Reply to a pending permission prompt over REST (paired with WS permission.reply)
  app.post('/permission/reply', async (c: Context) => {
    const body = (await c.req.json().catch(() => null)) as {
      toolCallID?: string
      nonce?: string
      decision?: string
      action?: string
    } | null
    const toolCallID = typeof body?.toolCallID === 'string' ? body.toolCallID.trim() : ''
    const nonce = typeof body?.nonce === 'string' ? body.nonce.trim() : ''
    const rawDecision = body?.decision ?? body?.action
    const decision = rawDecision === 'allow' ? 'allow' : rawDecision === 'deny' ? 'deny' : null
    if (!toolCallID || !nonce || !decision) {
      return c.json(
        { ok: false, error: 'toolCallID, nonce, and decision ("allow"|"deny") required' },
        400,
      )
    }
    const pending = bus.getPendingPermission(toolCallID)
    if (!pending) {
      return c.json(
        {
          ok: false,
          status: 'not_found',
          error: 'Permission request not found or already resolved',
        },
        404,
      )
    }
    if (deps.authorizedSession) {
      if (!pending.sessionID || !(await deps.authorizedSession(pending.sessionID, c))) {
        return c.json(
          {
            ok: false,
            status: 'not_found',
            error: 'Permission request not found or already resolved',
          },
          404,
        )
      }
    }
    const result = bus.resolvePermissionReply({ toolCallID, nonce, decision })
    if (!result.ok) {
      return c.json(
        {
          ok: false,
          status: result.status,
          error:
            result.status === 'nonce_mismatch'
              ? 'Invalid nonce'
              : 'Permission request not found or already resolved',
        },
        result.status === 'nonce_mismatch' ? 403 : 404,
      )
    }
    return c.json({ ok: true, status: 'resolved', decision })
  })

  // Guardrails audit preview (dry-run)
  app.post('/guardrails/check', async (c: Context): Promise<Response> => {
    const body = (await c.req.json().catch(() => null)) as {
      tool?: string
      args?: JsonValue
      sessionID?: string
    } | null
    if (!body?.tool) return c.json({ error: 'tool required' }, 400)
    const args: JsonValue = body.args ?? {}
    const result = await guardrails.check(body.tool, args, {
      sessionID: body.sessionID ?? 'preview',
    })
    return c.json(result)
  })

  // Lane-contract preview: which tools would filterToolsForAgent allow for a given agent?
  app.get('/agents/:name/preview', (c: Context) => {
    const name = c.req.param('name')
    if (!name) return c.json({ error: 'agent required' }, 400)
    const tpl = getAgentTemplates()[name]
    if (!tpl) return c.json({ error: `unknown agent "${name}"` }, 404)
    const allTools = tools.list().map((t) => t.name)
    const allow = tpl.tools?.length ? new Set<string>(tpl.tools) : null
    const allowed = allow ? allTools.filter((n) => allow.has(n)) : allTools
    const blocked = allow ? allTools.filter((n) => !allow.has(n)) : []
    return c.json({
      agent: name,
      permissions: tpl.permissions,
      allowed,
      blocked,
      allowlist: tpl.tools ?? [],
    })
  })

  // Brio — closed-set scoring via colibri (POST /tools/brio or POST /v1/brio, keeps nvidia primary)
  // Web calls POST /tools/brio with {state, question, options} / {state, questions[]} / {state, schema, task}
  // Returns {ok:true, baseURL, model, result:{answer,entropy,choices,usage}} or {ok:false, hint}
  // Also aliased to POST /v1/brio for direct colibri-compatible path via Mira.
  const brioHandler = async (c: Context) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object')
      return c.json(
        {
          ok: false,
          error: 'body required',
          hint: 'POST {state, question, options} or {state, questions[]} or {state, schema, task}',
        },
        400,
      )
    try {
      const { brioTool } = await import('../tools/brio.js')
      const { runInternalTool } = await import('../tools/internal-call.js')
      const out = (await runInternalTool(
        brioTool,
        'brio',
        body,
        { sessionID: 'brio', messageID: 'brio' },
        'route:brio',
      )) as Record<string, unknown>
      // out.ok false still returns 200 so web can show hint without 4xx error flash
      return c.json(out, 200)
    } catch (e) {
      return c.json(
        {
          ok: false,
          error: String(e),
          hint: 'Is colibri running? `COLI_MODEL=/data/olmoe ./colibri/c/coli serve --port 8000`',
        },
        500,
      )
    }
  }
  app.post('/tools/brio', brioHandler)
  app.post('/v1/brio', brioHandler)
  // GET /health already probes colibri via /v1/models — keep GET /health colibri probe alive

  // Autocomplete — ghost-text via gateway
  app.post('/complete', async (c: Context) => {
    if (process.env.MIRA_AUTOCOMPLETE === '0')
      return c.json({ error: 'autocomplete disabled (MIRA_AUTOCOMPLETE=0)' }, 403)
    const parsed = completeSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success)
      return c.json(
        {
          error: 'invalid complete',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    const { prefix = '', suffix = '', context, filePath, model, maxTokens = 64 } = parsed.data
    const effectivePrompt =
      context ??
      (prefix || suffix
        ? `Complete the code. File: ${filePath ?? 'unknown'}\nPrefix:\n${prefix.slice(-2000)}\nSuffix:\n${suffix.slice(0, 1000)}\nProvide only the completion (no explanation, no markdown).`
        : '')
    if (!effectivePrompt.trim()) return c.json({ error: 'prefix/suffix or context required' }, 400)
    const cfg = getConfig() as MiraConfig & { smallModel?: string }
    const m = model ?? process.env.MIRA_AUTOCOMPLETE_MODEL ?? cfg.smallModel ?? cfg.model
    try {
      const res = await gateway.complete({ model: m, prompt: effectivePrompt, maxTokens })
      return c.json({ text: res.text, model: m, prefix, suffix })
    } catch (e) {
      return c.json({ error: String(e), model: m }, 500)
    }
  })
  app.post('/autocomplete', async (c: Context) => {
    if (process.env.MIRA_AUTOCOMPLETE === '0')
      return c.json({ error: 'autocomplete disabled (MIRA_AUTOCOMPLETE=0)' }, 403)
    const parsed = completeSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success)
      return c.json(
        {
          error: 'invalid complete',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        },
        400,
      )
    const { prefix = '', suffix = '', context, filePath, model, maxTokens = 64 } = parsed.data
    const effectivePrompt =
      context ??
      (prefix || suffix
        ? `Complete the code. File: ${filePath ?? 'unknown'}\nPrefix:\n${prefix.slice(-2000)}\nSuffix:\n${suffix.slice(0, 1000)}\nProvide only the completion (no explanation, no markdown).`
        : '')
    if (!effectivePrompt.trim()) return c.json({ error: 'prefix/suffix or context required' }, 400)
    const cfg = getConfig() as MiraConfig & { smallModel?: string }
    const m = model ?? process.env.MIRA_AUTOCOMPLETE_MODEL ?? cfg.smallModel ?? cfg.model
    try {
      const res = await gateway.complete({ model: m, prompt: effectivePrompt, maxTokens })
      return c.json({ text: res.text, model: m, prefix, suffix })
    } catch (e) {
      return c.json({ error: String(e), model: m }, 500)
    }
  })
}
