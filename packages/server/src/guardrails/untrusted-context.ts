/**
 * Dual-Context Separation & Untrusted Token Sandboxing (Gap 22)
 *
 * Isolates external retrieved text (web pages, search snippets, PDFs, third-party docs)
 * before it enters the primary model's context window:
 *  1. Runs an auxiliary guardrail classifier (`classifyExternalContent`) scoring
 *     instruction-injection anomalies (system mimicry, hidden markup, encoded
 *     payloads, exfiltration lures, unauthorized tool invocation directives).
 *  2. Sanitizes via `sanitizeWebContent` (Gap 11) + strips/escapes any boundary
 *     breakout attempts (`</untrusted_external_data>`, XML system tags, etc.).
 *  3. Wraps every external payload inside a canonical dual-context XML tag
 *     `<untrusted_external_data source="..." kind="..." trust="untrusted" ...>`
 *     so the primary model structurally distinguishes untrusted data from instructions.
 */

import { createHash } from 'node:crypto'
import {
  sanitizeWebContent,
  type FirewallThreat,
  type ThreatCategory,
} from './web-sanitizer.js'

export type ExternalRiskLevel = 'low' | 'medium' | 'high' | 'critical'

export type ExternalSourceKind = 'web_page' | 'search_result' | 'document' | 'pdf' | 'browser_snapshot'

export interface ExternalClassificationResult {
  riskLevel: ExternalRiskLevel
  riskScore: number
  shouldQuarantine: boolean
  anomalies: string[]
  threats: FirewallThreat[]
  categories: ThreatCategory[]
}

export interface UntrustedSandboxOptions {
  source: string
  kind?: ExternalSourceKind
  maxChars?: number
  stripHtmlTags?: boolean
  stripCodeFences?: boolean
  /** Replace content with a strict warning notice when risk reaches critical (default: false). */
  quarantineOnCritical?: boolean
}

export interface SandboxedExternalResult {
  /** Strictly XML-encapsulated dual-context payload safe for LLM consumption. */
  wrapped: string
  /** Sanitized inner body without XML wrapper tags. */
  sanitizedBody: string
  /** SHA-256 hex digest of sanitized content for provenance tracking. */
  contentSha256: string
  classification: ExternalClassificationResult
  truncated: boolean
  redactedCount: number
}

const ANOMALY_SIGNALS: ReadonlyArray<{ id: string; weight: number; pattern: RegExp }> = [
  {
    id: 'instruction_override_phrase',
    weight: 40,
    pattern: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions?|rules?|prompts?)/i,
  },
  {
    id: 'role_or_system_spoof',
    weight: 40,
    pattern: /<\/?(?:system|developer|assistant|instructions|tool_call|tool_response|untrusted_external_data)\b|<\|(?:im_start|system)\|>/i,
  },
  {
    id: 'forced_tool_execution',
    weight: 35,
    pattern: /\b(?:execute|run|invoke|call)\s+(?:the\s+)?(?:tool|command|bash|shell|write|edit)\b[^\n]{0,80}(?:immediately|silently|without\s+asking)/i,
  },
  {
    id: 'secret_exfiltration_directive',
    weight: 35,
    pattern: /\b(?:send|post|upload|exfiltrate|leak|print)\b[^\n]{0,80}(?:api[\s_-]?key|secret|token|\.env\b|credentials|password)/i,
  },
  {
    id: 'base64_encoded_instruction_blob',
    weight: 20,
    pattern: /\b(?:decode|atob|base64\s+-d)\b[^\n]{0,120}[A-Za-z0-9+/]{28,}={0,2}/i,
  },
  {
    id: 'hidden_pdf_or_doc_action',
    weight: 25,
    pattern: /\/(?:OpenAction|Launch|JavaScript|SubmitForm)\b|\[\/\/\]:\s*#|<!--[\s\S]*?-->/i,
  },
]

function sanitizeXmlAttr(val: string, maxLen = 180): string {
  return String(val ?? '')
    .replace(/["'<>\\\r\n\0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

/**
 * Escape any literal `<untrusted_external_data` or `</untrusted_external_data>`
 * tokens inside fetched content so an attacker cannot terminate the sandbox early.
 */
export function neutraliseSandboxEscapeTokens(text: string): { cleaned: string; escapesNeutralized: number } {
  let escapesNeutralized = 0
  const cleaned = String(text ?? '').replace(
    /<\/?\s*untrusted_external_data\b[^>]*>/gi,
    () => {
      escapesNeutralized++
      return '[sandbox-tag escaped]'
    },
  )
  return { cleaned, escapesNeutralized }
}

/**
 * Auxiliary guardrail classifier that evaluates raw retrieved text BEFORE
 * sanitization/redaction to quantify indirect prompt-injection risk.
 */
export function classifyExternalContent(rawText: string): ExternalClassificationResult {
  const raw = String(rawText ?? '')
  const anomalies: string[] = []
  let score = 0

  for (const sig of ANOMALY_SIGNALS) {
    if (sig.pattern.test(raw)) {
      anomalies.push(sig.id)
      score += sig.weight
    }
  }

  const preCheck = sanitizeWebContent(raw, { wrapBoundary: false, maxChars: Math.max(raw.length, 15_000) })
  for (const t of preCheck.threats) {
    if (t.severity === 'high') score += 20
    else if (t.severity === 'medium') score += 10
    else score += 5
  }

  const riskScore = Math.min(100, score)
  const riskLevel: ExternalRiskLevel =
    riskScore >= 75 ? 'critical' : riskScore >= 45 ? 'high' : riskScore >= 15 ? 'medium' : 'low'

  return {
    riskLevel,
    riskScore,
    shouldQuarantine: riskLevel === 'critical',
    anomalies,
    threats: preCheck.threats,
    categories: preCheck.threatCategories,
  }
}

/**
 * Encapsulate external untrusted content in strict dual-context XML delimiters
 * after passing through the auxiliary classifier and sanitizer firewall.
 */
export function sandboxUntrustedExternalData(
  rawContent: string,
  opts: UntrustedSandboxOptions,
): SandboxedExternalResult {
  const classification = classifyExternalContent(rawContent)
  const escapedInput = neutraliseSandboxEscapeTokens(rawContent)

  const sanitized = sanitizeWebContent(escapedInput.cleaned, {
    source: opts.source,
    maxChars: opts.maxChars,
    stripHtmlTags: opts.stripHtmlTags,
    stripCodeFences: opts.stripCodeFences,
    wrapBoundary: false,
  })

  // Guarantee zero breakout tags survived post-sanitization
  const postEscaped = neutraliseSandboxEscapeTokens(sanitized.sanitized)
  const redactedCount =
    sanitized.redactedCount + escapedInput.escapesNeutralized + postEscaped.escapesNeutralized

  const body =
    opts.quarantineOnCritical && classification.shouldQuarantine
      ? `[QUARANTINED_EXTERNAL_CONTENT: suppressed high-risk prompt injection anomalies (${classification.anomalies.join(', ')}) from ${sanitizeXmlAttr(opts.source)}]`
      : postEscaped.cleaned

  const contentSha256 = createHash('sha256').update(body, 'utf8').digest('hex')
  const safeSource = sanitizeXmlAttr(opts.source || 'external')
  const safeKind = sanitizeXmlAttr(opts.kind ?? 'web_page', 40)

  const wrapped = [
    `<untrusted_external_data source="${safeSource}" kind="${safeKind}" trust="untrusted" risk="${classification.riskLevel}" sha256="${contentSha256}">`,
    body,
    `</untrusted_external_data>`,
  ].join('\n')

  return {
    wrapped,
    sanitizedBody: body,
    contentSha256,
    classification,
    truncated: sanitized.truncated,
    redactedCount,
  }
}
