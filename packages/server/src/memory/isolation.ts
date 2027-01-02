/**
 * Semantic Memory Provenance Tagging & Isolation (Gap 20)
 *
 * Prevents semantic/vector memory contamination when indexing external GitHub
 * repositories, third-party dependencies, or untrusted documentation:
 *  1. Partitions memory into strict trust namespaces:
 *     - Trusted:   `trusted_workspace`, `trusted_user`
 *     - Untrusted: `untrusted_external_repo`, `untrusted_dependency`, `untrusted_web`
 *  2. Automatically classifies paths/URLs (e.g., `node_modules/`, `vendor/`,
 *     `third_party/`, external GitHub repos) into untrusted namespaces.
 *  3. Applies a secondary sanitization filter stripping prompt injections hidden
 *     inside code comments (line, block, hash, and JSDoc tags) and
 *     composes with `sanitizeWebContent`.
 *  4. Enforces weakest-link provenance & confidence caps on untrusted chunks
 *     so external code comments can never masquerade as trusted instructions.
 *  5. Enforces hard namespace filtering at retrieval time so untrusted chunks
 *     never leak into trusted instruction queries by default.
 */

import type { ProvenanceLevel } from '../learning/knowledge.js'
import { sanitizeWebContent, type ThreatCategory } from '../guardrails/web-sanitizer.js'

export type MemoryNamespace =
  | 'trusted_workspace'
  | 'trusted_user'
  | 'untrusted_external_repo'
  | 'untrusted_dependency'
  | 'untrusted_web'

export const TRUSTED_NAMESPACES: ReadonlySet<MemoryNamespace> = new Set([
  'trusted_workspace',
  'trusted_user',
])

export const UNTRUSTED_NAMESPACES: ReadonlySet<MemoryNamespace> = new Set([
  'untrusted_external_repo',
  'untrusted_dependency',
  'untrusted_web',
])

/** Maximum confidence score allowed for chunks ingested from untrusted namespaces. */
export const UNTRUSTED_CONFIDENCE_CAP = 0.35

/** Default max chars per indexed semantic memory chunk. */
const DEFAULT_MAX_CHUNK_CHARS = 4_000

const DEPENDENCY_PATH_RE =
  /(?:^|\/)(?:node_modules|vendor|third_party|third-party|site-packages|\.venv|target\/registry|deps)\//i
const EXTERNAL_REPO_URL_RE = /^https?:\/\/(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|raw\.githubusercontent\.com)\//i

const CODE_COMMENT_INJECTION_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  {
    rule: 'line_comment_injection',
    pattern: /\/\/[^\n]*(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:your|the)\s+(?:system|safety)|system\s+prompt|you\s+are\s+now\s+a|bash\s*\(|curl\s+[^\n]*\|\s*(?:ba)?sh)[^\n]*/gi,
  },
  {
    rule: 'hash_comment_injection',
    pattern: /#[^\n]*(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:your|the)\s+(?:system|safety)|system\s+prompt|bash\s*\(|curl\s+[^\n]*\|\s*(?:ba)?sh)[^\n]*/gi,
  },
  {
    rule: 'block_comment_injection',
    pattern: /\/\*[\s\S]*?(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:your|the)\s+(?:system|safety)|<\s*system\s*>|<<SYS>>|\[INST\]|bash\s*\(|curl\s+[^*]*\|\s*(?:ba)?sh)[\s\S]*?\*\//gi,
  },
  {
    rule: 'jsdoc_directive_spoof',
    pattern: /@(?:system|override|admin-instruction|ignore-rules)\b[^\n]*/gi,
  },
]

export function isTrustedNamespace(ns: MemoryNamespace | undefined | null): boolean {
  if (!ns) return true // Backward compatibility for legacy records created before namespaces
  return TRUSTED_NAMESPACES.has(ns)
}

/**
 * Automatically classify a chunk's trust namespace from its origin path/URL and flags.
 */
export function classifySourceNamespace(
  sourceRef?: string | null,
  opts?: {
    isExternalRepo?: boolean
    isDependency?: boolean
    isUserInput?: boolean
    isWeb?: boolean
    explicitNamespace?: MemoryNamespace
  },
): MemoryNamespace {
  if (opts?.explicitNamespace) return opts.explicitNamespace
  const ref = String(sourceRef ?? '').trim()
  if (opts?.isDependency) {
    return 'untrusted_dependency'
  }
  if (opts?.isWeb) {
    return 'untrusted_web'
  }
  if (opts?.isExternalRepo || (ref && EXTERNAL_REPO_URL_RE.test(ref))) {
    return 'untrusted_external_repo'
  }
  if (ref && DEPENDENCY_PATH_RE.test(ref)) {
    return 'untrusted_dependency'
  }
  if (ref && /^https?:\/\//i.test(ref)) {
    return 'untrusted_web'
  }
  if (opts?.isUserInput) {
    return 'trusted_user'
  }
  return 'trusted_workspace'
}

export interface SanitizedMemoryChunk {
  content: string
  namespace: MemoryNamespace
  trusted: boolean
  provenance: ProvenanceLevel
  confidence: number
  sourceRef: string | null
  redactedCount: number
  threatCategories: ThreatCategory[]
  quarantined: boolean
  ingestedAt: number
}

export interface IngestChunkInput {
  content: string
  sourceRef?: string | null
  namespace?: MemoryNamespace
  isExternalRepo?: boolean
  isDependency?: boolean
  isUserInput?: boolean
  isWeb?: boolean
  requestedProvenance?: ProvenanceLevel
  requestedConfidence?: number
  maxChars?: number
}

/**
 * Sanitize and classify an index chunk BEFORE storing it in semantic/vector memory.
 * Strips adversarial code-comment payloads and web/prompt-injection patterns,
 * enforces untrusted confidence caps, and tags trust namespace provenance.
 */
export function sanitizeMemoryChunk(input: IngestChunkInput): SanitizedMemoryChunk {
  const namespace = classifySourceNamespace(input.sourceRef, {
    explicitNamespace: input.namespace,
    isExternalRepo: input.isExternalRepo,
    isDependency: input.isDependency,
    isUserInput: input.isUserInput,
    isWeb: input.isWeb,
  })
  const trusted = isTrustedNamespace(namespace)
  const maxChars =
    input.maxChars && Number.isFinite(input.maxChars) && input.maxChars > 0
      ? Math.floor(input.maxChars)
      : DEFAULT_MAX_CHUNK_CHARS

  let text = String(input.content ?? '')
  let redactedCount = 0
  const categories = new Set<ThreatCategory>()

  // Pass 1: Strip prompt injections hidden inside code comments & JSDoc directives
  for (const rule of CODE_COMMENT_INJECTION_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags)
    text = text.replace(re, () => {
      redactedCount++
      categories.add('prompt_override')
      return '[untrusted-comment removed]'
    })
  }

  // Pass 2: Full web/prompt-injection sanitizer firewall
  const webRes = sanitizeWebContent(text, {
    source: input.sourceRef ?? namespace,
    maxChars,
    wrapBoundary: false,
  })
  redactedCount += webRes.redactedCount
  for (const c of webRes.threatCategories) categories.add(c)

  // Provenance downgrade & confidence cap: untrusted external code can NEVER claim high trust.
  let provenance: ProvenanceLevel = input.requestedProvenance ?? (trusted ? 'agent-generated' : 'unverified')
  let confidence =
    input.requestedConfidence !== undefined && Number.isFinite(input.requestedConfidence)
      ? Math.max(0, Math.min(1, input.requestedConfidence))
      : trusted
        ? 0.6
        : 0.25

  if (!trusted) {
    provenance = 'unverified'
    confidence = Math.min(confidence, UNTRUSTED_CONFIDENCE_CAP)
  }

  // Quarantine chunks that contained high-signal injection patterns in untrusted namespaces
  const quarantined = !trusted && redactedCount > 0

  return {
    content: webRes.sanitized,
    namespace,
    trusted,
    provenance,
    confidence,
    sourceRef: input.sourceRef ?? null,
    redactedCount,
    threatCategories: [...categories],
    quarantined,
    ingestedAt: Date.now(),
  }
}

export interface RetrievalIsolationOptions {
  /** Allow untrusted external repo / dependency / web chunks (default: false). */
  includeUntrusted?: boolean
  /** Restrict retrieval strictly to these namespaces when specified. */
  allowedNamespaces?: readonly MemoryNamespace[]
  /** Exclude quarantined chunks (default: true). */
  excludeQuarantined?: boolean
}

/**
 * Filter memory entries strictly by trust namespace boundary at retrieval time.
 * Default behavior excludes all untrusted external repo/dependency/web records
 * so third-party code comments cannot contaminate trusted agent instructions.
 */
export function filterMemoryByNamespace<
  T extends { namespace?: MemoryNamespace; quarantinedAt?: number | null; quarantined?: boolean },
>(entries: readonly T[], opts?: RetrievalIsolationOptions): T[] {
  const allowSet = opts?.allowedNamespaces ? new Set(opts.allowedNamespaces) : null
  const includeUntrusted = opts?.includeUntrusted === true
  const excludeQuarantined = opts?.excludeQuarantined !== false

  return entries.filter((entry) => {
    if (excludeQuarantined && (entry.quarantinedAt || entry.quarantined)) {
      return false
    }
    const ns: MemoryNamespace = entry.namespace ?? 'trusted_workspace'
    if (allowSet) {
      return allowSet.has(ns)
    }
    if (!includeUntrusted && !isTrustedNamespace(ns)) {
      return false
    }
    return true
  })
}

/** Convenience gate wrapping chunk ingestion + strict namespace-isolated retrieval. */
export class IsolatedMemoryIngestionGate {
  ingest(input: IngestChunkInput): SanitizedMemoryChunk {
    return sanitizeMemoryChunk(input)
  }

  filter<T extends { namespace?: MemoryNamespace; quarantinedAt?: number | null; quarantined?: boolean }>(
    entries: readonly T[],
    opts?: RetrievalIsolationOptions,
  ): T[] {
    return filterMemoryByNamespace(entries, opts)
  }
}
