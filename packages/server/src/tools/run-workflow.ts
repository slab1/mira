/**
 * run_workflow: run a model-written script that composes read-only tools, inside a
 * mount-less, network-less container. See docs/MPEE_GAP_ANALYSIS.md.
 *
 * Security properties (each is asserted by tests):
 *  - Registered only when MIRA_WORKFLOWS=1 (module exports no tool otherwise).
 *  - Offered to and callable by an agent only if its template lists `run_workflow`.
 *  - The container has no workspace mount, no network, read-only root, no capabilities;
 *    if no healthy docker/podman exists the call fails. There is no host fallback.
 *  - Every inner call is dispatched through ToolRegistry.authorizeAndExecute (permission
 *    check + agent allowlist + confinement), never through the proxy's own trust.
 *  - Every inner call is charged to the shared MissionBudget before it runs.
 *  - Evidence is a hash chain; its root is stored in the isolation audit log.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { getAgentTemplates, isKnownAgent } from '../agents/templates.js'
import {
  getAmbientMission,
  MissionBudget,
  type MissionBudgetCaps,
} from '../orchestration/mission-budget.js'
import type { JsonValue } from '../types/index.js'
import { recordIsolationAudit } from '../workspace/isolation-audit.js'
import {
  openWorkflowContainerStream,
  WorkflowContainerError,
  containerInstallHint,
  type WorkflowStream,
} from '../workflow/container.js'
import { WorkflowDispatcher } from '../workflow/dispatcher.js'
import { MAX_SCRIPT_BYTES, runWorkflow } from '../workflow/runner.js'
import { toolError, type ToolContext, type ToolDef } from './registry.js'

export const RUN_WORKFLOW_NAME = 'run_workflow'

export function isWorkflowsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MIRA_WORKFLOWS === '1'
}

/** Only agents whose template explicitly lists run_workflow may use it. */
export function agentMayUseWorkflows(agent: string | null | undefined): boolean {
  if (!agent || !isKnownAgent(agent)) return false
  const tpl = getAgentTemplates()[agent]
  return Boolean(tpl?.tools?.includes(RUN_WORKFLOW_NAME))
}

// Fallback mission roots for sessions that are not inside an orchestrate tree.
const sessionMissions = new Map<string, MissionBudget>()
function missionFor(sessionID: string, caps?: Partial<MissionBudgetCaps>): MissionBudget {
  const ambient = getAmbientMission()
  if (ambient) return ambient
  let m = sessionMissions.get(sessionID)
  if (!m) {
    m = new MissionBudget({ missionID: `wf_${sessionID.slice(0, 8)}`, caps })
    sessionMissions.set(sessionID, m)
    if (sessionMissions.size > 500) {
      const oldest = sessionMissions.keys().next().value
      if (oldest !== undefined) sessionMissions.delete(oldest)
    }
  }
  return m
}

export interface RunWorkflowToolDeps {
  openStream: () => WorkflowStream
  agentMayUse: (agent: string | null | undefined) => boolean
  isEnabled: () => boolean
  missionCaps?: Partial<MissionBudgetCaps>
}

const schema = z.object({
  script: z
    .string()
    .min(1)
    .max(MAX_SCRIPT_BYTES)
    .describe(
      'Body of an async JavaScript function with one parameter, `tools`. Call read-only tools as ' +
        'await tools.read({path}), tools.glob, tools.grep, tools.memory_search. `return` a JSON value ' +
        '(max 64 KB). No network, no filesystem, no write tools.',
    ),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
})

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

export function createRunWorkflowTool(deps: RunWorkflowToolDeps): ToolDef<typeof schema> {
  return {
    name: RUN_WORKFLOW_NAME,
    description:
      'Run a short script that makes several read-only tool calls (read, glob, grep, memory_search) ' +
      'in one step and returns a single result, instead of one model turn per call. Runs in an ' +
      'isolated container with no network or files of its own; every call is permission-checked ' +
      'and counted against the mission budget. Read-only: it cannot write, run commands or use MCP tools.',
    category: 'execution',
    schema,
    async execute({ script, timeoutMs }, ctx: ToolContext) {
      const audit = (
        action: string,
        allowed: boolean,
        reason: string | null,
        metadata: Record<string, unknown>,
      ) =>
        recordIsolationAudit({
          category: 'execution-boundary',
          action,
          allowed,
          sessionId: ctx.sessionID,
          agentId: ctx.agent ?? null,
          workspaceId: ctx.workspaceId ?? null,
          reason,
          metadata,
        })

      if (!deps.isEnabled())
        throw toolError('WORKFLOWS_DISABLED', 'run_workflow is disabled (MIRA_WORKFLOWS != 1)')
      if (!deps.agentMayUse(ctx.agent)) {
        audit('workflow_denied', false, 'agent does not list run_workflow', {
          agent: ctx.agent ?? null,
        })
        throw toolError(
          'WORKFLOW_NOT_PERMITTED',
          `agent "${ctx.agent ?? 'none'}" is not permitted to run workflows`,
        )
      }
      if (!ctx.workflowExecute)
        throw toolError('WORKFLOW_UNAVAILABLE', 'authorized executor not wired')

      const mission = missionFor(ctx.sessionID, deps.missionCaps)
      const scriptHash = sha(script)
      const runId = crypto.randomUUID()

      let stream: WorkflowStream
      try {
        stream = deps.openStream()
      } catch (err) {
        const code = err instanceof WorkflowContainerError ? err.code : 'START_FAILED'
        const message = err instanceof Error ? err.message : String(err)
        audit('workflow_container_unavailable', false, message.slice(0, 300), {
          runId,
          code,
          scriptSha256: scriptHash,
        })
        throw toolError(
          'WORKFLOW_CONTAINER_UNAVAILABLE',
          `workflow not run (fail closed): ${message}${code === 'RUNTIME_UNAVAILABLE' ? ` ${containerInstallHint()}` : ''}`,
        )
      }

      audit('workflow_started', true, null, {
        runId,
        scriptSha256: scriptHash,
        scriptBytes: Buffer.byteLength(script, 'utf8'),
        missionID: mission.missionID,
        container: stream.containerName,
      })

      const callsBefore = mission.getUsage().toolCalls
      const executeInner = ctx.workflowExecute
      const dispatcher = new WorkflowDispatcher({
        runId,
        signal: ctx.signal,
        admit: () => {
          const d = mission.admitToolCalls(1)
          return { allowed: d.allowed, detail: d.detail }
        },
        execute: (tool, args, { signal }) => executeInner(tool, args, signal),
      })
      const result = await runWorkflow({
        stream,
        dispatcher,
        script,
        totalTimeoutMs: timeoutMs ?? 60_000,
        signal: ctx.signal,
      })

      const evidenceRoot = dispatcher.evidenceRoot()
      const usage = mission.getUsage()
      audit(
        'workflow_finished',
        result.ok,
        result.ok ? null : `${result.code}: ${result.message}`.slice(0, 300),
        {
          runId,
          outcome: result.ok ? 'ok' : result.code,
          evidenceRoot,
          summary: dispatcher.summary(),
          budget: {
            missionID: mission.missionID,
            toolCallsUsed: usage.toolCalls,
            workflowCalls: usage.toolCalls - callsBefore,
            maxToolCalls: mission.caps.maxToolCalls,
          },
          calls: result.evidence.map((e) => ({
            seq: e.seq,
            tool: e.tool,
            ok: e.ok,
            code: e.errorCode,
            hash: e.hash,
          })),
        },
      )

      const base = {
        runId,
        evidenceRoot,
        evidence: result.evidence as unknown as JsonValue,
        budget: { toolCallsUsed: usage.toolCalls, maxToolCalls: mission.caps.maxToolCalls },
      }
      if (result.ok) return { ok: true, result: result.result, ...base } as JsonValue
      return {
        ok: false,
        error: { code: result.code, message: result.message },
        stderr: result.stderr,
        ...base,
      } as JsonValue
    },
  }
}

export const runWorkflowTool = createRunWorkflowTool({
  openStream: () => openWorkflowContainerStream(),
  agentMayUse: agentMayUseWorkflows,
  isEnabled: () => isWorkflowsEnabled(),
})

/** Registered only when the flag is set at startup. */
export const tools: ToolDef[] = isWorkflowsEnabled() ? [runWorkflowTool as unknown as ToolDef] : []
