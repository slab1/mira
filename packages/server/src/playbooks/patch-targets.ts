/**
 * Files a unified diff would touch. A playbook path allowlist must be checked against these,
 * because the `patch` tool carries its targets inside the diff text, not in a path argument.
 * Over-collects on purpose (rename/copy/Index headers too): a target we cannot name is a target
 * we cannot allow.
 *
 * The diff is model-controlled input, so this uses plain string operations (no backtracking
 * regexes) and a hard cap on the lines and line length it inspects.
 */

const MAX_LINES = 20_000
const MAX_LINE_LENGTH = 4_096

/** Text after `prefix` on this line, or null when the line does not start with it. */
function afterPrefix(line: string, prefix: string): string | null {
  return line.startsWith(prefix) ? line.slice(prefix.length) : null
}

/** First whitespace-delimited token (a tab-separated timestamp is therefore dropped). */
function firstToken(s: string): string {
  const t = s.trim()
  let end = 0
  while (end < t.length && t[end] !== ' ' && t[end] !== '\t') end++
  return t.slice(0, end)
}

/** `---`/`+++` followed by a space or a tab (GNU patch accepts both). */
function isFileHeader(line: string): boolean {
  return (line.startsWith('---') || line.startsWith('+++')) && (line[3] === ' ' || line[3] === '\t')
}

export function playbookPatchTargets(diff: string): string[] {
  const out = new Set<string>()
  const add = (raw: string | null | undefined, wholeLine = false) => {
    if (raw === null || raw === undefined) return
    let p = wholeLine ? raw.split('\t')[0].trim() : firstToken(raw)
    if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1)
    if (p.startsWith('a/') || p.startsWith('b/')) p = p.slice(2)
    if (!p || p === '/dev/null' || p === 'null') return
    out.add(p)
  }
  const lines = diff.split('\n', MAX_LINES)
  for (const full of lines) {
    const line = full.length > MAX_LINE_LENGTH ? full.slice(0, MAX_LINE_LENGTH) : full
    let rest: string | null
    if (isFileHeader(line)) {
      add(line.slice(3))
    } else if ((rest = afterPrefix(line, 'diff --git ')) !== null) {
      const parts = rest.trim().split(' ')
      add(parts[0])
      if (parts.length > 1) add(parts[parts.length - 1])
    } else if (
      (rest = afterPrefix(line, 'rename from ')) !== null ||
      (rest = afterPrefix(line, 'rename to ')) !== null ||
      (rest = afterPrefix(line, 'copy from ')) !== null ||
      (rest = afterPrefix(line, 'copy to ')) !== null ||
      (rest = afterPrefix(line, 'Index: ')) !== null
    ) {
      add(rest, true)
    }
  }
  return [...out]
}
