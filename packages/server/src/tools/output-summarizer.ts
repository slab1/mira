/**
 * Smart Tool Output Summarizer & Truncator
 *
 * Compresses oversized tool / subagent outputs (>2,000 tokens by default)
 * into structured summaries before passing them to parent supervisor agents,
 * preserving key diffs, error lines, test summary lines, and match counts
 * instead of blindly dropping the middle of raw stdout.
 */

export interface OutputSummaryOptions {
  /** Token threshold above which compression triggers (default: 2000 tokens ≈ 8000 chars). */
  maxTokens?: number
  /** Maximum characters to emit in the compressed summary (default: maxTokens * 4). */
  maxChars?: number
  /** Optional label describing the source tool or subagent. */
  source?: string
}

export interface OutputSummaryResult {
  text: string
  compressed: boolean
  originalTokens: number
  summaryTokens: number
  originalLines: number
  errorCount: number
  matchCount: number
  diffFiles: string[]
}

const DIFF_FILE_RE = /^(?:diff --git\s+\S+\s+(?:b\/)?(\S+)|\+\+\+\s+(?:b\/)?(\S+))/
const ERROR_LINE_RE =
  /(?:^|\s)(?:error|fail(?:ed|ure)?|exception|typeerror|syntaxerror|referenceerror|panic|fatal|assert(?:ion)?error|ERR!|✖|✗)\b/i
const TEST_SUMMARY_RE =
  /\b(?:\d+\s+(?:pass|passed|fail|failed|skipped|tests?)|Ran\s+\d+\s+tests?|Test Files\s+\d+|Tests\s+\d+)\b/i
const GREP_MATCH_RE = /^[^:\s][^:\n]{0,200}:\d+:/

/** Fast heuristic token estimate (~4 chars/token). */
export function estimateOutputTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 4)
}

function dedupeCap(lines: string[], max: number, maxLen = 220): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of lines) {
    const trimmed = raw.trim().slice(0, maxLen)
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
    if (out.length >= max) break
  }
  return out
}

/**
 * Compress large tool or subagent outputs into a structured summary retaining
 * diff files, match counts, test summary lines, error lines, and head/tail
 * context. Returns small outputs verbatim.
 */
export function summarizeLargeToolOutput(
  text: string,
  opts: OutputSummaryOptions = {},
): OutputSummaryResult {
  const maxTokens = Math.max(100, opts.maxTokens ?? 2000)
  const maxChars = Math.max(400, opts.maxChars ?? maxTokens * 4)
  const originalTokens = estimateOutputTokens(text)
  const lines = text.split(/\r?\n/)

  if (originalTokens <= maxTokens && text.length <= maxChars) {
    return {
      text,
      compressed: false,
      originalTokens,
      summaryTokens: originalTokens,
      originalLines: lines.length,
      errorCount: 0,
      matchCount: 0,
      diffFiles: [],
    }
  }

  const diffFiles: string[] = []
  const errorLines: string[] = []
  const testSummaryLines: string[] = []
  const grepSamples: string[] = []
  let hunkCount = 0
  let matchCount = 0

  for (const line of lines) {
    const diffMatch = DIFF_FILE_RE.exec(line)
    if (diffMatch) {
      const f = diffMatch[1] ?? diffMatch[2]
      if (f && f !== '/dev/null' && !diffFiles.includes(f)) diffFiles.push(f)
      continue
    }
    if (line.startsWith('@@ ')) {
      hunkCount += 1
      continue
    }
    if (GREP_MATCH_RE.test(line)) {
      matchCount += 1
      if (grepSamples.length < 10) grepSamples.push(line)
    }
    if (TEST_SUMMARY_RE.test(line)) {
      testSummaryLines.push(line)
    } else if (ERROR_LINE_RE.test(line)) {
      errorLines.push(line)
    }
  }

  const sourceTag = opts.source ? ` (${opts.source})` : ''
  const sections: string[] = [
    `[Compressed Tool Output${sourceTag}: ${originalTokens} est. tokens, ${lines.length} lines → summary budget ${maxTokens} tokens]`,
  ]

  if (diffFiles.length > 0) {
    const shown = diffFiles.slice(0, 20)
    sections.push(
      `### Diff Summary (${diffFiles.length} file(s), ${hunkCount} hunk(s))\n` +
        shown.map((f) => `- ${f}`).join('\n') +
        (diffFiles.length > shown.length ? `\n- ...and ${diffFiles.length - shown.length} more` : ''),
    )
  }

  if (matchCount > 0) {
    sections.push(
      `### Search Matches (${matchCount} line(s))\n` +
        dedupeCap(grepSamples, 8).map((m) => `- ${m}`).join('\n'),
    )
  }

  const dedupedTestLines = dedupeCap(testSummaryLines, 8)
  if (dedupedTestLines.length > 0) {
    sections.push(`### Test Summary\n` + dedupedTestLines.map((l) => `- ${l}`).join('\n'))
  }

  const dedupedErrors = dedupeCap(errorLines, 15)
  if (dedupedErrors.length > 0) {
    sections.push(
      `### Key Error / Failure Lines (${errorLines.length} total)\n` +
        dedupedErrors.map((l) => `- ${l}`).join('\n'),
    )
  }

  let body = sections.join('\n\n')
  const remainingBudget = maxChars - body.length - 120
  if (remainingBudget > 240) {
    const headBudget = Math.floor(remainingBudget * 0.55)
    const tailBudget = remainingBudget - headBudget
    const head = text.slice(0, headBudget).trimEnd()
    const tail = text.slice(-tailBudget).trimStart()
    body += `\n\n### Excerpt (head/tail)\n${head}\n...[omitted middle]...\n${tail}`
  } else if (body.length > maxChars) {
    body = `${body.slice(0, Math.max(200, maxChars - 32))}\n...[summary truncated]`
  }

  return {
    text: body,
    compressed: true,
    originalTokens,
    summaryTokens: estimateOutputTokens(body),
    originalLines: lines.length,
    errorCount: errorLines.length,
    matchCount,
    diffFiles,
  }
}
