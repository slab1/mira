/**
 * Pure result-merging helpers extracted from `tools/orchestrate.ts` (ARCH-1).
 *
 * Keeps merge strategies side-effect free and directly unit-testable without
 * pulling in session, database, or bus dependencies.
 */
import type { MergeStrategy } from './orchestrate-planner.js'
import type { HandoffNodeStatus, OrchestrateHandoffEnvelope } from './orchestrate-handoff.js'

export interface NodeResult {
  id: string
  agent?: string
  jobID?: string
  status: HandoffNodeStatus
  sessionID?: string
  text?: string
  error?: string
  handoff?: OrchestrateHandoffEnvelope
}

export function mergeResults(
  goal: string,
  strategy: MergeStrategy,
  results: readonly NodeResult[],
): string {
  const done = results.filter((r) => r.status === 'completed')
  const previews = done.map((r) => `[${r.id}]: ${(r.text ?? '').slice(0, 600)}`)
  if (strategy === 'best-of-n') {
    const best = [...done].sort((a, b) => (b.text?.length ?? 0) - (a.text?.length ?? 0))[0]
    return best
      ? `Best of ${done.length} for "${goal}": [${best.id}] ${(best.text ?? '').slice(0, 1200)}`
      : `No completed nodes for "${goal}"`
  }
  if (strategy === 'independent-review') {
    return `Independent review for "${goal}" (${done.length}/${results.length} completed):\n${previews.join('\n')}`
  }
  return `Synthesis for "${goal}" (${done.length}/${results.length} completed):\n${previews.join('\n')}`
}
