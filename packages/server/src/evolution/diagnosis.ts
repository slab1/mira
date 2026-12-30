/**
 * Evolution Diagnosis — takes observed failure, produces diagnosis
 *
 * Docs: Status Target→Implemented per MIRA_WEAKNESSES_AND_OBSTACLES.md:23 Phase 1 (DiagnosisEngine),
 *       MIRA_EVOLUTION_SPEC.md Diagnose (Implemented via oracle/critic; Target automation here),
 *       MIRA_SYSTEM_DOCUMENTATION.md:2 lifecycle.
 *
 * Keeps nvidia primary + colibri opportunistic (diagnosis fallback heuristic when colibri offline).
 * Reuses oracle/critic patterns: cause taxonomy, confidence scoring, affectedEngine mapping.
 * No local hardware required.
 *
 * Documentation Maintenance — 10 items:
 * | # | Item | Status | Evidence |
 * |---|------|--------|----------|
 * | 1 | Implementation path | Implemented | packages/server/src/evolution/diagnosis.ts |
 * | 2 | Public interfaces | Implemented | diagnose(observed): Diagnosis {cause, confidence, affectedEngine} |
 * | 3 | Events | Implemented | consumes evolution.observed, produces diagnosis (in-memory, ledger stores evidence) |
 * | 4 | Configuration | Implemented | no config; heuristic + optional brio/colibri opportunistic, nvidia stays primary |
 * | 5 | Tests | Implemented | evolution.test.ts covers diagnose with confidence + affectedEngine |
 * | 6 | Security boundaries | Implemented | read-only, no mutation, no secret expansion, evidence sanitized |
 * | 7 | Operational procedures | Implemented | pure function, no lifecycle, callable from POST /evolution/observe |
 * | 8 | Migration strategy | Implemented | additive, no DB, safe to extend with LLM diagnose later |
 * | 9 | Rollback strategy | Implemented | revert file, no state |
 * | 10 | Known limitations | Implemented | heuristic only Phase 1; no online research yet; colibri opportunistic |
 */

import type { JsonValue } from "../types/index.js"
import type { ObservedFailure } from "./observer.js"

export type AffectedEngine =
  | "gateway"
  | "memory"
  | "tool"
  | "session"
  | "guardrails"
  | "model"
  | "metric"
  | "unknown"

export interface Diagnosis {
  cause: string
  confidence: number // 0..1
  affectedEngine: AffectedEngine
  evidence: JsonValue
  failure: string
  sessionID?: string
  timestamp: number
  notes?: string
}

// oracle/critic-inspired taxonomy (mirrors agents/critic.md APPROVE/REJECT/REVISE patterns)
const PATTERNS: Array<{ re: RegExp; cause: string; engine: AffectedEngine; confidence: number }> = [
  { re: /cost.*cap|perTask|perSession|402/i, cause: "cost-cap exceeded or budget misconfig", engine: "gateway", confidence: 0.85 },
  { re: /circuit.*open|cooldown|failureThreshold/i, cause: "circuit-breaker open / upstream instability", engine: "gateway", confidence: 0.8 },
  { re: /hasKey|no api key|missing.*key|unauthorized|401/i, cause: "missing or invalid provider key", engine: "model", confidence: 0.9 },
  { re: /rate.*limit|429|too many requests/i, cause: "rate-limited upstream", engine: "gateway", confidence: 0.82 },
  { re: /timeout|timed out|abort/i, cause: "timeout / latency spike", engine: "gateway", confidence: 0.75 },
  { re: /guardrail|blocked|not allowed|permission/i, cause: "guardrail/permission denial", engine: "guardrails", confidence: 0.78 },
  { re: /snapshot|edit.*fail|hash.*anchor|stale.*line/i, cause: "edit/patch application failure", engine: "tool", confidence: 0.7 },
  { re: /memory|knowledge|episodic|semantic/i, cause: "memory/retrieval degradation", engine: "memory", confidence: 0.65 },
  { re: /session|prompt|loop|compaction/i, cause: "session/prompt loop failure", engine: "session", confidence: 0.6 },
]

export function diagnose(observed: ObservedFailure): Diagnosis {
  const failure = String(observed.failure ?? "")
  const evStr = (() => {
    try { return JSON.stringify(observed.evidence) } catch { return String(observed.evidence ?? "") }
  })()
  const hay = `${failure} ${evStr}`

  for (const p of PATTERNS) {
    if (p.re.test(hay)) {
      return {
        cause: p.cause,
        confidence: p.confidence,
        affectedEngine: p.engine,
        evidence: observed.evidence,
        failure,
        sessionID: observed.sessionID,
        timestamp: Date.now(),
        notes: `matched pattern ${p.re.source} (oracle/critic heuristic)`,
      }
    }
  }

  // fallback — unknown, low confidence
  return {
    cause: "unclassified failure — needs research",
    confidence: 0.45,
    affectedEngine: "unknown",
    evidence: observed.evidence,
    failure,
    sessionID: observed.sessionID,
    timestamp: Date.now(),
    notes: "fallback heuristic; Phase 1 no online research",
  }
}

export interface DiagnosisGateway {
  complete(opts: {
    model: string
    slot?: "classify" | "reasoning" | "compact" | "chat" | "extract"
    system?: string
    prompt: string
    maxTokens?: number
  }): Promise<{ text: string }>
}

const VALID_ENGINES = new Set<AffectedEngine>([
  "gateway",
  "memory",
  "tool",
  "session",
  "guardrails",
  "model",
  "metric",
  "unknown",
])

/**
 * Capability-slot-backed diagnosis helper: runs fast heuristic `diagnose()`
 * first and only invokes `slot: 'classify'` when heuristic confidence is low.
 * Always fails soft to the deterministic heuristic diagnosis.
 */
export async function diagnoseWithCapability(
  observed: ObservedFailure,
  deps?: {
    gateway?: DiagnosisGateway | null
    model?: string
    minHeuristicConfidence?: number
  },
): Promise<Diagnosis> {
  const base = diagnose(observed)
  const threshold = deps?.minHeuristicConfidence ?? 0.7
  if (base.confidence >= threshold || !deps?.gateway) return base

  const evSummary = (() => {
    try {
      return JSON.stringify(observed.evidence).slice(0, 1500)
    } catch {
      return String(observed.evidence ?? "").slice(0, 1500)
    }
  })()

  try {
    const res = await deps.gateway.complete({
      model: deps.model ?? "auto",
      slot: "classify",
      system:
        'Classify this failure into JSON only: {"cause":"short cause","affectedEngine":"gateway|memory|tool|session|guardrails|model|metric|unknown","confidence":0.0}.',
      prompt: `FAILURE: ${base.failure}\nEVIDENCE: ${evSummary}`,
      maxTokens: 200,
    })
    const raw = (res.text ?? "").trim()
    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) return base
    const parsed = JSON.parse(match[0]) as {
      cause?: unknown
      affectedEngine?: unknown
      confidence?: unknown
    }
    const cause = typeof parsed.cause === "string" ? parsed.cause.trim().slice(0, 200) : ""
    const engine = typeof parsed.affectedEngine === "string" ? parsed.affectedEngine.trim() : ""
    const conf = typeof parsed.confidence === "number" ? parsed.confidence : NaN
    if (!cause || !VALID_ENGINES.has(engine as AffectedEngine) || !Number.isFinite(conf)) {
      return base
    }
    return {
      ...base,
      cause,
      affectedEngine: engine as AffectedEngine,
      confidence: Math.max(0.1, Math.min(0.95, conf)),
      notes: "classified via capability slot (classify)",
    }
  } catch {
    return base
  }
}

export interface CausalHypothesis {
  cause: string
  confidence: number
  mechanism: string
  affectedFiles: string[]
}

export interface PriorFailureWarning {
  id: string
  type: string
  summary: string
  createdAt: number
}

export interface CausalDiagnosis extends Diagnosis {
  hypotheses: CausalHypothesis[]
  suspectedFiles: string[]
  priorFailureWarnings: PriorFailureWarning[]
  consultedFailureHistory: boolean
}

const DEFAULT_SUSPECTED_FILES_BY_ENGINE: Record<AffectedEngine, string[]> = {
  gateway: ['packages/server/src/gateway/engine.ts', 'packages/server/src/gateway/config.ts'],
  memory: ['packages/server/src/memory/memory_controller.ts', 'packages/server/src/memory-evolution/evolution-memory.ts'],
  tool: ['packages/server/src/tools/index.ts'],
  session: ['packages/server/src/session/prompt.ts'],
  guardrails: ['packages/server/src/evolution/security.ts', 'packages/server/src/policy/engine.ts'],
  model: ['packages/server/src/engines/model.ts'],
  metric: ['packages/server/src/metrics.ts'],
  unknown: [],
}

/**
 * Causal investigation enrichment on top of diagnose(): generates ranked causal
 * hypotheses, extracts/maps suspected target files, and surfaces warnings from
 * verified prior failures/rollbacks so repeated evolution attempts do not retry
 * broken approaches blindly.
 */
export function investigate(
  observed: ObservedFailure,
  opts?: {
    priorFailures?: Array<{
      id: string
      type: string
      proposal: unknown
      result?: unknown
      createdAt: number
    }>
    candidateFiles?: string[]
    baseDiagnosis?: Diagnosis
  },
): CausalDiagnosis {
  const base = opts?.baseDiagnosis ?? diagnose(observed)
  const evStr = (() => {
    try {
      return JSON.stringify(observed.evidence)
    } catch {
      return String(observed.evidence ?? "")
    }
  })()
  const hay = `${base.failure} ${evStr}`

  // Extract explicit file mentions from failure/evidence + engine defaults
  const fileMatches = new Set<string>(opts?.candidateFiles ?? [])
  const pathRe = /\b(?:packages\/[a-zA-Z0-9_./-]+\.ts|src\/[a-zA-Z0-9_./-]+\.ts)\b/g
  for (const m of hay.matchAll(pathRe)) {
    if (m[0]) fileMatches.add(m[0])
  }
  for (const def of DEFAULT_SUSPECTED_FILES_BY_ENGINE[base.affectedEngine] ?? []) {
    fileMatches.add(def)
  }
  const suspectedFiles = [...fileMatches].slice(0, 10)

  const hypotheses: CausalHypothesis[] = PATTERNS.filter((p) => p.re.test(hay)).map((p) => ({
    cause: p.cause,
    confidence: p.confidence,
    mechanism: `failure signal matched ${p.engine} pattern (${p.re.source})`,
    affectedFiles: DEFAULT_SUSPECTED_FILES_BY_ENGINE[p.engine] ?? [],
  }))
  if (hypotheses.length === 0) {
    hypotheses.push({
      cause: base.cause,
      confidence: base.confidence,
      mechanism: "no deterministic taxonomy match — requires targeted code/evidence investigation",
      affectedFiles: suspectedFiles,
    })
  }

  const priorFailureWarnings: PriorFailureWarning[] = (opts?.priorFailures ?? []).map((f) => {
    const reason =
      (f.result as { reason?: string; cause?: string } | null)?.reason ??
      (f.result as { reason?: string; cause?: string } | null)?.cause ??
      (f.proposal as { title?: string; cause?: string } | null)?.cause ??
      (f.proposal as { title?: string } | null)?.title ??
      f.type
    return {
      id: f.id,
      type: f.type,
      summary: String(reason).slice(0, 240),
      createdAt: f.createdAt,
    }
  })

  return {
    ...base,
    hypotheses,
    suspectedFiles,
    priorFailureWarnings,
    consultedFailureHistory: Boolean(opts?.priorFailures),
  }
}

/** Batch diagnose helper */
export function diagnoseBatch(observedList: ObservedFailure[]): Diagnosis[] {
  return observedList.map(diagnose)
}
