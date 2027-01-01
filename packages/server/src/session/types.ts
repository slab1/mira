/**
 * Mira Session Types
 *
 * Type definitions for the session and prompt system.
 */

import type { JsonValue } from '../types/index.js'
import type { MiraDB } from '../storage/db.js'
import type { MemoryScope } from '../memory/scope.js'
import type { EvidenceRef } from '../memory/provenance.js'
import type { Bus } from '../bus/index.js'
import type { ToolRegistry } from '../tools/registry.js'
import type { PermissionManager } from '../permission/index.js'
import type { Gateway, GatewayContentPart } from '../gateway/index.js'
import type { GatewayRouter } from '../gateway/router.js'
import type { SubgatewayRegistry } from '../gateway/registry.js'
import type { WorkspaceManager } from '../workspace/manager.js'

export interface AttachmentInput {
  id?: string
  name: string
  mimeType: string
  size: number
  kind?: 'image' | 'text' | 'file'
  textContent?: string
  dataUrl?: string
}

/** One turn-context message fed back into gateway.stream (loop working set). */
export interface LoopMessage {
  role: string
  content: string | GatewayContentPart[]
  toolCalls?: Array<{ id: string; name: string; args: Record<string, JsonValue> }>
  toolResults?: Array<{ toolCallID: string; name: string; result: JsonValue; isError: boolean }>
  toolCallID?: string
  isExecutorContext?: boolean
}

export type StreamTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type StreamStatus = 'running' | StreamTerminalStatus

export interface SequencedStreamEvent {
  id: string
  sequence: number
  event: string
  data: JsonValue
  timestamp: number
}

export interface StreamSubscriber {
  id: string
  writer: WritableStreamDefaultWriter<Uint8Array>
  encoder: TextEncoder
  send: (line: string, opts?: { isHeartbeat?: boolean }) => Promise<void>
  close: () => void
  isClosed: () => boolean
  isOverflowed: () => boolean
  pendingWrites: () => number
}

export interface ActiveStreamRecord {
  streamId: string
  sessionID: string
  assistantMessageID: string
  status: StreamStatus
  currentSequence: number
  earliestRetainedSeq: number
  events: SequencedStreamEvent[]
  subscribers: Set<StreamSubscriber>
  createdAt: number
  updatedAt: number
  closedAt?: number
  idempotencyKey?: string
  requestHash?: string
  loopAC: AbortController
  disconnectTimer?: ReturnType<typeof setTimeout>
}

export interface StreamStatusSnapshot {
  streamId: string
  sessionID: string
  messageId: string
  status: StreamStatus
  currentSequence: number
  earliestRetainedSequence: number
  inMemoryReplayAvailable: boolean
  updatedAt: number
  closedAt?: number
  idempotencyKey?: string
}

/** Dependencies for SessionPrompt */
export interface SessionPromptDeps {
  db: MiraDB
  bus: Bus
  gateway: Gateway
  registry?: SubgatewayRegistry
  router?: GatewayRouter
  tools: ToolRegistry
  permissions: PermissionManager
  workspaceManager?: WorkspaceManager
  /** shared hierarchical memory (injected from learning system) */
  knowledge?: {
    retrieve(
      opts: {
        query: string
        limit?: number
        verifiedOnly?: boolean
      },
      scope?: MemoryScope,
    ): Promise<Array<{ id: string; title: string; content: string }>>
    /** utility feedback loop: id \u2208 [insight.id from online, parse id] */
    bumpUtility?: (id: string, delta: number) => void
    corroborateEntry?: (
      id: string,
      ref: EvidenceRef,
    ) => void
    deprecateEntry?: (id: string, reason?: string) => void
  }
  /** usage learner (injected from learning system) */
  usage?: {
    recordTool(m: {
      tool: string
      durationMs: number
      isError: boolean
      errorKind?: string
      sessionID: string
      timestamp: number
    }): Promise<void>
    recordSession(m: {
      sessionID: string
      model: string
      steps: number
      totalTokensIn: number
      totalTokensOut: number
      latencyMs: number
      toolCalls: number
      toolErrors: number
      doomLoops: number
      compactionCount: number
      success?: boolean
      userFeedback?: string
      createdAt?: number
    }): Promise<void>
  }
}

export type StreamResyncReason =
  | 'server_restarted'
  | 'replay_window_expired'
  | 'stream_terminal'
  | 'stream_superseded'
  | 'idempotent_replay'
  | 'cursor_ahead_of_stream'

/** Options for the loop */
export interface LoopOptions {
  sessionID?: string
  message?: string
  model?: string
  callerOwner?: string | null
  explicitModel?: string
  sessionModel?: string
  task?: string
  /** auto-compact when context > pct of model context window (default: 0.8) */
  compactionThreshold?: number
  /** max steps before auto-stop (default: 25) */
  maxSteps?: number
  /** max tokens in context window */
  contextLimit?: number
  /** custom system prompt (overrides config) */
  systemPrompt?: string
  /** agent to use for this session */
  agent?: string
  /** optional reasoning effort override forwarded to gateway.stream */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high'
  /** disable tool execution (read-only mode) */
  readOnly?: boolean
  /** skip guardrails checks */
  skipGuardrails?: boolean
  /** skip permission checks */
  skipPermissions?: boolean
  /** custom tool filter */
  toolFilter?: (name: string) => boolean
  /** custom memory context */
  memoryContext?: string
  /** signal for cancellation */
  signal?: AbortSignal
  /** attached files or screenshots for this user prompt */
  attachments?: AttachmentInput[]
  /** client-supplied idempotency key for safe retry/reattachment on ambiguous drop */
  idempotencyKey?: string
  /** optional Last-Event-ID cursor when reattaching via idempotent POST */
  lastEventId?: string
  /** optional test/config override for subscriber pending-write cap (default: 250) */
  maxSubscriberQueueSize?: number
  /** explicit playbook ID binding for the mission turn */
  playbookId?: string
  /** pre-flight answers provided by the user or client UI */
  preflightAnswers?: Record<string, string>
  /** explicit HITL confirmation for Gate Level 2 playbooks */
  hitlConfirmed?: boolean
}

// Re-export for compatibility
export type { JsonValue, MiraDB }
