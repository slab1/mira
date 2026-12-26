import { realpathSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import type { Role } from './auth/roles.js'
import { resolveWorkspaceCwd, type WorkspaceActor } from './workspace/permissions.js'

export function terminalRoleAllowed(role: Role): boolean {
  return role === 'operator' || role === 'admin'
}

/** Interactive persistent shells cannot be safely command-allowlisted through a persistent shell. */
export function terminalExecutionAllowed(sandboxed: boolean): boolean {
  return !sandboxed
}

export const DEFAULT_SANDBOX_ALLOWED_COMMANDS = [
  'ls',
  'cat',
  'grep',
  'find',
  'git',
  'bun',
  'node',
  'tsc',
  'echo',
  'pwd',
  'head',
  'tail',
  'wc',
  'sort',
  'uniq',
  'date',
  'which',
  'whoami',
  'printf',
] as const

export const SANDBOX_BUILTINS = new Set(['cd', 'pwd', 'clear', 'help', 'exit'])

export const DISALLOWED_SHELL_BINARIES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'ash',
  'cmd',
  'cmd.exe',
  'powershell',
  'pwsh',
])

export type SandboxedCommandParseResult =
  | { ok: true; kind: 'noop' }
  | { ok: true; kind: 'builtin'; cmd: string; args: string[] }
  | { ok: true; kind: 'exec'; cmd: string; args: string[]; allowed: string[] }
  | { ok: false; error: string }

const UNQUOTED_META_CHARS = new Set([';', '|', '&', '`', '$', '<', '>', '(', ')'])

function tokenizeSandboxedLine(line: string): { ok: true; tokens: string[] } | { ok: false; error: string } {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: '"' | "'" | null = null

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < line.length) {
        current += line[++i]!
      } else {
        current += ch
      }
      continue
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }

    if (ch === '#' && !inToken) {
      break
    }

    if (UNQUOTED_META_CHARS.has(ch)) {
      return {
        ok: false,
        error: `sandbox: shell operator "${ch}" is not allowed in sandboxed mode`,
      }
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }

    if (ch === '\\') {
      if (i + 1 >= line.length) {
        return { ok: false, error: 'sandbox: trailing backslash in command' }
      }
      current += line[++i]!
      inToken = true
      continue
    }

    current += ch
    inToken = true
  }

  if (quote !== null) {
    return { ok: false, error: 'sandbox: unterminated quote in command' }
  }
  if (inToken) tokens.push(current)
  return { ok: true, tokens }
}

function blockedSandboxFlags(cmd: string, args: string[]): string | null {
  if (cmd === 'find') {
    for (const a of args) {
      if (
        a === '-exec' ||
        a === '-execdir' ||
        a === '-ok' ||
        a === '-okdir' ||
        a === '-delete' ||
        a === '-fprint' ||
        a === '-fprint0' ||
        a === '-fprintf' ||
        a === '-fls'
      ) {
        return `sandbox: flag "${a}" is not allowed for find in sandboxed mode`
      }
    }
  }
  if (cmd === 'node' || cmd === 'bun') {
    if (cmd === 'bun' && (args[0] === 'x' || args[0] === 'repl' || args[0] === 'eval')) {
      return `sandbox: subcommand "${args[0]}" is not allowed for bun in sandboxed mode`
    }
    for (const a of args) {
      const flag = a.split('=')[0] ?? a
      if (
        flag === '-e' ||
        flag === '--eval' ||
        flag === '-p' ||
        flag === '--print' ||
        flag === '-r' ||
        flag === '--require' ||
        flag === '--preload' ||
        flag === '--import' ||
        flag === '--loader' ||
        flag === '--experimental-loader' ||
        flag === '-i' ||
        flag === '--interactive' ||
        (/^-[a-zA-Z]+$/.test(flag) && /[epri]/.test(flag.slice(1)))
      ) {
        return `sandbox: flag "${a}" is not allowed for ${cmd} in sandboxed mode`
      }
    }
  }
  if (cmd === 'git') {
    for (const a of args) {
      const flag = a.split('=')[0] ?? a
      if (
        flag === '-c' ||
        flag === '-C' ||
        a.startsWith('-C') ||
        flag === '--config-env' ||
        flag === '--exec-path' ||
        flag === '--upload-pack' ||
        flag === '--receive-pack' ||
        flag === '--git-dir' ||
        flag === '--work-tree' ||
        flag === '--no-index'
      ) {
        return `sandbox: flag "${a}" is not allowed for git in sandboxed mode`
      }
    }
  }
  return null
}

const SANDBOX_ENV_TEMPLATE_ALLOW = new Set(['.env.example', '.env.sample', '.env.template'])

function blockedSandboxPathArgs(args: string[]): string | null {
  for (const rawArg of args) {
    if (!rawArg) continue
    if (rawArg.includes('\0')) return 'sandbox: null byte in argument is not allowed'
    const normalized = rawArg.replace(/\\/g, '/')
    if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) {
      return `sandbox: path traversal "${rawArg}" is not allowed`
    }
    if (/^~(?:\/|$)/.test(normalized)) {
      return `sandbox: home directory path "${rawArg}" is not allowed`
    }
    if (/^\/(?:etc|root|proc|sys|home|Users)(?:\/|$)/i.test(normalized)) {
      return `sandbox: protected host path "${rawArg}" is not allowed`
    }
    const segs = normalized.split('/').filter(Boolean)
    for (const seg of segs) {
      const lower = seg.toLowerCase()
      if (lower === '.ssh' || lower === '.aws' || lower === 'mira.db') {
        return `sandbox: sensitive path "${rawArg}" is not allowed`
      }
      if (lower === '.env' || (lower.startsWith('.env.') && !SANDBOX_ENV_TEMPLATE_ALLOW.has(lower))) {
        return `sandbox: sensitive env file "${rawArg}" is not allowed`
      }
      if (
        lower.endsWith('.pem') ||
        lower.endsWith('.key') ||
        lower.endsWith('.p12') ||
        lower.endsWith('.pfx')
      ) {
        return `sandbox: sensitive key/certificate file "${rawArg}" is not allowed`
      }
    }
  }
  return null
}

/**
 * Parse and validate one sandboxed command line for direct non-shell execution
 * (`Bun.spawn([cmd, ...args])`). Never invokes a shell interpreter.
 */
export function parseSandboxedCommand(
  rawLine: string,
  configuredAllowed?: readonly string[],
): SandboxedCommandParseResult {
  const trimmed = rawLine.replace(/[\r\n]+$/, '').trim()
  if (!trimmed) return { ok: true, kind: 'noop' }
  if (/[\r\n]/.test(trimmed)) {
    return { ok: false, error: 'sandbox: multi-line commands are not allowed' }
  }

  const tokRes = tokenizeSandboxedLine(trimmed)
  if (!tokRes.ok) return tokRes
  if (tokRes.tokens.length === 0) return { ok: true, kind: 'noop' }

  const [cmd, ...args] = tokRes.tokens
  if (!cmd) return { ok: true, kind: 'noop' }
  if (cmd.includes('/') || cmd.includes('\\')) {
    return { ok: false, error: `sandbox: path-qualified command "${cmd}" is not allowed` }
  }

  const pathArgErr = blockedSandboxPathArgs(args)
  if (pathArgErr) return { ok: false, error: pathArgErr }

  if (SANDBOX_BUILTINS.has(cmd)) {
    return { ok: true, kind: 'builtin', cmd, args }
  }

  const baseList = configuredAllowed?.length ? configuredAllowed : DEFAULT_SANDBOX_ALLOWED_COMMANDS
  const effectiveAllowed = baseList.filter(
    (entry) =>
      typeof entry === 'string' &&
      entry.length > 0 &&
      !entry.includes('/') &&
      !entry.includes('\\') &&
      !DISALLOWED_SHELL_BINARIES.has(entry.toLowerCase()),
  )

  if (DISALLOWED_SHELL_BINARIES.has(cmd.toLowerCase()) || !effectiveAllowed.includes(cmd)) {
    return {
      ok: false,
      error: `sandbox: command "${cmd}" not in allowedCommands [${effectiveAllowed.join(', ')}] — blocked`,
    }
  }

  const flagErr = blockedSandboxFlags(cmd, args)
  if (flagErr) return { ok: false, error: flagErr }

  return { ok: true, kind: 'exec', cmd, args, allowed: effectiveAllowed }
}

/** Resolve `cd` inside `workspaceRoot` using realpath containment. */
export function resolveSandboxCwd(
  workspaceRoot: string,
  currentCwd: string,
  targetArg?: string,
): { ok: true; cwd: string } | { ok: false; error: string } {
  try {
    const realRoot = realpathSync(workspaceRoot)
    const candidate = targetArg ? resolve(currentCwd, targetArg) : realRoot
    const realTarget = realpathSync(candidate)
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      return { ok: false, error: 'sandbox: cannot change directory outside workspace root' }
    }
    if (!statSync(realTarget).isDirectory()) {
      return { ok: false, error: `sandbox: not a directory: ${targetArg ?? candidate}` }
    }
    return { ok: true, cwd: realTarget }
  } catch (e) {
    return {
      ok: false,
      error: `sandbox: cd failed: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

/**
 * Resolve the workspace directory for a terminal socket.
 * Fails closed when an explicit cwd/projectId fails validation or ownership,
 * and requires an explicit target when multi-tenant ownership is enabled.
 */
export function resolveTerminalWorkspaceRoot(opts: {
  targetCwd?: string
  projectId?: string
  tenancyEnabled: boolean
  actor?: WorkspaceActor
  workspaceManager?: NonNullable<Parameters<typeof resolveWorkspaceCwd>[2]>['workspaceManager']
  fallbackCwd?: string
}): { ok: true; cwd: string; projectId?: string } | { ok: false; status: number; error: string } {
  const hasExplicitTarget = Boolean(opts.targetCwd?.trim() || opts.projectId?.trim())
  if (hasExplicitTarget) {
    const resolved = resolveWorkspaceCwd(opts.targetCwd, opts.projectId, {
      workspaceManager: opts.workspaceManager,
      actor: opts.actor,
    })
    if (!resolved.ok) {
      return { ok: false, status: resolved.status, error: resolved.error }
    }
    return {
      ok: true,
      cwd: resolved.cwdReal,
      ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
    }
  }
  if (opts.tenancyEnabled) {
    return { ok: false, status: 400, error: 'projectId or cwd is required' }
  }
  return { ok: true, cwd: opts.fallbackCwd ?? process.cwd() }
}
