/**
 * Terminal (pty) feature flags, extracted from bootstrap/main.ts and shared with bootstrap/server.ts.
 * Env overrides win over config; with neither set the sandbox is on outside dev/test
 * (secure by default).
 */
import { getConfig } from '../config/index.js'
import { isDevLike } from '../auth/dev-mode.js'

export type TerminalToolConfig = {
  enabled?: boolean
  sandbox?: boolean
  allowedCommands?: string[]
  timeoutMs?: number
}

export function terminalToolConfig(): TerminalToolConfig | undefined {
  try {
    return (getConfig() as { tools?: { terminal?: TerminalToolConfig } }).tools?.terminal
  } catch {
    return undefined
  }
}

export function terminalEnabled(
  env: NodeJS.ProcessEnv = process.env,
  cfg: TerminalToolConfig | undefined = terminalToolConfig(),
): boolean {
  if (env.MIRA_TERMINAL_ENABLED === '0') return false
  if (cfg?.enabled === false) return false
  return true
}

export function terminalSandboxed(
  env: NodeJS.ProcessEnv = process.env,
  cfg: TerminalToolConfig | undefined = terminalToolConfig(),
  devLike: boolean = isDevLike(env),
): boolean {
  if (env.MIRA_TERMINAL_SANDBOX === '1') return true
  if (env.MIRA_TERMINAL_SANDBOX === '0') return false
  if (typeof cfg?.sandbox === 'boolean') return cfg.sandbox
  return !devLike
}

export function terminalTimeoutMs(
  cfg: TerminalToolConfig | undefined = terminalToolConfig(),
): number | null {
  const ms = cfg?.timeoutMs
  return typeof ms === 'number' && ms > 0 ? ms : null
}
