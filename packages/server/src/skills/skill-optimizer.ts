/**
 * Proposal + evaluation cycle for skill evolution.
 *
 * The edit generator and the evidence providers are INJECTED. Nothing here calls a model or
 * runs a benchmark by itself, so importing/using this module never spends money. A cycle
 * stops at an evaluation verdict: approval and activation stay explicit human steps.
 */
import type { RunRecord } from '../eval/run-metrics.js'
import {
  evaluateSkillCandidate,
  type SkillEvalConfig,
  type SkillEvaluation,
  type SkillRegistry,
  type SkillVersion,
  type TaskSets,
} from './skill-evolution.js'

export interface EditProposal {
  content: string
  rationale: string
}

export type EditGenerator = (ctx: {
  slug: string
  baseContent: string
  /** rejected/blocked/static-rejected attempts so the generator can avoid repeating them */
  previousAttempts: Array<{
    status: string
    rationale: string
    findings: string[]
    reasons: string[]
  }>
}) => Promise<EditProposal>

export interface EvidenceProvider {
  /** Runs for the CURRENT active skill on optimization + held-out + regression tasks. */
  baseline(): Promise<RunRecord[]>
  /** Runs for the candidate content on the same tasks, same model/config. */
  candidate(content: string): Promise<RunRecord[]>
}

export interface CycleResult {
  version: SkillVersion
  evaluation?: SkillEvaluation
  stage: 'static_rejected' | 'evaluated'
}

const norm = (s: string) => s.replace(/\r\n/g, '\n').trim()

export async function runEvolutionCycle(opts: {
  registry: SkillRegistry
  slug: string
  generate: EditGenerator
  evidence: EvidenceProvider
  sets: TaskSets
  config?: Partial<SkillEvalConfig>
  proposedBy?: string
}): Promise<CycleResult> {
  const active = opts.registry.active(opts.slug)
  if (!active) throw new Error(`no active baseline registered for ${opts.slug}`)
  const previousAttempts = opts.registry
    .all(opts.slug)
    .filter((v) => v.parentHash === active.versionHash && v.status !== 'candidate')
    .map((v) => ({
      status: v.status,
      rationale: v.rationale,
      findings: v.staticFindings,
      reasons: v.evaluation?.reasons ?? [],
    }))

  const proposal = await opts.generate({
    slug: opts.slug,
    baseContent: active.content,
    previousAttempts,
  })
  if (!proposal.content.trim()) throw new Error('generator returned empty content')
  if (norm(proposal.content) === norm(active.content))
    throw new Error('generator returned the current content unchanged')

  const version = opts.registry.propose(opts.slug, proposal.content, {
    proposedBy: opts.proposedBy ?? 'optimizer',
    rationale: proposal.rationale,
  })
  if (version.status === 'static_rejected') return { version, stage: 'static_rejected' }

  const [baseline, candidate] = [
    await opts.evidence.baseline(),
    await opts.evidence.candidate(proposal.content),
  ]
  const evaluation = evaluateSkillCandidate({
    baseline,
    candidate,
    sets: opts.sets,
    config: opts.config,
  })
  const recorded = opts.registry.recordEvaluation(opts.slug, version.versionHash, evaluation)
  return { version: recorded, evaluation, stage: 'evaluated' }
}
