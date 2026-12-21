/**
 * Pure structured handoff envelope helpers extracted from `tools/orchestrate.ts` (ARCH-1).
 *
 * Zero I/O, zero database, zero side effects — preserves exact envelope shape and
 * prompt-formatting behavior while enabling direct unit and eval coverage.
 */

export type HandoffNodeStatus = 'completed' | 'failed' | 'skipped' | 'cancelled'

export interface OrchestrateHandoffEnvelope {
  taskId: string
  agent: string
  status: HandoffNodeStatus
  summary: string
  sessionID?: string
  jobID?: string
  workspaceId?: string
  changedFiles: string[]
  verification?: { state: string; at?: number }
  error?: string
  timestamp: number
}

export interface BuildHandoffInput {
  taskId: string
  agent?: string
  status: HandoffNodeStatus
  text?: string
  error?: string
  sessionID?: string
  jobID?: string
  workspaceId?: string
  changedFiles?: readonly string[]
  verification?: { state: string; at?: number }
  timestamp?: number
}

export function buildHandoffEnvelope(input: BuildHandoffInput): OrchestrateHandoffEnvelope {
  const uniqueFiles = [...new Set((input.changedFiles ?? []).filter(Boolean))].slice(0, 25)
  return {
    taskId: input.taskId,
    agent: input.agent ?? 'general',
    status: input.status,
    summary: (input.text ?? input.error ?? '').slice(0, 1200),
    ...(input.sessionID ? { sessionID: input.sessionID } : {}),
    ...(input.jobID ? { jobID: input.jobID } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    changedFiles: uniqueFiles,
    ...(input.verification ? { verification: input.verification } : {}),
    ...(input.error ? { error: input.error.slice(0, 400) } : {}),
    timestamp: input.timestamp ?? Date.now(),
  }
}

export function formatUpstreamHandoff(id: string, h: OrchestrateHandoffEnvelope): string {
  const meta = [
    `agent=${h.agent}`,
    `status=${h.status}`,
    h.workspaceId ? `workspace=${h.workspaceId}` : null,
    h.sessionID ? `session=${h.sessionID}` : null,
    h.verification ? `verification=${h.verification.state}` : null,
    h.changedFiles.length > 0 ? `files=[${h.changedFiles.join(', ')}]` : 'files=[]',
  ]
    .filter(Boolean)
    .join(' ')
  return `[Upstream Handoff ${id}] (${meta})\n[${id} summary]: ${h.summary}`
}

export function formatHandoffContext(
  edgeIDs: readonly string[],
  priorResults: ReadonlyMap<string, string>,
  priorHandoffs: ReadonlyMap<string, OrchestrateHandoffEnvelope>,
): string {
  return edgeIDs
    .filter((id) => priorResults.has(id) || priorHandoffs.has(id))
    .map((id) => {
      const h = priorHandoffs.get(id)
      if (!h) {
        return `[${id} summary]: ${(priorResults.get(id) ?? '').slice(0, 1200)}`
      }
      return formatUpstreamHandoff(id, h)
    })
    .join('\n\n')
}
