/**
 * Stateful Untrusted-Input Taint Tracking Guardrail
 *
 * Tracks when a session ingests untrusted external content (`webfetch`, `websearch`,
 * external `mcp__*` servers, `browser_*`). If the session subsequently attempts a
 * high-impact sink (`bash` mutation/network, outbound `webfetch`, `write`, `edit`,
 * `patch`, `config` set), the guardrail escalates automatic `'allow'` decisions to
 * `'ask'` with explicit taint provenance and emits `guardrail.taint.flagged`.
 */

import type { Bus } from '../bus/index.js'
import type { BusEventType, JsonValue } from '../types/index.js'
import { classifyBashArity, type PermissionDecision } from '../permission/index.js'

export interface TaintEntry {
  sourceTool: string
  detail: string
  timestamp: number
}

export interface SessionTaintState {
  sessionID: string
  sources: TaintEntry[]
  flaggedAt: number
}

const MAX_TAINTED_SESSIONS = 500
const MAX_SOURCES_PER_SESSION = 16
const taintStore = new Map<string, SessionTaintState>()

export function isTaintGuardEnabled(): boolean {
  return process.env.MIRA_TAINT_GUARD !== '0'
}

export function isTaintSourceTool(toolName: string): boolean {
  return (
    toolName === 'webfetch' ||
    toolName === 'websearch' ||
    toolName.startsWith('mcp__') ||
    toolName.startsWith('browser_')
  )
}

export function isTaintSinkTool(toolName: string, args: Record<string, JsonValue> = {}): boolean {
  if (
    toolName === 'write' ||
    toolName === 'edit' ||
    toolName === 'patch' ||
    toolName === 'revert' ||
    toolName === 'webfetch'
  ) {
    return true
  }
  if (toolName === 'config' && args.action === 'set') return true
  if (toolName === 'bash') {
    const cmd = typeof args.command === 'string' ? args.command : ''
    if (!cmd) return false
    if (classifyBashArity(cmd).level > 0) return true
    if (/\b(curl|wget|nc|ncat|ssh|scp|rsync|eval)\b/i.test(cmd)) return true
  }
  return false
}

export function markSessionTainted(
  sessionID: string,
  sourceTool: string,
  detail = 'external untrusted content ingested',
): SessionTaintState {
  let state = taintStore.get(sessionID)
  if (!state) {
    if (taintStore.size >= MAX_TAINTED_SESSIONS) {
      const oldest = taintStore.keys().next().value
      if (oldest !== undefined) taintStore.delete(oldest)
    }
    state = { sessionID, sources: [], flaggedAt: Date.now() }
    taintStore.set(sessionID, state)
  }
  state.sources.push({
    sourceTool,
    detail: detail.slice(0, 160),
    timestamp: Date.now(),
  })
  if (state.sources.length > MAX_SOURCES_PER_SESSION) {
    state.sources.splice(0, state.sources.length - MAX_SOURCES_PER_SESSION)
  }
  return state
}

export function getSessionTaint(sessionID: string): SessionTaintState | undefined {
  return taintStore.get(sessionID)
}

export function clearSessionTaint(sessionID: string): void {
  taintStore.delete(sessionID)
}

export function evaluateTaintDecision(
  sessionID: string,
  toolName: string,
  args: Record<string, JsonValue>,
  perm: PermissionDecision,
  bus?: Pick<Bus, 'publish'>,
): PermissionDecision {
  if (!isTaintGuardEnabled()) return perm
  if (perm.action === 'deny' || perm.action === 'ask') return perm
  const state = taintStore.get(sessionID)
  if (!state || state.sources.length === 0) return perm
  if (!isTaintSinkTool(toolName, args)) return perm

  const sourceNames = [...new Set(state.sources.map((s) => s.sourceTool))].join(', ')
  const reason = `Taint guardrail: session ingested untrusted input via ${sourceNames}; operator confirmation required before running "${toolName}".`

  bus?.publish({
    type: 'guardrail.taint.flagged' as BusEventType,
    sessionID,
    payload: {
      phase: 'sink_escalated',
      tool: toolName,
      sources: sourceNames,
      reason,
    },
    timestamp: Date.now(),
  })

  return {
    ...perm,
    action: 'ask',
    reason,
    risk: perm.risk ?? {
      riskLevel: 'high',
      isReversible: toolName !== 'bash' && toolName !== 'webfetch',
      sideEffect: toolName === 'bash' ? 'destructive' : 'write',
      actionClass: 2,
    },
  }
}
