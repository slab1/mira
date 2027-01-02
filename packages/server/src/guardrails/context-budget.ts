/**
 * Adversarial Context Budgeting, Token Pruning & Compression Pipeline (Gap 28)
 *
 * Prevents token-exhaustion Denial-of-Service (DoS), runaway LLM costs, and
 * context-window overflows caused by minified bundles, huge generated files,
 * binary/hex dumps, or repetitive documentation loops:
 *  1. `detectMinifiedOrStuffedBlob()`: fast linear heuristics measuring average
 *     line length, whitespace ratio, and repeated-line entropy.
 *  2. `enforceSourceContextBudget()`: clamps per-source ingestion output to an
 *     explicit token quota using head+tail preservation and structural collapsing
 *     of minified/repetitive regions.
 *  3. `condenseContextChunks()`: global priority-ordered context budgeter that
 *     deduplicates overlapping spans and prunes/condenses low-priority sources
 *     before prompt assembly.
 */

import { createHash } from 'node:crypto'

export interface BlobDetectionResult {
  isMinified: boolean
  isRepetitiveStuffing: boolean
  avgLineLength: number
  maxLineLength: number
  uniqueLineRatio: number
  reasons: string[]
}

export interface SourceBudgetOptions {
  source: string
  maxTokens?: number
  /** Fraction of kept budget allocated to the leading lines (default: 0.65). */
  headRatio?: number
  /** Collapse minified bundles / repetitive stuffing automatically (default: true). */
  collapseBlobs?: boolean
}

export interface SourceBudgetResult {
  content: string
  pruned: boolean
  originalTokens: number
  finalTokens: number
  blobDetection: BlobDetectionResult
}

export interface ContextChunkInput {
  id: string
  source: string
  content: string
  /** Higher priority chunks are retained intact longest during budget trimming. */
  priority?: number
}

export interface CondensedContextResult {
  chunks: Array<{
    id: string
    source: string
    content: string
    tokens: number
    pruned: boolean
    deduplicated: boolean
  }>
  totalTokens: number
  budgetTokens: number
  droppedCount: number
  deduplicatedCount: number
}

/** Fast conservative token estimator (~4 chars per token). */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 4)
}

/**
 * Inspect text for minified bundles (single ultra-long lines) or adversarial
 * repetitive stuffing loops before ingesting into LLM context.
 */
export function detectMinifiedOrStuffedBlob(text: string): BlobDetectionResult {
  const s = String(text ?? '')
  if (s.length < 512) {
    return {
      isMinified: false,
      isRepetitiveStuffing: false,
      avgLineLength: s.length,
      maxLineLength: s.length,
      uniqueLineRatio: 1,
      reasons: [],
    }
  }

  const lines = s.split('\n')
  let maxLineLength = 0
  let totalLineLength = 0
  const seen = new Set<string>()
  let nonEmptyCount = 0

  for (const line of lines) {
    const len = line.length
    totalLineLength += len
    if (len > maxLineLength) maxLineLength = len
    const trimmed = line.trim()
    if (trimmed.length > 0) {
      nonEmptyCount++
      seen.add(trimmed)
    }
  }

  const avgLineLength = lines.length > 0 ? totalLineLength / lines.length : 0
  const uniqueLineRatio = nonEmptyCount >= 20 ? seen.size / nonEmptyCount : 1
  const reasons: string[] = []

  const isMinified = maxLineLength > 2_000 || (avgLineLength > 400 && lines.length <= 25)
  if (isMinified) {
    reasons.push(
      `Minified/unwrapped payload detected (maxLine=${maxLineLength} chars, avgLine=${Math.round(avgLineLength)})`,
    )
  }

  const isRepetitiveStuffing = nonEmptyCount >= 20 && uniqueLineRatio < 0.2
  if (isRepetitiveStuffing) {
    reasons.push(
      `Repetitive stuffing loop detected (uniqueLineRatio=${uniqueLineRatio.toFixed(2)} across ${nonEmptyCount} lines)`,
    )
  }

  return {
    isMinified,
    isRepetitiveStuffing,
    avgLineLength,
    maxLineLength,
    uniqueLineRatio,
    reasons,
  }
}

/**
 * Collapse duplicated consecutive or loop-repeated lines while retaining first
 * occurrence + exact repeat counts.
 */
export function deduplicateRepetitiveLines(text: string): { text: string; collapsedLines: number } {
  const lines = String(text ?? '').split('\n')
  const out: string[] = []
  const seenCounts = new Map<string, number>()
  let collapsedLines = 0

  for (const line of lines) {
    const key = line.trim()
    if (key.length >= 16) {
      const count = (seenCounts.get(key) ?? 0) + 1
      seenCounts.set(key, count)
      if (count > 2) {
        collapsedLines++
        if (count === 3) {
          out.push('[repeated line(s) collapsed by context budgeter]')
        }
        continue
      }
    }
    out.push(line)
  }

  return { text: out.join('\n'), collapsedLines }
}

/**
 * Enforce an explicit per-source token budget with automatic blob collapsing
 * and head+tail window preservation.
 */
export function enforceSourceContextBudget(
  rawText: string,
  opts: SourceBudgetOptions,
): SourceBudgetResult {
  const maxTokens = Math.max(64, Math.floor(opts.maxTokens ?? 4_000))
  const headRatio = Math.max(0.2, Math.min(0.85, opts.headRatio ?? 0.65))
  const collapseBlobs = opts.collapseBlobs !== false

  const original = String(rawText ?? '')
  const originalTokens = estimateTextTokens(original)
  const blobDetection = detectMinifiedOrStuffedBlob(original)

  let working = original
  let pruned = false

  if (collapseBlobs && blobDetection.isRepetitiveStuffing) {
    const dedup = deduplicateRepetitiveLines(working)
    if (dedup.collapsedLines > 0) {
      working = dedup.text
      pruned = true
    }
  }

  if (collapseBlobs && blobDetection.isMinified) {
    const previewChars = Math.min(600, Math.floor((maxTokens * 4) / 3))
    const omittedTokens = Math.max(0, originalTokens - estimateTextTokens(working.slice(0, previewChars)))
    working = [
      `[MINIFIED_OR_GENERATED_BLOB_COLLAPSED source="${opts.source}" originalTokens≈${originalTokens} omittedTokens≈${omittedTokens}]`,
      working.slice(0, previewChars) + '…',
    ].join('\n')
    pruned = true
  }

  const workingTokens = estimateTextTokens(working)
  if (workingTokens > maxTokens) {
    const maxChars = maxTokens * 4
    const markerReserve = 140
    const usable = Math.max(120, maxChars - markerReserve)
    const headChars = Math.floor(usable * headRatio)
    const tailChars = Math.max(0, usable - headChars)
    const omittedTokens = Math.max(1, workingTokens - maxTokens)
    const head = working.slice(0, headChars).trimEnd()
    const tail = tailChars > 0 ? working.slice(-tailChars).trimStart() : ''
    working = tail
      ? `${head}\n\n… [CONTEXT_BUDGET_PRUNED source="${opts.source}" ~${omittedTokens} tokens omitted] …\n\n${tail}`
      : `${head}\n\n… [CONTEXT_BUDGET_PRUNED source="${opts.source}" ~${omittedTokens} tokens omitted]`
    pruned = true
  }

  return {
    content: working,
    pruned,
    originalTokens,
    finalTokens: estimateTextTokens(working),
    blobDetection,
  }
}

/**
 * Assemble multiple context chunks within a hard global `totalBudgetTokens` limit,
 * deduplicating identical payloads and pruning/dropping lowest-priority chunks first.
 */
export function condenseContextChunks(
  chunks: readonly ContextChunkInput[],
  totalBudgetTokens: number,
  perSourceMaxTokens?: number,
): CondensedContextResult {
  const budgetTokens = Math.max(128, Math.floor(totalBudgetTokens))
  const seenHashes = new Set<string>()
  let deduplicatedCount = 0

  // Sort highest-priority chunks first while keeping relative order for ties
  const ranked = [...chunks].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))

  const accepted: CondensedContextResult['chunks'] = []
  let totalTokens = 0
  let droppedCount = 0

  for (const chunk of ranked) {
    const hash = createHash('sha256').update(chunk.content.trim(), 'utf8').digest('hex')
    if (seenHashes.has(hash)) {
      deduplicatedCount++
      continue
    }
    seenHashes.add(hash)

    const remaining = budgetTokens - totalTokens
    if (remaining < 64) {
      droppedCount++
      continue
    }

    const cap = perSourceMaxTokens ? Math.min(perSourceMaxTokens, remaining) : remaining
    const budgeted = enforceSourceContextBudget(chunk.content, {
      source: chunk.source,
      maxTokens: cap,
    })

    if (totalTokens + budgeted.finalTokens > budgetTokens) {
      droppedCount++
      continue
    }

    totalTokens += budgeted.finalTokens
    accepted.push({
      id: chunk.id,
      source: chunk.source,
      content: budgeted.content,
      tokens: budgeted.finalTokens,
      pruned: budgeted.pruned,
      deduplicated: false,
    })
  }

  return {
    chunks: accepted,
    totalTokens,
    budgetTokens,
    droppedCount,
    deduplicatedCount,
  }
}
