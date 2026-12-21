/**
 * Evidence ledger for playbook proof.
 *
 * Proof checks used to scan tool arguments and result text for path-looking strings, so a path
 * merely mentioned in output (or passed as a glob pattern) counted as "inspected". The ledger
 * records only what a successful read or grep actually returned, with the line range, and a
 * citation verifies only against an exact path and covered lines.
 *
 * The ledger is built from tool output and the answer is model-controlled input, so parsing
 * uses plain string operations (no backtracking regexes).
 */
import { isAbsolute, normalize, relative, resolve } from 'node:path'

export interface EvidenceToolCall {
  tool: string
  args?: Record<string, unknown> | unknown
  result?: unknown
  status: string
}

export interface EvidenceRecord {
  kind: 'read' | 'grep-hit'
  /** Repo-relative, forward-slash path. */
  path: string
  start: number
  end: number
}

export interface Citation {
  path: string
  start?: number
  end?: number
}

export interface CitationVerdict {
  citation: Citation
  verified: boolean
}

const MAX_GREP_LINES = 5_000
const MAX_LINE_LENGTH = 4_096
const DEFAULT_READ_LIMIT = 2_000

export function normalizeEvidencePath(raw: string, cwd: string): string {
  let p = raw.trim().replace(/\\/g, '/')
  if (isAbsolute(p)) p = relative(resolve(cwd), resolve(p)).replace(/\\/g, '/')
  p = normalize(p).replace(/\\/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  return p
}

function asObject(v: unknown): Record<string, unknown> | undefined {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === 'string' && v.trimStart().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(v)
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
    } catch {
      /* not JSON */
    }
  }
  return undefined
}

function positiveInt(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined
}

function isDigits(s: string): boolean {
  if (!s) return false
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 48 || c > 57) return false
  }
  return true
}

/** `path:LINE:text` -> { path, line }; null when the line is not a grep hit. */
function parseGrepHit(line: string): { path: string; line: number } | null {
  const text = line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) : line
  let from = 0
  while (from < text.length) {
    const i = text.indexOf(':', from)
    if (i <= 0) return null
    const j = text.indexOf(':', i + 1)
    if (j < 0) return null
    const num = text.slice(i + 1, j)
    if (isDigits(num)) return { path: text.slice(0, i), line: Number(num) }
    from = i + 1
  }
  return null
}

function failed(tc: EvidenceToolCall): boolean {
  if (tc.status === 'error') return true
  const r = asObject(tc.result)
  return r?.ok === false || r?.isError === true
}

export function buildEvidenceLedger(toolCalls: EvidenceToolCall[], cwd: string): EvidenceRecord[] {
  const out: EvidenceRecord[] = []
  for (const tc of toolCalls) {
    if (failed(tc)) continue
    const args = asObject(tc.args) ?? {}
    const result = asObject(tc.result)
    if (tc.tool === 'read') {
      const raw =
        typeof args.path === 'string'
          ? args.path
          : typeof args.filePath === 'string'
            ? args.filePath
            : ''
      if (!raw.trim()) continue
      const start = positiveInt(args.offset) ?? 1
      const limit = positiveInt(args.limit) ?? DEFAULT_READ_LIMIT
      const total = positiveInt(result?.totalLines)
      let end = start + limit - 1
      if (total !== undefined) end = Math.min(end, total)
      if (end < start) continue
      out.push({ kind: 'read', path: normalizeEvidencePath(raw, cwd), start, end })
    } else if (tc.tool === 'grep') {
      const matches = Array.isArray(result?.matches)
        ? (result.matches as unknown[])
        : typeof tc.result === 'string'
          ? tc.result.split('\n')
          : []
      for (const m of matches.slice(0, MAX_GREP_LINES)) {
        if (typeof m !== 'string') continue
        const hit = parseGrepHit(m)
        if (!hit) continue
        out.push({
          kind: 'grep-hit',
          path: normalizeEvidencePath(hit.path, cwd),
          start: hit.line,
          end: hit.line,
        })
      }
    }
  }
  return out
}

export function evidencePaths(ledger: EvidenceRecord[]): Set<string> {
  return new Set(ledger.map((r) => r.path))
}

/** `src/a.ts`, `src/a.ts:12`, `src/a.ts:12-20` -> Citation. */
export function parseCitation(raw: string, cwd: string): Citation {
  const text = raw.trim()
  const colon = text.lastIndexOf(':')
  if (colon > 0) {
    const tail = text.slice(colon + 1)
    const dash = tail.indexOf('-')
    const a = dash < 0 ? tail : tail.slice(0, dash)
    const b = dash < 0 ? '' : tail.slice(dash + 1)
    if (isDigits(a) && (dash < 0 || isDigits(b))) {
      const start = Number(a)
      const end = dash < 0 ? start : Number(b)
      return {
        path: normalizeEvidencePath(text.slice(0, colon), cwd),
        start,
        end: Math.max(start, end),
      }
    }
  }
  return { path: normalizeEvidencePath(text, cwd) }
}

/**
 * Exact path match only. With line numbers, a single line needs a read covering it or a grep hit
 * on it; a range needs a read covering the whole range.
 */
export function verifyCitation(c: Citation, ledger: EvidenceRecord[]): boolean {
  const same = ledger.filter((r) => r.path === c.path)
  if (same.length === 0) return false
  if (c.start === undefined) return true
  const end = c.end ?? c.start
  return same.some(
    (r) =>
      (r.kind === 'read' && r.start <= c.start! && r.end >= end) ||
      (r.kind === 'grep-hit' && end === c.start && r.start === c.start),
  )
}

export function verifyCitations(
  citations: Citation[],
  ledger: EvidenceRecord[],
): CitationVerdict[] {
  return citations.map((citation) => ({ citation, verified: verifyCitation(citation, ledger) }))
}
