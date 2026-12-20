/**
 * Patching diff synthesis — turns a note-append recipe into a well-formed,
 * anchored unified diff (P1.3).
 *
 * The recipes in patcher.ts append an improvement note at EOF. Without the
 * target file's contents that intent stays a prose string; with them we can
 * emit a real unified diff anchored on the last lines, which `patch -p1`,
 * the governance sandbox, and reviewers can all consume directly.
 */

export interface SynthesizedDiff {
  /** unified diff text (git-style, paths as a/ b/) */
  diff: string
  /** number of context lines used */
  contextLines: number
}

/**
 * Synthesize an append-only unified diff for `targetPath` (repo-relative,
 * used in the a/ b/ headers) given the file's current contents.
 *
 * Returns null when oldContent is not available — callers must never invent
 * anchors (a diff missing its context is worse than no diff).
 */
export function synthesizeAppendDiff(
  targetPath: string,
  oldContent: string | null | undefined,
  note: string,
): SynthesizedDiff | null {
  if (oldContent == null) return null
  const noteLines = note.split('\n')
  const hadTrailingNewline = oldContent.endsWith('\n')
  const oldLines = oldContent === '' ? [] : oldContent.split('\n')
  if (!hadTrailingNewline && oldLines.length > 0) {
    // trailing partial line exists; strip it from context handling simplification:
    // we treat the final partial line as complete for anchoring purposes
    // (the diff still applies because GNU patch tolerates missing newline markers).
  }
  const ctx = oldLines
    .filter(Boolean)
    .slice(-2)
    .map((l) => ` ${l}`)
  const start = Math.max(1, oldLines.length - ctx.length + 1)
  const count = ctx.length
  const body = [
    `--- a/${targetPath}`,
    `+++ b/${targetPath}`,
    `@@ -${start},${count} +${start},${count + noteLines.length} @@`,
    ...ctx,
    ...noteLines.map((l) => `+${l}`),
  ].join('\n')
  return { diff: body + '\n', contextLines: ctx.length }
}

export interface UnifiedDiffOptions {
  contextLines?: number
  maxLines?: number
  isCreation?: boolean
  isDeletion?: boolean
}

/**
 * Compute a real git-style unified diff between `before` and `after`.
 * Uses bounded Myers/LCS line matching with context hunks and safe truncation
 * for oversized snapshots so `/changes` stays fast and memory-bounded.
 */
export function createUnifiedDiff(
  targetPath: string,
  before: string,
  after: string,
  opts: UnifiedDiffOptions = {},
): string {
  const ctxSize = Math.max(0, opts.contextLines ?? 3)
  const maxLines = Math.max(50, opts.maxLines ?? 400)
  const cleanPath = targetPath.replace(/^\/+/, '') || targetPath

  const oldLines = before === '' ? [] : before.replace(/\r\n/g, '\n').split('\n')
  const newLines = after === '' ? [] : after.replace(/\r\n/g, '\n').split('\n')
  // Trim trailing empty element produced by trailing newline for cleaner hunks
  if (oldLines.length > 0 && oldLines[oldLines.length - 1] === '') oldLines.pop()
  if (newLines.length > 0 && newLines[newLines.length - 1] === '') newLines.pop()

  const headerOld = opts.isCreation ? '--- /dev/null' : `--- a/${cleanPath}`
  const headerNew = opts.isDeletion ? '+++ /dev/null' : `+++ b/${cleanPath}`

  if (opts.isCreation) {
    if (newLines.length === 0) return `${headerOld}\n${headerNew}\n@@ -0,0 +0,0 @@\n`
    const capped = newLines.slice(0, maxLines)
    const truncated = newLines.length > capped.length
    const lines = [
      headerOld,
      headerNew,
      `@@ -0,0 +1,${capped.length} @@`,
      ...capped.map((l) => `+${l}`),
    ]
    if (truncated) lines.push(`... (${newLines.length - capped.length} more added lines omitted)`)
    return lines.join('\n') + '\n'
  }

  if (opts.isDeletion) {
    if (oldLines.length === 0) return `${headerOld}\n${headerNew}\n@@ -0,0 +0,0 @@\n`
    const capped = oldLines.slice(0, maxLines)
    const truncated = oldLines.length > capped.length
    const lines = [
      headerOld,
      headerNew,
      `@@ -1,${capped.length} +0,0 @@`,
      ...capped.map((l) => `-${l}`),
    ]
    if (truncated) lines.push(`... (${oldLines.length - capped.length} more removed lines omitted)`)
    return lines.join('\n') + '\n'
  }

  // Trim common prefix and suffix before running DP so localized edits in large
  // files produce accurate hunks instead of dumping lines 1-200.
  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix)
  const newMid = newLines.slice(prefix, newLines.length - suffix)
  if (oldMid.length === 0 && newMid.length === 0) return ''

  const leadCtxStart = Math.max(0, prefix - ctxSize)
  const leadCtx = oldLines.slice(leadCtxStart, prefix)
  const trailCtxEnd = Math.min(oldLines.length, oldLines.length - suffix + ctxSize)
  const trailCtx = oldLines.slice(oldLines.length - suffix, trailCtxEnd)

  // Bound DP table size on the trimmed middle slice to avoid O(N*M) memory spikes
  if (oldMid.length * newMid.length > 250_000) {
    const cap = Math.floor(maxLines / 2)
    const rm = oldMid.slice(0, cap)
    const add = newMid.slice(0, cap)
    const oldStart = leadCtxStart + 1
    const newStart = leadCtxStart + 1
    const oldCount = leadCtx.length + rm.length
    const newCount = leadCtx.length + add.length
    return [
      headerOld,
      headerNew,
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      ...leadCtx.map((l) => ` ${l}`),
      ...rm.map((l) => `-${l}`),
      ...add.map((l) => `+${l}`),
      ...(oldMid.length > rm.length || newMid.length > add.length
        ? ['... (large file diff truncated)']
        : []),
    ].join('\n') + '\n'
  }

  const n = oldMid.length
  const m = newMid.length
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!
    const nextRow = dp[i + 1]!
    for (let j = m - 1; j >= 0; j--) {
      if (oldMid[i] === newMid[j]) {
        row[j] = nextRow[j + 1]! + 1
      } else {
        row[j] = nextRow[j]! >= row[j + 1]! ? nextRow[j]! : row[j + 1]!
      }
    }
  }

  type Op = { kind: 'eq' | 'del' | 'add'; text: string; oldLine: number; newLine: number }
  const ops: Op[] = []
  let oldLn = leadCtxStart + 1
  let newLn = leadCtxStart + 1
  for (const line of leadCtx) {
    ops.push({ kind: 'eq', text: line, oldLine: oldLn++, newLine: newLn++ })
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldMid[i] === newMid[j]) {
      ops.push({ kind: 'eq', text: oldMid[i]!, oldLine: oldLn++, newLine: newLn++ })
      i++
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ kind: 'del', text: oldMid[i]!, oldLine: oldLn++, newLine: newLn })
      i++
    } else {
      ops.push({ kind: 'add', text: newMid[j]!, oldLine: oldLn, newLine: newLn++ })
      j++
    }
  }
  while (i < n) ops.push({ kind: 'del', text: oldMid[i++]!, oldLine: oldLn++, newLine: newLn })
  while (j < m) ops.push({ kind: 'add', text: newMid[j++]!, oldLine: oldLn, newLine: newLn++ })
  for (const line of trailCtx) {
    ops.push({ kind: 'eq', text: line, oldLine: oldLn++, newLine: newLn++ })
  }

  const changedIndices: number[] = []
  for (let k = 0; k < ops.length; k++) {
    if (ops[k]!.kind !== 'eq') changedIndices.push(k)
  }
  if (changedIndices.length === 0) return ''

  // Group nearby changes into hunks with ctxSize context lines
  const hunks: Array<{ start: number; end: number }> = []
  for (const idx of changedIndices) {
    const s = Math.max(0, idx - ctxSize)
    const e = Math.min(ops.length - 1, idx + ctxSize)
    const last = hunks[hunks.length - 1]
    if (last && s <= last.end + 1) {
      last.end = Math.max(last.end, e)
    } else {
      hunks.push({ start: s, end: e })
    }
  }

  const out: string[] = [headerOld, headerNew]
  let emitted = 0
  for (const h of hunks) {
    const slice = ops.slice(h.start, h.end + 1)
    const first = slice[0]!
    let oldCount = 0
    let newCount = 0
    const hunkLines: string[] = []
    for (const op of slice) {
      if (op.kind === 'eq') {
        oldCount++
        newCount++
        hunkLines.push(` ${op.text}`)
      } else if (op.kind === 'del') {
        oldCount++
        hunkLines.push(`-${op.text}`)
      } else {
        newCount++
        hunkLines.push(`+${op.text}`)
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine
    const newStart = newCount === 0 ? Math.max(0, first.newLine - 1) : first.newLine
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const hl of hunkLines) {
      if (emitted >= maxLines) {
        out.push('... (diff output truncated)')
        return out.join('\n') + '\n'
      }
      out.push(hl)
      emitted++
    }
  }

  return out.join('\n') + '\n'
}
