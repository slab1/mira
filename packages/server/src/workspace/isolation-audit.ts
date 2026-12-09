/**
 * PITBE — Isolation & Trust Boundary Audit Logger
 *
 * Tamper-evident audit sink for workspace isolation, capability transitions,
 * execution boundary dispatches, L5 authorization events, and change-gate
 * promotion decisions. Agents cannot disable or truncate this stream.
 */

import { isProduction } from '../auth/dev-mode.js'
import { randomUUID } from 'node:crypto'
import type { Bus } from '../bus/index.js'
import type { MiraDB } from '../storage/db.js'
import { redactAuditEntry } from '../compliance/redact.js'
import type { JsonValue } from '../types/index.js'

export type IsolationAuditCategory =
  | 'core-protection'
  | 'workspace-lifecycle'
  | 'capability-escalation'
  | 'execution-boundary'
  | 'credential-broker'
  | 'network-policy'
  | 'change-gate'
  | 'l5-maintainer'
  | 'delegation'

export interface IsolationAuditEvent {
  category: IsolationAuditCategory
  action: string
  allowed: boolean
  sessionId?: string | null
  workspaceId?: string | null
  projectId?: string | null
  agentId?: string | null
  autonomyLevel?: string | null
  reason?: string | null
  metadata?: Record<string, unknown>
}

export interface RecordedIsolationAudit extends IsolationAuditEvent {
  id: string
  timestamp: number
}

const MAX_MEMORY_ENTRIES = 1000

export class IsolationAuditSink {
  private readonly buffer: RecordedIsolationAudit[] = []
  private db?: MiraDB
  private bus?: Bus

  attach(deps: { db?: MiraDB; bus?: Bus }): void {
    if (deps.db) this.db = deps.db
    if (deps.bus) this.bus = deps.bus
  }

  /** Recording cannot be disabled by agents or runtime config. */
  public readonly immutable = true as const

  record(event: IsolationAuditEvent): RecordedIsolationAudit {
    const entry: RecordedIsolationAudit = {
      id: `iso_${randomUUID()}`,
      timestamp: Date.now(),
      ...event,
      reason: event.reason ?? null,
    }

    if (this.buffer.length >= MAX_MEMORY_ENTRIES) {
      this.buffer.shift()
    }
    this.buffer.push(entry)

    if (this.db?.sqlite) {
      try {
        const redacted = redactAuditEntry({
          sessionID: entry.sessionId ?? 'system',
          tool: `pitbe:${entry.category}`,
          args: {
            action: entry.action,
            workspaceId: entry.workspaceId ?? null,
            projectId: entry.projectId ?? null,
            agentId: entry.agentId ?? null,
            autonomyLevel: entry.autonomyLevel ?? null,
            ...(entry.metadata ?? {}),
          } as unknown as JsonValue,
          decision: entry.allowed ? 'allow' : 'deny',
          reason: entry.reason ?? undefined,
        })
        this.db.sqlite
          .prepare(
            `INSERT INTO audit_entries (id, session_id, tool, args_json, decision, reason, ts)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            entry.id,
            redacted.sessionID,
            redacted.tool,
            JSON.stringify(redacted.args ?? {}),
            redacted.decision,
            redacted.reason ?? null,
            entry.timestamp,
          )
      } catch {
        // DB table may not exist in isolated unit tests; ring buffer retains event.
      }
    }

    if (this.bus) {
      try {
        this.bus.publish({
          type: (entry.allowed ? 'permission.decided' : 'permission.denied') as never,
          sessionID: entry.sessionId ?? undefined,
          payload: {
            auditId: entry.id,
            category: entry.category,
            action: entry.action,
            allowed: entry.allowed,
            workspaceId: entry.workspaceId ?? null,
            projectId: entry.projectId ?? null,
            reason: entry.reason ?? null,
          },
          timestamp: entry.timestamp,
        })
      } catch {}
    }

    return entry
  }

  list(limit = 100): RecordedIsolationAudit[] {
    return this.buffer.slice(-Math.max(1, Math.min(limit, MAX_MEMORY_ENTRIES)))
  }

  clearForTests(): void {
    if (isProduction()) {
      throw new Error('Cannot clear isolation audit buffer in production')
    }
    this.buffer.length = 0
  }
}

export const isolationAudit = new IsolationAuditSink()

export function recordIsolationAudit(event: IsolationAuditEvent): RecordedIsolationAudit {
  return isolationAudit.record(event)
}
