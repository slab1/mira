/**
 * Chat Composer Preferences & History store.
 *
 * Manages:
 * - Send-key mode (`'newline'`: Enter inserts newline, Cmd/Ctrl+Enter sends;
 *   `'send'`: Enter sends, Shift+Enter inserts newline) in `mira.sendKeyMode`.
 * - Cross-session prompt history in `mira.promptHistory` (deduplicated,
 *   newest-first, capped at 50 entries).
 * - Per-session unsent composer drafts in `mira.drafts`.
 * - Pure helpers for fuzzy history matching and model thinking capability hints.
 */

import { createSignal } from 'solid-js'

export type SendKeyMode = 'newline' | 'send'
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high'
export type ModelThinkingCapability = 'native' | 'fallback' | 'auto'

const SEND_KEY_STORAGE_KEY = 'mira.sendKeyMode'
const PROMPT_HISTORY_STORAGE_KEY = 'mira.promptHistory'
const DRAFTS_STORAGE_KEY = 'mira.drafts'

const MAX_HISTORY_ITEMS = 50
const MAX_HISTORY_ITEM_CHARS = 4000
const MAX_DRAFTS = 40
const MAX_DRAFT_CHARS = 50_000
const NEW_SESSION_DRAFT_KEY = '__new__'

const NATIVE_THINKING_MODEL_RE =
  /(?:^|\/)(?:o1|o3|o4|gpt-5)|claude.*(?:3[._-]?7|4|sonnet|opus)|gemini.*(?:2[._-]?5|3|4)|deepseek[-_](?:r1|reasoner)|qwq|qwen3|nemotron|\br1\b|thinking|reasoner/i

function safeGetItem(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function safeSetItem(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {}
}

// ── Send-key preference ──────────────────────────────────────────────

function readInitialSendKeyMode(): SendKeyMode {
  return safeGetItem(SEND_KEY_STORAGE_KEY) === 'send' ? 'send' : 'newline'
}

const [sendKeyModeSignal, setSendKeyModeSignal] = createSignal<SendKeyMode>(
  readInitialSendKeyMode(),
)

export function sendKeyMode(): SendKeyMode {
  return sendKeyModeSignal()
}

export function setSendKeyMode(next: SendKeyMode): void {
  setSendKeyModeSignal(next)
  safeSetItem(SEND_KEY_STORAGE_KEY, next)
}

// ── Cross-session prompt history ─────────────────────────────────────

function readStoredHistory(): string[] {
  const raw = safeGetItem(PROMPT_HISTORY_STORAGE_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed.slice(0, MAX_HISTORY_ITEM_CHARS))
      if (out.length >= MAX_HISTORY_ITEMS) break
    }
    return out
  } catch {
    return []
  }
}

const [storedHistorySignal, setStoredHistorySignal] = createSignal<string[]>(readStoredHistory())

export function crossSessionPromptHistory(): string[] {
  return storedHistorySignal()
}

export function pushPromptHistory(rawText: string): void {
  const text = rawText.trim().slice(0, MAX_HISTORY_ITEM_CHARS)
  if (!text) return
  const next = [text, ...storedHistorySignal().filter((x) => x !== text)].slice(
    0,
    MAX_HISTORY_ITEMS,
  )
  setStoredHistorySignal(next)
  safeSetItem(PROMPT_HISTORY_STORAGE_KEY, JSON.stringify(next))
}

export function removePromptHistory(rawText: string): void {
  const text = rawText.trim()
  const next = storedHistorySignal().filter((x) => x !== text)
  setStoredHistorySignal(next)
  safeSetItem(PROMPT_HISTORY_STORAGE_KEY, JSON.stringify(next))
}

export function clearPromptHistory(): void {
  setStoredHistorySignal([])
  safeSetItem(PROMPT_HISTORY_STORAGE_KEY, '[]')
}

export function mergePromptHistory(...sources: Array<readonly string[]>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of sources) {
    for (const raw of list) {
      const text = (raw ?? '').trim()
      if (!text || seen.has(text)) continue
      seen.add(text)
      out.push(text)
      if (out.length >= MAX_HISTORY_ITEMS) return out
    }
  }
  return out
}

// ── Fuzzy history search ─────────────────────────────────────────────

function fuzzyScore(query: string, candidate: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1
  const c = candidate.toLowerCase()

  const exactIdx = c.indexOf(q)
  if (exactIdx !== -1) {
    // Prefix or substring match beats subsequence match
    return 1000 - Math.min(exactIdx, 400) + (exactIdx === 0 ? 200 : 0)
  }

  // Multi-token AND match (space-separated keywords anywhere in prompt)
  const tokens = q.split(/\s+/).filter(Boolean)
  if (tokens.length > 1 && tokens.every((t) => c.includes(t))) {
    return 700
  }

  // Ordered character subsequence match
  let qi = 0
  let streak = 0
  let bestStreak = 0
  let firstMatch = -1
  for (let ci = 0; ci < c.length && qi < q.length; ci++) {
    if (c[ci] === q[qi]) {
      if (firstMatch === -1) firstMatch = ci
      qi++
      streak++
      if (streak > bestStreak) bestStreak = streak
    } else {
      streak = 0
    }
  }
  if (qi < q.length) return -1
  return 200 + bestStreak * 20 - Math.min(firstMatch, 150) - Math.min(c.length / 40, 60)
}

export function fuzzyMatchHistory(query: string, items: readonly string[], limit = 12): string[] {
  const q = query.trim()
  if (!q) return items.slice(0, limit)
  const scored: Array<{ item: string; score: number; index: number }> = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const score = fuzzyScore(q, item)
    if (score >= 0) scored.push({ item, score, index: i })
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.slice(0, limit).map((s) => s.item)
}

// ── Per-session composer draft persistence ───────────────────────────

type DraftMap = Record<string, { text: string; updatedAt: number }>

function normalizeDraftKey(sessionId?: string | null): string {
  const trimmed = sessionId?.trim()
  return trimmed ? trimmed : NEW_SESSION_DRAFT_KEY
}

function readDraftMap(): DraftMap {
  const raw = safeGetItem(DRAFTS_STORAGE_KEY)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: DraftMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === 'object' &&
        typeof (v as { text?: unknown }).text === 'string' &&
        typeof (v as { updatedAt?: unknown }).updatedAt === 'number'
      ) {
        out[k] = {
          text: (v as { text: string }).text.slice(0, MAX_DRAFT_CHARS),
          updatedAt: (v as { updatedAt: number }).updatedAt,
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

function writeDraftMap(map: DraftMap): void {
  const entries = Object.entries(map)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_DRAFTS)
  const pruned: DraftMap = {}
  for (const [k, v] of entries) pruned[k] = v
  safeSetItem(DRAFTS_STORAGE_KEY, JSON.stringify(pruned))
}

export function readComposerDraft(sessionId?: string | null): string {
  const key = normalizeDraftKey(sessionId)
  return readDraftMap()[key]?.text ?? ''
}

export function saveComposerDraft(sessionId: string | null | undefined, text: string): void {
  const key = normalizeDraftKey(sessionId)
  const map = readDraftMap()
  if (!text) {
    if (!(key in map)) return
    delete map[key]
  } else {
    map[key] = { text: text.slice(0, MAX_DRAFT_CHARS), updatedAt: Date.now() }
  }
  writeDraftMap(map)
}

export function clearComposerDraft(sessionId?: string | null): void {
  saveComposerDraft(sessionId, '')
}

// ── Model thinking capability helper ─────────────────────────────────

export function classifyModelThinking(
  modelId: string | undefined,
  rejectedModels: readonly string[] = [],
): ModelThinkingCapability {
  const normalized = (modelId ?? '').trim().toLowerCase()
  if (!normalized) return 'auto'
  const bare = normalized.includes('/') ? normalized.split('/').pop()! : normalized
  if (
    rejectedModels.some((entry) => {
      const e = entry.trim().toLowerCase()
      if (!e) return false
      const eModel = e.includes('::') ? e.split('::').pop()! : e
      const eBare = eModel.includes('/') ? eModel.split('/').pop()! : eModel
      return eModel === normalized || eBare === bare
    })
  ) {
    return 'fallback'
  }
  if (NATIVE_THINKING_MODEL_RE.test(normalized)) return 'native'
  return 'auto'
}

export function formatThinkingDuration(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 10_000) return `${(safe / 1000).toFixed(1)}s`
  if (safe < 60_000) return `${Math.round(safe / 1000)}s`
  const mins = Math.floor(safe / 60_000)
  const secs = Math.round((safe % 60_000) / 1000)
  return `${mins}m ${secs}s`
}
