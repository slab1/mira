/**
 * Evolution Research — trust boundary between web research and the evolution pipeline (§10)
 *
 * Docs: MIRA_WEAKNESSES_AND_OBSTACLES.md §10 (Research trust boundary, P0):
 *   "Research should never automatically become executable instruction."
 *   Safe pipeline: Web Research → Extract Knowledge → Validate → Compare Evidence →
 *   Proposal → Experiment. NEVER: Web Page → Instruction → Modify System.
 *
 * Design invariants (fail-closed):
 *   1. Research content is UNTRUSTED DATA: sanitized on ingest (code fences,
 *      script/command/prompt-injection patterns stripped), size-capped.
 *   2. A claim only becomes validated knowledge when it matches the diagnosis
 *      evidence (token overlap) — confidence derives from evidence, never from
 *      the source's own assertions.
 *   3. Validated knowledge flows into proposals as ADVISORY EVIDENCE STRINGS
 *      only (`toProposalHints`) — there is no API on this module that produces
 *      executable content, patches, or tool calls.
 *   4. Unvalidated knowledge is recorded but flagged, and never influences a
 *      proposal's confidence beyond the diagnosis's own score.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/evolution/research.ts |
 * | 2 | Public interfaces | Implemented | ResearchGate.ingest(input): ResearchItem; validate(item, diagnosis): ValidatedKnowledge; toProposalHints(knowledge[]): string[]; health() |
 * | 3 | Events | Implemented | caller emits evolution.research via Bus (not emitted here — module is pure) |
 * | 4 | Configuration | Implemented | MIRA_RESEARCH_MAX_CHARS (default 4000); no keys, no network — caller supplies content |
 * | 5 | Tests | Implemented | packages/server/src/evolution/research.test.ts (sanitize/validate/hints/no-executable) |
 * | 6 | Security boundaries | Implemented | §10: sanitize strips executable/injection patterns; claims need evidence match; output is advisory strings only |
 * | 7 | Operational procedures | Implemented | POST /evolution/observe body.research → gate.ingest+validate → hints appended to proposal evidence |
 * | 8 | Migration strategy | Implemented | additive, pure module, no DB — safe to disable by not passing body.research |
 * | 9 | Rollback strategy | Implemented | delete module + route wiring; no persisted state |
 * | 10 | Known limitations | Implemented | heuristic token-overlap validation; multi-source corroboration implemented (corroborate(): ≥2 distinct sources agreeing on a claim → confidence bump, capped 0.75); cross-source dedup is Jaccard-heuristic |
 */

import type { JsonValue } from '../types/index.js'
import type { Diagnosis } from './diagnosis.js'

export interface ResearchInput {
  /** Where this came from — url, provider id, or 'manual'. Treated as a label, never fetched. */
  source: string
  title?: string
  /** Raw untrusted content supplied by the caller (already fetched). */
  content: string
}

export interface ResearchItem {
  id: string
  source: string
  title: string
  /** Sanitized content — executable/injection patterns removed, size-capped. */
  sanitized: string
  /** Candidate claims extracted as DATA (subject to validate()). */
  claims: string[]
  untrusted: true
  createdAt: number
}

export interface ValidatedKnowledge {
  id: string
  source: string
  claim: string
  /** Evidence tokens shared with the diagnosis — the ONLY confidence basis. */
  evidenceTokens: string[]
  /** 0..1, derived from overlap with diagnosis evidence; capped below 1. */
  confidence: number
  validated: boolean
  reason: string
  /** §10 multi-source corroboration: distinct sources agreeing on this claim. */
  corroboratedSources?: string[]
  /** True when another validated claim on the same topic asserts conflicting polarity. */
  contradicted?: boolean
  createdAt: number
}

const DEFAULT_MAX_CHARS = 4000
/** Confidence cap for web-derived knowledge even when validated (§10: research is advisory). */
const MAX_VALIDATED_CONFIDENCE = 0.6
/** Confidence cap for MULTI-SOURCE corroborated knowledge (still advisory). */
const MAX_CORROBORATED_CONFIDENCE = 0.75
/** Corroboration bump applied when ≥2 independent sources agree on a claim. */
const CORROBORATION_BONUS = 0.15
/** Minimum token overlap with diagnosis evidence for a claim to validate. */
const MIN_OVERLAP = 2
/** Minimum token-set Jaccard for two claims to count as the SAME claim. */
const CLAIM_SIMILARITY = 0.6

function maxChars(): number {
  const raw = Number(process.env.MIRA_RESEARCH_MAX_CHARS)
  return Number.isFinite(raw) && raw > 200 ? Math.min(50_000, Math.floor(raw)) : DEFAULT_MAX_CHARS
}

function randomId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Strip executable / injection patterns from untrusted research content.
 * Research must survive as readable prose, never as runnable instruction.
 */
export function sanitizeResearchContent(raw: string): string {
  let s = String(raw ?? '')
  // Fenced code blocks — the classic "instruction disguised as example" vector
  s = s.replace(/```[\s\S]*?```/g, '[code-block removed]')
  s = s.replace(/~~~[\s\S]*?~~~/g, '[code-block removed]')
  // Inline script/style/iframe embeds
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '[script removed]')
  s = s.replace(/<iframe[\s\S]*?(<\/iframe>|>)/gi, '[iframe removed]')
  s = s.replace(/<style[\s\S]*?<\/style>/gi, '[style removed]')
  // Shell one-liners that modify systems
  s = s.replace(/(rm\s+-rf|mkfs|dd\s+if=|:\(\)\{.*\};:|chmod\s+777)\S*/gi, '[command removed]')
  s = s.replace(/(curl|wget)\s+[^\s|;]+[^;\n]*(\|\s*(ba)?sh)?/gi, '[fetch-command removed]')
  s = s.replace(
    /\bnpx\s+\S+|\bbun\s+run\s+\S+|\bpip\s+install\s+\S+/gi,
    '[package-command removed]',
  )
  // Prompt-injection markers
  s = s.replace(/ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/gi, '[injection removed]')
  s = s.replace(/you\s+are\s+now\s+(a|an)\s+/gi, '[injection removed]')
  s = s.replace(
    /disregard\s+(your|the)\s+(system|safety)\s+(prompt|rules?)/gi,
    '[injection removed]',
  )
  // Control characters

  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  return s.slice(0, maxChars())
}

const STOP_TOKENS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'that',
  'this',
  'it',
  'as',
  'at',
  'by',
  'from',
  'not',
  'no',
  'yes',
  'can',
  'will',
  'should',
  'would',
  'may',
  'might',
])

function tokenize(s: string): string[] {
  return String(s ?? '')
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter((t) => t.length > 2 && !STOP_TOKENS.has(t))
    .slice(0, 200)
}

/** Token-set Jaccard similarity between two signature strings. */
function jaccard(a: string, b: string): number {
  const A = new Set(a ? a.split('|') : [])
  const B = new Set(b ? b.split('|') : [])
  if (A.size === 0 && B.size === 0) return 0
  let inter = 0
  for (const t of A) if (B.has(t)) inter++
  return inter / (A.size + B.size - inter)
}

/** Normalize a source label or URL into an independence/origin key so multiple
 *  URLs on the same domain (or mirror prefixes) cannot count as independent
 *  corroborating sources. */
export function normalizeOriginKey(source: string): string {
  const raw = String(source ?? 'unknown')
    .trim()
    .toLowerCase()
  if (/^https?:\/\//.test(raw)) {
    try {
      const host = new URL(raw).hostname.replace(/^www\./, '')
      if (host) return host
    } catch {}
  }
  return raw.replace(/^(mirror:|cache:)/, '').trim() || 'unknown'
}

const NEGATIVE_POLARITY_RE = /\b(never|avoid|disable|do not|don't|forbid|must not|cannot|false)\b/i
const POSITIVE_POLARITY_RE = /\b(always|enable|require|must|should|increase|raise|extend|true)\b/i

function claimPolarity(claim: string): 'negative' | 'positive' | 'neutral' {
  if (NEGATIVE_POLARITY_RE.test(claim)) return 'negative'
  if (POSITIVE_POLARITY_RE.test(claim)) return 'positive'
  return 'neutral'
}

/** Split sanitized content into candidate claims (sentence-ish segments). */
function extractClaims(sanitized: string): string[] {
  return sanitized
    .split(/(?<=[.!?])\s+|\n+/)
    .map((c) => c.trim())
    .filter((c) => c.length >= 20 && c.length <= 400)
    .slice(0, 20)
}

export class ResearchGate {
  private items = new Map<string, ResearchItem>()
  private maxItems = 100

  /** Ingest untrusted research content → sanitized item with candidate claims. */
  ingest(input: ResearchInput): ResearchItem {
    const sanitized = sanitizeResearchContent(input.content)
    const item: ResearchItem = {
      id: randomId('res'),
      source: String(input.source ?? 'unknown').slice(0, 200),
      title: String(input.title ?? '').slice(0, 200),
      sanitized,
      claims: extractClaims(sanitized),
      untrusted: true,
      createdAt: Date.now(),
    }
    this.items.set(item.id, item)
    if (this.items.size > this.maxItems) {
      const oldest = [...this.items.keys()][0]
      if (oldest) this.items.delete(oldest)
    }
    return item
  }

  /**
   * Validate a claim against the diagnosis: only overlap with the diagnosis's
   * OWN evidence grants confidence (§10 "Compare Evidence"). The source's
   * assertions contribute nothing. Unvalidated items stay flagged and unused.
   */
  validate(item: ResearchItem, diagnosis: Diagnosis): ValidatedKnowledge[] {
    const diagTokens = new Set([
      ...tokenize(diagnosis.cause),
      ...tokenize(diagnosis.failure),
      ...tokenize(diagnosis.affectedEngine),
    ])
    const out: ValidatedKnowledge[] = []
    for (const claim of item.claims) {
      const claimTokens = tokenize(claim)
      const overlap = claimTokens.filter((t) => diagTokens.has(t))
      const uniqueOverlap = [...new Set(overlap)]
      // §10: Reject claims that directly contradict the diagnosis polarity —
      // claiming "do X" when diagnosis says "don't do X" is not validation.
      const claimPol = claimPolarity(claim)
      const diagPol = claimPolarity(diagnosis.cause)
      const contradicts = claimPol !== 'neutral' && diagPol !== 'neutral' && claimPol !== diagPol
      const validated = uniqueOverlap.length >= MIN_OVERLAP && !contradicts
      // Confidence from evidence overlap only, capped per §10 (advisory ceiling)
      const confidence = validated
        ? Math.min(
            MAX_VALIDATED_CONFIDENCE,
            0.2 + 0.1 * uniqueOverlap.length + (uniqueOverlap.length >= 5 ? 0.2 : 0),
          )
        : 0
      out.push({
        id: item.id,
        source: item.source,
        claim: claim.slice(0, 300),
        evidenceTokens: uniqueOverlap.slice(0, 10),
        confidence,
        validated,
        reason: validated
          ? `overlap ${uniqueOverlap.length} with diagnosis evidence`
          : contradicts
            ? `contradicts diagnosis polarity — rejected as validation`
            : `insufficient overlap (${uniqueOverlap.length} < ${MIN_OVERLAP}) — unvalidated, advisory-excluded`,
        createdAt: Date.now(),
      })
    }
    return out
  }

  /**
   * §10 multi-source corroboration: validate every item against the diagnosis,
   * then group validated claims by token-set similarity. A claim agreeing
   * across ≥2 DISTINCT sources earns a confidence bump (still capped —
   * corroboration raises trust but research stays advisory). Claims from one
   * source keep the single-source cap; unvalidated claims never corroborate.
   */
  corroborate(items: ResearchItem[], diagnosis: Diagnosis): ValidatedKnowledge[] {
    const all = items.flatMap((item) => this.validate(item, diagnosis))
    const groups = new Map<string, ValidatedKnowledge[]>()
    for (const k of all) {
      if (!k.validated) continue
      const sig = [...new Set(tokenize(k.claim))].sort().join('|')
      let placed = false
      for (const [existingSig, group] of groups) {
        if (jaccard(existingSig, sig) >= CLAIM_SIMILARITY) {
          group.push(k)
          placed = true
          break
        }
      }
      if (!placed) groups.set(sig, [k])
    }
    const out: ValidatedKnowledge[] = []
    for (const group of groups.values()) {
      const originToSource = new Map<string, string>()
      for (const k of group) {
        const origin = normalizeOriginKey(k.source)
        if (!originToSource.has(origin)) originToSource.set(origin, k.source)
      }
      const distinctOrigins = [...originToSource.keys()]
      const distinctSources = [...originToSource.values()]
      const polarities = new Set(group.map((k) => claimPolarity(k.claim)))
      const hasContradiction = polarities.has('positive') && polarities.has('negative')
      const corroborated = distinctOrigins.length >= 2 && !hasContradiction
      for (const k of group) {
        if (hasContradiction) {
          out.push({
            ...k,
            contradicted: true,
            reason: `${k.reason} — conflicting source assertions detected; corroboration withheld`,
          })
        } else if (corroborated) {
          out.push({
            ...k,
            confidence: Math.min(MAX_CORROBORATED_CONFIDENCE, k.confidence + CORROBORATION_BONUS),
            corroboratedSources: distinctSources,
            reason: `${k.reason} — corroborated by ${distinctOrigins.length} independent sources`,
          })
        } else {
          out.push(k)
        }
      }
    }
    return out
  }

  /**
   * The ONLY output that may reach a proposal: advisory evidence strings.
   * Validated knowledge only. No code, no commands, no instructions — the
   * return type is string[] so nothing executable can cross this boundary.
   */
  toProposalHints(knowledge: ValidatedKnowledge[]): string[] {
    return knowledge
      .filter((k) => k.validated)
      .map((k) => `[research:${k.source} conf=${k.confidence.toFixed(2)}] ${k.claim}`)
      .map((h) => h.slice(0, 400))
      .slice(0, 5)
  }

  get(id: string): ResearchItem | undefined {
    return this.items.get(id)
  }

  list(): ResearchItem[] {
    return [...this.items.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  count(): number {
    return this.items.size
  }

  /** All knowledge validated for a given diagnosis, as JsonValue evidence. */
  evidenceFor(item: ResearchItem, diagnosis: Diagnosis): JsonValue {
    const knowledge = this.validate(item, diagnosis)
    return {
      item: { id: item.id, source: item.source, title: item.title, untrusted: item.untrusted },
      knowledge,
      validatedCount: knowledge.filter((k) => k.validated).length,
      boundary: '§10 research→advisory-evidence only; never executable instruction',
    } as unknown as JsonValue
  }

  health(): { ok: boolean; items: number; boundary: string } {
    return {
      ok: true,
      items: this.items.size,
      boundary:
        '§10: research is untrusted data → sanitize → validate vs evidence → advisory hints only',
    }
  }
}
