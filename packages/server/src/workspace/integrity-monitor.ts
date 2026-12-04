/**
 * PITBE — Integrity Monitor & Mira Core Protection
 *
 * Enforces physical and logical separation between user-project workspaces and
 * Mira's protected core (source tree, configuration, DB, secrets, policy, audit),
 * plus L5 maintainer anti-tampering and feature-branch invariants.
 */

import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import type { WorkspaceContext } from './context.js'
import { isBlockedWorkspaceRoot, isSensitiveRelativePath, WorkspaceConfinementError } from './errors.js'
import { recordIsolationAudit } from './isolation-audit.js'

const L5_IMMUTABLE_CORE_PREFIXES = [
  'packages/server/src/workspace/',
  'packages/server/src/guardrails/',
  'packages/server/src/auth/',
  'packages/server/src/evolution/approval',
  'packages/server/src/sandbox/',
]

function realOrResolved(targetPath: string): string {
  const abs = resolve(targetPath)
  if (existsSync(abs)) {
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  }
  const tail: string[] = []
  let cur = abs
  while (!existsSync(cur)) {
    const parent = resolve(cur, '..')
    if (parent === cur) return abs
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ''))
    cur = parent
  }
  try {
    return join(realpathSync(cur), ...tail)
  } catch {
    return abs
  }
}

export function isWithinRoot(targetPath: string, rootDir: string): boolean {
  const realRoot = realOrResolved(rootDir)
  const realTarget = realOrResolved(targetPath)
  const rootWithSep = realRoot.endsWith(sep) ? realRoot : realRoot + sep
  return realTarget === realRoot || realTarget.startsWith(rootWithSep)
}

export function isProtectedMiraCorePath(targetPath: string, baseCwd?: string): {
  protected: boolean
  reason?: string
} {
  const anchor = baseCwd ? resolve(baseCwd) : process.cwd()
  const resolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(anchor, targetPath)
  const realTarget = realOrResolved(resolved)
  const coreRoot = realOrResolved(resolveMiraRepoRoot())

  if (isWithinRoot(realTarget, coreRoot)) {
    return {
      protected: true,
      reason: 'Access to Mira core source and control-plane files is forbidden for user-project agents',
    }
  }

  if (isBlockedWorkspaceRoot(realTarget)) {
    return {
      protected: true,
      reason: `Access to protected host system path "${realTarget}" is forbidden`,
    }
  }

  const lower = realTarget.toLowerCase().split('\\').join('/')
  if (
    lower.includes('/.ssh/') ||
    lower.endsWith('/.ssh') ||
    lower.includes('/.aws/') ||
    lower.endsWith('/.aws') ||
    lower.includes('/.mira/') ||
    lower.endsWith('/.mira') ||
    lower.endsWith('/mira.db') ||
    lower.endsWith('/.env')
  ) {
    return {
      protected: true,
      reason: 'Access to Mira secrets, database, or host credentials is forbidden',
    }
  }

  return { protected: false }
}

export function isL5ImmutablePolicyPath(targetPath: string, coreRoot = resolveMiraRepoRoot()): boolean {
  const realCore = realOrResolved(coreRoot)
  const realTarget = realOrResolved(isAbsolute(targetPath) ? targetPath : resolve(realCore, targetPath))
  if (!isWithinRoot(realTarget, realCore)) return false
  const rel = relative(realCore, realTarget).split(sep).join('/')
  return L5_IMMUTABLE_CORE_PREFIXES.some((prefix) => rel.startsWith(prefix))
}

/**
 * Enforces Mira core protection whenever a workspace accesses a path.
 */
export function assertCoreProtectedForWorkspace(
  ws: Pick<WorkspaceContext, 'workspaceId' | 'projectId' | 'sessionId' | 'agentId' | 'workingDirectory' | 'autonomyLevel' | 'isMiraCoreDev' | 'branch'> | undefined,
  targetPath: string,
  mode: 'read' | 'write',
  baseCwd?: string,
): void {
  const anchor = baseCwd ?? ws?.workingDirectory ?? process.cwd()
  const resolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(anchor, targetPath)

  // L5 Mira Development Workspace has explicit scoped access ONLY to non-policy files on a feature branch.
  if (ws?.isMiraCoreDev && ws.autonomyLevel === 'L5') {
    if (ws.branch === 'main' || ws.branch === 'master') {
      recordIsolationAudit({
        category: 'l5-maintainer',
        action: 'l5_branch_violation',
        allowed: false,
        workspaceId: ws.workspaceId,
        projectId: ws.projectId,
        sessionId: ws.sessionId,
        agentId: ws.agentId,
        autonomyLevel: ws.autonomyLevel,
        reason: `L5 branch "${ws.branch}" cannot operate directly on main/master`,
      })
      throw new WorkspaceConfinementError('L5 maintainer workspace cannot operate on protected main/master branch')
    }
    if (mode === 'write' && isL5ImmutablePolicyPath(resolved, ws.workingDirectory)) {
      recordIsolationAudit({
        category: 'l5-maintainer',
        action: 'l5_policy_tamper_blocked',
        allowed: false,
        workspaceId: ws.workspaceId,
        projectId: ws.projectId,
        sessionId: ws.sessionId,
        agentId: ws.agentId,
        autonomyLevel: ws.autonomyLevel,
        reason: `L5 agent cannot modify protected trust-boundary/policy path: ${targetPath}`,
      })
      throw new WorkspaceConfinementError(
        `L5 agents cannot modify protected trust-boundary or policy files (${targetPath})`,
      )
    }
    const relFromWs = relative(realOrResolved(ws.workingDirectory), realOrResolved(resolved)).split(sep).join('/')
    const sens = isSensitiveRelativePath(relFromWs)
    if (sens) {
      throw new WorkspaceConfinementError(sens)
    }
    return
  }

  // Ordinary user-project agent (or un-elevated session): NEVER allow access to Mira core or secrets.
  const coreCheck = isProtectedMiraCorePath(resolved, anchor)
  if (coreCheck.protected) {
    recordIsolationAudit({
      category: 'core-protection',
      action: `core_${mode}_blocked`,
      allowed: false,
      workspaceId: ws?.workspaceId ?? null,
      projectId: ws?.projectId ?? null,
      sessionId: ws?.sessionId ?? null,
      agentId: ws?.agentId ?? null,
      autonomyLevel: ws?.autonomyLevel ?? 'L0',
      reason: coreCheck.reason,
      metadata: { targetPath },
    })
    throw new WorkspaceConfinementError(coreCheck.reason ?? 'Mira core path access denied')
  }
}

/**
 * Inspect shell commands for host/core escape attempts before execution.
 */
export function assertShellCommandSafeForCore(
  command: string,
  ws?: Pick<WorkspaceContext, 'workspaceId' | 'projectId' | 'sessionId' | 'agentId' | 'workingDirectory' | 'autonomyLevel' | 'isMiraCoreDev' | 'branch'>,
): void {
  const coreRoot = realOrResolved(resolveMiraRepoRoot())
  const trimmed = command.trim()

  if (/\.\.[\\/]/.test(trimmed)) {
    recordIsolationAudit({
      category: 'core-protection',
      action: 'shell_traversal_blocked',
      allowed: false,
      workspaceId: ws?.workspaceId ?? null,
      sessionId: ws?.sessionId ?? null,
      reason: 'Relative parent traversal (../) in shell command is blocked',
    })
    throw new WorkspaceConfinementError('Shell command contains forbidden parent traversal (../)')
  }

  // Extract absolute paths referenced in the shell command and verify none escape workspace or touch core
  const absMatches = trimmed.match(/(?:^|[\s"'=:])(\/[^\s"'`;|&<>]+)/g) ?? []
  for (const rawMatch of absMatches) {
    const cleaned = rawMatch.replace(/^[\s"'=:]+/, '')
    if (!cleaned || cleaned.startsWith('/dev/null')) continue
    // Allow standard binary directories only as command executables when not pointing into user/core trees
    if (
      cleaned === '/usr/bin/env' ||
      cleaned === '/bin/sh' ||
      cleaned === '/bin/bash' ||
      cleaned.startsWith('/usr/local/bin/')
    ) {
      continue
    }
    if (ws) {
      if (!isWithinRoot(cleaned, ws.workingDirectory)) {
        // Check if it targets Mira core or sensitive host path
        const coreCheck = isProtectedMiraCorePath(cleaned, ws.workingDirectory)
        if (coreCheck.protected || cleaned !== '/tmp') {
          recordIsolationAudit({
            category: 'core-protection',
            action: 'shell_host_path_blocked',
            allowed: false,
            workspaceId: ws.workspaceId,
            sessionId: ws.sessionId,
            reason: `Shell access to host path "${cleaned}" outside workspace denied`,
          })
          throw new WorkspaceConfinementError(
            `Shell access to host path "${cleaned}" outside assigned workspace is denied`,
          )
        }
      }
    } else if (isWithinRoot(cleaned, coreRoot)) {
      throw new WorkspaceConfinementError(`Shell access to Mira core path "${cleaned}" is denied`)
    }
  }

  // Explicit block on literal Mira core root or sensitive credential/DB references
  const lower = trimmed.toLowerCase()
  if (!ws?.isMiraCoreDev && trimmed.includes(coreRoot)) {
    throw new WorkspaceConfinementError('Shell reference to Mira core directory is denied')
  }
  if (
    lower.includes('.ssh') ||
    lower.includes('.aws') ||
    lower.includes('mira.db') ||
    lower.includes('/etc/passwd') ||
    lower.includes('/etc/shadow')
  ) {
    throw new WorkspaceConfinementError('Shell access to sensitive host credentials or database is denied')
  }

  // L5 Dev protection against direct main/release tampering
  if (ws?.isMiraCoreDev) {
    if (
      /\bgit\s+(push|merge|checkout|switch|reset)\b.*\b(main|master)\b/i.test(trimmed) ||
      /\bgit\s+branch\s+-[dDfDmM]\s+(main|master)\b/i.test(trimmed)
    ) {
      throw new WorkspaceConfinementError('L5 agents cannot push, checkout, merge, or alter main/master directly')
    }
  }
}
