/**
 * Files a unified diff would touch. A playbook path allowlist must be checked against these,
 * because the `patch` tool carries its targets inside the diff text, not in a path argument.
 * Over-collects on purpose (rename/copy/Index headers too): a target we cannot name is a target
 * we cannot allow.
 */
export function playbookPatchTargets(diff: string): string[] {
  const out = new Set<string>()
  const add = (raw: string | undefined) => {
    if (!raw) return
    const p = raw
      .split('\t')[0]
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .replace(/^[ab]\//, '')
    if (!p || p === '/dev/null' || p === 'null') return
    out.add(p)
  }
  for (const line of diff.split('\n')) {
    let m: RegExpMatchArray | null
    if ((m = line.match(/^(?:---|\+\+\+)\s+(.+)$/))) add(m[1])
    else if ((m = line.match(/^diff --git\s+(\S+)\s+(\S+)/))) {
      add(m[1])
      add(m[2])
    } else if ((m = line.match(/^(?:rename|copy)\s+(?:from|to)\s+(.+)$/))) add(m[1])
    else if ((m = line.match(/^Index:\s+(.+)$/))) add(m[1])
  }
  return [...out]
}
