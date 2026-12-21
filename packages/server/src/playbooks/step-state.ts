/**
 * Playbook step state, replayed from the observed tool calls.
 *
 * Steps run in declared order. A step that declares `requiredTools` is completed when each of
 * those tools has succeeded after the previous verifiable step completed. A step with no
 * `requiredTools` cannot be proven from tool calls, so it is `unverifiable` (recorded, never
 * silently counted as completed). This module only observes; it enforces nothing.
 */
import { toolCallFailed, type EvidenceToolCall } from './evidence.js'

export type StepState = 'completed' | 'failed' | 'incomplete' | 'pending' | 'unverifiable'

export interface StepDef {
  id: string
  requiredTools?: string[]
  stopOnFailure?: boolean
}

export interface StepRecord {
  id: string
  state: StepState
  /** Indexes (into the tool call list) of the calls that satisfied this step. */
  callIndexes: number[]
  reason?: string
}

export function replayStepState(
  steps: readonly StepDef[],
  toolCalls: EvidenceToolCall[],
): StepRecord[] {
  const out: StepRecord[] = []
  let cursor = 0
  let blocked = false
  for (const step of steps) {
    const required = step.requiredTools ?? []
    if (required.length === 0) {
      out.push({
        id: step.id,
        state: 'unverifiable',
        callIndexes: [],
        reason: 'declares no requiredTools',
      })
      continue
    }
    if (blocked) {
      out.push({
        id: step.id,
        state: 'pending',
        callIndexes: [],
        reason: 'an earlier step is not completed',
      })
      continue
    }
    const satisfied = new Map<string, number>()
    const failedTools = new Set<string>()
    let last = cursor
    for (let i = cursor; i < toolCalls.length; i++) {
      const tc = toolCalls[i]
      if (!required.includes(tc.tool)) continue
      if (toolCallFailed(tc)) {
        if (!satisfied.has(tc.tool)) failedTools.add(tc.tool)
        continue
      }
      if (!satisfied.has(tc.tool)) {
        satisfied.set(tc.tool, i)
        failedTools.delete(tc.tool)
        last = Math.max(last, i + 1)
      }
    }
    const missing = required.filter((t) => !satisfied.has(t))
    const callIndexes = Array.from(satisfied.values()).sort((a, b) => a - b)
    if (missing.length === 0) {
      out.push({ id: step.id, state: 'completed', callIndexes })
      cursor = last
      continue
    }
    blocked = true
    const hadFailure = missing.some((t) => failedTools.has(t))
    out.push({
      id: step.id,
      state: hadFailure ? 'failed' : satisfied.size > 0 ? 'incomplete' : 'incomplete',
      callIndexes,
      reason: `missing ${missing.join(', ')}${hadFailure ? ` (failed: ${missing.filter((t) => failedTools.has(t)).join(', ')})` : ''}`,
    })
  }
  return out
}

/** Verifiable steps that did not complete. Unverifiable steps never block. */
export function unfinishedSteps(records: readonly StepRecord[]): StepRecord[] {
  return records.filter((r) => r.state !== 'completed' && r.state !== 'unverifiable')
}
