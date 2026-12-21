/**
 * Per-session Autonomy Policy & Governance Snapshot.
 *
 * Maps the UI AutonomyDial (Watch / Assist / Autonomous) to a real, persisted,
 * server-enforced tool authorization policy:
 *  - watch      — observe only: mutating tool calls are denied fail-closed.
 *  - assist     — balanced (default): mutating tool calls require user approval (`ask`).
 *  - autonomous — executes within existing guardrails, permissions, role limits,
 *                 and control-plane protections (never widens a `deny`).
 */

import type { Role } from '../auth/roles.js'
import type { PermissionDecision } from '../permission/index.js'
import type { MiraDB } from '../storage/db.js'

export type SessionAutonomyMode = 'watch' | 'assist' | 'autonomous'

export const VALID_AUTONOMY_MODES: readonly SessionAutonomyMode[] = [
  'watch',
  'assist',
  'autonomous',
] as const

export const DEFAULT_AUTONOMY_MODE: SessionAutonomyMode = 'assist'

export function isSessionAutonomyMode(value: unknown): value is SessionAutonomyMode {
  return value === 'watch' || value === 'assist' || value === 'autonomous'
}

export interface SessionGovernanceSnapshot {
  sessionID: string
  autonomyMode: SessionAutonomyMode
  role: Role
  guardrailsEnforced: boolean
  canMutate: boolean
  askBeforeMutate: boolean
  source: 'server'
  can: string[]
  cannot: string[]
  updatedAt: number | null
  updatedBy: string | null
}

/**
 * Human-interaction and control-plane tools that `autonomous` mode may NEVER
 * auto-approve or bypass (questions, preflight gates, L5 leases, evolution approvals).
 */
export const NON_BYPASSABLE_AUTONOMOUS_TOOLS = new Set([
  'question',
  'playbook_preflight',
  'approval_gate',
  'l5_lease',
  'evolution_promote',
])

/**
 * Narrow-only autonomy enforcement applied inside ToolRegistry.authorizeToolCall.
 * Never widens an existing `deny` or `ask`, and never bypasses human/control-plane boundaries.
 */
export function applyAutonomyPolicy(
  mode: SessionAutonomyMode,
  toolName: string,
  isMutatingToolCall: boolean,
  decision: PermissionDecision,
): PermissionDecision {
  if (NON_BYPASSABLE_AUTONOMOUS_TOOLS.has(toolName.toLowerCase())) {
    if (decision.action === 'deny') return decision
    return decision.action === 'ask'
      ? decision
      : {
          ...decision,
          action: 'ask',
          reason: `Human/control-plane boundary "${toolName}" cannot be bypassed in ${mode} mode`,
        }
  }
  if (!isMutatingToolCall) return decision
  if (decision.action === 'deny') return decision

  if (mode === 'watch') {
    return {
      action: 'deny',
      reason: `Blocked by Watch autonomy mode (observe only): "${toolName}" requires Assist or Autonomous mode`,
      risk: decision.risk ?? {
        riskLevel: 'medium',
        isReversible: true,
        sideEffect: 'write',
        actionClass: 1,
      },
    }
  }

  if (mode === 'assist' && decision.action === 'allow') {
    return {
      ...decision,
      action: 'ask',
      reason: `Assist mode requires approval before mutating action "${toolName}"`,
      risk: decision.risk ?? {
        riskLevel: 'medium',
        isReversible: true,
        sideEffect: 'write',
        actionClass: 1,
      },
    }
  }

  return decision
}

export function buildSessionGovernanceSnapshot(opts: {
  sessionID: string
  autonomyMode: SessionAutonomyMode
  role: Role
  guardrailsEnforced: boolean
  updatedAt: number | null
  updatedBy: string | null
}): SessionGovernanceSnapshot {
  const { sessionID, autonomyMode, role, guardrailsEnforced, updatedAt, updatedBy } = opts
  const isViewer = role === 'viewer'
  const canMutate = !isViewer && autonomyMode !== 'watch'
  const askBeforeMutate = autonomyMode === 'assist'

  const can: string[] = [
    'Read files and search the workspace',
    'Inspect reasoning, tool calls, and traces',
  ]
  if (canMutate) {
    can.push(
      askBeforeMutate
        ? 'Propose edits and mutating commands (asks approval first)'
        : 'Execute edits and commands within guardrails',
    )
  }
  if (!isViewer) {
    can.push('Reply to permission prompts and export session history')
  }
  if (role === 'admin') {
    can.push('Manage engine upgrades, rollbacks, and audit exports')
  }

  const cannot: string[] = [
    'Bypass explicit deny rules or control-plane protections',
    'Auto-answer human questions, preflight gates, L5 leases, or evolution approvals',
    'Access credentials or other users’ sessions',
  ]
  if (isViewer) {
    cannot.unshift('Modify files, run mutating actions, or change autonomy mode (viewer role)')
  } else if (autonomyMode === 'watch') {
    cannot.unshift('Run file writes, edits, patches, or mutating bash commands (Watch mode)')
  } else if (autonomyMode === 'assist') {
    cannot.unshift('Run mutating tools without explicit approval (Assist mode)')
  }
  if (guardrailsEnforced) {
    cannot.push('Escape workspace boundaries (guardrails enforced)')
  } else {
    cannot.push('Guardrails enforcement is currently OFF in server environment')
  }

  return {
    sessionID,
    autonomyMode,
    role,
    guardrailsEnforced,
    canMutate,
    askBeforeMutate,
    source: 'server',
    can,
    cannot,
    updatedAt,
    updatedBy,
  }
}

export class SessionAutonomyStore {
  private sqlite: MiraDB['sqlite']

  constructor(db: MiraDB) {
    this.sqlite = db.sqlite
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS session_autonomy (
        session_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK(mode IN ('watch', 'assist', 'autonomous')),
        updated_by TEXT,
        updated_at INTEGER NOT NULL
      )
    `)
  }

  getRecord(sessionID: string): {
    mode: SessionAutonomyMode
    updatedAt: number | null
    updatedBy: string | null
  } {
    const row = this.sqlite
      .prepare(`SELECT mode, updated_by, updated_at FROM session_autonomy WHERE session_id = ?`)
      .get(sessionID) as
      | { mode: string; updated_by: string | null; updated_at: number }
      | undefined
    if (!row || !isSessionAutonomyMode(row.mode)) {
      return { mode: DEFAULT_AUTONOMY_MODE, updatedAt: null, updatedBy: null }
    }
    return {
      mode: row.mode,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by ?? null,
    }
  }

  get(sessionID: string): SessionAutonomyMode {
    return this.getRecord(sessionID).mode
  }

  set(
    sessionID: string,
    mode: SessionAutonomyMode,
    updatedBy?: string | null,
  ): { mode: SessionAutonomyMode; updatedAt: number; updatedBy: string | null } {
    const now = Date.now()
    const actor = updatedBy ?? null
    this.sqlite
      .prepare(`
        INSERT INTO session_autonomy (session_id, mode, updated_by, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          mode = excluded.mode,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `)
      .run(sessionID, mode, actor, now)
    return { mode, updatedAt: now, updatedBy: actor }
  }
}
