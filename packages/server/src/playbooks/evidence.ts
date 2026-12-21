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

/** A call counts as evidence only when it neither errored nor returned `{ok:false}`. */
export function toolCallFailed(tc: EvidenceToolCall): boolean {
  if (tc.status === 'error') return true
  const r = asObject(tc.result)
  return r?.ok === false || r?.isError === true
}

export function buildEvidenceLedger(toolCalls: EvidenceToolCall[], cwd: string): EvidenceRecord[] {
  const out: EvidenceRecord[] = []
  for (const tc of toolCalls) {
    if (toolCallFailed(tc)) continue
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

const CITATION_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'md',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'sql',
  'yaml',
  'yml',
  'toml',
  'css',
  'html',
  'sh',
])

function isPathChar(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) || // 0-9
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 97 && ch <= 122) || // a-z
    ch === 46 || // .
    ch === 47 || // /
    ch === 95 || // _
    ch === 45 || // -
    ch === 58 // :
  )
}

/**
 * Extract `path`, `path:line`, or `path:start-end` citations from model-controlled text using
 * plain character scanning (bounded length, no backtracking regexes).
 */
export function extractCitationsFromText(text: string, cwd: string): Citation[] {
  const src = text.length > 262_144 ? text.slice(0, 262_144) : text
  const seen = new Map<string, Citation>()
  let i = 0
  while (i < src.length && seen.size < 200) {
    if (!isPathChar(src.charCodeAt(i))) {
      i++
      continue
    }
    const start = i
    while (i < src.length && isPathChar(src.charCodeAt(i))) i++
    let token = src.slice(start, i)
    while (token.endsWith('.') || token.endsWith(':') || token.endsWith('-')) {
      token = token.slice(0, -1)
    }
    if (!token.includes('/')) continue
    const base = token.split(':')[0]
    const dot = base.lastIndexOf('.')
    if (dot <= 0 || dot === base.length - 1) continue
    const ext = base.slice(dot + 1).toLowerCase()
    if (!CITATION_EXTENSIONS.has(ext)) continue
    const parsed = parseCitation(token, cwd)
    const key = `${parsed.path}:${parsed.start ?? ''}-${parsed.end ?? ''}`
    if (!seen.has(key)) seen.set(key, parsed)
  }
  return Array.from(seen.values())
}

/** Default boundary locations for security_boundaries_checked when a playbook declares none. */
export const DEFAULT_SECURITY_TARGETS: readonly string[] = [
  'auth',
  'permission',
  'guardrails',
  'sandbox',
  'tools/registry.ts',
]

/** Directory-segment or exact-file match: `auth` covers `packages/server/src/auth/x.ts`. */
export function coversSecurityTarget(path: string, target: string): boolean {
  let t = normalizeEvidencePath(target, '/')
  while (t.endsWith('/')) t = t.slice(0, -1)
  if (!t || t === '.') return false
  return path === t || path.startsWith(`${t}/`) || path.includes(`/${t}/`) || path.endsWith(`/${t}`)
}

export interface SecurityBoundaryResult {
  passed: boolean
  missing: string[]
}

/**
 * Declared targets must each be covered by a read or grep hit. With no declaration, at least two
 * distinct files under the default boundary locations must have been inspected.
 */
export function checkSecurityBoundaries(
  ledger: EvidenceRecord[],
  declared: readonly string[] | undefined,
): SecurityBoundaryResult {
  const files = Array.from(new Set(ledger.map((r) => r.path)))
  if (declared && declared.length > 0) {
    const missing = declared.filter((t) => !files.some((f) => coversSecurityTarget(f, t)))
    return { passed: missing.length === 0, missing }
  }
  const hit = files.filter((f) => DEFAULT_SECURITY_TARGETS.some((t) => coversSecurityTarget(f, t)))
  return {
    passed: hit.length >= 2,
    missing: hit.length >= 2 ? [] : [`2 files under ${DEFAULT_SECURITY_TARGETS.join(', ')}`],
  }
}

export interface CauseSections {
  confirmed: string | null
  hypotheses: string | null
}

/** Body text under `## Confirmed ...` and `## Hypotheses ...` headings (line scan, no regex). */
export function parseCauseSections(output: string): CauseSections {
  const res: CauseSections = { confirmed: null, hypotheses: null }
  let current: keyof CauseSections | null = null
  const buf: Record<keyof CauseSections, string[]> = { confirmed: [], hypotheses: [] }
  for (const raw of output.split('\n', 20_000)) {
    const line = raw.length > MAX_LINE_LENGTH ? raw.slice(0, MAX_LINE_LENGTH) : raw
    const trimmed = line.trim()
    if (trimmed.startsWith('#')) {
      let i = 0
      while (i < trimmed.length && trimmed[i] === '#') i++
      const title = trimmed.slice(i).trim().toLowerCase()
      if (title.startsWith('confirmed')) current = 'confirmed'
      else if (title.startsWith('hypothes')) current = 'hypotheses'
      else current = null
      continue
    }
    if (current) buf[current].push(line)
  }
  if (buf.confirmed.length || output.toLowerCase().includes('confirmed'))
    res.confirmed = buf.confirmed.join('\n').trim()
  if (buf.hypotheses.length || output.toLowerCase().includes('hypothes'))
    res.hypotheses = buf.hypotheses.join('\n').trim()
  return res
}

/** Prompt text telling the model the output format the proof checks require. */
export function proofFormatNotice(
  requiredChecks: readonly string[],
  steps: ReadonlyArray<{ id: string; expectedOutputSchema?: Record<string, unknown> }> = [],
): string {
  const lines: string[] = []
  if (requiredChecks.includes('confirmed_vs_hypothesis')) {
    lines.push(
      'Answer format (checked): include a "## Confirmed" section and a "## Hypotheses" section. ' +
        'Every claim under Confirmed must cite `path:line` of code you actually read or grep-matched ' +
        'in this task; write "None" under a heading with nothing to report.',
    )
  }
  if (requiredChecks.includes('security_boundaries_checked')) {
    lines.push(
      'Security boundaries (checked): read the relevant files under auth, permission, guardrails, ' +
        'sandbox and tools/registry.ts; mentioning them is not enough.',
    )
  }
  if (requiredChecks.includes('steps_completed')) {
    for (const st of steps) {
      if (!st.expectedOutputSchema) continue
      const schema = JSON.stringify(st.expectedOutputSchema)
      lines.push(
        `Step "${st.id}" output (checked): end your answer with a fenced \`\`\`json block matching ` +
          `this schema: ${schema.length > 2000 ? `${schema.slice(0, 2000)}…` : schema}`,
      )
    }
  }
  return lines.join('\n')
}
