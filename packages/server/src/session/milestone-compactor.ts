/**
 * Episodic Compaction & Milestone Summarizer
 *
 * Complements token-threshold compaction (`session/compaction.ts`) for very
 * long sessions (50+ turns). Every N turns, older episodic history is
 * condensed into a structured semantic milestone note that pins:
 *   - original user constraints & requirements
 *   - active file references touched/mentioned in the session
 *   - key completed decisions
 *   - open follow-up tasks / TODOs
 *
 * Raw archived turns are preserved in `MilestoneArchive` so nothing is lost.
 */

import type { CompactionMessage } from './compaction.js'

export interface MilestoneNote {
  milestoneIndex: number
  turnRange: [number, number]
  createdAt: string
  userConstraints: string[]
  activeFiles: string[]
  decisions: string[]
  openTasks: string[]
  summary: string
  archivedTurnCount: number
}

export interface MilestoneCompactionOptions {
  /** Compact once at least this many new user turns accumulate since the last milestone (default: 10). */
  intervalTurns?: number
  /** Number of most recent user turns (plus their assistant/tool messages) to keep verbatim (default: 4). */
  keepRecentTurns?: number
  /** Starting turn index already compacted in an earlier milestone (default: 0). */
  lastCompactedTurn?: number
  /** Next milestone sequence number (default: 1). */
  milestoneIndex?: number
  /** Optional custom summarizer (e.g. gateway.summarize) for prose summary. */
  summarizer?: (messages: CompactionMessage[]) => Promise<string>
  /** Optional archive sink receiving raw evicted messages. */
  archive?: MilestoneArchive
  /** Session ID when writing to `archive`. */
  sessionID?: string
}

export interface MilestoneCompactionResult {
  compacted: boolean
  messages: CompactionMessage[]
  milestone?: MilestoneNote
  archivedMessages: CompactionMessage[]
  nextLastCompactedTurn: number
  totalTurns: number
}

const CONSTRAINT_LINE_RE =
  /\b(?:must|never|do not|don't|always|required|preserve|keep|only|without|prefer|avoid|no\s+\w+|cannot|can't)\b/i
const DECISION_LINE_RE =
  /\b(?:decided|implemented|added|fixed|updated|created|removed|refactored|configured|switched|verified|confirmed|enabled|disabled|resolved)\b/i
const OPEN_TASK_RE =
  /(?:^[-*]\s*\[\s\]|\b(?:TODO|FIXME|next step|remaining|still need|follow[- ]up|pending)\b)/i
const FILE_PATH_RE =
  /(?:^|[\s"'`(])((?:\.{0,2}\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,10})(?=$|[\s"'`),:;]|\.(?:\s|$))/g
const MILESTONE_HEADER_PREFIX = '## Episodic Milestone #'

function messageText(msg: CompactionMessage): string {
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
  }
  return ''
}

function dedupeCap(items: string[], max: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const cleaned = raw.trim().replace(/\s+/g, ' ').slice(0, 220)
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
    if (out.length >= max) break
  }
  return out
}

function extractActiveFiles(messages: CompactionMessage[]): string[] {
  const files: string[] = []
  for (const m of messages) {
    const text = messageText(m)
    if (text) {
      for (const match of text.matchAll(FILE_PATH_RE)) {
        const candidate = match[1]
        if (candidate && !candidate.startsWith('http://') && !candidate.startsWith('https://')) {
          files.push(candidate)
        }
      }
    }
    if (Array.isArray(m.toolCalls)) {
      for (const tc of m.toolCalls) {
        const args = tc.args
        if (!args || typeof args !== 'object') continue
        for (const k of ['path', 'file', 'filePath', 'target', 'planFile']) {
          const v = (args as Record<string, unknown>)[k]
          if (typeof v === 'string' && v.trim()) files.push(v.trim())
        }
      }
    }
  }
  return dedupeCap(files, 24)
}

function extractConstraints(messages: CompactionMessage[]): string[] {
  const constraints: string[] = []
  for (const m of messages) {
    if (m.role !== 'user') continue
    const lines = messageText(m).split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.length >= 6 && CONSTRAINT_LINE_RE.test(trimmed)) {
        constraints.push(trimmed)
      }
    }
  }
  return dedupeCap(constraints, 16)
}

function extractDecisions(messages: CompactionMessage[]): string[] {
  const decisions: string[] = []
  for (const m of messages) {
    if (m.role !== 'assistant') continue
    const lines = messageText(m).split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.length >= 10 && DECISION_LINE_RE.test(trimmed)) {
        decisions.push(trimmed)
      }
    }
  }
  return dedupeCap(decisions, 16)
}

function extractOpenTasks(messages: CompactionMessage[]): string[] {
  const tasks: string[] = []
  for (const m of messages) {
    if (m.role !== 'assistant' && m.role !== 'user') continue
    const lines = messageText(m).split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.length >= 6 && OPEN_TASK_RE.test(trimmed)) {
        tasks.push(trimmed)
      }
    }
  }
  return dedupeCap(tasks, 12)
}

/** Count user turns in a transcript. */
export function countUserTurns(messages: CompactionMessage[]): number {
  let count = 0
  for (const m of messages) {
    if (m.role === 'user') count += 1
  }
  return count
}

/** True when enough turns have elapsed since the previous milestone compaction. */
export function shouldCompactByTurnCount(
  turnCount: number,
  lastCompactedTurn = 0,
  intervalTurns = 10,
): boolean {
  if (intervalTurns <= 0) return false
  return turnCount - lastCompactedTurn >= intervalTurns
}

/** Render a structured semantic milestone note into compact markdown for system context. */
export function formatMilestoneNote(note: MilestoneNote): string {
  const lines = [
    `${MILESTONE_HEADER_PREFIX}${note.milestoneIndex} (turns ${note.turnRange[0]}-${note.turnRange[1]}, ${note.archivedTurnCount} archived msgs)`,
    `Created: ${note.createdAt}`,
  ]
  if (note.summary) {
    lines.push('', note.summary)
  }
  if (note.userConstraints.length > 0) {
    lines.push('', '### Preserved User Constraints')
    for (const c of note.userConstraints) lines.push(`- ${c}`)
  }
  if (note.activeFiles.length > 0) {
    lines.push('', '### Active Files')
    for (const f of note.activeFiles) lines.push(`- ${f}`)
  }
  if (note.decisions.length > 0) {
    lines.push('', '### Key Decisions')
    for (const d of note.decisions) lines.push(`- ${d}`)
  }
  if (note.openTasks.length > 0) {
    lines.push('', '### Open Tasks')
    for (const t of note.openTasks) lines.push(`- ${t}`)
  }
  return lines.join('\n')
}

/** Extract a structured milestone note from a span of episodic messages. */
export async function extractMilestoneNote(
  turns: CompactionMessage[],
  opts: {
    milestoneIndex: number
    turnRange: [number, number]
    summarizer?: (messages: CompactionMessage[]) => Promise<string>
  },
): Promise<MilestoneNote> {
  const userConstraints = extractConstraints(turns)
  const activeFiles = extractActiveFiles(turns)
  const decisions = extractDecisions(turns)
  const openTasks = extractOpenTasks(turns)

  let summary = ''
  if (opts.summarizer) {
    try {
      summary = (await opts.summarizer(turns)).trim()
    } catch {
      summary = ''
    }
  }
  if (!summary) {
    const firstUser = turns.find((m) => m.role === 'user')
    const goal = firstUser ? messageText(firstUser).trim().slice(0, 200) : ''
    const parts: string[] = []
    if (goal) parts.push(`Initial focus: ${goal}`)
    if (decisions.length > 0) parts.push(`Recorded ${decisions.length} decision(s).`)
    if (activeFiles.length > 0) parts.push(`Touched/referenced ${activeFiles.length} file(s).`)
    summary = parts.join(' ') || `Condensed ${turns.length} earlier episodic messages.`
  }

  return {
    milestoneIndex: opts.milestoneIndex,
    turnRange: opts.turnRange,
    createdAt: new Date().toISOString(),
    userConstraints,
    activeFiles,
    decisions,
    openTasks,
    summary,
    archivedTurnCount: turns.length,
  }
}

export interface ArchivedMilestoneEntry {
  note: MilestoneNote
  messages: CompactionMessage[]
}

/** Bounded in-memory archive preserving raw compacted turns per session. */
export class MilestoneArchive {
  private readonly store = new Map<string, ArchivedMilestoneEntry[]>()
  private readonly maxMilestonesPerSession: number

  constructor(maxMilestonesPerSession = 20) {
    this.maxMilestonesPerSession = Math.max(1, maxMilestonesPerSession)
  }

  archive(sessionID: string, note: MilestoneNote, messages: CompactionMessage[]): void {
    const list = this.store.get(sessionID) ?? []
    list.push({ note, messages: [...messages] })
    while (list.length > this.maxMilestonesPerSession) {
      list.shift()
    }
    this.store.set(sessionID, list)
  }

  list(sessionID: string): ArchivedMilestoneEntry[] {
    return [...(this.store.get(sessionID) ?? [])]
  }

  getTurns(sessionID: string, milestoneIndex: number): CompactionMessage[] | undefined {
    return this.store.get(sessionID)?.find((e) => e.note.milestoneIndex === milestoneIndex)?.messages
  }

  clear(sessionID?: string): void {
    if (sessionID) this.store.delete(sessionID)
    else this.store.clear()
  }
}

/**
 * Periodically compact older episodic turns into a structured semantic milestone
 * system note while keeping system prompts, prior milestone notes, tool call
 * boundaries, and the most recent N user turns verbatim.
 */
export async function compactEpisodicTurns(
  messages: CompactionMessage[],
  opts: MilestoneCompactionOptions = {},
): Promise<MilestoneCompactionResult> {
  const intervalTurns = Math.max(1, opts.intervalTurns ?? 10)
  const keepRecentTurns = Math.max(1, opts.keepRecentTurns ?? 4)
  const lastCompactedTurn = Math.max(0, opts.lastCompactedTurn ?? 0)
  const milestoneIndex = Math.max(1, opts.milestoneIndex ?? 1)

  const systemMessages: CompactionMessage[] = []
  const conversation: CompactionMessage[] = []
  for (const m of messages) {
    if (m.role === 'system') systemMessages.push(m)
    else conversation.push(m)
  }

  const userIndices: number[] = []
  for (let i = 0; i < conversation.length; i++) {
    if (conversation[i]!.role === 'user') userIndices.push(i)
  }
  const totalTurns = userIndices.length
  const elapsedTurns = lastCompactedTurn + totalTurns

  if (!shouldCompactByTurnCount(elapsedTurns, lastCompactedTurn, intervalTurns) || totalTurns <= keepRecentTurns) {
    return {
      compacted: false,
      messages,
      archivedMessages: [],
      nextLastCompactedTurn: lastCompactedTurn,
      totalTurns: elapsedTurns,
    }
  }

  let splitIdx = userIndices[totalTurns - keepRecentTurns]!
  // Guard tool-call / tool-result boundaries so we never leave an orphaned tool message at tail[0]
  while (splitIdx > 0 && conversation[splitIdx]?.role === 'tool') {
    splitIdx -= 1
  }
  if (splitIdx <= 0) {
    return {
      compacted: false,
      messages,
      archivedMessages: [],
      nextLastCompactedTurn: lastCompactedTurn,
      totalTurns: elapsedTurns,
    }
  }

  const head = conversation.slice(0, splitIdx)
  const tail = conversation.slice(splitIdx)
  const compactedTurns = countUserTurns(head)
  const turnStart = lastCompactedTurn + 1
  const turnEnd = lastCompactedTurn + Math.max(1, compactedTurns)

  const milestone = await extractMilestoneNote(head, {
    milestoneIndex,
    turnRange: [turnStart, turnEnd],
    summarizer: opts.summarizer,
  })

  if (opts.archive && opts.sessionID) {
    opts.archive.archive(opts.sessionID, milestone, head)
  }

  const milestoneMessage: CompactionMessage = {
    role: 'system',
    content: formatMilestoneNote(milestone),
    __meta: { compacted: true, originalCount: head.length },
  }

  return {
    compacted: true,
    messages: [...systemMessages, milestoneMessage, ...tail],
    milestone,
    archivedMessages: head,
    nextLastCompactedTurn: turnEnd,
    totalTurns: elapsedTurns,
  }
}
