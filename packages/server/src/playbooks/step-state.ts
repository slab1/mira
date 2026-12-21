/**
 * Playbook step state, replayed from the observed tool calls.
 *
 * Steps run in declared order. A step that declares `requiredTools` is completed when each of
 * those tools has succeeded after the previous verifiable step completed. A step with no
 * `requiredTools` cannot be proven from tool calls, so it is `unverifiable` (recorded, never
 * silently counted as completed). This module only observes; it enforces nothing.
 */
import {
  buildEvidenceLedger,
  extractCitationsFromText,
  toolCallFailed,
  verifyCitations,
  type EvidenceToolCall,
} from './evidence.js'
import { validateStepOutput } from './output-schema.js'

export type StepState = 'completed' | 'failed' | 'incomplete' | 'pending' | 'unverifiable'

export interface StepDef {
  id: string
  requiredTools?: string[]
  stopOnFailure?: boolean
  expectedOutputSchema?: Record<string, unknown>
  /** When true, every `path:line` citation in the step output must verify against the ledger. */
  requireCitations?: boolean
}

export interface StepRecord {
  id: string
  state: StepState
  /** Indexes (into the tool call list) of the calls that satisfied this step. */
  callIndexes: number[]
  reason?: string
  outputValid?: boolean
  outputErrors?: string[]
  missingCitations?: string[]
}

export interface ReplayStepOptions {
  /** Per-step recorded assistant outputs keyed by step id. When supplied, schemas gate mid-step. */
  stepOutputs?: Record<string, string | undefined>
  /** Workspace root used to normalize evidence citations. */
  cwd?: string
}

export function replayStepState(
  steps: readonly StepDef[],
  toolCalls: EvidenceToolCall[],
  options?: ReplayStepOptions,
): StepRecord[] {
  const out: StepRecord[] = []
  let cursor = 0
  let blocked = false
  const enforceOutputs = options?.stepOutputs !== undefined
  const stepOutputs = options?.stepOutputs
  const ledger = enforceOutputs ? buildEvidenceLedger(toolCalls, options?.cwd ?? process.cwd()) : []

  for (const step of steps) {
    const required = step.requiredTools ?? []
    const hasContract = Boolean(step.expectedOutputSchema || step.requireCitations)

    if (required.length === 0 && !(enforceOutputs && hasContract)) {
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

    if (missing.length > 0) {
      blocked = true
      const hadFailure = missing.some((t) => failedTools.has(t))
      out.push({
        id: step.id,
        state: hadFailure ? 'failed' : 'incomplete',
        callIndexes,
        reason: `missing ${missing.join(', ')}${hadFailure ? ` (failed: ${missing.filter((t) => failedTools.has(t)).join(', ')})` : ''}`,
      })
      continue
    }

    if (enforceOutputs && hasContract) {
      const rawOutput = stepOutputs?.[step.id]
      if (step.expectedOutputSchema) {
        const v = validateStepOutput(rawOutput, step.expectedOutputSchema)
        if (!v.valid) {
          blocked = true
          out.push({
            id: step.id,
            state: 'incomplete',
            callIndexes,
            outputValid: false,
            outputErrors: v.errors,
            reason: `output schema invalid: ${v.errors.join('; ')}`,
          })
          continue
        }
      }
      if (step.requireCitations) {
        const citations = rawOutput ? extractCitationsFromText(rawOutput, options?.cwd ?? process.cwd()) : []
        const verdicts = verifyCitations(citations, ledger)
        const unverified = verdicts
          .filter((v) => !v.verified)
          .map((v) =>
            v.citation.start !== undefined
              ? `${v.citation.path}:${v.citation.start}${v.citation.end !== undefined && v.citation.end !== v.citation.start ? `-${v.citation.end}` : ''}`
              : v.citation.path,
          )
        if (citations.length === 0 || unverified.length > 0) {
          blocked = true
          out.push({
            id: step.id,
            state: 'incomplete',
            callIndexes,
            outputValid: step.expectedOutputSchema ? true : undefined,
            missingCitations: citations.length === 0 ? ['(no citations in step output)'] : unverified,
            reason:
              citations.length === 0
                ? 'evidence missing: step output contains no verified citations'
                : `evidence missing: unverified citations (${unverified.join(', ')})`,
          })
          continue
        }
      }
      out.push({
        id: step.id,
        state: 'completed',
        callIndexes,
        outputValid: step.expectedOutputSchema ? true : undefined,
      })
      cursor = last
      continue
    }

    out.push({ id: step.id, state: 'completed', callIndexes })
    cursor = last
  }
  return out
}

/** Verifiable steps that did not complete. Unverifiable steps never block. */
export function unfinishedSteps(records: readonly StepRecord[]): StepRecord[] {
  return records.filter((r) => r.state !== 'completed' && r.state !== 'unverifiable')
}

export interface StepGate {
  steps: readonly StepDef[]
  /** Live view of the tool calls observed so far in this mission. */
  getCalls: () => EvidenceToolCall[]
  /** Optional live view of per-step assistant outputs for mid-step schema & citation gating. */
  getStepOutputs?: () => Record<string, string | undefined>
  /** Workspace root used to normalize evidence citations. */
  cwd?: string
}

/**
 * Enforcement decision for the next tool call. Only meaningful for playbooks that opted in by
 * requiring `steps_completed`; the caller decides that by attaching a gate.
 *
 * - A failed `stopOnFailure` step stops the run: only that step's own required tools (a retry)
 *   may be called until it completes.
 * - A step whose `expectedOutputSchema` or `requireCitations` contract has not passed blocks
 *   tools exclusive to later steps until valid output and verified evidence are recorded.
 * - A tool that appears only in the `requiredTools` of a later step is denied until every earlier
 *   verifiable step has completed.
 * A tool no step lists is never gated here (the toolbox allow/deny lists still apply).
 */
export function checkStepGate(
  toolName: string,
  gate: StepGate,
): { code: string; message: string } | null {
  const options: ReplayStepOptions | undefined = gate.getStepOutputs
    ? { stepOutputs: gate.getStepOutputs(), cwd: gate.cwd }
    : undefined
  const records = replayStepState(gate.steps, gate.getCalls(), options)
  const activeIdx = records.findIndex((r) => r.state !== 'completed' && r.state !== 'unverifiable')
  if (activeIdx < 0) return null
  const active = gate.steps[activeIdx]
  const activeRecord = records[activeIdx]
  const activeTools = active.requiredTools ?? []
  if (activeRecord.state === 'failed' && active.stopOnFailure !== false) {
    if (!activeTools.includes(toolName)) {
      return {
        code: 'PLAYBOOK_STEP_FAILED',
        message: `Playbook step "${active.id}" failed (${activeRecord.reason ?? 'required tool failed'}); retry ${activeTools.join(', ')} or stop and report the failure. "${toolName}" is blocked until the step completes.`,
      }
    }
    return null
  }
  const allowed = new Set<string>()
  for (let i = 0; i <= activeIdx; i++)
    for (const t of gate.steps[i].requiredTools ?? []) allowed.add(t)
  const later = gate.steps
    .slice(activeIdx + 1)
    .some((st) => (st.requiredTools ?? []).includes(toolName))
  if (later && !allowed.has(toolName)) {
    if (activeRecord.outputValid === false) {
      return {
        code: 'PLAYBOOK_STEP_OUTPUT_INVALID',
        message: `Playbook step "${active.id}" output is invalid (${activeRecord.reason ?? 'schema mismatch'}); provide valid JSON output before using "${toolName}".`,
      }
    }
    if (activeRecord.missingCitations && activeRecord.missingCitations.length > 0) {
      return {
        code: 'PLAYBOOK_STEP_EVIDENCE_MISSING',
        message: `Playbook step "${active.id}" lacks verified evidence (${activeRecord.missingCitations.join(', ')}); inspect and cite those files before using "${toolName}".`,
      }
    }
    return {
      code: 'PLAYBOOK_STEP_ORDER',
      message: `Playbook step "${active.id}" is not complete (${activeRecord.reason ?? 'in progress'}); finish it before using "${toolName}".`,
    }
  }
  return null
}
