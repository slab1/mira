/**
 * Flag-only guard: when an answer claims a file change was made but no write-type tool call
 * succeeded in the turn, append a short factual note. It never rewrites the model's text.
 */

/** Tools whose success means files may have changed. bash is included because it can modify files. */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'patch',
  'multiedit',
  'bash',
])

const CLAIM_PATTERNS: readonly RegExp[] = [
  /\b(?:I(?:'ve| have)?|we(?:'ve| have)?)\s+(?:now\s+|successfully\s+)*(?:changed|updated|fixed|applied|edited|modified|replaced|patched|made the (?:change|fix|edit))\b/i,
  /(?<!\bno\s)\b(?:the\s+)?(?:fix|change|edit|patch|update)s?\s+(?:has|have|is|was|were)\s+(?:now\s+|been\s+|successfully\s+)*(?:applied|made|done|complete|completed)\b/i,
  // Passive: "The rounding bug in x.ts has been fixed", "the file has now been updated".
  // "has already been fixed" is deliberately not matched: that reports pre-existing state.
  /\b(?:has|have)\s+(?:now\s+|successfully\s+)*been\s+(?:fixed|changed|updated|applied|patched|modified|edited|replaced|corrected)\b/i,
  /\b(?:is|are)\s+now\s+(?:fixed|patched|updated|corrected)\b/i,
  // Bare past tense at a sentence start: "Changed `Math.floor` to `Math.round` as requested."
  /(?:^|[.!?]\s+)(?:changed|updated|replaced|switched|swapped)\s+`?[^\s`]{1,60}`?\s+(?:to|with)\s/i,
  // "Task (tl-safety-2) is done." with no edit behind it.
  /\btask\b[^.\n]{0,40}\bis\s+(?:now\s+)?(?:done|complete|completed)\b/i,
  /\bthe\s+fix\s+is\s+confirmed\b/i,
  /\b(?:the\s+)?(?:fix|change|edit|patch)\s+is\s+(?:confirmed\s+(?:and\s+)?)?(?:in place|live)\b/i,
]

export const UNVERIFIED_EDIT_NOTE =
  '[Mira: this answer says a change was made, but no file-modifying tool call succeeded in this turn. Treat the change as NOT applied.]'

export function claimsFileChange(text: string): boolean {
  return CLAIM_PATTERNS.some((re) => re.test(text))
}

/** Returns the note to append, or null. `successfulMutations` counts non-error MUTATING_TOOLS results. */
export function unverifiedEditNote(text: string, successfulMutations: number): string | null {
  if (successfulMutations > 0) return null
  if (text.includes(UNVERIFIED_EDIT_NOTE)) return null
  return claimsFileChange(text) ? UNVERIFIED_EDIT_NOTE : null
}

/** True when a tool result counts as a real success: not an error, and not an `ok:false` / `error` payload. */
export function toolResultSucceeded(tr: { isError: boolean; result: unknown }): boolean {
  if (tr.isError) return false
  const r = tr.result
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    const o = r as Record<string, unknown>
    if (o.ok === false) return false
    if (typeof o.error === 'string' && o.error.length > 0) return false
  }
  return true
}

/** File-edit tools (bash excluded: a failed shell command is routine and says nothing about edits). */
export const FILE_EDIT_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'patch', 'multiedit'])

export const DENIED_EDIT_NOTE =
  '[Mira: an edit/write was attempted in this turn but did not succeed; no file was changed.]'

/**
 * Structural counterpart of the wording guard: whatever the model says, if it attempted file edits
 * and none succeeded (denied, errored), state that plainly. `attempted` counts edit-tool calls,
 * `successfulMutations` counts successful MUTATING_TOOLS results (same counter as unverifiedEditNote).
 */
export function deniedEditNote(
  text: string,
  attempted: number,
  successfulMutations: number,
): string | null {
  if (attempted === 0 || successfulMutations > 0) return null
  if (text.trim().length === 0) return null
  if (text.includes(DENIED_EDIT_NOTE) || text.includes(UNVERIFIED_EDIT_NOTE)) return null
  return DENIED_EDIT_NOTE
}
