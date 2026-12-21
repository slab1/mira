/**
 * Per-call admission for Playbook budget caps. The loop-level check in prompt.ts only runs before a
 * model step, so one response with several tool calls could overshoot maxToolCalls, and maxAgents /
 * maxRetries were never enforced. These functions are checked BEFORE each tool call / retry.
 */
import type { MissionBudgetCaps } from '../orchestration/mission-budget.js'

export interface PlaybookAdmissionState {
  /** tool calls already executed in this turn */
  toolCalls: number
  /** agents spawned so far, root included (starts at 1) */
  agents: number
  /** stream retries consumed so far */
  retries: number
}

export type Admission = { ok: true } | { ok: false; reason: string }

/** Tool names that spawn another agent. */
export const AGENT_SPAWNING_TOOLS: ReadonlySet<string> = new Set(['task', 'orchestrate'])

export function admitPlaybookToolCall(
  caps: Pick<MissionBudgetCaps, 'maxToolCalls' | 'maxAgents'>,
  state: PlaybookAdmissionState,
  toolName: string,
): Admission {
  if (state.toolCalls >= caps.maxToolCalls) {
    return {
      ok: false,
      reason: `playbook tool-call budget exhausted (${state.toolCalls}/${caps.maxToolCalls}); "${toolName}" not run`,
    }
  }
  if (AGENT_SPAWNING_TOOLS.has(toolName) && state.agents + 1 > caps.maxAgents) {
    return {
      ok: false,
      reason: `playbook agent budget exhausted (${state.agents}/${caps.maxAgents}); "${toolName}" not run`,
    }
  }
  return { ok: true }
}

export function admitPlaybookRetry(
  caps: Pick<MissionBudgetCaps, 'maxRetries'>,
  state: PlaybookAdmissionState,
): Admission {
  if (state.retries >= caps.maxRetries) {
    return {
      ok: false,
      reason: `playbook retry budget exhausted (${state.retries}/${caps.maxRetries})`,
    }
  }
  return { ok: true }
}
