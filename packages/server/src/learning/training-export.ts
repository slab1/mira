/**
 * Training export: owner-approved sessions -> the JSONL record format read by
 * `agent_data.py` in slab1/mira-training-scripts.
 *
 * Opt-in only. A session is exported solely when its owner approved it, only
 * through an admin endpoint, with secrets/PII redacted, session ids hashed,
 * and sessions carrying attachments refused (they hold private files).
 */
import { createHash } from 'node:crypto'
import { redactText, redactValue } from '../compliance/redact.js'
import type { MiraDB } from '../storage/db.js'

export interface ExportPart {
  type: string
  text?: string | null
  tool?: string | null
  toolCallID?: string | null
  args?: unknown
  result?: unknown
  isError?: boolean | null
}
export interface ExportMessage {
  role: string
  parts?: ExportPart[]
}

export interface TrainingMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  name?: string
  tool_calls?: Array<{ name: string; arguments: Record<string, unknown> }>
}
export interface TrainingRecord {
  session_id: string
  approved: true
  messages: TrainingMessage[]
}

export type ExportSkip =
  | 'has attachments'
  | 'no user message'
  | 'must end with an assistant answer'
  | 'tool error in session'

const MAX_CHARS = 8000

/** Stable, non-reversible id so the export never carries raw session ids. */
export function pseudonymizeSessionId(id: string): string {
  return createHash('sha256').update(`mira-training:${id}`).digest('hex').slice(0, 16)
}

/**
 * Extra patterns on top of the shared redactor: an export is irreversible, so
 * it errs on the side of removing more (the shared OpenAI pattern misses
 * hyphenated keys such as `sk-live-...`).
 */
const EXPORT_SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /hf_[A-Za-z0-9]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
]

const clean = (s: string) => {
  let out = redactText(s, { maxChars: MAX_CHARS })
  for (const re of EXPORT_SECRET_PATTERNS) out = out.replace(re, '[REDACTED]')
  return out
}

function resultText(result: unknown): string {
  if (typeof result === 'string') return clean(result)
  try {
    return clean(JSON.stringify(redactValue(result, { maxChars: MAX_CHARS })))
  } catch {
    return ''
  }
}

/** Convert one session; returns a skip reason instead of a record when unusable. */
export function sessionToTrainingRecord(
  sessionID: string,
  messages: ExportMessage[],
): TrainingRecord | ExportSkip {
  const out: TrainingMessage[] = []
  const names = new Map<string, string>()
  let text: string[] = []
  let calls: NonNullable<TrainingMessage['tool_calls']> = []

  const flushAssistant = () => {
    const content = text.join('\n').trim()
    if (content || calls.length) {
      out.push({
        role: 'assistant',
        content,
        ...(calls.length ? { tool_calls: calls } : {}),
      })
    }
    text = []
    calls = []
  }

  for (const m of messages) {
    for (const p of m.parts ?? []) {
      if (p.type === 'file' || p.type === 'image_url') return 'has attachments'
      if (p.type === 'reasoning') continue
      if (m.role === 'user') {
        if (p.type === 'text' && p.text?.trim())
          out.push({ role: 'user', content: clean(p.text.trim()) })
        continue
      }
      if (p.type === 'text' && p.text?.trim()) text.push(clean(p.text.trim()))
      else if (p.type === 'tool-call' && p.tool) {
        if (p.toolCallID) names.set(p.toolCallID, p.tool)
        const args = redactValue((p.args ?? {}) as Record<string, unknown>, { maxChars: MAX_CHARS })
        calls.push({ name: p.tool, arguments: args })
      } else if (p.type === 'tool-result') {
        if (p.isError) return 'tool error in session'
        flushAssistant()
        const name = (p.toolCallID && names.get(p.toolCallID)) || p.tool || 'tool'
        out.push({ role: 'tool', name, content: resultText(p.result) })
      }
    }
  }
  flushAssistant()

  if (!out.some((m) => m.role === 'user')) return 'no user message'
  const last = out[out.length - 1]
  if (!last || last.role !== 'assistant' || !last.content || last.tool_calls?.length) {
    return 'must end with an assistant answer'
  }
  return { session_id: pseudonymizeSessionId(sessionID), approved: true, messages: out }
}

/** Per-session owner approval for training use. Default is not approved. */
export class TrainingApprovals {
  constructor(private db: MiraDB) {
    db.sqlite?.exec(`
      CREATE TABLE IF NOT EXISTS training_approvals (
        session_id TEXT PRIMARY KEY,
        approved_at INTEGER NOT NULL
      );
    `)
  }

  set(sessionID: string, approved: boolean): void {
    const sqlite = this.db.sqlite
    if (!sqlite) throw new Error('training approvals need the SQLite backend')
    if (approved) {
      sqlite
        .prepare(
          'INSERT OR REPLACE INTO training_approvals (session_id, approved_at) VALUES (?, ?)',
        )
        .run(sessionID, Date.now())
    } else {
      sqlite.prepare('DELETE FROM training_approvals WHERE session_id = ?').run(sessionID)
    }
  }

  isApproved(sessionID: string): boolean {
    const row = this.db.sqlite
      ?.prepare('SELECT 1 AS ok FROM training_approvals WHERE session_id = ?')
      .get(sessionID)
    return !!row
  }

  list(limit = 10000): string[] {
    const rows = (this.db.sqlite
      ?.prepare('SELECT session_id FROM training_approvals ORDER BY approved_at ASC LIMIT ?')
      .all(limit) ?? []) as Array<{ session_id: string }>
    return rows.map((r) => r.session_id)
  }
}

export interface EvolutionOutcomeRecord {
  cycleId: string
  failure: string
  targetFile: string | null
  patch: string | null
  state: string
  createdAt?: number
}

export interface DpoPreferencePair {
  pair_id: string
  failure: string
  target_file: string | null
  prompt: string
  chosen: string
  rejected: string
  chosen_cycle: string
  rejected_cycle: string
  rejected_state: string
}

/** Deduplicate training records by SHA-256 of normalized message contents. */
export function deduplicateTrainingRecords(records: TrainingRecord[]): {
  records: TrainingRecord[]
  duplicatesRemoved: number
} {
  const seen = new Set<string>()
  const out: TrainingRecord[] = []
  let duplicatesRemoved = 0
  for (const r of records) {
    const digest = createHash('sha256')
      .update(
        JSON.stringify(
          r.messages.map((m) => ({
            role: m.role,
            content: m.content.trim(),
            tool_calls: m.tool_calls ?? null,
          })),
        ),
      )
      .digest('hex')
    if (seen.has(digest)) {
      duplicatesRemoved++
      continue
    }
    seen.add(digest)
    out.push(r)
  }
  return { records: out, duplicatesRemoved }
}

/**
 * Build redacted DPO preference pairs from evolution cycle outcomes by matching
 * PROMOTED patches against REJECTED / ROLLED_BACK / BLOCKED patches targeting
 * the same failure signature or file.
 */
export function buildEvolutionPreferencePairs(
  cycles: EvolutionOutcomeRecord[],
  maxPairs = 500,
): DpoPreferencePair[] {
  const chosenStates = new Set(['PROMOTED'])
  const rejectedStates = new Set(['REJECTED', 'ROLLED_BACK', 'BLOCKED'])

  const groupKey = (c: EvolutionOutcomeRecord) =>
    `${c.failure.trim().toLowerCase().slice(0, 160)}::${(c.targetFile ?? '').trim().toLowerCase()}`

  const groups = new Map<
    string,
    { chosen: EvolutionOutcomeRecord[]; rejected: EvolutionOutcomeRecord[] }
  >()
  for (const c of cycles) {
    if (!c.patch || !c.patch.trim()) continue
    const key = groupKey(c)
    let g = groups.get(key)
    if (!g) {
      g = { chosen: [], rejected: [] }
      groups.set(key, g)
    }
    if (chosenStates.has(c.state)) g.chosen.push(c)
    else if (rejectedStates.has(c.state)) g.rejected.push(c)
  }

  const pairs: DpoPreferencePair[] = []
  for (const g of groups.values()) {
    for (const win of g.chosen) {
      for (const lose of g.rejected) {
        if (pairs.length >= maxPairs) return pairs
        const cleanChosen = clean(win.patch!)
        const cleanRejected = clean(lose.patch!)
        if (!cleanChosen || !cleanRejected || cleanChosen === cleanRejected) continue
        const pairId = createHash('sha256')
          .update(`dpo:${win.cycleId}:${lose.cycleId}`)
          .digest('hex')
          .slice(0, 16)
        pairs.push({
          pair_id: pairId,
          failure: clean(win.failure).slice(0, 500),
          target_file: win.targetFile,
          prompt: `Fix failure${win.targetFile ? ` in ${win.targetFile}` : ''}: ${clean(win.failure).slice(0, 1000)}`,
          chosen: cleanChosen,
          rejected: cleanRejected,
          chosen_cycle: pseudonymizeSessionId(win.cycleId),
          rejected_cycle: pseudonymizeSessionId(lose.cycleId),
          rejected_state: lose.state,
        })
      }
    }
  }
  return pairs
}
