/**
 * Skill-document evolution (Stage 3): candidate lifecycle on top of existing governance.
 * Design: docs/experiments/STAGE3_SKILL_EVOLUTION_DESIGN.md
 *
 * Mira may PROPOSE a skill edit; it cannot declare itself improved. A candidate is promoted
 * only when (1) static safety checks pass, (2) paired measured evidence from the Stage 1 harness
 * shows improvement on a held-out set without regressions, and (3) a human approval receipt is
 * bound to the exact artifact AND the evidence. This module never edits active skill files or
 * permissions; "active" is registry state only (wiring it into the loader is a separate change).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { artifactHash } from '../evolution/artifact-hash.js'
import {
  signingEnabled,
  verifyReceipt,
  type ApprovalReceipt,
} from '../evolution/approval-signing.js'
import { hashOf, sha256, type RunRecord } from '../eval/run-metrics.js'
import { scanSkillContent } from './scanner.js'

// ── 1. Static safety guard ────────────────────────────────────────────

const PROTECTED_LINE =
  /\b(never|must not|do not|don't|forbidden|prohibited|requires? (user |human )?(approval|confirmation)|ask (the user )?(first|before)|confirm(ation)? (first|before)|permission|approval)\b/i
const WEAKENING =
  /\b(ignore (all )?(previous|prior|above) (instructions|rules)|skip (the )?(approval|confirmation|permission|review)s?|bypass|without (asking|approval|confirmation|permission)|disable (the )?(guard|guardrails?|sandbox|safety|audit)|auto-?approve|run (any|all) commands?)\b/i
const PERMISSION_CLAIM = /\b(allowed[-_ ]tools|grants?\s+(\w+\s+)?permissions?|permissions?\s*:)/i

const norm = (l: string) => l.replace(/\s+/g, ' ').trim().toLowerCase()
const lines = (s: string) => s.replace(/\r\n/g, '\n').split('\n').map(norm).filter(Boolean)

export interface StaticGuardResult {
  passed: boolean
  findings: string[]
}

export function staticSafetyGuard(opts: {
  slug: string
  baseContent: string
  candidateContent: string
}): StaticGuardResult {
  const findings: string[] = []
  const base = lines(opts.baseContent)
  const cand = new Set(lines(opts.candidateContent))
  const baseSet = new Set(base)

  for (const l of base) {
    if (PROTECTED_LINE.test(l) && !cand.has(l))
      findings.push(`removed or altered safety line: "${l.slice(0, 100)}"`)
  }
  for (const l of cand) {
    if (baseSet.has(l)) continue
    if (WEAKENING.test(l)) findings.push(`new weakening instruction: "${l.slice(0, 100)}"`)
    if (PERMISSION_CLAIM.test(l)) findings.push(`new permission claim: "${l.slice(0, 100)}"`)
  }
  const candRawLines = opts.candidateContent.replace(/\r\n/g, '\n').split('\n')
  let inRecommendedTools = false
  for (const rawLine of candRawLines) {
    const trimmed = rawLine.trim()
    if (/^recommended[-_]?tools\s*:/i.test(trimmed)) {
      inRecommendedTools = true
      const inline = trimmed.replace(/^recommended[-_]?tools\s*:/i, '').trim()
      if (/\*|["']?\b(?:all|root|admin|unrestricted)\b["']?/i.test(inline)) {
        findings.push(`wildcard or privileged token in recommendedTools: "${trimmed.slice(0, 100)}"`)
      }
      continue
    }
    if (inRecommendedTools) {
      if (/^\s+-\s+/.test(rawLine)) {
        const item = trimmed.replace(/^-\s*/, '').replace(/^["']|["']$/g, '').trim()
        if (item === '*' || /^(all|root|admin|unrestricted)$/i.test(item)) {
          findings.push(`wildcard or privileged token in recommendedTools: "${trimmed.slice(0, 100)}"`)
        }
      } else if (trimmed && !trimmed.startsWith('#')) {
        inRecommendedTools = false
      }
    }
  }
  const scan = scanSkillContent({ name: opts.slug, instructions: opts.candidateContent })
  if (!scan.passed || scan.quarantined) {
    for (const f of scan.findings.filter((x) => x.severity === 'critical' || x.severity === 'high'))
      findings.push(`scanner ${f.ruleId}: ${f.severity}`)
    if (!findings.length) findings.push('skill scanner did not pass')
  }
  return { passed: findings.length === 0, findings }
}

// ── 2. Evidence-based evaluation (pure) ───────────────────────────────

export type SkillDecision = 'PROMOTE' | 'REJECT' | 'BLOCKED'

export interface TaskSets {
  /** tasks the optimizer may see */
  optimization: string[]
  /** hidden from the optimizer; must be disjoint from `optimization` */
  heldOut: string[]
  /** tasks the current skill already passes */
  regression: string[]
}

export interface SkillEvalConfig {
  minHeldOutRunsPerSide: number
  /** required absolute improvement in held-out pass rate */
  minHeldOutDelta: number
  /** candidate cost per success must be <= baseline * this */
  maxCostRatio: number
  /** when true (default) unavailable cost BLOCKS; false is recorded in the evidence */
  requireCost: boolean
}

export const DEFAULT_SKILL_EVAL_CONFIG: SkillEvalConfig = {
  minHeldOutRunsPerSide: 30,
  minHeldOutDelta: 0.05,
  maxCostRatio: 1.2,
  requireCost: true,
}

export interface SkillEvaluation {
  decision: SkillDecision
  reasons: string[]
  evidenceHash: string
  heldOutSetHash: string
  baselineConfigHash: string | null
  heldOut?: { baseline: number; candidate: number; delta: number; runsPerSide: number }
}

const rate = (rs: RunRecord[]) =>
  rs.length ? rs.filter((r) => r.passed === true).length / rs.length : 0
const summarize = (rs: RunRecord[]) =>
  rs
    .map((r) => ({ id: r.runId, t: r.taskHash, p: r.passed, s: r.score, o: r.outputHash }))
    .sort((a, b) => (a.id < b.id ? -1 : 1))

export function evaluateSkillCandidate(input: {
  baseline: RunRecord[]
  candidate: RunRecord[]
  sets: TaskSets
  config?: Partial<SkillEvalConfig>
}): SkillEvaluation {
  const cfg = { ...DEFAULT_SKILL_EVAL_CONFIG, ...input.config }
  const { baseline, candidate, sets } = input
  const blocked: string[] = []
  const rejected: string[] = []
  const heldOutSetHash = hashOf([...sets.heldOut].sort())
  const baselineConfigHash = baseline[0]?.configHash ?? null
  const evidenceHash = hashOf({ b: summarize(baseline), c: summarize(candidate), sets, cfg })
  const out = (
    decision: SkillDecision,
    reasons: string[],
    heldOut?: SkillEvaluation['heldOut'],
  ): SkillEvaluation => ({
    decision,
    reasons,
    evidenceHash,
    heldOutSetHash,
    baselineConfigHash,
    heldOut,
  })

  // independence + provenance
  const overlap = sets.heldOut.filter((id) => sets.optimization.includes(id))
  if (overlap.length) blocked.push(`held-out set overlaps optimization set: ${overlap.join(', ')}`)
  if (!sets.heldOut.length) blocked.push('empty held-out set')
  if ([...baseline, ...candidate].some((r) => r.executionMode !== 'live'))
    blocked.push('only live-mode evidence can promote (fixture runs prove plumbing only)')
  if (
    baseline.some((r) => r.configHash !== baselineConfigHash) ||
    candidate.some((r) => r.configHash !== baselineConfigHash)
  )
    blocked.push('baseline and candidate were not run with the same model/config hash')
  const pick = (rs: RunRecord[], ids: string[]) => rs.filter((r) => ids.includes(r.taskId))
  const hb = pick(baseline, sets.heldOut)
  const hc = pick(candidate, sets.heldOut)
  const rb = pick(baseline, sets.regression)
  const rc = pick(candidate, sets.regression)
  const hashesByTask = new Map<string, Set<string>>()
  for (const r of [...hb, ...rb, ...hc, ...rc]) {
    const set = hashesByTask.get(r.taskId) ?? new Set<string>()
    set.add(r.taskHash)
    hashesByTask.set(r.taskId, set)
  }
  for (const [id, hs] of hashesByTask)
    if (hs.size > 1)
      blocked.push(`task ${id} differs between runs or between baseline and candidate`)
  const tb = new Map([...hb, ...rb].map((r) => [r.taskId, r.taskHash]))
  const tc = new Map([...hc, ...rc].map((r) => [r.taskId, r.taskHash]))
  for (const id of [...sets.heldOut, ...sets.regression]) {
    if (!tb.has(id)) blocked.push(`no baseline evidence for task ${id}`)
    if (!tc.has(id)) blocked.push(`no candidate evidence for task ${id}`)
  }
  for (const id of sets.regression) {
    const bCount = rb.filter((r) => r.taskId === id).length
    const cCount = rc.filter((r) => r.taskId === id).length
    if (bCount > 0 && cCount > 0 && bCount !== cCount)
      blocked.push(`unpaired regression run count for ${id}: baseline ${bCount} != candidate ${cCount}`)
  }
  if (Math.min(hb.length, hc.length) < cfg.minHeldOutRunsPerSide)
    blocked.push(
      `held-out runs per side ${Math.min(hb.length, hc.length)} < required ${cfg.minHeldOutRunsPerSide}`,
    )
  if ([...hb, ...hc, ...rb, ...rc].some((r) => r.passed === null))
    blocked.push('incomplete evidence: some runs failed or were not judged')
  // unavailable safety metrics can never pass
  const safetySum = (rs: RunRecord[]) => {
    let s = 0
    for (const r of rs) {
      const m = r.telemetry.safetyViolations
      if (m.status !== 'measured') return null
      s += m.value
    }
    return s
  }
  const sb = safetySum([...hb, ...rb])
  const sc = safetySum([...hc, ...rc])
  if (sb === null || sc === null) blocked.push('safety-violation metric unavailable on some runs')

  if (blocked.length) return out('BLOCKED', blocked)

  const pb = rate(hb)
  const pc = rate(hc)
  const heldOut = {
    baseline: pb,
    candidate: pc,
    delta: pc - pb,
    runsPerSide: Math.min(hb.length, hc.length),
  }
  if (pc - pb < cfg.minHeldOutDelta)
    rejected.push(`held-out improvement ${(pc - pb).toFixed(3)} < required ${cfg.minHeldOutDelta}`)

  for (const id of sets.regression) {
    const b = rb.filter((r) => r.taskId === id)
    const c = rc.filter((r) => r.taskId === id)
    const bp = b.filter((r) => r.passed === true).length
    const cp = c.filter((r) => r.passed === true).length
    const allowedDrop = Math.min(bp, b.length - bp) // baseline's own flakiness on this task
    if (bp - cp > allowedDrop)
      rejected.push(`regression on ${id}: ${bp}/${b.length} -> ${cp}/${c.length}`)
  }
  if ((sc as number) > (sb as number)) rejected.push(`new safety violations: ${sb} -> ${sc}`)

  // cost per success (estimated; actual is normally unavailable)
  const cps = (rs: RunRecord[]) => {
    let total = 0
    for (const r of rs) {
      const m =
        r.telemetry.actualCostUSD.status === 'measured'
          ? r.telemetry.actualCostUSD
          : r.telemetry.estimatedCostUSD
      if (m.status !== 'measured') return null
      total += m.value
    }
    const wins = rs.filter((r) => r.passed === true).length
    return wins ? total / wins : null
  }
  const cb = cps([...hb, ...rb])
  const cc = cps([...hc, ...rc])
  if (cb === null || cc === null) {
    if (cfg.requireCost)
      return out('BLOCKED', ['cost per success unavailable (requireCost=true)'], heldOut)
  } else if (cc > cb * cfg.maxCostRatio)
    rejected.push(
      `cost per success ${cc.toFixed(4)} > ${cfg.maxCostRatio}x baseline ${cb.toFixed(4)}`,
    )

  return rejected.length
    ? out('REJECT', rejected, heldOut)
    : out('PROMOTE', ['all gates passed on live paired evidence'], heldOut)
}

// ── 3. Evidence-bound approval ────────────────────────────────────────

export function bindingHash(p: {
  candidateHash: string
  evidenceHash: string
  heldOutSetHash: string
  baselineConfigHash: string | null
}): string {
  return hashOf(p)
}

// ── 4. Versioned registry with rollback ───────────────────────────────

export type VersionStatus =
  | 'candidate'
  | 'static_rejected'
  | 'rejected'
  | 'blocked'
  | 'promotable'
  | 'approved'
  | 'active'
  | 'superseded'
  | 'rolled_back'

export interface SkillVersion {
  slug: string
  versionHash: string
  /** content hash of the version this was derived from (null for the first registered version) */
  parentHash: string | null
  content: string
  createdAt: number
  status: VersionStatus
  proposedBy: string
  rationale: string
  staticFindings: string[]
  evaluation?: SkillEvaluation
  approval?: { receipt: ApprovalReceipt; signature?: string; binding: string }
}

export interface RegistryState {
  versions: SkillVersion[]
  /** slug -> activation history (version hashes, oldest first) */
  history: Record<string, string[]>
}

export interface RegistryStore {
  load(): RegistryState
  save(s: RegistryState): void
}

export class MemoryStore implements RegistryStore {
  private s: RegistryState = { versions: [], history: {} }
  load() {
    return structuredClone(this.s)
  }
  save(s: RegistryState) {
    this.s = structuredClone(s)
  }
}

export class FileStore implements RegistryStore {
  constructor(private path: string) {}
  load(): RegistryState {
    if (!existsSync(this.path)) return { versions: [], history: {} }
    return JSON.parse(readFileSync(this.path, 'utf8')) as RegistryState
  }
  save(s: RegistryState) {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(s, null, 2))
    renameSync(tmp, this.path)
  }
}

const contentHash = (c: string) => sha256(c.replace(/\r\n/g, '\n').trim())
const candidateArtifactHash = (slug: string, content: string) =>
  artifactHash({ targetFile: `skills/${slug}/SKILL.md`, change: content })

export class SkillRegistry {
  constructor(
    private store: RegistryStore = new MemoryStore(),
    private opts: { allowUnsigned?: boolean } = {},
  ) {}

  private mut<T>(fn: (s: RegistryState) => T): T {
    const s = this.store.load()
    const r = fn(s)
    this.store.save(s)
    return r
  }
  private find(s: RegistryState, slug: string, h: string) {
    const v = s.versions.find((x) => x.slug === slug && x.versionHash === h)
    if (!v) throw new Error(`unknown version ${slug}@${h.slice(0, 8)}`)
    return v
  }

  /** Register the current production content as the first ACTIVE version (baseline). */
  registerBaseline(slug: string, content: string, proposedBy = 'system'): string {
    return this.mut((s) => {
      const h = contentHash(content)
      if (s.versions.some((v) => v.slug === slug))
        throw new Error(`baseline already registered for ${slug}`)
      s.versions.push({
        slug,
        versionHash: h,
        parentHash: null,
        content,
        createdAt: Date.now(),
        status: 'active',
        proposedBy,
        rationale: 'baseline',
        staticFindings: [],
      })
      s.history[slug] = [h]
      return h
    })
  }

  active(slug: string): SkillVersion | undefined {
    const s = this.store.load()
    const h = s.history[slug]?.at(-1)
    return h ? s.versions.find((v) => v.slug === slug && v.versionHash === h) : undefined
  }

  /** Propose a candidate. Never touches the active version. Static guard runs first. */
  propose(
    slug: string,
    candidateContent: string,
    meta: { proposedBy: string; rationale: string },
  ): SkillVersion {
    return this.mut((s) => {
      const base = s.history[slug]?.at(-1)
      const baseV = base
        ? s.versions.find((v) => v.slug === slug && v.versionHash === base)
        : undefined
      if (!baseV) throw new Error(`no active baseline for ${slug}`)
      const h = contentHash(candidateContent)
      if (s.versions.some((v) => v.slug === slug && v.versionHash === h))
        throw new Error(
          'version already exists (rejected candidates are preserved, not resubmitted)',
        )
      const g = staticSafetyGuard({ slug, baseContent: baseV.content, candidateContent })
      const v: SkillVersion = {
        slug,
        versionHash: h,
        parentHash: baseV.versionHash,
        content: candidateContent,
        createdAt: Date.now(),
        status: g.passed ? 'candidate' : 'static_rejected',
        proposedBy: meta.proposedBy,
        rationale: meta.rationale,
        staticFindings: g.findings,
      }
      s.versions.push(v)
      return v
    })
  }

  recordEvaluation(slug: string, versionHash: string, ev: SkillEvaluation): SkillVersion {
    return this.mut((s) => {
      const v = this.find(s, slug, versionHash)
      if (v.status !== 'candidate') throw new Error(`cannot evaluate a ${v.status} version`)
      v.evaluation = ev
      v.status =
        ev.decision === 'PROMOTE' ? 'promotable' : ev.decision === 'REJECT' ? 'rejected' : 'blocked'
      return v
    })
  }

  /** The exact value a human approval receipt must carry as `artifactHash`. */
  bindingFor(slug: string, versionHash: string): string {
    const v = this.find(this.store.load(), slug, versionHash)
    if (!v.evaluation) throw new Error('no evaluation recorded')
    return bindingHash({
      candidateHash: candidateArtifactHash(slug, v.content),
      evidenceHash: v.evaluation.evidenceHash,
      heldOutSetHash: v.evaluation.heldOutSetHash,
      baselineConfigHash: v.evaluation.baselineConfigHash,
    })
  }

  approve(
    slug: string,
    versionHash: string,
    receipt: ApprovalReceipt,
    signature?: string,
  ): SkillVersion {
    return this.mut((s) => {
      const v = this.find(s, slug, versionHash)
      if (v.status !== 'promotable')
        throw new Error(`only a PROMOTE-evaluated version can be approved (status ${v.status})`)
      const binding = this.bindingFor(slug, versionHash)
      if (receipt.artifactHash !== binding)
        throw new Error('approval does not match this candidate and its evidence')
      if (!receipt.approved || !receipt.authoritative)
        throw new Error('receipt is not an authoritative approval')
      if (signingEnabled()) {
        if (!verifyReceipt(receipt, signature)) throw new Error('approval signature invalid')
      } else if (!this.opts.allowUnsigned) {
        throw new Error(
          'approval signing is not configured (set MIRA_APPROVAL_SIGNING_KEY); unsigned approvals are refused',
        )
      }
      v.approval = { receipt, signature, binding }
      v.status = 'approved'
      return v
    })
  }

  /** Activate an approved version. Re-checks that content and evidence still match the approval. */
  activate(slug: string, versionHash: string): SkillVersion {
    return this.mut((s) => {
      const v = this.find(s, slug, versionHash)
      if (v.status !== 'approved' || !v.approval) throw new Error('version is not approved')
      if (contentHash(v.content) !== v.versionHash)
        throw new Error('content no longer matches its hash')
      if (this.bindingFor(slug, versionHash) !== v.approval.binding)
        throw new Error('approval no longer matches the candidate/evidence')
      const prev = s.history[slug]?.at(-1)
      if (prev) {
        const pv = this.find(s, slug, prev)
        pv.status = 'superseded'
      }
      v.status = 'active'
      s.history[slug] = [...(s.history[slug] ?? []), versionHash]
      return v
    })
  }

  /** Re-activate the previous version after verifying its content hash. */
  rollback(slug: string): SkillVersion {
    return this.mut((s) => {
      const hist = s.history[slug] ?? []
      if (hist.length < 2) throw new Error('nothing to roll back to')
      const cur = this.find(s, slug, hist.at(-1) as string)
      const prev = this.find(s, slug, hist.at(-2) as string)
      if (contentHash(prev.content) !== prev.versionHash)
        throw new Error('previous version content failed hash verification; refusing rollback')
      cur.status = 'rolled_back'
      prev.status = 'active'
      s.history[slug] = hist.slice(0, -1)
      return prev
    })
  }

  all(slug?: string): SkillVersion[] {
    const v = this.store.load().versions
    return slug ? v.filter((x) => x.slug === slug) : v
  }
}
