/**
 * LSP Server Registry — LanguageSpec[] + serverCommandFor() + env overrides + binary existence check
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export interface LanguageSpec {
  lang: string
  name: string
  extensions: string[]
  command: string[]
  envVars: string[]
}

export const LANGUAGE_SPECS: LanguageSpec[] = [
  {
    lang: 'go',
    name: 'gopls',
    extensions: ['go'],
    command: ['gopls'],
    envVars: ['MIRA_LSP_GO_CMD'],
  },
  {
    lang: 'ts',
    name: 'tsserver',
    extensions: ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'],
    command: ['typescript-language-server', '--stdio'],
    envVars: ['MIRA_LSP_TS_CMD', 'MIRA_LSP_TYPESCRIPT_CMD'],
  },
  {
    lang: 'py',
    name: 'pylsp',
    extensions: ['py'],
    command: ['pylsp'],
    envVars: ['MIRA_LSP_PY_CMD', 'MIRA_LSP_PYTHON_CMD'],
  },
  {
    lang: 'rs',
    name: 'rust-analyzer',
    extensions: ['rs'],
    command: ['rust-analyzer'],
    envVars: ['MIRA_LSP_RS_CMD'],
  },
]

/**
 * Resolve a binary from PATH or workspace node_modules/.bin (e.g. pre-installed typescript-language-server).
 */
export function resolveServerBinary(cmd: string): string | null {
  try {
    const found = Bun.which(cmd)
    if (found) return found
  } catch {}
  // If cmd is already a path or contains path separators, only check PATH/direct existence
  if (cmd.includes('/') || cmd.includes('\\')) {
    return existsSync(cmd) ? cmd : null
  }
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  const seeds = [process.cwd(), import.meta.dir]
  const seen = new Set<string>()
  for (const seed of seeds) {
    let dir = resolve(seed)
    for (let i = 0; i < 8; i++) {
      if (seen.has(dir)) break
      seen.add(dir)
      for (const ext of exts) {
        const cand = join(dir, 'node_modules', '.bin', `${cmd}${ext}`)
        if (existsSync(cand)) return cand
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

/**
 * Check if a binary exists on PATH or local node_modules/.bin.
 * Returns false when binary not found or check throws.
 */
export function binaryExists(cmd: string): boolean {
  return resolveServerBinary(cmd) !== null
}

/**
 * Resolve env override for a LanguageSpec.
 * Returns split command array if env var is set, otherwise null.
 */
function envOverride(spec: LanguageSpec): string[] | null {
  for (const envVar of spec.envVars) {
    const v = process.env[envVar]
    if (v && v.trim()) {
      return v.trim().split(/\s+/)
    }
  }
  return null
}

/**
 * Get the resolved command for a LanguageSpec (env override wins).
 */
export function commandForSpec(spec: LanguageSpec): string[] {
  return envOverride(spec) ?? spec.command
}

/**
 * Detect a language server command for a file path (env override wins).
 * Returns null when no spec matches the file extension.
 */
export function serverCommandFor(
  filePath: string,
): { cmd: string[]; lang: string; name: string } | null {
  const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase()
  for (const spec of LANGUAGE_SPECS) {
    if (spec.extensions.includes(ext)) {
      const cmd = commandForSpec(spec)
      return { cmd, lang: spec.lang, name: spec.name }
    }
  }
  return null
}

/**
 * Get LanguageSpec for a file path, or null if unsupported.
 */
export function specForFile(filePath: string): LanguageSpec | null {
  const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase()
  return LANGUAGE_SPECS.find((s) => s.extensions.includes(ext)) ?? null
}

/**
 * Check if a file's language server binary is available.
 * Returns false when no spec matches or binary not found.
 */
export function isServerAvailable(filePath: string): boolean {
  const spec = serverCommandFor(filePath)
  if (!spec) return false
  return binaryExists(spec.cmd[0])
}
