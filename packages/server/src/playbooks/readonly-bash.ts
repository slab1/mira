/**
 * Fail-closed classifier: is a bash command PROVABLY read-only?
 *
 * Used for playbook mutation accounting. Anything not recognised counts as mutating, so the
 * zero-mutation proof can never be satisfied by a command we merely failed to understand.
 * Deliberately small: commands such as `find` (-delete/-exec), `sort` (-o), `tsc` and `eslint`
 * (--fix) are NOT treated as read-only.
 */

const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'wc',
  'pwd',
  'which',
])

const GIT_READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
])

/** Flags that can write files or run external programs even on an otherwise read-only command. */
const DANGEROUS_FLAG =
  /^(--output(=|$)|--pre(=|$)|--pre-glob|--hostname-bin|--ext-diff|--textconv|--exec|-exec|-delete|-c$|--upload-pack|--exec-path)/

/** Any shell metacharacter (chaining, redirection, substitution, subshell, escapes, newlines). */
const SHELL_META = /[;&|`$<>(){}\\\n\r]/

export function isProvablyReadOnlyBash(command: unknown): boolean {
  if (typeof command !== 'string') return false
  const cmd = command.trim()
  if (!cmd || SHELL_META.test(cmd)) return false
  const tokens = cmd.split(/\s+/)
  const [head, ...rest] = tokens
  if (tokens.some((t) => DANGEROUS_FLAG.test(t))) return false
  if (READ_ONLY_COMMANDS.has(head)) return true
  if (head === 'git') {
    const sub = rest.find((t) => !t.startsWith('-'))
    return sub !== undefined && GIT_READ_ONLY_SUBCOMMANDS.has(sub) && rest[0] === sub
  }
  return false
}
