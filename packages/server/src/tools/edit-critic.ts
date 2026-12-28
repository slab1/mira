/**
 * Edit critic (P3.6 groundwork → wrong-edit protection).
 *
 * The last undirected gap in wrong-edit protection: an agent's snippet can
 * match a file PERFECTLY while sitting in the wrong function, and no string
 * machinery can tell — the mismatch is intent, and `near` only helps when the
 * agent declares it. This module recovers intent from the only other source
 * available: the task text, judged by a second model call.
 *
 * Design:
 *   - PRE-EXECUTION review: `reviewEditPreExecution` judges the proposed
 *     change BEFORE it is applied. If the verdict is 'unrelated', the edit
 *     is blocked and the agent is told to reconsider.
 *   - POST-EXECUTION review: `reviewEdit` runs after a successful mutation
 *     as a safety net — fire-and-forget, never blocks the agent's result.
 *   - ON by default (`compliance.editCritic` defaults to true; set
 *     `MIRA_EDIT_CRITIC=0` to disable).
 *   - one review in flight per session (a burst of edits does not pile up);
 *   - verdict 'unrelated' writes a finding (visible in the findings UI) and,
 *     when autoRollback is also enabled, reverts the edit via its snapshot.
 */

import { basename } from 'node:path'
import type { MiraDB } from '../storage/db.js'
import type { Gateway } from '../gateway/types.js'
import { getConfig } from '../config/index.js'
import { autoRollbackEnabled } from '../compliance/index.js'
import { revertSnapshot } from '../storage/snapshots.js'
import { writeFinding } from './findings.js'
import { recentUserPrompts } from './edit-target.js'

export function editCriticEnabled(): boolean {
  try {
    const cfg = getConfig().compliance
    if (typeof cfg?.editCritic === 'boolean') return cfg.editCritic
  } catch {}
  const env = process.env.MIRA_EDIT_CRITIC?.trim().toLowerCase()
  if (['0', 'false', 'no', 'off'].includes(env ?? '')) return false
  return true // default ON
}

/** One review in flight per session — edit bursts must not pile up model calls. */
const inFlight = new Set<string>()

/** Hard timeout on the critic call — a slow provider must not wedge the session. */
const CRITIC_TIMEOUT_MS = 30_000

const CRITIC_SYSTEM_PRE =
  'You are a code-edit critic. You are given the task the agent was asked to do, ' +
  'and a PROPOSED file change (before → after). Judge ONLY whether this change ' +
  'plausibly serves the stated task (right file, right region, right kind of change). ' +
  'You are not reviewing code quality. Reply with ONLY JSON: ' +
  '{"verdict":"ok"|"unrelated","reason":"<short, concrete>"}. ' +
  '"unrelated" means the change plausibly does NOT match the task intent. ' +
  'Be conservative: if the evidence is unclear, answer "ok".'

const CRITIC_SYSTEM_POST =
  'You are a code-edit critic. You are given the task the agent was asked to do, ' +
  'and the before/after of one file change it just made. Judge ONLY whether this ' +
  'change plausibly serves the stated task (right file, right region, right kind of change). ' +
  'You are not reviewing code quality. Reply with ONLY JSON: ' +
  '{"verdict":"ok"|"unrelated","reason":"<short, concrete>"}. ' +
  '"unrelated" means the change plausibly does NOT match the task intent. ' +
  'Be conservative: if the evidence is unclear, answer "ok".'

function clip(s: string | null, max: number): string {
  if (!s) return ''
  return s.length > max ? s.slice(0, max) + `…[+${s.length - max} chars]` : s
}

function parseVerdict(text: string): { verdict: 'ok' | 'unrelated'; reason: string } | null {
  try {
    const m = text.match(/\{[\s\S]*\}/)
    if (m) {
      const j = JSON.parse(m[0]) as { verdict?: string; reason?: string }
      if (j.verdict === 'unrelated')
        return { verdict: 'unrelated', reason: j.reason ?? 'critic flagged the change' }
      if (j.verdict === 'ok') return { verdict: 'ok', reason: j.reason ?? '' }
    }
  } catch {}
  // Non-JSON fallback: an explicit keyword beats a parse failure.
  if (/\bunrelated\b/i.test(text)) return { verdict: 'unrelated', reason: text.slice(0, 300) }
  return null // unclear → treat as no-op (conservative)
}

export interface CriticReviewResult {
  verdict: 'ok' | 'unrelated' | 'skipped' | 'error'
  reason?: string
  reverted?: boolean
}

/**
 * Review a PROPOSED edit BEFORE it is applied.
 * Returns { verdict: 'unrelated' } when the critic judges the change does
 * not serve the task — the caller should block the edit.
 * Never throws — every failure degrades to 'skipped' (allow the edit).
 */
export async function reviewEditPreExecution(
  db: MiraDB,
  gateway: Gateway,
  input: {
    sessionID: string
    path: string
    cwd: string
    oldString: string
    newString: string
  },
): Promise<CriticReviewResult> {
  if (!editCriticEnabled()) return { verdict: 'skipped' }
  if (inFlight.has(input.sessionID)) return { verdict: 'skipped' }
  inFlight.add(input.sessionID)
  try {
    const taskText = recentUserPrompts(db, input.sessionID, 5).join('\n').trim()
    if (!taskText) return { verdict: 'skipped' } // no intent evidence → cannot judge

    const smallModel = getConfig().smallModel
    const call = gateway.complete({
      model: smallModel || 'auto',
      slot: 'classify',
      system: CRITIC_SYSTEM_PRE,
      prompt:
        `TASK:\n${clip(taskText, 1500)}\n\n` +
        `FILE: ${basename(input.path)}\n\n` +
        `BEFORE (exact match to replace):\n${clip(input.oldString, 1800)}\n\n` +
        `AFTER (replacement):\n${clip(input.newString, 1800)}\n\n` +
        `Does this change plausibly serve the task? Reply JSON only.`,
      maxTokens: 300,
    })
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('critic timeout')), CRITIC_TIMEOUT_MS),
    )
    const out = await Promise.race([call, timeout])
    const verdict = parseVerdict(out.text)
    if (!verdict) return { verdict: 'error', reason: 'unparseable critic response' }

    if (verdict.verdict === 'ok') return { verdict: 'ok', reason: verdict.reason }

    // 'unrelated' — record it where humans and agents look: the findings log.
    try {
      await writeFinding(db, {
        title: `Edit critic (pre-execution): ${basename(input.path)} may not match the task`,
        severity: 'minor',
        source: 'tool',
        evidence: verdict.reason,
        sessionID: input.sessionID,
      })
    } catch {}

    console.warn(`[edit-critic] ${basename(input.path)}: ${verdict.reason} — edit blocked`)
    return { verdict: 'unrelated', reason: verdict.reason }
  } catch (e) {
    return { verdict: 'error', reason: String(e) }
  } finally {
    inFlight.delete(input.sessionID)
  }
}

/**
 * Review one completed mutation. Never throws — every failure degrades to a
 * logged no-op, because this runs beside the agent's tool result.
 */
export async function reviewEdit(
  db: MiraDB,
  gateway: Gateway,
  input: { sessionID: string; path: string; cwd: string },
): Promise<CriticReviewResult | null> {
  if (!editCriticEnabled()) return { verdict: 'skipped' }
  if (inFlight.has(input.sessionID)) return { verdict: 'skipped' }
  inFlight.add(input.sessionID)
  try {
    const taskText = recentUserPrompts(db, input.sessionID, 5).join('\n').trim()
    if (!taskText) return { verdict: 'skipped' } // no intent evidence → cannot judge

    // The pre-image recorded by the snapshotter IS this edit's before-state.
    const snap = db.sqlite
      .prepare(
        `SELECT content FROM file_snapshots WHERE session_id = ? AND path = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(input.sessionID, input.path) as { content: string | null } | undefined
    if (!snap) return { verdict: 'skipped' } // not a change this session made
    let after = ''
    try {
      after = await Bun.file(input.path).text()
    } catch {
      return { verdict: 'skipped' }
    }

    const smallModel = getConfig().smallModel
    const call = gateway.complete({
      model: smallModel || 'auto',
      slot: 'classify',
      system: CRITIC_SYSTEM_POST,
      prompt:
        `TASK:\n${clip(taskText, 1500)}\n\n` +
        `FILE: ${basename(input.path)}\n\n` +
        `BEFORE:\n${clip(snap.content ?? '(file did not exist — created by this change)', 1800)}\n\n` +
        `AFTER:\n${clip(after, 1800)}\n\n` +
        `Does this change plausibly serve the task? Reply JSON only.`,
      maxTokens: 300,
    })
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('critic timeout')), CRITIC_TIMEOUT_MS),
    )
    const out = await Promise.race([call, timeout])
    const verdict = parseVerdict(out.text)
    if (!verdict) return { verdict: 'error', reason: 'unparseable critic response' }

    if (verdict.verdict === 'ok') return { verdict: 'ok', reason: verdict.reason }

    // 'unrelated' — record it where humans and agents look: the findings log.
    try {
      await writeFinding(db, {
        title: `Edit critic (post-execution): ${basename(input.path)} may not match the task`,
        severity: 'minor',
        source: 'tool',
        evidence: verdict.reason,
        sessionID: input.sessionID,
      })
    } catch {}

    // Auto-revert only when the operator opted into that too.
    let reverted = false
    if (autoRollbackEnabled()) {
      const res = revertSnapshot(db, input.sessionID, { path: input.path })
      reverted = !!res.reverted
    }

    console.warn(
      `[edit-critic] ${basename(input.path)}: ${verdict.reason}` + (reverted ? ' — reverted' : ''),
    )
    return { verdict: 'unrelated', reason: verdict.reason, reverted }
  } catch (e) {
    return { verdict: 'error', reason: String(e) }
  } finally {
    inFlight.delete(input.sessionID)
  }
}
