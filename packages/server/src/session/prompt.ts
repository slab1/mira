/**
 * Mira SessionPrompt — The Core Loop
 *
 * Mira-inspired but better:
 *   LLM.stream → tool-call → execute → finish-step → doom-loop detection → compaction
 *
 * Key improvements over Mira:
 *   - Doom-loop detection is stateful & tool-aware (not just text repetition)
 *   - Compaction uses hierarchical memory (episodic → semantic) not just truncation
 *   - Guardrails at tool-layer (PermissionManager) not prompt-layer
 *   - Event-driven: every step publishes BusEvent → GlobalBus → Worker → RPC → TUI
 *
 * Flow:
 *   1. Persist user message (parts)
 *   2. Loop:
 *      a. Build context (messages + todos + system prompt), check compaction threshold
 *      b. gateway.stream(model, context, tools)  — Vercel AI SDK v5
 *      c. For each tool-call: permission.check → execute → persist tool-result part → bus publish
 *      d. finish-step: aggregate results, update message, check done?
 *      e. doom-loop: detect 3x identical tool-calls / 5x same file edit without progress → break + ask user
 *      f. compaction: if context > 80% window, summarize oldest 50% via smallModel
 *   3. Return final SSE stream
 */

import type { ToolRegistry } from '../tools/registry.js'
import { SessionAutonomyStore, type SessionAutonomyMode } from './autonomy.js'
import type { GatewayContentPart } from '../gateway/index.js'
import { getSessionCost } from '../gateway/subgateway.js'
import { stripAssistantErrorNotice, stripExplicitReasoning } from '../gateway/thinking.js'
import { buildSystemPrompt, getLoopLimits, getConfig } from '../config/index.js'
import { appendActiveWork, ensureMemoryBank } from '../memory/memory_controller.js'
import { sessionScopeFromDb } from '../memory/scope.js'
import { DoomLoopDetector } from './doom-loop-detector.js'
import {
  SessionCircuitBreakerRegistry,
  type HitlReviewAlert,
} from './circuit-breaker.js'
import { needsCompaction, compactMessages } from './compaction.js'
import { sharedKnowledge } from '../learning/knowledge.js'
import { openFindingsForContext } from '../tools/findings.js'
import { sharedGoals } from '../strategic/goals.js'
import { getWorkflowTrace, upsertActiveTask, updateTaskStatus } from '../learning/ledger.js'
import {
  buildCompletionReport,
  buildVerificationPatch,
  evaluateMutatingCompletion,
} from '../verification.js'
import type { Todo, JsonValue, MiraConfig } from '../types/index.js'
import { createCheckpoint } from '../storage/checkpoints.js'
import { getUserByOwner, getUserNameForOwner, setUserNameForOwner } from '../storage/users.js'
import { maybeAutoTitle } from './title.js'
import { loadSkills, recommendSkills } from '../skills/loader.js'
import {
  loadPlaybookById,
  recommendPlaybooks,
  type LoadedPlaybookEntry,
} from '../playbooks/loader.js'
import { assessPreflight, recordAndPersistPreflight } from '../playbooks/preflight.js'
import {
  FILE_EDIT_TOOLS,
  MUTATING_TOOLS,
  deniedEditNote,
  toolResultSucceeded,
  unverifiedEditNote,
} from './completion-claim.js'
import { isProvablyReadOnlyBash } from '../playbooks/readonly-bash.js'
import {
  AGENT_SPAWNING_TOOLS,
  admitPlaybookRetry,
  admitPlaybookToolCall,
} from './playbook-admission.js'
import { evaluateAndPersistProof, type ProofToolCallRecord } from '../playbooks/proof.js'
import { replayStepState } from '../playbooks/step-state.js'
import { proofFormatNotice } from '../playbooks/evidence.js'
import type { PlaybookToolboxEnvelope } from '../playbooks/types.js'
import {
  clampMissionCaps,
  DEFAULT_MISSION_CAPS,
  MissionBudget,
  withAmbientMission,
} from '../orchestration/mission-budget.js'
import { getAgentTemplates, isKnownAgent } from '../agents/templates.js'
import { buildRegistry } from '../gateway/provider.js'
import { resolveCapability } from '../gateway/capabilities.js'
import { resolveModelContextLimit } from '../gateway/local-context.js'
import { isLocalBaseUrl, isLocalProviderId } from '../gateway/models.js'
import { ProviderError } from '../providers/types.js'
import { initLangfuse } from '../telemetry/langfuse.js'
import type { ReplayToolCallEntry } from '../telemetry/genai-tracer.js'
import { getCostTracker } from '../cost/tracker.js'
import { eq } from 'drizzle-orm'
import { trace as otelTrace } from '@opentelemetry/api'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { backoffWithJitter, parseRetryAfter } from '../gateway/retry.js'
import { generateOfflineReply, isOfflineLocalModel, OFFLINE_LOCAL_MODEL } from './offline.js'
import { relative } from 'node:path'
import {
  clampChildAutonomy,
  defaultAutonomyForPolicy,
  type AutonomyLevel,
} from '../workspace/agent-capabilities.js'
import { resolveRolePolicyForAgent, type WorkspaceContext } from '../workspace/context.js'
import { verifyL5LeaseActive } from '../workspace/credential-broker.js'
import { ExecutionBoundary } from '../workspace/execution-boundary.js'
import { resolveCanonicalPath } from '../workspace/isolation.js'
import { WorkspaceAuthorizationError, WorkspaceLifecycleError } from '../workspace/permissions.js'
import { isMiraCoreRepository } from '../workspace/project-identity.js'
import {
  buildAgentProjectContext,
  discoverProjects,
  formatAgentProjectContextPrompt,
  getEffectiveIsolatedCwd,
  normalizeSubpath,
  resolveProjectSelection,
  type AgentProjectContext,
} from '../workspace/project-context.js'
import { RunInbox, type SendRunSignalInput, type RunSignal } from './run-inbox.js'
import {
  FollowUpQueue,
  type EnqueueFollowUpInput,
  type FollowUpItem,
  type FollowUpStatus,
} from './follow-up-queue.js'

import type {
  AttachmentInput,
  LoopMessage,
  SessionPromptDeps,
  LoopOptions,
  StreamStatus,
  StreamTerminalStatus,
  StreamResyncReason,
  StreamStatusSnapshot,
  SequencedStreamEvent,
  StreamSubscriber,
  ActiveStreamRecord,
} from './types.js'
import {
  pruneReasoning,
  summarizeToolTraces,
  truncateToolOutput,
  getRouter,
  getRegistry,
  resolveLane,
  laneCostCap,
  estimateCostUSD,
  isRetired,
  resolveEffectiveModel,
  MAX_PARALLEL_TOOL_CALLS,
  isReadOnlyParallelTool,
  extractRetryAfterHeader,
  sleepWithSignal,
} from './helpers.js'

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_KEY_CONFLICT'
  readonly status = 409
  constructor(message = 'Idempotency-Key already used with different prompt payload') {
    super(message)
    this.name = 'IdempotencyConflictError'
  }
}

const INTRO_NON_NAME_WORDS = new Set([
  'a',
  'an',
  'the',
  'me',
  'you',
  'it',
  'that',
  'this',
  'here',
  'there',
  'not',
  'no',
  'user',
  'mira',
  'assistant',
  'bot',
  'ai',
  'something',
  'anything',
  'someone',
  'anyone',
  'everything',
  'nothing',
  'sir',
  'boss',
  'chief',
  'bro',
  'dude',
  'friend',
  'madam',
  'back',
  'later',
  'soon',
  'if',
  'when',
  'whenever',
  'maybe',
  'again',
  'whatever',
  'ready',
  'done',
  'finished',
  'crazy',
  'stupid',
  'wrong',
  'right',
  'busy',
  'free',
  'available',
  'sure',
  'now',
  'today',
  'tomorrow',
  'home',
  'away',
  'out',
  'in',
  'up',
  'down',
  'off',
  'on',
  'testing',
  'trying',
  'asking',
  'sorry',
  'variable',
  'function',
  'file',
  'code',
  'error',
  'null',
  'undefined',
  'true',
  'false',
  'yes',
  'okay',
  'ok',
  'thanks',
  'thank',
  'please',
  'hello',
  'hi',
  'great',
  'fine',
  'i',
  'am',
  'dont',
  "don't",
  'know',
  'prefer',
  'rather',
  'say',
  'pass',
  'skip',
  'working',
  'doing',
  'feeling',
  'looking',
  'currently',
  'glad',
  'happy',
  'excited',
])

const NAME_ANSWER_PATTERN =
  /^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'’.-]*(?:\s+[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'’.-]*){0,2}$/
const NAME_QUESTION_PATTERN =
  /\b(?:what(?:'s| is) your (?:preferred )?name|what should i call you|what can i call you|what name should i use|what would you like me to call you|what name would you like me to use|what name do you prefer|how should i address you|how would you like me to address you|what do you prefer to be called)\b/i

function normalizeNameCandidate(raw: string): string | undefined {
  const candidate = raw.replace(/^[\s"'“”]+|[\s"'“”.,!?;:]+$/g, '').trim()
  if (!candidate || candidate.length > 50 || !NAME_ANSWER_PATTERN.test(candidate)) return undefined
  const words = candidate.split(/\s+/)
  if (words.some((word) => INTRO_NON_NAME_WORDS.has(word.toLowerCase()))) return undefined
  return candidate
}

/**
 * Conservatively extract a user's self-introduced display name from chat text
 * (e.g. "My name is Ada", "Remember my name is Alex", "Please call me Sam").
 * A bare name is accepted only when the previous assistant message asked what
 * the user prefers to be called.
 */
export function extractIntroducedUserName(
  userText: string,
  previousAssistantText?: string,
): string | undefined {
  const trimmed = userText.trim()
  if (!trimmed || trimmed.length > 500 || trimmed.includes('```')) return undefined
  const clauses = trimmed
    .split(
      /(?:[.!?\n]+|,\s*(?=(?:nice|glad|pleased|what|can|could|would|will|how|who|where|when|why|and|i\b|please\b)))/i,
    )
    .map((c) => c.trim())
    .filter(Boolean)

  for (const clause of clauses) {
    const cleaned = clause
      .replace(/^(?:(?:hi|hello|hey|yo|mira)(?:\s+mira)?[,!\s]+)+/i, '')
      .replace(/\s*(?:,\s*)?(?:please|thanks|thank you|for future reference|from now on)$/i, '')
      .trim()
    const m = cleaned.match(
      /^(?:please\s+)?(?:(?:remember\s+(?:that\s+)?my\s+name\s+is)|(?:my\s+(?:preferred\s+)?name\s+is)|(?:my\s+name['’]s)|(?:i\s+am)|(?:i['’]m)|(?:i\s+go\s+by)|(?:(?:you\s+can\s+)?call\s+me))\s+([A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'’.-]*(?:\s+[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'’.-]*){0,2})$/i,
    )
    if (!m?.[1]) continue
    const candidate = normalizeNameCandidate(m[1])
    if (candidate) return candidate
  }

  const answer = normalizeNameCandidate(trimmed)
  if (answer && previousAssistantText && NAME_QUESTION_PATTERN.test(previousAssistantText)) {
    return answer
  }
  return undefined
}

function couldBeNameAnswer(text: string): boolean {
  return normalizeNameCandidate(text) !== undefined
}

// ── Types ──────────────────────────────────────────────────────────

/** One turn-context message fed back into gateway.stream (loop working set). */
/**
 * Thrown by runSubagent when the child run stops at a playbook pre-flight gate that needs
 * clarification. A subagent has no user to ask, so this is a structured failure for the parent
 * (job status "failed", with details) rather than prose masquerading as a completed result.
 * The gate itself is unchanged: the child still never runs without its required details.
 */
export class SubagentNeedsClarificationError extends Error {
  readonly code = 'SUBAGENT_NEEDS_CLARIFICATION'
  constructor(
    readonly playbookId: string,
    readonly missingFields: string[],
    readonly childSessionID: string,
  ) {
    super(
      `Subagent paused: playbook "${playbookId}" needs clarification before it can run` +
        (missingFields.length ? ` (${missingFields.join('; ')})` : '') +
        '. Subagents cannot ask the user; include the required details in the task prompt and retry.',
    )
    this.name = 'SubagentNeedsClarificationError'
  }
}

export class SessionPrompt {
  private doomDetectors = new Map<string, DoomLoopDetector>()
  private getDoomDetector(sessionID: string): DoomLoopDetector {
    let d = this.doomDetectors.get(sessionID)
    if (!d) {
      d = new DoomLoopDetector()
      this.doomDetectors.set(sessionID, d)
    }
    return d
  }
  public readonly circuitBreakers = new SessionCircuitBreakerRegistry()
  public getPendingCircuitAlert(sessionID: string): HitlReviewAlert | null {
    return this.circuitBreakers.get(sessionID).getPendingAlert()
  }
  public approveCircuitBreakerResume(
    sessionID: string,
    opts?: {
      grantTokens?: number
      grantCostUSD?: number
      grantIterations?: number
      resetLoopHistory?: boolean
    },
  ) {
    return this.circuitBreakers.get(sessionID).approveResume(opts)
  }
  /** Knowledge entries currently resident in this session's prompt (for utility feedback). */
  private injectedMemories = new Map<string, Array<{ id: string; title: string }>>()

  /** Log-utility hooks — Phase 4 of ONLINE_LEARNING_ROADMAP. */
  private trackInjectedMemory(sessionID: string, doc: { id: string; title: string }): void {
    if (!this.injectedMemories.has(sessionID)) this.injectedMemories.set(sessionID, [])
    this.injectedMemories.get(sessionID)!.push(doc)
  }
  /** After a turn finishes, bump/decrement the utility of injected memory rows. */
  private settleInjectedMemories(
    sessionID: string,
    success: boolean,
    proofRef?: { verdict: string; proofId: string; risks?: string[] },
  ): void {
    const docs = this.injectedMemories.get(sessionID)
    if (!docs?.length) return
    const delta = success ? 1 : -1
    for (const d of docs) {
      this.deps.knowledge?.bumpUtility?.(d.id, delta)
      if (proofRef?.verdict === 'VERIFIED') {
        this.deps.knowledge?.corroborateEntry?.(d.id, {
          kind: 'session',
          ref: `session:${sessionID}#proof:${proofRef.proofId}`,
          at: Date.now(),
        })
      } else if (proofRef?.verdict === 'FAILED_VERIFICATION') {
        this.deps.knowledge?.deprecateEntry?.(
          d.id,
          proofRef.risks?.[0] ?? `Failed proof ${proofRef.proofId}`,
        )
      }
    }
    this.injectedMemories.delete(sessionID)
  }

  private persistDoomPattern(input: {
    sessionID: string
    tool: string
    reason: string
    pattern?: string[]
    args?: Record<string, JsonValue>
    step?: number
    stepText?: string
    stepReasoning?: string
  }): void {
    const title = `Doom loop: ${input.tool} — ${input.reason.slice(0, 80)}`
    const body = [
      `Pattern: ${input.reason}`,
      `Tool: ${input.tool}`,
      input.args ? `Args: ${JSON.stringify(input.args).slice(0, 800)}` : null,
      input.pattern?.length ? `Sequence: ${input.pattern.join(' → ')}` : null,
      input.step !== undefined ? `Step: ${input.step}` : null,
      input.stepText ? `LLM output: ${input.stepText.slice(0, 500)}` : null,
      input.stepReasoning ? `Reasoning: ${input.stepReasoning.slice(0, 500)}` : null,
      `Session: ${input.sessionID}`,
      `At: ${new Date().toISOString()}`,
    ]
      .filter(Boolean)
      .join('\n')
    const storeInput = {
      tier: 'semantic' as const,
      source: 'system' as const,
      title,
      content: body,
      tags: ['doom-loop', 'anti-pattern', input.tool].filter(Boolean),
      metadata: {
        sessionID: input.sessionID,
        tool: input.tool,
        reason: input.reason,
        pattern: input.pattern ?? [],
        step: input.step ?? null,
        kind: 'doom_loop',
      },
    }
    const doomScope = sessionScopeFromDb(this.deps.db, input.sessionID)
    const p = (
      this.deps.knowledge as unknown as {
        store?: (input: unknown, scope?: unknown) => Promise<unknown>
      }
    )?.store
      ? (
          this.deps.knowledge as unknown as {
            store: (input: unknown, scope?: unknown) => Promise<unknown>
          }
        )
          .store(storeInput as never, doomScope)
          .catch(() => {})
      : sharedKnowledge()
          .store(storeInput as never, doomScope)
          .catch(() => {})
    // also publish learning signal for scheduler visibility, ignore errors
    void p
      .then(() => {
        try {
          this.deps.bus.publish({
            type: 'learning.updated',
            sessionID: input.sessionID,
            payload: { kind: 'doom_loop', tool: input.tool },
            timestamp: Date.now(),
          } as never)
        } catch (e) {
          console.warn('[session] persistDoomPattern failed:', String(e))
        }
      })
      .catch((e) => {
        console.warn('[session] persistDoomPattern promise chain failed:', String(e))
      })
  }

  private static readonly DURABLE_MILESTONE_EVENTS = new Set([
    'stream_status',
    'stream_resync_required',
    'step_start',
    'step_finish',
    'tool_call',
    'tool_execute',
    'tool_result',
    'permission_ask',
    'permission_timeout',
    'workspace_escalated',
    'compaction',
    'doom_loop',
    'doom_loop_adjusted',
    'circuit_breaker',
    'circuit_breaker_warning',
    'hitl_review_required',
    'verification_state',
    'completion_report',
    'aborted',
    'error',
    'finish',
  ])

  private static readonly TERMINAL_STATUS_SET = new Set<string>([
    'completed',
    'failed',
    'cancelled',
    'interrupted',
  ])

  /** Active runLoop AbortControllers keyed by sessionID (for POST /session/:id/abort & deleteSession). */
  private activeLoops = new Map<string, Set<AbortController>>()
  /** Durable stream registry (CHT-02: active and recent streams for event sequencing and replay). */
  private activeStreams = new Map<string, ActiveStreamRecord>()
  private sessionToActiveStream = new Map<string, string>()
  private inFlightIdempotentStarts = new Map<string, Promise<void>>()
  /** Mika-inspired live run inbox (interruption, redirection, cancellation). */
  readonly runInbox: RunInbox
  /** Mika-inspired durable follow-up work queue persisted in SQLite. */
  readonly followUpQueue: FollowUpQueue
  private followUpWorkerTimer: ReturnType<typeof setInterval> | null = null
  private followUpWorkerRunning = false
  private followUpWorkerStopping = false
  private followUpWorkerInFlight = new Set<Promise<void>>()
  private followUpWorkerActiveSessions = new Set<string>()
  private followUpWorkerRenewTimers = new Set<ReturnType<typeof setInterval>>()
  private followUpWorkerOwnerPrefix = 'worker'
  private followUpWorkerMaxConcurrency = 2
  private followUpWorkerLeaseTtlMs = 5 * 60_000
  private followUpWorkerRenewIntervalMs = 60_000

  /** Queues persist in SQLite (message_queue) — survive restarts */

  constructor(private deps: SessionPromptDeps) {
    this.runInbox = new RunInbox({ db: deps.db, bus: deps.bus })
    this.followUpQueue = new FollowUpQueue({ db: deps.db, bus: deps.bus })
    if (typeof this.deps.bus?.subscribe === 'function') {
      this.deps.bus.subscribe('session.abort', (ev) => {
        if (ev.sessionID) this.abortSession(ev.sessionID)
      })
    }
    void this.recoverInterruptedStreams()
  }

  private persistStreamMilestone(
    streamId: string,
    sequence: number,
    event: string,
    payload: JsonValue,
    timestamp: number,
  ): void {
    if (!SessionPrompt.DURABLE_MILESTONE_EVENTS.has(event)) return
    try {
      this.deps.db.sqlite
        .prepare(
          'INSERT INTO chat_stream_events (stream_id, sequence, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(stream_id, sequence) DO NOTHING',
        )
        .run(streamId, sequence, event, JSON.stringify(payload), timestamp)
      this.deps.db.sqlite
        .prepare(
          'UPDATE chat_streams SET last_sequence = MAX(last_sequence, ?), updated_at = ? WHERE id = ?',
        )
        .run(sequence, timestamp, streamId)
    } catch (e) {
      console.warn(`[session] persistStreamMilestone failed to update last_sequence:`, String(e))
    }
  }

  private parseReplayCursor(raw?: string | number | null): {
    valid: boolean
    streamId?: string
    fromSeq: number
  } {
    if (raw === undefined || raw === null || raw === '') {
      return { valid: true, fromSeq: 0 }
    }
    const str = String(raw).trim()
    if (!str) return { valid: true, fromSeq: 0 }
    if (/^\d+$/.test(str)) {
      const seq = Number(str)
      if (!Number.isSafeInteger(seq) || seq < 0) return { valid: false, fromSeq: 0 }
      return { valid: true, fromSeq: seq }
    }
    const parts = str.split(':')
    if (parts.length !== 2 || !parts[0] || !/^\d+$/.test(parts[1])) {
      return { valid: false, fromSeq: 0 }
    }
    const seq = Number(parts[1])
    if (!Number.isSafeInteger(seq) || seq < 0) return { valid: false, fromSeq: 0 }
    return { valid: true, streamId: parts[0], fromSeq: seq }
  }

  private createSubscriber(
    writer: WritableStreamDefaultWriter<Uint8Array>,
    opts?: {
      streamId?: string
      sessionID?: string
      getLastSafeSequence?: () => number
      maxQueueSize?: number
      onBroken?: (sub: StreamSubscriber, reason: 'overflow' | 'write_error') => void
    },
  ): StreamSubscriber {
    const encoder = new TextEncoder()
    let closed = false
    let overflowed = false
    let writeQueue = Promise.resolve()
    const envCap = Number(process.env.MIRA_SSE_MAX_QUEUE_SIZE)
    const MAX_QUEUE_SIZE =
      opts?.maxQueueSize && opts.maxQueueSize > 0
        ? opts.maxQueueSize
        : Number.isFinite(envCap) && envCap > 0
          ? envCap
          : 250
    let pendingWrites = 0
    const subId = crypto.randomUUID()

    const detachAndAbort = (reason: 'overflow' | 'write_error') => {
      if (closed) return
      closed = true
      if (reason === 'overflow') overflowed = true
      try {
        opts?.onBroken?.(sub, reason)
      } catch (e) {
        console.warn(`[session] onBroken callback failed:`, String(e))
      }
      if (reason === 'overflow') {
        const overflowPayload = {
          code: 'SUBSCRIBER_QUEUE_OVERFLOW',
          reason: 'subscriber_backpressure_overflow',
          ...(opts?.streamId ? { stream_id: opts.streamId } : {}),
          ...(opts?.sessionID ? { conversation_id: opts.sessionID } : {}),
          ...(opts?.getLastSafeSequence ? { last_safe_sequence: opts.getLastSafeSequence() } : {}),
        }
        const overflowFrame = encoder.encode(
          `event: stream_overflow\ndata: ${JSON.stringify(overflowPayload)}\n\n`,
        )
        writeQueue = writeQueue
          .catch((e) => {
            console.warn(`[session] overflow frame write failed:`, String(e))
          })
          .then(async () => {
            try {
              await writer.write(overflowFrame)
            } catch (e) {
              console.warn(`[session] overflow frame write failed:`, String(e))
            }
            try {
              await writer.close()
            } catch (e) {
              console.warn(`[session] overflow frame writer close failed:`, String(e))
            }
          })
          .catch((e) => {
            console.warn(`[session] overflow frame promise chain failed:`, String(e))
          })
      } else {
        try {
          void writer.close().catch((e) => {
            console.warn(`[session] writer.close failed:`, String(e))
          })
        } catch (e) {
          console.warn(`[session] writer.close catch failed:`, String(e))
        }
      }
    }

    const send = (line: string, sendOpts?: { isHeartbeat?: boolean }): Promise<void> => {
      if (closed) return Promise.resolve()
      if (sendOpts?.isHeartbeat && pendingWrites > 0) {
        return Promise.resolve()
      }
      if (pendingWrites >= MAX_QUEUE_SIZE) {
        detachAndAbort('overflow')
        return Promise.resolve()
      }
      pendingWrites++
      const chunk = encoder.encode(line)
      writeQueue = writeQueue
        .then(async () => {
          if (closed) return
          await writer.write(chunk)
        })
        .catch(() => {
          detachAndAbort('write_error')
        })
        .finally(() => {
          pendingWrites = Math.max(0, pendingWrites - 1)
        })
      return writeQueue
    }

    const close = () => {
      if (closed) return
      closed = true
      try {
        writer.close().catch((e) => {
          console.warn(`[session] subscriber writer.close failed:`, String(e))
        })
      } catch (e) {
        console.warn(`[session] subscriber writer.close catch failed:`, String(e))
      }
    }

    const sub: StreamSubscriber = {
      id: subId,
      writer,
      encoder,
      send,
      close,
      isClosed: () => closed,
      isOverflowed: () => overflowed,
      pendingWrites: () => pendingWrites,
    }
    return sub
  }

  private handleSubscriberDisconnect(activeStream: ActiveStreamRecord) {
    if (activeStream.subscribers.size === 0 && activeStream.status === 'running') {
      if (!activeStream.disconnectTimer) {
        activeStream.disconnectTimer = setTimeout(() => {
          if (activeStream.subscribers.size === 0 && activeStream.status === 'running') {
            activeStream.status = 'interrupted'
            activeStream.closedAt = Date.now()
            activeStream.loopAC.abort()
            try {
              const now = Date.now()
              this.deps.db.sqlite
                .prepare(
                  "UPDATE chat_streams SET status = 'interrupted', closed_at = ?, updated_at = ? WHERE id = ?",
                )
                .run(now, now, activeStream.streamId)
              const seq = ++activeStream.currentSequence
              const termId = `${activeStream.streamId}:${seq}`
              this.persistStreamMilestone(
                activeStream.streamId,
                seq,
                'stream_status',
                {
                  conversation_id: activeStream.sessionID,
                  message_id: activeStream.assistantMessageID,
                  stream_id: activeStream.streamId,
                  event_id: termId,
                  event_sequence: seq,
                  status: 'interrupted',
                  created_at: now,
                },
                now,
              )
            } catch (e) {
              console.warn(`[session] persistStreamMilestone (interrupted) failed:`, String(e))
            }
          }
        }, 60_000)
      }
    }
  }

  /**
   * Returns current or most recent stream status metadata for active-stream discovery (CHAT-02).
   */
  getStreamStatus(
    sessionID: string,
    opts?: { streamId?: string; idempotencyKey?: string },
  ): StreamStatusSnapshot | null {
    let active: ActiveStreamRecord | undefined
    if (opts?.streamId) {
      const candidate = this.activeStreams.get(opts.streamId)
      if (candidate && candidate.sessionID === sessionID) active = candidate
    }
    if (!active && opts?.idempotencyKey) {
      for (const s of this.activeStreams.values()) {
        if (s.sessionID === sessionID && s.idempotencyKey === opts.idempotencyKey) {
          active = s
          break
        }
      }
    }
    if (!active && !opts?.streamId && !opts?.idempotencyKey) {
      const activeId = this.sessionToActiveStream.get(sessionID)
      if (activeId) active = this.activeStreams.get(activeId)
      if (!active) {
        for (const s of this.activeStreams.values()) {
          if (s.sessionID === sessionID) {
            if (!active || s.createdAt > active.createdAt) active = s
          }
        }
      }
    }
    if (active) {
      return {
        streamId: active.streamId,
        sessionID: active.sessionID,
        messageId: active.assistantMessageID,
        status: active.status,
        currentSequence: active.currentSequence,
        earliestRetainedSequence: active.earliestRetainedSeq || (active.events[0]?.sequence ?? 1),
        inMemoryReplayAvailable: true,
        updatedAt: active.updatedAt,
        closedAt: active.closedAt,
        idempotencyKey: active.idempotencyKey,
      }
    }

    try {
      let row:
        | {
            id: string
            session_id: string
            message_id: string
            status: StreamStatus
            last_sequence: number
            updated_at: number
            closed_at?: number | null
            idempotency_key?: string | null
          }
        | undefined
      if (opts?.streamId) {
        row = this.deps.db.sqlite
          .prepare(
            'SELECT id, session_id, message_id, status, last_sequence, updated_at, closed_at, idempotency_key FROM chat_streams WHERE id = ? AND session_id = ? LIMIT 1',
          )
          .get(opts.streamId, sessionID) as typeof row
      } else if (opts?.idempotencyKey) {
        row = this.deps.db.sqlite
          .prepare(
            'SELECT id, session_id, message_id, status, last_sequence, updated_at, closed_at, idempotency_key FROM chat_streams WHERE session_id = ? AND idempotency_key = ? LIMIT 1',
          )
          .get(sessionID, opts.idempotencyKey) as typeof row
      } else {
        row = this.deps.db.sqlite
          .prepare(
            'SELECT id, session_id, message_id, status, last_sequence, updated_at, closed_at, idempotency_key FROM chat_streams WHERE session_id = ? ORDER BY created_at DESC LIMIT 1',
          )
          .get(sessionID) as typeof row
      }
      if (!row) return null
      return {
        streamId: row.id,
        sessionID: row.session_id,
        messageId: row.message_id,
        status: row.status,
        currentSequence: row.last_sequence,
        earliestRetainedSequence: row.last_sequence + 1,
        inMemoryReplayAvailable: false,
        updatedAt: row.updated_at,
        closedAt: row.closed_at ?? undefined,
        idempotencyKey: row.idempotency_key ?? undefined,
      }
    } catch {
      return null
    }
  }

  /**
   * Recovers generations left in 'running' state from prior server runs.
   * Marks them 'interrupted' in DB, records a durable terminal milestone,
   * and appends an interruption notice to the assistant message.
   */
  async recoverInterruptedStreams(): Promise<void> {
    try {
      const running = this.deps.db.sqlite
        .prepare(
          "SELECT id, session_id, message_id, last_sequence FROM chat_streams WHERE status = 'running'",
        )
        .all() as Array<{
        id: string
        session_id: string
        message_id: string
        last_sequence: number
      }>

      if (running && running.length > 0) {
        const now = Date.now()
        this.deps.db.sqlite
          .prepare(
            "UPDATE chat_streams SET status = 'interrupted', closed_at = ?, updated_at = ? WHERE status = 'running'",
          )
          .run(now, now)

        for (const row of running) {
          const termSeq = (row.last_sequence ?? 0) + 1
          const termId = `${row.id}:${termSeq}`
          this.persistStreamMilestone(
            row.id,
            termSeq,
            'stream_status',
            {
              conversation_id: row.session_id,
              message_id: row.message_id,
              stream_id: row.id,
              event_id: termId,
              event_sequence: termSeq,
              status: 'interrupted',
              reason: 'server_restarted',
              created_at: now,
            },
            now,
          )
          try {
            const existing = await this.deps.db.query.parts.findFirst({
              where: (p, { and, eq }) => and(eq(p.messageID, row.message_id), eq(p.type, 'text')),
            })
            const notice =
              '\n\n[System: Generation interrupted due to server restart. Send "continue" or prompt to proceed.]'
            if (existing) {
              if (!existing.text?.includes('[System: Generation interrupted')) {
                await this.deps.db
                  .update(this.deps.db.schema.parts)
                  .set({ text: (existing.text ?? '') + notice })
                  .where(eq(this.deps.db.schema.parts.id, existing.id))
              }
            } else {
              await this.deps.db.insert(this.deps.db.schema.parts).values({
                id: crypto.randomUUID(),
                messageID: row.message_id,
                sessionID: row.session_id,
                type: 'text',
                text: '[System: Generation interrupted due to server restart. Send "continue" or prompt to proceed.]',
                createdAt: now,
              })
            }
          } catch (e) {
            console.warn(
              `[session] recoverInterruptedStreams insert message part failed:`,
              String(e),
            )
          }
        }
      }
    } catch (e) {
      console.warn(`[session] recoverInterruptedStreams outer catch:`, String(e))
    }
  }

  /** Deliver a live interruption, redirect, steer, or cancel signal to an active run. */
  sendRunSignal(input: SendRunSignalInput): RunSignal {
    return this.runInbox.send(input)
  }

  /** Convenience helper to redirect an active run mid-flight without killing its context. */
  redirectRun(
    sessionID: string,
    text: string,
    opts: { runID?: string; sender?: string; reason?: string; priority?: number } = {},
  ): RunSignal {
    return this.runInbox.send({
      sessionID,
      runID: opts.runID,
      kind: 'redirect',
      text,
      reason: opts.reason,
      sender: opts.sender,
      priority: opts.priority,
    })
  }

  /** Cancel a specific run (or all active runs in a session) via RunInbox + AbortController. */
  cancelRun(
    sessionID: string,
    opts: { runID?: string; reason?: string; sender?: string } = {},
  ): RunSignal {
    return this.runInbox.send({
      sessionID,
      runID: opts.runID,
      kind: 'cancel',
      reason: opts.reason,
      sender: opts.sender,
    })
  }

  /** Enqueue a durable follow-up task in SQLite (`follow_up_queue`). */
  enqueueFollowUp(input: EnqueueFollowUpInput): FollowUpItem {
    return this.followUpQueue.enqueue(input)
  }

  /** List durable follow-up items. */
  listFollowUps(filter?: {
    sessionID?: string
    status?: FollowUpStatus
    limit?: number
  }): FollowUpItem[] {
    return this.followUpQueue.list(filter)
  }

  /**
   * Explicitly recover stale/claimed follow-up items after server startup/restart.
   * Items under `maxAttempts` return to `'pending'`; exhausted items transition to `'failed'`.
   */
  recoverFollowUpsOnStartup(now = Date.now()): { requeued: number; deadLettered: number } {
    try {
      return this.followUpQueue.requeueStale(now, { includeAllClaimedOnRestart: true })
    } catch (e) {
      console.warn(`[session] recoverFollowUpsOnStartup failed:`, String(e))
      return { requeued: 0, deadLettered: 0 }
    }
  }

  /**
   * Start the durable background FollowUpQueue worker.
   * Performs startup stale-lease recovery, polls periodically, renews leases while
   * turns run, enforces bounded concurrency, and skips sessions with live loops.
   */
  startFollowUpWorker(opts: {
    pollIntervalMs?: number
    maxConcurrency?: number
    leaseTtlMs?: number
    renewIntervalMs?: number
    ownerPrefix?: string
    recoverOnStart?: boolean
  } = {}): { requeued: number; deadLettered: number } {
    if (this.followUpWorkerRunning) {
      return { requeued: 0, deadLettered: 0 }
    }
    this.followUpWorkerRunning = true
    this.followUpWorkerStopping = false
    this.followUpWorkerMaxConcurrency = Math.max(1, Math.floor(opts.maxConcurrency ?? 2))
    this.followUpWorkerLeaseTtlMs = Math.max(1_000, Math.floor(opts.leaseTtlMs ?? 5 * 60_000))
    const defaultRenew = Math.max(500, Math.floor(this.followUpWorkerLeaseTtlMs / 3))
    this.followUpWorkerRenewIntervalMs = Math.max(
      250,
      Math.floor(opts.renewIntervalMs ?? defaultRenew),
    )
    this.followUpWorkerOwnerPrefix = opts.ownerPrefix ?? `worker:${process.pid}`
    const pollMs = Math.max(500, Math.floor(opts.pollIntervalMs ?? 5_000))

    const recovered =
      opts.recoverOnStart === false
        ? { requeued: 0, deadLettered: 0 }
        : this.recoverFollowUpsOnStartup()

    void this.drainFollowUpsOnce()

    this.followUpWorkerTimer = setInterval(() => {
      void this.drainFollowUpsOnce()
    }, pollMs)
    this.followUpWorkerTimer.unref?.()

    return recovered
  }

  /**
   * Claim and dispatch due `autoDispatch: true` follow-ups up to `maxConcurrency`,
   * renewing leases while each turn executes.
   */
  async drainFollowUpsOnce(): Promise<number> {
    if (this.followUpWorkerStopping) return 0
    let dispatched = 0
    while (
      !this.followUpWorkerStopping &&
      this.followUpWorkerInFlight.size < this.followUpWorkerMaxConcurrency
    ) {
      const busySessions = new Set<string>(this.followUpWorkerActiveSessions)
      for (const [sid, set] of this.activeLoops) {
        if (set.size > 0) busySessions.add(sid)
      }
      const owner = `${this.followUpWorkerOwnerPrefix}:${crypto.randomUUID().slice(0, 8)}`
      let claimed: FollowUpItem | null = null
      try {
        claimed = this.followUpQueue.claimNext({
          owner,
          leaseTtlMs: this.followUpWorkerLeaseTtlMs,
          autoDispatchOnly: true,
          excludeSessionIDs: [...busySessions],
        })
      } catch (e) {
        console.warn(`[session] follow-up worker claimNext failed:`, String(e))
        break
      }
      if (!claimed) break

      dispatched += 1
      const item = claimed
      this.followUpWorkerActiveSessions.add(item.sessionID)
      const task = this.executeClaimedFollowUp(item, owner)
      this.followUpWorkerInFlight.add(task)
      void task.finally(() => {
        this.followUpWorkerInFlight.delete(task)
        this.followUpWorkerActiveSessions.delete(item.sessionID)
      })
    }
    return dispatched
  }

  private async executeClaimedFollowUp(item: FollowUpItem, owner: string): Promise<void> {
    const renewTimer = setInterval(() => {
      if (this.followUpWorkerStopping) return
      try {
        this.followUpQueue.renewLease(item.id, owner, this.followUpWorkerLeaseTtlMs)
      } catch {}
    }, this.followUpWorkerRenewIntervalMs)
    renewTimer.unref?.()
    this.followUpWorkerRenewTimers.add(renewTimer)
    try {
      const resp = await this.streamResponse(item.sessionID, item.prompt)
      const bodyText = await resp.text()
      if (bodyText.includes('event: error\n') || bodyText.includes('event: aborted\n')) {
        this.followUpQueue.fail(item.id, 'follow-up turn did not finish cleanly', { owner })
      } else {
        this.followUpQueue.complete(item.id, 'completed', owner)
      }
    } catch (err) {
      try {
        this.followUpQueue.fail(item.id, String(err), { owner })
      } catch {}
      console.error(`[mira] follow-up worker dispatch failed (session ${item.sessionID}):`, err)
    } finally {
      clearInterval(renewTimer)
      this.followUpWorkerRenewTimers.delete(renewTimer)
    }
  }

  /** Gracefully stop the FollowUpQueue worker and wait briefly for in-flight items. */
  async stopFollowUpWorker(timeoutMs = 3_000): Promise<void> {
    this.followUpWorkerStopping = true
    this.followUpWorkerRunning = false
    if (this.followUpWorkerTimer) {
      clearInterval(this.followUpWorkerTimer)
      this.followUpWorkerTimer = null
    }
    for (const t of this.followUpWorkerRenewTimers) {
      clearInterval(t)
    }
    this.followUpWorkerRenewTimers.clear()
    if (this.followUpWorkerInFlight.size === 0) return
    const pending = Promise.allSettled([...this.followUpWorkerInFlight])
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs))
      timer.unref?.()
    })
    await Promise.race([pending, timeout])
    if (timer) clearTimeout(timer)
  }

  /** Abort all active prompt loops running in a session. Returns count aborted. */
  abortSession(sessionID: string): number {
    let count = 0
    const activeStreamId = this.sessionToActiveStream.get(sessionID)
    if (activeStreamId) {
      const stream = this.activeStreams.get(activeStreamId)
      if (stream && stream.status === 'running') {
        stream.status = 'cancelled'
        stream.closedAt = Date.now()
        if (stream.disconnectTimer) {
          clearTimeout(stream.disconnectTimer)
          stream.disconnectTimer = undefined
        }
        try {
          this.deps.db.sqlite
            .prepare(
              "UPDATE chat_streams SET status = 'cancelled', closed_at = ?, updated_at = ? WHERE id = ?",
            )
            .run(Date.now(), Date.now(), stream.streamId)
        } catch (e) {
          console.warn(`[session] abortSession update chat_streams failed:`, String(e))
        }
        const termSeq = ++stream.currentSequence
        const termId = `${stream.streamId}:${termSeq}`
        const termPayload = {
          conversation_id: sessionID,
          message_id: stream.assistantMessageID,
          stream_id: stream.streamId,
          event_id: termId,
          event_sequence: termSeq,
          status: 'cancelled',
          created_at: Date.now(),
        }
        const termFrame = `id: ${termId}\nevent: aborted\ndata: ${JSON.stringify(termPayload)}\n\n`
        for (const sub of stream.subscribers) {
          void sub.send(termFrame).finally(() => sub.close())
        }
        stream.subscribers.clear()
        if (!stream.loopAC.signal.aborted) {
          stream.loopAC.abort()
          count++
        }
      }
      this.sessionToActiveStream.delete(sessionID)
    }

    const controllers = this.activeLoops.get(sessionID)
    if (controllers && controllers.size > 0) {
      for (const ac of [...controllers]) {
        if (!ac.signal.aborted) {
          ac.abort()
          count++
        }
      }
    }
    return count
  }

  // ── Message queueing (Mira-parity UX) ─────────────────────────

  /** Queue a message while a turn is streaming; it runs right after. Persisted to SQLite. */
  private sanitizeAttachments(raw?: AttachmentInput[]): AttachmentInput[] {
    if (!Array.isArray(raw) || raw.length === 0) return []
    const IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i
    const MAX_ATTACHMENTS = 10
    const MAX_TEXT_CHARS = 250_000
    const MAX_DATA_URL_CHARS = 4_000_000
    const out: AttachmentInput[] = []
    for (const item of raw.slice(0, MAX_ATTACHMENTS)) {
      if (!item || typeof item !== 'object') continue
      const rawName = typeof item.name === 'string' ? item.name : 'attachment'
      const baseName = rawName.split(/[/\\]/).pop() ?? 'attachment'
      const name =
        baseName
          .replace(/[\x00-\x1f\x7f]+/g, '')
          .trim()
          .slice(0, 200) || 'attachment'
      const mimeType =
        typeof item.mimeType === 'string' && item.mimeType.trim()
          ? item.mimeType.trim().slice(0, 120)
          : 'application/octet-stream'
      const size =
        typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
          ? Math.floor(item.size)
          : 0
      const dataUrl =
        typeof item.dataUrl === 'string' &&
        item.dataUrl.length <= MAX_DATA_URL_CHARS &&
        IMAGE_DATA_URL_RE.test(item.dataUrl)
          ? item.dataUrl
          : undefined
      const textContent =
        typeof item.textContent === 'string' ? item.textContent.slice(0, MAX_TEXT_CHARS) : undefined
      const kind: 'image' | 'text' | 'file' =
        item.kind === 'image' && dataUrl
          ? 'image'
          : item.kind === 'text' && textContent !== undefined
            ? 'text'
            : dataUrl
              ? 'image'
              : textContent !== undefined
                ? 'text'
                : 'file'
      out.push({
        ...(typeof item.id === 'string' && item.id ? { id: item.id.slice(0, 80) } : {}),
        name,
        mimeType,
        size,
        kind,
        ...(textContent !== undefined ? { textContent } : {}),
        ...(dataUrl ? { dataUrl } : {}),
      })
    }
    return out
  }

  private encodeQueuedEntry(text: string, attachments?: AttachmentInput[]): string {
    const clean = this.sanitizeAttachments(attachments)
    if (clean.length === 0) return text
    return `__MIRA_QUEUED_V1__:${JSON.stringify({ text, attachments: clean })}`
  }

  private decodeQueuedEntry(raw: string): {
    text: string
    attachments?: AttachmentInput[]
    displayText: string
  } {
    const prefix = '__MIRA_QUEUED_V1__:'
    if (raw.startsWith(prefix)) {
      try {
        const parsed = JSON.parse(raw.slice(prefix.length)) as {
          text?: string
          attachments?: AttachmentInput[]
        }
        const text = typeof parsed.text === 'string' ? parsed.text : ''
        const attachments = this.sanitizeAttachments(parsed.attachments)
        const displayText =
          text.trim() ||
          (attachments.length ? `[Attachment: ${attachments.map((a) => a.name).join(', ')}]` : '')
        return { text, attachments, displayText }
      } catch (e) {
        console.warn(`[session] decodeQueuedEntry JSON.parse failed:`, String(e))
      }
    }
    return { text: raw, displayText: raw }
  }

  queueMessage(
    sessionID: string,
    text: string,
    attachments?: AttachmentInput[],
  ): { position: number } {
    const encoded = this.encodeQueuedEntry(text, attachments)
    this.deps.db.sqlite
      .prepare(`INSERT INTO message_queue (id, session_id, text, created_at) VALUES (?, ?, ?, ?)`)
      .run(crypto.randomUUID(), sessionID, encoded, Date.now())
    const q = this.getQueue(sessionID)
    this.deps.bus.publish({
      type: 'session.updated',
      sessionID,
      payload: { queued: q.length },
      timestamp: Date.now(),
    })
    return { position: q.length }
  }

  getQueue(sessionID: string): string[] {
    try {
      return (
        this.deps.db.sqlite
          .prepare(`SELECT text FROM message_queue WHERE session_id = ? ORDER BY created_at, rowid`)
          .all(sessionID) as Array<{ text: string }>
      ).map((r) => this.decodeQueuedEntry(r.text).displayText)
    } catch {
      return []
    }
  }

  clearQueue(sessionID: string): number {
    const n = this.getQueue(sessionID).length
    try {
      this.deps.db.sqlite.prepare(`DELETE FROM message_queue WHERE session_id = ?`).run(sessionID)
    } catch (e) {
      console.warn(`[session] clearQueue delete failed:`, String(e))
    }
    return n
  }

  /** Atomically pop the oldest queued entry with optional attachments */
  private dequeueFirstEntry(
    sessionID: string,
  ): { text: string; attachments?: AttachmentInput[]; displayText: string } | null {
    try {
      const row = this.deps.db.sqlite
        .prepare(
          `SELECT id, text FROM message_queue WHERE session_id = ? ORDER BY created_at, rowid LIMIT 1`,
        )
        .get(sessionID) as { id: string; text: string } | undefined
      if (!row) return null
      this.deps.db.sqlite.prepare(`DELETE FROM message_queue WHERE id = ?`).run(row.id)
      return this.decodeQueuedEntry(row.text)
    } catch (e) {
      console.warn(`[session] dequeueFirstEntry delete failed:`, String(e))
      return null
    }
  }

  /** Atomically pop the oldest queued message (drain head) */
  dequeueFirst(sessionID: string): string | null {
    return this.dequeueFirstEntry(sessionID)?.displayText ?? null
  }

  // ── Session CRUD (delegated to storage) ──────────────────────────

  async createSession(input: {
    title?: string
    model?: string
    parentID?: string
    agent?: string
    ownerID?: string | null
    orgID?: string | null
    cwd?: string
    projectId?: string
    projectName?: string
    targetFolder?: string
    workspaceId?: string | null
    allocateWorkspace?: boolean
    rolePolicy?: WorkspaceContext['rolePolicy']
    autonomyLevel?: AutonomyLevel
    isMiraCoreDev?: boolean
    l5LeaseId?: string | null
    /** Publish session.created on the Bus (default true; routes/forkSession set false when they enrich the payload). */
    emitEvent?: boolean
  }) {
    const id = crypto.randomUUID()
    const now = Date.now()
    // Subagent/fork children inherit owner, org, cwd, projectId, and default model from parent
    let parent: Awaited<ReturnType<SessionPrompt['getSession']>> | undefined
    if (input.parentID) {
      try {
        parent = await this.getSession(input.parentID)
      } catch (e) {
        console.warn(`[session] createSession getSession(parentID) failed:`, String(e))
      }
    }
    const ownerID = input.ownerID ?? parent?.ownerID ?? null
    const orgID = input.orgID ?? (parent as { orgID?: string | null } | undefined)?.orgID ?? null
    const actor = ownerID ? { ownerId: ownerID, orgId: orgID, ownershipEnabled: true } : undefined

    let cwd = input.cwd ?? parent?.cwd ?? null
    let projectId = input.projectId ?? parent?.projectId ?? null
    let workspaceId = input.workspaceId ?? null
    let selectedWorkingDirectory: string | null = null
    let agentProjectContext: AgentProjectContext | undefined

    if (input.allocateWorkspace === false && this.deps.workspaceManager) {
      throw new WorkspaceAuthorizationError(
        'allocateWorkspace=false bypass is forbidden; every project session requires an isolated workspace',
      )
    }

    let boundWorkspace: WorkspaceContext | undefined
    const parentWorkspaceId =
      (parent as { workspaceId?: string | null } | undefined)?.workspaceId ?? null

    if (workspaceId && this.deps.workspaceManager) {
      const resolved = resolveProjectSelection(this.deps.workspaceManager, {
        workspaceId,
        projectId: input.projectId ?? undefined,
        cwd: input.cwd ?? undefined,
        targetFolder: input.targetFolder,
        allowMiraCore: input.isMiraCoreDev,
        actor,
      })
      boundWorkspace = resolved.workspace!
      if (boundWorkspace.isMiraCoreDev || boundWorkspace.autonomyLevel === 'L5') {
        verifyL5LeaseActive(boundWorkspace.l5LeaseId, {
          branch: boundWorkspace.branch,
          sessionId: boundWorkspace.sessionId,
        })
      }
      projectId = resolved.project.id
      workspaceId = boundWorkspace.workspaceId
      selectedWorkingDirectory = resolved.selectedWorkingDirectory
      agentProjectContext = buildAgentProjectContext(boundWorkspace, {
        project: resolved.project,
        selectedWorkingDirectory: resolved.selectedWorkingDirectory,
        selectedSubpath: resolved.selectedSubpath,
      })
      cwd = getEffectiveIsolatedCwd(agentProjectContext)
    } else if (this.deps.workspaceManager) {
      const hasExplicitProjectSelector = Boolean(
        input.projectId ||
        input.projectName ||
        input.cwd ||
        input.targetFolder ||
        input.allocateWorkspace === true,
      )
      const hasInheritedProjectSelector = Boolean(
        !hasExplicitProjectSelector && (parent?.projectId || parent?.cwd),
      )

      if (hasExplicitProjectSelector || hasInheritedProjectSelector) {
        // When inheriting from a parent that already has an isolated workspace,
        // resolve from the parent's canonical projectId / selectedWorkingDirectory
        // rather than treating its worktree path as a separate project.
        const parentWs = parentWorkspaceId
          ? this.deps.workspaceManager.getWorkspace(parentWorkspaceId)
          : undefined
        const effectiveCwdInput =
          input.cwd ??
          (projectId && parentWs && !input.cwd ? undefined : (parent?.cwd ?? undefined))
        const inheritedTargetFolder =
          input.targetFolder ??
          (typeof parentWs?.metadata?.selectedSubpath === 'string' && !input.cwd
            ? parentWs.metadata.selectedSubpath
            : undefined)

        if (
          input.allocateWorkspace === true &&
          !projectId &&
          !input.projectName &&
          !effectiveCwdInput
        ) {
          throw new WorkspaceLifecycleError(
            'Cannot allocate workspace without an explicit projectId, projectName, or cwd',
            400,
          )
        }

        const resolved = resolveProjectSelection(this.deps.workspaceManager, {
          projectId: projectId ?? undefined,
          projectName: input.projectName,
          cwd: effectiveCwdInput,
          targetFolder: inheritedTargetFolder,
          allowMiraCore: input.isMiraCoreDev,
          actor,
        })

        const initialRole =
          input.rolePolicy ?? (input.allocateWorkspace === true ? undefined : 'readonly')
        const initialLevel: AutonomyLevel | undefined =
          input.autonomyLevel ??
          (input.allocateWorkspace === true
            ? undefined
            : initialRole === 'readonly' || initialRole === 'review-snapshot'
              ? 'L0'
              : 'L2')

        boundWorkspace = this.deps.workspaceManager.allocateForSession({
          repositoryPath: resolved.repositoryRoot,
          sessionId: id,
          parentSessionId: input.parentID,
          parentWorkspaceId,
          agentId: input.agent,
          projectId: resolved.project.id,
          projectName: resolved.project.name,
          rolePolicy: initialRole,
          autonomyLevel: initialLevel,
          isMiraCoreDev: input.isMiraCoreDev,
          l5LeaseId: input.l5LeaseId,
          ownerId: ownerID ?? null,
          orgId: orgID ?? null,
          metadata: {
            selectedWorkingDirectory: resolved.selectedWorkingDirectory,
            ...(resolved.selectedSubpath ? { selectedSubpath: resolved.selectedSubpath } : {}),
          },
        })
        workspaceId = boundWorkspace.workspaceId
        projectId = boundWorkspace.projectId
        selectedWorkingDirectory = resolved.selectedWorkingDirectory
        agentProjectContext = buildAgentProjectContext(boundWorkspace, {
          project: resolved.project,
          selectedWorkingDirectory: resolved.selectedWorkingDirectory,
          selectedSubpath: resolved.selectedSubpath,
        })
        cwd = getEffectiveIsolatedCwd(agentProjectContext)
      }
    }

    // Kilo K1+K8: explicit > agent.model > parent/session model > config default
    const effectiveModel = resolveEffectiveModel({
      explicitModel: input.model,
      agent: input.agent ?? null,
      sessionModel: parent?.model ?? undefined,
    })
    // Emit model.retired if explicit model was retired and fallback occurred
    if (input.model && isRetired(input.model) && effectiveModel !== input.model) {
      this.deps.bus.publish({
        type: 'model.retired',
        sessionID: id,
        payload: {
          originalModel: input.model,
          fallbackModel: effectiveModel,
          reason: 'retired',
        },
        timestamp: now,
      })
    }
    // Derive the provider from the resolved model prefix ("google/gemini-2.0-flash" → "google")
    const provider = effectiveModel.includes('/')
      ? effectiveModel.split('/')[0]
      : ((getConfig().routing as { defaultProvider?: string } | undefined)?.defaultProvider ??
        'openrouter')
    const session = {
      id,
      title: input.title ?? (input.agent ? `${input.agent} session` : 'New Session'),
      model: effectiveModel,
      provider,
      createdAt: now,
      updatedAt: now,
      parentID: input.parentID ?? null,
      agent: (input.agent && isKnownAgent(input.agent) ? input.agent : null) as string | null,
      ownerID: ownerID as string | null,
      orgID: orgID as string | null,
      tokensIn: null as number | null,
      tokensOut: null as number | null,
      costUsd: null as number | null,
      cwd: cwd as string | null,
      projectId: projectId as string | null,
      workspaceId: workspaceId as string | null,
      selectedWorkingDirectory: selectedWorkingDirectory as string | null,
    }
    await this.deps.db.insert(this.deps.db.schema.sessions).values(session as never)
    if (
      input.workspaceId &&
      this.deps.workspaceManager &&
      boundWorkspace &&
      boundWorkspace.sessionId !== id
    ) {
      this.deps.workspaceManager.bindSession(boundWorkspace.workspaceId, id)
    }
    if (input.emitEvent !== false) {
      this.deps.bus.publish({
        type: 'session.created',
        payload: JSON.parse(JSON.stringify(session)) as JsonValue,
        timestamp: now,
      })
    }
    return {
      ...session,
      ...(agentProjectContext ? { projectContext: agentProjectContext } : {}),
    }
  }

  async getSession(id: string) {
    return this.deps.db.query.sessions.findFirst({ where: (s, { eq }) => eq(s.id, id) })
  }

  async deleteSession(id: string) {
    await this.deleteSessionInternal(id, new Set<string>(), false)
  }

  private async deleteSessionInternal(
    id: string,
    visited: Set<string>,
    emitDeletedEvent: boolean,
  ): Promise<void> {
    if (visited.has(id)) return
    visited.add(id)

    // Abort active prompt loops & background subagent/orchestrate jobs first
    this.abortSession(id)
    try {
      const { cancelJobsForParent } = await import('../tools/task.js')
      await cancelJobsForParent(this.deps.db, id, this.deps.bus)
    } catch (e) {
      console.warn(`[session] cancelJobsForParent failed:`, String(e))
    }
    try {
      const { cancelOrchestrateJobsForParent } = await import('../tools/orchestrate.js')
      await cancelOrchestrateJobsForParent(this.deps.db, id, this.deps.bus)
    } catch (e) {
      console.warn(`[session] cancelOrchestrateJobsForParent failed:`, String(e))
    }

    // Handle child sessions cleanly: cascade-delete ephemeral subagent children,
    // and detach user forks (parentID = null) so no dangling parentID remains.
    try {
      const children = await this.deps.db.query.sessions.findMany({
        where: (s, { eq }) => eq(s.parentID, id),
      })
      if (children.length > 0) {
        const parentJobs = await this.deps.db.query.jobs.findMany({
          where: (j, { eq }) => eq(j.parentSessionID, id),
        })
        const jobChildIds = new Set(
          parentJobs.map((j) => j.childSessionID).filter((cid): cid is string => Boolean(cid)),
        )
        for (const child of children) {
          const isSubagentChild = jobChildIds.has(child.id) || (child.title ?? '').startsWith('↳ ')
          if (isSubagentChild) {
            await this.deleteSessionInternal(child.id, visited, true)
          } else {
            await this.deps.db
              .update(this.deps.db.schema.sessions)
              .set({ parentID: null, updatedAt: Date.now() })
              .where(eq(this.deps.db.schema.sessions.id, child.id))
          }
        }
      }
    } catch (e) {
      console.warn('[session] child cleanup on delete failed:', String(e))
    }

    // P3.5: audit evidence deliberately SURVIVES session deletion (deleting a
    // session must not erase the compliance trail). Stamp its attribution onto
    // the rows first so they stay owner/org-scopable once the session is gone.
    try {
      const session = await this.getSession(id)
      if (session) {
        this.deps.db.sqlite
          .prepare(
            'UPDATE audit_entries SET owner_id = ?, org_id = ? WHERE session_id = ? AND owner_id IS NULL',
          )
          .run(session.ownerID ?? null, session.orgID ?? null, id)
      }
    } catch (e) {
      console.warn('[session] audit attribution on delete failed:', String(e))
    }
    await this.deps.db
      .delete(this.deps.db.schema.messages)
      .where(eq(this.deps.db.schema.messages.sessionID, id))
    await this.deps.db
      .delete(this.deps.db.schema.parts)
      .where(eq(this.deps.db.schema.parts.sessionID, id))
    await this.deps.db
      .delete(this.deps.db.schema.todos)
      .where(eq(this.deps.db.schema.todos.sessionID, id))
    await this.deps.db
      .delete(this.deps.db.schema.fileSnapshots)
      .where(eq(this.deps.db.schema.fileSnapshots.sessionID, id))
    await this.deps.db
      .delete(this.deps.db.schema.jobs)
      .where(eq(this.deps.db.schema.jobs.parentSessionID, id))
    await this.deps.db
      .delete(this.deps.db.schema.jobs)
      .where(eq(this.deps.db.schema.jobs.childSessionID, id))
    await this.deps.db
      .delete(this.deps.db.schema.findings)
      .where(eq(this.deps.db.schema.findings.sessionID, id))
    await this.deps.db
      .delete(this.deps.db.schema.knowledgeEntries)
      .where(eq(this.deps.db.schema.knowledgeEntries.sessionID, id))
    this.deps.db.sqlite.prepare('DELETE FROM message_queue WHERE session_id = ?').run(id)
    await this.deps.db
      .delete(this.deps.db.schema.sessions)
      .where(eq(this.deps.db.schema.sessions.id, id))
    if (emitDeletedEvent) {
      this.deps.bus.publish({
        type: 'session.deleted',
        payload: { id },
        timestamp: Date.now(),
      })
    }
  }

  async getMessages(sessionID: string) {
    return this.deps.db.query.messages.findMany({
      where: (m, { eq }) => eq(m.sessionID, sessionID),
      with: { parts: true },
      orderBy: (m, { asc }) => [asc(m.createdAt)],
    })
  }

  async getTodos(sessionID: string) {
    return this.deps.db.query.todos.findMany({
      where: (t, { eq }) => eq(t.sessionID, sessionID),
    })
  }

  async setTodos(sessionID: string, todos: Todo[]) {
    // Replace todos for session
    await this.deps.db
      .delete(this.deps.db.schema.todos)
      .where(eq(this.deps.db.schema.todos.sessionID, sessionID))
    if (todos.length) {
      await this.deps.db.insert(this.deps.db.schema.todos).values(
        todos.map((t: Todo) => ({
          ...t,
          id: t.id ?? crypto.randomUUID(),
          sessionID,
          createdAt: Date.now(),
        })),
      )
    }
    return todos
  }

  // ── Session forking ───────────────────────────────────────────────

  /**
   * Fork a session: copy history (messages + parts) up to messageID into a
   * new child session. Enables branching exploration without losing the original.
   */
  async forkSession(opts: {
    sourceSessionID: string
    messageID?: string
    title?: string
  }): Promise<{ sessionID: string; copiedMessages: number }> {
    const source = await this.getSession(opts.sourceSessionID)
    if (!source) throw new Error('source session not found')
    const history = await this.getMessages(opts.sourceSessionID)

    // Slice at the fork point (inclusive of messageID if given)
    let selected = history
    if (opts.messageID) {
      const idx = selected.findIndex((m) => m.id === opts.messageID)
      if (idx === -1) throw new Error(`message ${opts.messageID} not found in source session`)
      selected = selected.slice(0, idx + 1)
    }

    const wsManager = this.deps.workspaceManager
    const sourceWs = wsManager
      ? (((source as { workspaceId?: string | null }).workspaceId
          ? wsManager.getWorkspace((source as { workspaceId?: string | null }).workspaceId!)
          : undefined) ?? wsManager.getWorkspaceForSession(source.id))
      : undefined
    const sourceSelectedDir = (source as { selectedWorkingDirectory?: string | null })
      .selectedWorkingDirectory
    const forkTargetFolder =
      typeof sourceWs?.metadata?.selectedSubpath === 'string'
        ? sourceWs.metadata.selectedSubpath
        : sourceWs && sourceSelectedDir
          ? normalizeSubpath(
              relative(
                resolveCanonicalPath(sourceWs.repositoryPath),
                resolveCanonicalPath(sourceSelectedDir),
              ),
            )
          : undefined
    let forkRolePolicy: WorkspaceContext['rolePolicy'] | undefined
    let forkAutonomyLevel: AutonomyLevel | undefined
    if (sourceWs) {
      const sourceLevel =
        sourceWs.autonomyLevel ??
        defaultAutonomyForPolicy(sourceWs.rolePolicy, Boolean(sourceWs.isMiraCoreDev))
      forkAutonomyLevel = clampChildAutonomy(sourceLevel, source.agent ?? undefined, {
        allowL5: false,
      })
      forkRolePolicy =
        forkAutonomyLevel === 'L0'
          ? sourceWs.rolePolicy === 'review-snapshot'
            ? 'review-snapshot'
            : 'readonly'
          : sourceWs.rolePolicy
    }

    const fork = await this.createSession({
      title: opts.title ?? `${source.title} (fork)`,
      model: source.model,
      parentID: source.id,
      agent: source.agent ?? undefined,
      ownerID: source.ownerID ?? null,
      orgID: (source as { orgID?: string | null }).orgID ?? null,
      cwd: sourceWs ? undefined : (source.cwd ?? undefined),
      projectId: source.projectId ?? sourceWs?.projectId ?? undefined,
      targetFolder: forkTargetFolder,
      allocateWorkspace: sourceWs ? true : undefined,
      rolePolicy: forkRolePolicy,
      autonomyLevel: forkAutonomyLevel,
      emitEvent: false,
    })

    const now = Date.now()
    // Wrap message + parts copy in a transaction and clean up the orphan fork on failure
    try {
      await this.deps.db.transaction(async (tx) => {
        for (const m of selected) {
          const newMessageID = crypto.randomUUID()
          await tx.insert(this.deps.db.schema.messages).values({
            id: newMessageID,
            sessionID: fork.id,
            role: m.role,
            createdAt: m.createdAt ?? now,
          })
          for (const p of m.parts ?? []) {
            const { id, ...rest } = p
            void id
            await tx.insert(this.deps.db.schema.parts).values({
              id: crypto.randomUUID(),
              ...rest,
              messageID: newMessageID,
              sessionID: fork.id,
            })
          }
        }
      })
    } catch (err) {
      await this.deleteSession(fork.id).catch(() => {})
      throw err
    }

    this.deps.bus.publish({
      type: 'session.created',
      payload: { ...fork, forkedFrom: source.id },
      timestamp: now,
    })
    return { sessionID: fork.id, copiedMessages: selected.length }
  }

  /**
   * Resolve & verify the authoritative WorkspaceContext and AgentProjectContext
   * for an existing session (including after server restart / resume).
   * Fails closed if a workspace-bound session cannot rehydrate its workspace.
   */
  resolveSessionProjectContext(
    session:
      | {
          id: string
          cwd?: string | null
          projectId?: string | null
          workspaceId?: string | null
          selectedWorkingDirectory?: string | null
        }
      | null
      | undefined,
  ): {
    workspaceContext?: WorkspaceContext
    projectContext?: AgentProjectContext
    cwd: string
  } {
    if (!session) {
      return { cwd: process.cwd() }
    }
    const wsManager = this.deps.workspaceManager
    if (wsManager && (session.workspaceId || session.projectId)) {
      const ws =
        (session.workspaceId ? wsManager.getWorkspace(session.workspaceId) : undefined) ??
        wsManager.getWorkspaceForSession(session.id)
      if (!ws) {
        throw new WorkspaceLifecycleError(
          `Bound workspace for session ${session.id} (project=${session.projectId ?? 'unknown'}, workspace=${session.workspaceId ?? 'none'}) is unavailable; refusing fallback to server cwd`,
          409,
        )
      }
      if (session.projectId && ws.projectId !== session.projectId) {
        throw new WorkspaceAuthorizationError(
          `Workspace ${ws.workspaceId} belongs to project ${ws.projectId}, not session project ${session.projectId}`,
        )
      }
      if (!existsSync(ws.workingDirectory)) {
        throw new WorkspaceLifecycleError(
          `Isolated working directory "${ws.workingDirectory}" for workspace ${ws.workspaceId} is missing; refusing fallback to server cwd`,
          409,
        )
      }
      if (ws.isMiraCoreDev || ws.autonomyLevel === 'L5') {
        verifyL5LeaseActive(ws.l5LeaseId, {
          branch: ws.branch,
          sessionId: session.id,
        })
      }
      const projectContext = buildAgentProjectContext(ws, {
        project: wsManager.getProject(ws.projectId),
        selectedWorkingDirectory: session.selectedWorkingDirectory ?? undefined,
      })
      return {
        workspaceContext: ws,
        projectContext,
        cwd: getEffectiveIsolatedCwd(projectContext),
      }
    }
    return { cwd: session.cwd ?? process.cwd() }
  }

  // ── Subagent spawning ─────────────────────────────────────────────

  /**
   * Run an isolated subagent session (used by the `task` tool).
   * Unlike ephemeral subagents elsewhere, Mira persists each subagent as a
   * real child session (parentID set) so users can inspect its full transcript.
   */
  async runSubagent(opts: {
    prompt: string
    parentID: string
    agent?: string
    model?: string
    title?: string
    cwd?: string
    projectId?: string
    projectName?: string
    targetFolder?: string
    workspaceId?: string
    signal?: AbortSignal
    onSessionCreated?: (childSessionID: string) => void | Promise<void>
    maxDepth?: number
  }): Promise<{ sessionID: string; text: string }> {
    // Validate agent name
    const agent = opts.agent
    if (agent && !isKnownAgent(agent)) {
      const err = new Error(`Unknown agent "${agent}"`)
      ;(err as { code?: string }).code = 'UNKNOWN_AGENT'
      throw err
    }

    // Recursion depth guard — walk parentID chain (with cycle detection) before creating child session
    const cfgDepth = (getConfig() as MiraConfig & { orchestration?: { maxDepth?: number } })
      .orchestration?.maxDepth
    const maxDepth = opts.maxDepth ?? cfgDepth ?? 4
    let depth = 0
    let cursor: string | null | undefined = opts.parentID
    const seen = new Set<string>()
    let directParent: Awaited<ReturnType<SessionPrompt['getSession']>> | undefined
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      let p: Awaited<ReturnType<SessionPrompt['getSession']>> | undefined
      try {
        p = await this.getSession(cursor)
      } catch (e) {
        console.warn(`[session] runSubagent getSession(cursor) failed:`, String(e))
      }
      if (!p) break
      if (depth === 0) directParent = p
      depth++
      if (depth >= maxDepth) {
        const err = new Error(`Subagent recursion depth limit (${maxDepth}) exceeded`)
        ;(err as { code?: string }).code = 'MAX_DEPTH_EXCEEDED'
        throw err
      }
      cursor = p.parentID
    }

    // Per-agent model routing: explicit > agent.model > parent.model > default (Kilo K1+K8)
    const effectiveModel =
      resolveEffectiveModel({
        explicitModel: opts.model,
        agent: agent ?? null,
        sessionModel: directParent?.model ?? undefined,
        task: 'stream',
      }) || undefined
    // Emit model.retired if explicit model was retired
    if (opts.model && isRetired(opts.model) && opts.model !== effectiveModel) {
      this.deps.bus.publish({
        type: 'model.retired',
        sessionID: opts.parentID,
        payload: {
          originalModel: opts.model,
          fallbackModel: effectiveModel,
          reason: 'retired',
          context: 'subagent',
        },
        timestamp: Date.now(),
      })
    }
    const parentCwd = directParent?.cwd ?? undefined
    const parentProjectId = directParent?.projectId ?? undefined

    // Stage 2 Child-Agent Isolation & Autonomy Clamping:
    // Child sessions never silently escalate beyond their parent's autonomy level
    // and never share a writable workspace when a distinct isolated workspace applies.
    const parentWs =
      this.deps.workspaceManager && directParent
        ? (((directParent as { workspaceId?: string | null }).workspaceId
            ? this.deps.workspaceManager.getWorkspace(
                (directParent as { workspaceId?: string | null }).workspaceId!,
              )
            : undefined) ?? this.deps.workspaceManager.getWorkspaceForSession(opts.parentID))
        : undefined

    const requestedProjectId = opts.projectId?.trim() || undefined
    const requestedProjectName = opts.projectName?.trim() || undefined
    let resolvedTargetProjectId = requestedProjectId
    if (!resolvedTargetProjectId && requestedProjectName && this.deps.workspaceManager) {
      const actor = directParent?.ownerID
        ? {
            ownerId: directParent.ownerID,
            orgId: (directParent as { orgID?: string | null }).orgID ?? null,
            ownershipEnabled: true,
          }
        : undefined
      const matched = resolveProjectSelection(this.deps.workspaceManager, {
        projectName: requestedProjectName,
        targetFolder: opts.targetFolder,
        allowMiraCore: Boolean(parentWs?.isMiraCoreDev),
        actor,
      })
      resolvedTargetProjectId = matched.project.id
    }

    const targetProjectId = resolvedTargetProjectId || parentProjectId
    const isCrossProject = Boolean(
      resolvedTargetProjectId && parentProjectId && resolvedTargetProjectId !== parentProjectId,
    )
    const childWorkspaceId = opts.workspaceId
    const childCwd = opts.cwd ?? (isCrossProject || parentWs ? undefined : parentCwd)
    let childRolePolicy: WorkspaceContext['rolePolicy'] | undefined
    let childAutonomyLevel: AutonomyLevel | undefined

    if (parentWs) {
      const parentLevel =
        parentWs.autonomyLevel ??
        defaultAutonomyForPolicy(parentWs.rolePolicy, Boolean(parentWs.isMiraCoreDev))
      childAutonomyLevel = clampChildAutonomy(parentLevel, agent, {
        allowL5: !isCrossProject && Boolean(parentWs.isMiraCoreDev),
      })
      childRolePolicy =
        childAutonomyLevel === 'L0'
          ? resolveRolePolicyForAgent(agent) === 'review-snapshot'
            ? 'review-snapshot'
            : 'readonly'
          : resolveRolePolicyForAgent(agent)
    }

    const s = await this.createSession({
      title: opts.title ?? `↳ ${opts.prompt.slice(0, 48)}`,
      parentID: opts.parentID,
      agent: agent,
      model: effectiveModel,
      cwd: childCwd,
      projectId: targetProjectId,
      projectName: !targetProjectId ? requestedProjectName : undefined,
      targetFolder: opts.targetFolder,
      workspaceId: childWorkspaceId ?? undefined,
      allocateWorkspace:
        !childWorkspaceId &&
        Boolean(
          this.deps.workspaceManager &&
          (targetProjectId ||
            requestedProjectName ||
            (childCwd && existsSync(childCwd) && !isMiraCoreRepository(childCwd))),
        )
          ? true
          : undefined,
      rolePolicy: childRolePolicy,
      autonomyLevel: childAutonomyLevel,
      ownerID: directParent?.ownerID ?? null,
      orgID: directParent?.orgID ?? null,
    })
    if (opts.onSessionCreated) {
      await opts.onSessionCreated(s.id)
    }
    let text = ''
    // No-op sink: collect only the final text (no SSE transport needed)
    let clarification: { playbookId: string; missingFields: string[] } | null = null
    const send = (event: string, data: JsonValue) => {
      if (
        event === 'playbook_preflight_pause' &&
        typeof data === 'object' &&
        data !== null &&
        !Array.isArray(data)
      ) {
        const mf = Array.isArray(data.missingFields) ? data.missingFields : []
        clarification = {
          playbookId: String(data.playbookId ?? 'unknown'),
          missingFields: mf
            .map((m) =>
              m && typeof m === 'object' && !Array.isArray(m) && typeof m.prompt === 'string'
                ? m.prompt
                : '',
            )
            .filter(Boolean),
        }
      }
      if (
        typeof data === 'object' &&
        data !== null &&
        !Array.isArray(data) &&
        typeof data.text === 'string'
      )
        text = data.text
    }
    const noopWriter = {
      write: () => {},
      close: async () => {},
    } as object as WritableStreamDefaultWriter<Uint8Array>
    try {
      const runModel = effectiveModel ?? s.model
      // Agent persona for subagent loop
      const persona = agent ? getAgentTemplates()[agent]?.system : undefined
      const subOwner = s.ownerID ?? directParent?.ownerID ?? 'default'
      const resolvedSubCtx = this.resolveSessionProjectContext(s)
      const basePrompt = await buildSystemPrompt(
        resolvedSubCtx.cwd,
        await getUserNameForOwner(this.deps.db, subOwner),
      )
      const projectPromptSection = resolvedSubCtx.projectContext
        ? `\n\n${formatAgentProjectContextPrompt(resolvedSubCtx.projectContext)}`
        : ''
      const systemPrompt = persona
        ? `${persona}\n\n${basePrompt}${projectPromptSection}`
        : `${basePrompt}${projectPromptSection}`

      // Persist initial user prompt & assistant message placeholder so parts.* FK
      // constraints succeed and inspecting the child session shows the full transcript.
      const msgNow = Date.now()
      const userMessageID = crypto.randomUUID()
      const assistantMessageID = crypto.randomUUID()
      await this.deps.db.insert(this.deps.db.schema.messages).values({
        id: userMessageID,
        sessionID: s.id,
        role: 'user',
        createdAt: msgNow,
      })
      await this.deps.db.insert(this.deps.db.schema.parts).values({
        id: crypto.randomUUID(),
        messageID: userMessageID,
        sessionID: s.id,
        type: 'text',
        text: opts.prompt,
        createdAt: msgNow,
      })
      await this.deps.db.insert(this.deps.db.schema.messages).values({
        id: assistantMessageID,
        sessionID: s.id,
        role: 'assistant',
        createdAt: msgNow + 1,
      })

      await this.runLoop({
        sessionID: s.id,
        assistantMessageID,
        userText: opts.prompt,
        model: runModel,
        systemPrompt,
        send,
        writer: noopWriter,
        agent: agent ?? s.agent,
        signal: opts.signal,
      })
      if (clarification) {
        const c = clarification as { playbookId: string; missingFields: string[] }
        throw new SubagentNeedsClarificationError(c.playbookId, c.missingFields, s.id)
      }
    } catch (err) {
      if (err instanceof SubagentNeedsClarificationError) throw err
      // Prefer a signal-abort over a generic error message so an explicitly
      // cancelled job reports "cancelled" rather than a misleading stack trace.
      text = opts.signal?.aborted ? '[subagent cancelled]' : `[subagent error] ${String(err)}`
    } finally {
      try {
        const now = Date.now()
        await this.deps.db
          .update(this.deps.db.schema.sessions)
          .set({ updatedAt: now })
          .where(eq(this.deps.db.schema.sessions.id, s.id))
      } catch (e) {
        console.warn(`[session] runSubagent finally updateSession failed:`, String(e))
      }
    }
    return { sessionID: s.id, text }
  }

  // ── The Loop ─────────────────────────────────────────────────────

  /**
   * streamResponse — Server-Sent Events stream for POST /session/:id/prompt
   *
   * Implements: LLM.stream → tool-call → execute → finish-step → doom-loop → compaction
   */
  async streamResponse(
    sessionID: string,
    userText: string,
    modelOverride?: string,
    options?: LoopOptions,
  ): Promise<Response> {
    const session = await this.getSession(sessionID)
    if (!session) throw new Error('session not found')
    const resolvedSessionCtx = this.resolveSessionProjectContext(session)

    // Model resolution: explicit > agent.model > autoModel tier > session default (Kilo K1+K8)
    let effectiveAgent = options?.agent ?? session.agent ?? null
    if (effectiveAgent && !isKnownAgent(effectiveAgent)) {
      console.warn(`[session] unknown agent "${effectiveAgent}" — nullifying`)
      effectiveAgent = null
    }
    let model = resolveEffectiveModel({
      explicitModel: modelOverride,
      agent: effectiveAgent,
      sessionModel: session.model,
      task: 'stream',
    })

    const cleanText = typeof userText === 'string' ? userText : ''
    const attachments = this.sanitizeAttachments(options?.attachments)
    const idempotencyKey =
      typeof options?.idempotencyKey === 'string' && options.idempotencyKey.trim().length > 0
        ? options.idempotencyKey.trim().slice(0, 128)
        : undefined
    const requestHash = idempotencyKey
      ? createHash('sha256')
          .update(
            JSON.stringify({
              text: cleanText,
              model: modelOverride ?? null,
              agent: effectiveAgent ?? null,
              attachments: attachments.map((a) => ({
                name: a.name,
                mimeType: a.mimeType,
                size: a.size,
                kind: a.kind ?? 'file',
                textContent: a.textContent ?? null,
                dataUrlHash: a.dataUrl
                  ? createHash('sha256').update(a.dataUrl).digest('hex')
                  : null,
              })),
            }),
          )
          .digest('hex')
      : undefined

    const idemGateKey = idempotencyKey ? `${sessionID}:${idempotencyKey}` : null
    if (idemGateKey) {
      const pendingGate = this.inFlightIdempotentStarts.get(idemGateKey)
      if (pendingGate) {
        await pendingGate.catch(() => {})
      }

      const existing = this.findStreamByIdempotencyKey(sessionID, idempotencyKey!)
      if (existing) {
        if (existing.requestHash && requestHash && existing.requestHash !== requestHash) {
          throw new IdempotencyConflictError()
        }
        const reattached = await this.resumeStreamResponse(sessionID, options?.lastEventId ?? '0', {
          signal: options?.signal,
          streamId: existing.streamId,
          replayReason: 'idempotent_replay',
          maxSubscriberQueueSize: options?.maxSubscriberQueueSize,
        })
        if (reattached) return reattached
      }
    }

    let resolveIdemGate: (() => void) | undefined
    if (idemGateKey) {
      const gatePromise = new Promise<void>((resolve) => {
        resolveIdemGate = resolve
      })
      this.inFlightIdempotentStarts.set(idemGateKey, gatePromise)
    }

    try {
      try {
        upsertActiveTask(
          {
            id: sessionID,
            task: userText.trim().slice(0, 500) || 'Untitled active task',
            status: 'in_progress',
            priority: 'high',
          },
          resolvedSessionCtx.cwd,
        )
      } catch (error) {
        console.warn('[session] failed to persist active task:', error)
      }

      // Emit model.retired if override was retired and fallback occurred
      if (modelOverride && isRetired(modelOverride) && modelOverride !== model) {
        this.deps.bus.publish({
          type: 'model.retired',
          sessionID,
          payload: {
            originalModel: modelOverride,
            fallbackModel: model,
            reason: 'retired',
            context: 'stream',
          },
          timestamp: Date.now(),
        })
      }
      // Enforce local provider credential check for explicit model selection or synced session model
      const hasLiveGateway = Boolean(getRegistry(this.deps.gateway) || getRouter(this.deps.gateway))
      const sessionIsOffline =
        (session.provider ?? '').toLowerCase() === 'offline' &&
        (!modelOverride || modelOverride === session.model)
      const requestedOffline =
        isOfflineLocalModel(modelOverride) || isOfflineLocalModel(model) || sessionIsOffline
      const streamSlot =
        effectiveAgent && /architect|plan|reason|security/i.test(effectiveAgent)
          ? ('reasoning' as const)
          : ('chat' as const)
      let useOfflineMode = requestedOffline
      if (!useOfflineMode && hasLiveGateway) {
        const cfg = getConfig()
        const targetModel = modelOverride || session.model
        if (targetModel && targetModel !== 'auto') {
          const reg = buildRegistry(cfg)
          const targetProviderPrefix = targetModel.includes('/')
            ? targetModel.slice(0, targetModel.indexOf('/')).toLowerCase()
            : ''
          const sessionProviderKey = (session.provider ?? '').toLowerCase()
          const targetIsLocal =
            isLocalProviderId(targetProviderPrefix) ||
            isLocalBaseUrl(cfg.provider?.[targetProviderPrefix]?.options?.baseURL)
          if (
            !modelOverride &&
            session.provider &&
            session.provider !== 'openrouter' &&
            !isLocalProviderId(sessionProviderKey) &&
            !targetIsLocal &&
            !reg.hasKey(session.provider)
          ) {
            if (process.env.MIRA_OFFLINE_FALLBACK === '1') {
              useOfflineMode = true
            } else {
              throw new ProviderError({
                message: `No API key configured for provider "${session.provider}" (model "${targetModel}"). Configure a key for "${session.provider}" on this device or switch to a configured model.`,
                code: 'NO_API_KEY',
                provider: session.provider,
              })
            }
          }
          if (!useOfflineMode) {
            try {
              const resolved = reg.resolve(targetModel)
              const resolvedIsLocal =
                isLocalProviderId(resolved.providerKey) || isLocalBaseUrl(resolved.baseURL)
              if (!resolvedIsLocal && !reg.hasKey(resolved.providerKey)) {
                if (process.env.MIRA_OFFLINE_FALLBACK === '1') {
                  useOfflineMode = true
                } else {
                  throw new ProviderError({
                    message: `No API key configured for provider "${resolved.providerKey}" (model "${targetModel}"). Configure a key for "${resolved.providerKey}" on this device or switch to a configured model.`,
                    code: 'NO_API_KEY',
                    provider: resolved.providerKey,
                  })
                }
              }
            } catch (err) {
              if (err instanceof ProviderError && err.code === 'NO_API_KEY') {
                throw err
              }
            }
          }
        } else {
          const reg = buildRegistry(cfg)
          const hasAnyConfiguredKey = reg.keys().some((key) => reg.hasKey(key))
          if (!hasAnyConfiguredKey) {
            const subReg = (this.deps.registry ?? getRegistry(this.deps.gateway)) as
              | { providersHealth?: () => Record<string, { status?: string; state?: string }> }
              | undefined
            const cap = await resolveCapability(streamSlot, {
              config: cfg,
              providersHealth: subReg?.providersHealth?.(),
              localTimeoutMs: 250,
            })
            if (cap.tier === 'local' && cap.available && cap.model) {
              model = cap.model
            } else if (process.env.MIRA_OFFLINE_FALLBACK === '1') {
              useOfflineMode = true
            } else {
              throw new ProviderError({
                message:
                  'No API key configured for any provider. Add an API key in Connect / Settings to start chatting, or switch to Offline Mode.',
                code: 'NO_API_KEY',
                provider: 'none',
              })
            }
          }
        }
      }

      if (useOfflineMode) {
        const now = Date.now()
        const userMessageID = crypto.randomUUID()
        const assistantMessageID = crypto.randomUUID()
        const streamId = crypto.randomUUID()
        const replyText = await generateOfflineReply(cleanText)

        await this.deps.db.insert(this.deps.db.schema.messages).values({
          id: userMessageID,
          sessionID,
          role: 'user',
          createdAt: now,
        })
        await this.deps.db.insert(this.deps.db.schema.parts).values({
          id: crypto.randomUUID(),
          messageID: userMessageID,
          sessionID,
          type: 'text',
          text: cleanText,
          createdAt: now,
        })
        await maybeAutoTitle(this.deps.db, this.deps.bus, sessionID, session.title, cleanText)
        await this.deps.db.insert(this.deps.db.schema.messages).values({
          id: assistantMessageID,
          sessionID,
          role: 'assistant',
          createdAt: now + 1,
        })
        await this.deps.db.insert(this.deps.db.schema.parts).values({
          id: crypto.randomUUID(),
          messageID: assistantMessageID,
          sessionID,
          type: 'text',
          text: replyText,
          createdAt: now + 1,
        })
        this.deps.bus.publish({
          type: 'message.created',
          sessionID,
          payload: { id: userMessageID, text: cleanText },
          timestamp: now,
        })
        this.deps.bus.publish({
          type: 'message.created',
          sessionID,
          payload: { id: assistantMessageID, text: replyText },
          timestamp: now + 1,
        })

        const encoder = new TextEncoder()
        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            const emit = (seq: number, event: string, data: Record<string, unknown>) => {
              const eventId = `${streamId}:${seq}`
              const payload = {
                ...data,
                conversation_id: sessionID,
                message_id: assistantMessageID,
                stream_id: streamId,
                event_id: eventId,
                event_sequence: seq,
                created_at: Date.now(),
              }
              controller.enqueue(
                encoder.encode(`id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`),
              )
            }
            emit(1, 'stream_status', { status: 'running', model: OFFLINE_LOCAL_MODEL })
            emit(2, 'text_delta', { delta: replyText, step: 0 })
            emit(3, 'stream_status', { status: 'completed', model: OFFLINE_LOCAL_MODEL })
            controller.close()
          },
        })

        return new Response(readable, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        })
      }
      const effectiveOwner = session.ownerID ?? options?.callerOwner ?? 'default'
      const presentOwner = options?.callerOwner ?? undefined
      const activeOwner = presentOwner ?? effectiveOwner
      let introducedName = extractIntroducedUserName(userText)
      if (!introducedName && couldBeNameAnswer(userText)) {
        const previousAssistant = await this.deps.db.query.messages.findFirst({
          where: (m, { and, eq }) => and(eq(m.sessionID, sessionID), eq(m.role, 'assistant')),
          with: { parts: true },
          orderBy: (m, { desc }) => [desc(m.createdAt)],
        })
        const previousAssistantText =
          previousAssistant?.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text ?? '')
            .join('\n') ?? ''
        introducedName = extractIntroducedUserName(userText, previousAssistantText)
      }
      if (introducedName) {
        try {
          const updatedUser = await setUserNameForOwner(this.deps.db, activeOwner, introducedName)
          this.deps.bus.publish({
            type: 'me.updated',
            sessionID,
            payload: { owner: activeOwner, name: updatedUser.name },
            timestamp: updatedUser.updatedAt,
          })
        } catch (error) {
          console.error('[session] failed to persist introduced user name', error)
        }
      }

      const ownerUser = await getUserByOwner(this.deps.db, effectiveOwner)
      const presentUserName = presentOwner
        ? await getUserNameForOwner(this.deps.db, presentOwner)
        : undefined
      const rawBasePrompt = await buildSystemPrompt(
        resolvedSessionCtx.cwd,
        ownerUser.name,
        // Who is present this turn (P3.3): same-org member ≠ absent session owner
        presentUserName,
      )
      const profileBio =
        ownerUser.profile &&
        typeof ownerUser.profile === 'object' &&
        typeof ownerUser.profile.bio === 'string'
          ? ownerUser.profile.bio.trim()
          : ''
      const baseWithBio = profileBio
        ? `${rawBasePrompt}\n\nUser profile note: ${profileBio}`
        : rawBasePrompt
      let availableProjectsPrompt = ''
      if (this.deps.workspaceManager) {
        try {
          const actor = session.ownerID
            ? {
                ownerId: session.ownerID,
                orgId: (session as { orgID?: string | null }).orgID ?? null,
                ownershipEnabled: true,
              }
            : undefined
          const catalog = discoverProjects({
            manager: this.deps.workspaceManager,
            actor,
          }).filter(
            (p) => !p.isMiraCore || Boolean(resolvedSessionCtx.workspaceContext?.isMiraCoreDev),
          )
          if (catalog.length > 0) {
            availableProjectsPrompt = [
              '[Available Projects for Delegation]',
              ...catalog.slice(0, 20).map((p) => {
                const ref = p.projectId ? `projectId=${p.projectId}` : `path=${p.repositoryRoot}`
                const branch = p.branch ? ` branch=${p.branch}` : ''
                return `- ${p.name} (${ref}${branch})`
              }),
              'When delegating work to another project via `task` or `orchestrate`, pass `projectId` or `projectName` (and optional `targetFolder`) explicitly.',
            ].join('\n')
          }
        } catch {
          availableProjectsPrompt = ''
        }
      }
      const baseWithProjects = [
        baseWithBio,
        resolvedSessionCtx.projectContext
          ? formatAgentProjectContextPrompt(resolvedSessionCtx.projectContext)
          : '',
        availableProjectsPrompt,
      ]
        .filter(Boolean)
        .join('\n\n')
      // Agent persona (researcher/coder/reviewer) prepended when set on the session or per-turn
      const persona = effectiveAgent ? getAgentTemplates()[effectiveAgent]?.system : undefined
      const systemPrompt = persona ? `${persona}\n\n${baseWithProjects}` : baseWithProjects

      // Persist user message + parts immediately (so TUI/clients see it via bus)
      const userMessageID = crypto.randomUUID()
      const now = Date.now()
      const titleSeed =
        cleanText.trim() ||
        (attachments.length > 0 ? `Attachment: ${attachments.map((a) => a.name).join(', ')}` : '')

      await this.deps.db.insert(this.deps.db.schema.messages).values({
        id: userMessageID,
        sessionID,
        role: 'user',
        createdAt: now,
      })
      if (cleanText.trim().length > 0 || attachments.length === 0) {
        await this.deps.db.insert(this.deps.db.schema.parts).values({
          id: crypto.randomUUID(),
          messageID: userMessageID,
          sessionID,
          type: 'text',
          text: cleanText,
          createdAt: now,
        })
      }
      for (let idx = 0; idx < attachments.length; idx++) {
        const att = attachments[idx]!
        await this.deps.db.insert(this.deps.db.schema.parts).values({
          id: crypto.randomUUID(),
          messageID: userMessageID,
          sessionID,
          type: 'file',
          text:
            att.kind === 'image'
              ? (att.dataUrl ?? null)
              : att.kind === 'text'
                ? (att.textContent ?? null)
                : null,
          args: {
            name: att.name,
            mimeType: att.mimeType,
            size: att.size,
            kind: att.kind ?? 'file',
          },
          createdAt: now + idx + 1,
        })
      }
      // Auto-title (once): a still-default session takes its name from the first
      // user prompt. Best-effort (never throws) so the updated title is persisted
      // before the stream returns or status polls run.
      await maybeAutoTitle(this.deps.db, this.deps.bus, sessionID, session.title, titleSeed)
      this.deps.bus.publish({
        type: 'message.created',
        sessionID,
        payload: { id: userMessageID, text: titleSeed },
        timestamp: now,
      })
      this.deps.bus.publish({
        type: 'part.created',
        sessionID,
        payload: { text: titleSeed, attachmentsCount: attachments.length },
        timestamp: now,
      })

      // Create assistant message placeholder
      const assistantMessageID = crypto.randomUUID()
      await this.deps.db.insert(this.deps.db.schema.messages).values({
        id: assistantMessageID,
        sessionID,
        role: 'assistant',
        createdAt: now,
      })

      const streamId = crypto.randomUUID()
      try {
        this.deps.db.sqlite
          .prepare(
            'INSERT INTO chat_streams (id, session_id, message_id, status, last_sequence, created_at, updated_at, idempotency_key, request_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            streamId,
            sessionID,
            assistantMessageID,
            'running',
            0,
            now,
            now,
            idempotencyKey ?? null,
            requestHash ?? null,
          )
      } catch {}

      const loopAC = new AbortController()
      const activeStream: ActiveStreamRecord = {
        streamId,
        sessionID,
        assistantMessageID,
        status: 'running',
        currentSequence: 0,
        earliestRetainedSeq: 0,
        events: [],
        subscribers: new Set(),
        createdAt: now,
        updatedAt: now,
        idempotencyKey,
        requestHash,
        loopAC,
      }
      this.activeStreams.set(streamId, activeStream)
      this.sessionToActiveStream.set(sessionID, streamId)
      resolveIdemGate?.()
      if (idemGateKey) this.inFlightIdempotentStarts.delete(idemGateKey)

      const { readable, writable } = new TransformStream()
      const initialWriter = writable.getWriter()
      const detachBrokenSubscriber = (sub: StreamSubscriber) => {
        activeStream.subscribers.delete(sub)
        this.handleSubscriberDisconnect(activeStream)
      }
      const initialSubscriber = this.createSubscriber(initialWriter, {
        streamId,
        sessionID,
        getLastSafeSequence: () => activeStream.currentSequence,
        maxQueueSize: options?.maxSubscriberQueueSize,
        onBroken: detachBrokenSubscriber,
      })
      activeStream.subscribers.add(initialSubscriber)

      // SSE heartbeat — intermediaries/proxies idle-timeout silent connections during slow TTFB
      const HEARTBEAT_MS = 8_000
      const heartbeat = setInterval(() => {
        if (activeStream.status !== 'running') {
          clearInterval(heartbeat)
          return
        }
        for (const sub of activeStream.subscribers) {
          if (sub.isClosed()) {
            activeStream.subscribers.delete(sub)
          } else {
            void sub.send(': ping\n\n', { isHeartbeat: true })
          }
        }
        if (activeStream.subscribers.size === 0) {
          this.handleSubscriberDisconnect(activeStream)
        }
      }, HEARTBEAT_MS)

      const onInitialDisconnect = () => {
        initialSubscriber.close()
        activeStream.subscribers.delete(initialSubscriber)
        this.handleSubscriberDisconnect(activeStream)
      }
      if (options?.signal) {
        if (options.signal.aborted) onInitialDisconnect()
        else options.signal.addEventListener('abort', onInitialDisconnect, { once: true })
      }

      const finishStream = async (terminalStatus: StreamTerminalStatus = 'completed') => {
        if (activeStream.status !== 'running') return
        activeStream.status = terminalStatus
        const closedAt = Date.now()
        activeStream.closedAt = closedAt
        try {
          updateTaskStatus(
            sessionID,
            terminalStatus === 'completed' ? 'completed' : 'cancelled',
            resolvedSessionCtx.cwd,
          )
        } catch (error) {
          console.warn('[session] failed to update active task:', error)
        }
        if (activeStream.disconnectTimer) {
          clearTimeout(activeStream.disconnectTimer)
          activeStream.disconnectTimer = undefined
        }
        clearInterval(heartbeat)

        const termSeq = ++activeStream.currentSequence
        const termId = `${streamId}:${termSeq}`
        const termPayload = {
          conversation_id: sessionID,
          message_id: assistantMessageID,
          stream_id: streamId,
          event_id: termId,
          event_sequence: termSeq,
          status: terminalStatus,
          created_at: closedAt,
        }
        activeStream.events.push({
          id: termId,
          sequence: termSeq,
          event: 'stream_status',
          data: termPayload,
          timestamp: closedAt,
        })
        if (activeStream.events.length > 1000) {
          activeStream.events.shift()
        }
        activeStream.earliestRetainedSeq = activeStream.events[0]?.sequence ?? termSeq
        activeStream.updatedAt = closedAt

        try {
          this.deps.db.sqlite
            .prepare(
              'UPDATE chat_streams SET status = ?, last_sequence = ?, closed_at = ?, updated_at = ? WHERE id = ?',
            )
            .run(terminalStatus, termSeq, closedAt, closedAt, streamId)
        } catch {}
        this.persistStreamMilestone(streamId, termSeq, 'stream_status', termPayload, closedAt)

        const termFrame = `id: ${termId}\nevent: stream_status\ndata: ${JSON.stringify(termPayload)}\n\n`
        const promises: Promise<void>[] = []
        for (const sub of activeStream.subscribers) {
          promises.push(sub.send(termFrame).finally(() => sub.close()))
        }
        await Promise.all(promises).catch(() => {})
        activeStream.subscribers.clear()

        if (this.sessionToActiveStream.get(sessionID) === streamId) {
          this.sessionToActiveStream.delete(sessionID)
        }

        setTimeout(() => {
          this.activeStreams.delete(streamId)
        }, 5 * 60_000)
      }

      const send = (event: string, data: JsonValue) => {
        if (activeStream.status !== 'running') return
        const seq = ++activeStream.currentSequence
        const eventId = `${streamId}:${seq}`
        const ts = Date.now()
        const payload =
          typeof data === 'object' && data !== null && !Array.isArray(data)
            ? {
                ...data,
                conversation_id: sessionID,
                message_id: assistantMessageID,
                stream_id: streamId,
                event_id: eventId,
                event_sequence: seq,
                created_at: ts,
              }
            : data

        const seqEvent: SequencedStreamEvent = {
          id: eventId,
          sequence: seq,
          event,
          data: payload,
          timestamp: ts,
        }
        activeStream.events.push(seqEvent)
        if (activeStream.events.length > 1000) {
          activeStream.events.shift()
        }
        activeStream.earliestRetainedSeq = activeStream.events[0]?.sequence ?? seq
        activeStream.updatedAt = ts
        this.persistStreamMilestone(streamId, seq, event, payload, ts)

        const frame = `id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
        for (const sub of activeStream.subscribers) {
          if (sub.isClosed()) {
            activeStream.subscribers.delete(sub)
          } else {
            void sub.send(frame)
          }
        }
        if (activeStream.subscribers.size === 0) {
          this.handleSubscriberDisconnect(activeStream)
        }
      }

      // Flush an initial sequenced frame immediately so SSE headers and Last-Event-ID
      // reach clients before context loading or slow upstream model TTFB.
      send('stream_status', { status: 'running' })

      // Run loop in background (don't block response headers).
      // Do NOT pass HTTP request `options.signal` into runLoop: transient client/proxy
      // disconnects are handled by `onInitialDisconnect` -> 60s resumable grace window
      // rather than immediately cancelling the active generation.
      this.runLoop({
        sessionID,
        assistantMessageID,
        userText,
        model,
        systemPrompt,
        send,
        writer: initialWriter,
        loopAC,
        agent: effectiveAgent,
        maxSteps: options?.maxSteps,
        compactionThreshold: options?.compactionThreshold,
        playbookId: options?.playbookId,
        preflightAnswers: options?.preflightAnswers,
        hitlConfirmed: options?.hitlConfirmed,
        reasoningEffort: options?.reasoningEffort,
        onStreamClosed: finishStream,
      }).catch(async (err) => {
        console.error(`[mira] loop error (session ${sessionID}):`, err?.stack ?? err)
        send('error', { error: String(err), terminal: true })
        finishStream('failed')
      })

      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      })
    } finally {
      resolveIdemGate?.()
      if (idemGateKey) this.inFlightIdempotentStarts.delete(idemGateKey)
    }
  }

  private findStreamByIdempotencyKey(
    sessionID: string,
    idempotencyKey: string,
  ): { streamId: string; requestHash?: string } | null {
    for (const s of this.activeStreams.values()) {
      if (s.sessionID === sessionID && s.idempotencyKey === idempotencyKey) {
        return { streamId: s.streamId, requestHash: s.requestHash }
      }
    }
    try {
      const row = this.deps.db.sqlite
        .prepare(
          'SELECT id, request_hash FROM chat_streams WHERE session_id = ? AND idempotency_key = ? LIMIT 1',
        )
        .get(sessionID, idempotencyKey) as { id: string; request_hash?: string | null } | undefined
      if (row) {
        return { streamId: row.id, requestHash: row.request_hash ?? undefined }
      }
    } catch {}
    return null
  }

  /**
   * Resumes or reattaches to an active or recent chat stream.
   * Validates cursor ownership and retention bounds, replays missed events
   * or emits explicit `stream_resync_required`, and streams the live tail.
   */
  async resumeStreamResponse(
    sessionID: string,
    lastEventId?: string | number | null,
    options?: {
      signal?: AbortSignal
      streamId?: string
      replayReason?: StreamResyncReason
      maxSubscriberQueueSize?: number
    },
  ): Promise<Response | null> {
    const cursor = this.parseReplayCursor(lastEventId)
    if (!cursor.valid) {
      return Response.json(
        { error: 'invalid Last-Event-ID cursor', code: 'INVALID_STREAM_CURSOR' },
        { status: 400 },
      )
    }
    if (options?.streamId && cursor.streamId && options.streamId !== cursor.streamId) {
      return Response.json(
        {
          error: 'Last-Event-ID stream ID does not match requested streamId',
          code: 'STREAM_CURSOR_MISMATCH',
          expectedStreamId: options.streamId,
          requestedStreamId: cursor.streamId,
        },
        { status: 409 },
      )
    }

    const activeSessionStreamId = this.sessionToActiveStream.get(sessionID)
    if (
      cursor.streamId &&
      activeSessionStreamId &&
      cursor.streamId !== activeSessionStreamId &&
      !options?.streamId
    ) {
      return Response.json(
        {
          error: 'Last-Event-ID stream ID does not match active session stream',
          code: 'STREAM_CURSOR_MISMATCH',
          expectedStreamId: activeSessionStreamId,
          requestedStreamId: cursor.streamId,
        },
        { status: 409 },
      )
    }

    const requestedStreamId = options?.streamId ?? cursor.streamId
    let stream: ActiveStreamRecord | undefined
    if (requestedStreamId) {
      const candidate = this.activeStreams.get(requestedStreamId)
      if (candidate) {
        if (candidate.sessionID !== sessionID) {
          return Response.json(
            {
              error: 'Stream cursor belongs to a different session',
              code: 'STREAM_CURSOR_MISMATCH',
              requestedStreamId,
            },
            { status: 409 },
          )
        }
        stream = candidate
      }
    } else {
      if (activeSessionStreamId) {
        stream = this.activeStreams.get(activeSessionStreamId)
      }
      if (!stream) {
        for (const s of this.activeStreams.values()) {
          if (s.sessionID === sessionID) {
            if (!stream || s.createdAt > stream.createdAt) stream = s
          }
        }
      }
    }

    const fromSeq = cursor.fromSeq

    if (stream) {
      if (stream.disconnectTimer) {
        clearTimeout(stream.disconnectTimer)
        stream.disconnectTimer = undefined
      }

      const { readable, writable } = new TransformStream()
      const writer = writable.getWriter()
      const detachBrokenSubscriber = (sub: StreamSubscriber) => {
        stream!.subscribers.delete(sub)
        this.handleSubscriberDisconnect(stream!)
      }
      const subscriber = this.createSubscriber(writer, {
        streamId: stream.streamId,
        sessionID,
        getLastSafeSequence: () => stream!.currentSequence,
        maxQueueSize: options?.maxSubscriberQueueSize,
        onBroken: detachBrokenSubscriber,
      })

      const earliest = stream.earliestRetainedSeq || (stream.events[0]?.sequence ?? 1)
      const cursorAhead = fromSeq > stream.currentSequence
      const windowExpired = stream.events.length > 0 && earliest > 1 && fromSeq < earliest - 1
      const resyncReason: StreamResyncReason | undefined = cursorAhead
        ? 'cursor_ahead_of_stream'
        : windowExpired
          ? 'replay_window_expired'
          : options?.replayReason

      if (resyncReason) {
        const resyncPayload = {
          conversation_id: sessionID,
          message_id: stream.assistantMessageID,
          stream_id: stream.streamId,
          reason: resyncReason,
          current_status: stream.status,
          last_sequence: stream.currentSequence,
          earliest_retained_sequence: earliest,
          requested_sequence: fromSeq,
          created_at: Date.now(),
        }
        const resyncFrame = `id: ${stream.streamId}:${stream.currentSequence}\nevent: stream_resync_required\ndata: ${JSON.stringify(resyncPayload)}\n\n`
        void subscriber.send(resyncFrame)
      }

      const replayAfterSeq = cursorAhead ? stream.currentSequence : fromSeq
      let replayedTerminal = false
      const replayFrames: string[] = []
      for (const ev of stream.events) {
        if (ev.sequence > replayAfterSeq) {
          if (
            ev.event === 'stream_status' &&
            typeof ev.data === 'object' &&
            ev.data !== null &&
            !Array.isArray(ev.data) &&
            SessionPrompt.TERMINAL_STATUS_SET.has(
              String((ev.data as Record<string, JsonValue>).status),
            )
          ) {
            replayedTerminal = true
          }
          replayFrames.push(
            `id: ${ev.id}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`,
          )
        }
      }
      for (let i = 0; i < replayFrames.length; i += 50) {
        if (subscriber.isClosed()) break
        void subscriber.send(replayFrames.slice(i, i + 50).join(''))
      }

      if (stream.status === 'running') {
        if (!subscriber.isClosed()) {
          stream.subscribers.add(subscriber)
        }
        const heartbeat = setInterval(() => {
          if (
            stream!.status !== 'running' ||
            subscriber.isClosed() ||
            !stream!.subscribers.has(subscriber)
          ) {
            clearInterval(heartbeat)
            return
          }
          void subscriber.send(': ping\n\n', { isHeartbeat: true })
        }, 8_000)
        const onDisconnect = () => {
          clearInterval(heartbeat)
          subscriber.close()
          stream!.subscribers.delete(subscriber)
          this.handleSubscriberDisconnect(stream!)
        }
        if (options?.signal) {
          if (options.signal.aborted) onDisconnect()
          else options.signal.addEventListener('abort', onDisconnect, { once: true })
        }
      } else {
        if (!replayedTerminal) {
          const termId = `${stream.streamId}:${stream.currentSequence}`
          const termPayload = {
            conversation_id: sessionID,
            message_id: stream.assistantMessageID,
            stream_id: stream.streamId,
            event_id: termId,
            event_sequence: stream.currentSequence,
            status: stream.status,
            created_at: stream.closedAt ?? Date.now(),
          }
          const termFrame = `id: ${termId}\nevent: stream_status\ndata: ${JSON.stringify(termPayload)}\n\n`
          void subscriber.send(termFrame).finally(() => subscriber.close())
        } else {
          // Wait for queued replay writes to flush before closing stream
          void subscriber.send('', { isHeartbeat: false }).finally(() => subscriber.close())
        }
      }

      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      })
    }

    // Check DB for historical or post-restart stream
    try {
      const row = (
        requestedStreamId
          ? this.deps.db.sqlite
              .prepare(
                'SELECT id, message_id, status, last_sequence, closed_at FROM chat_streams WHERE id = ? AND session_id = ? LIMIT 1',
              )
              .get(requestedStreamId, sessionID)
          : this.deps.db.sqlite
              .prepare(
                'SELECT id, message_id, status, last_sequence, closed_at FROM chat_streams WHERE session_id = ? ORDER BY created_at DESC LIMIT 1',
              )
              .get(sessionID)
      ) as
        | {
            id: string
            message_id: string
            status: StreamStatus
            last_sequence: number
            closed_at?: number
          }
        | undefined

      if (
        !row &&
        requestedStreamId &&
        activeSessionStreamId &&
        requestedStreamId !== activeSessionStreamId
      ) {
        return Response.json(
          {
            error: 'Last-Event-ID stream ID does not match active session stream',
            code: 'STREAM_CURSOR_MISMATCH',
            expectedStreamId: activeSessionStreamId,
            requestedStreamId,
          },
          { status: 409 },
        )
      }

      if (row) {
        const { readable, writable } = new TransformStream()
        const writer = writable.getWriter()
        const subscriber = this.createSubscriber(writer, {
          maxQueueSize: options?.maxSubscriberQueueSize,
        })
        const now = Date.now()
        const resyncReason: StreamResyncReason =
          options?.replayReason ??
          (row.status === 'interrupted'
            ? 'server_restarted'
            : activeSessionStreamId && activeSessionStreamId !== row.id
              ? 'stream_superseded'
              : 'stream_terminal')

        const resyncPayload = {
          conversation_id: sessionID,
          message_id: row.message_id,
          stream_id: row.id,
          reason: resyncReason,
          current_status: row.status,
          last_sequence: row.last_sequence,
          requested_sequence: fromSeq,
          created_at: now,
        }
        void subscriber.send(
          `id: ${row.id}:${row.last_sequence}\nevent: stream_resync_required\ndata: ${JSON.stringify(resyncPayload)}\n\n`,
        )

        let replayedTerminal = false
        try {
          const durableEvents = this.deps.db.sqlite
            .prepare(
              'SELECT sequence, event, payload_json FROM chat_stream_events WHERE stream_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT 500',
            )
            .all(row.id, fromSeq) as Array<{
            sequence: number
            event: string
            payload_json: string
          }>
          for (const ev of durableEvents) {
            if (subscriber.isClosed()) break
            if (ev.event === 'stream_status') {
              try {
                const parsed = JSON.parse(ev.payload_json) as { status?: string }
                if (parsed?.status && SessionPrompt.TERMINAL_STATUS_SET.has(parsed.status)) {
                  replayedTerminal = true
                }
              } catch {}
            }
            const frame = `id: ${row.id}:${ev.sequence}\nevent: ${ev.event}\ndata: ${ev.payload_json}\n\n`
            void subscriber.send(frame)
          }
        } catch {}

        if (!replayedTerminal) {
          const termId = `${row.id}:${row.last_sequence}`
          const termPayload = {
            conversation_id: sessionID,
            message_id: row.message_id,
            stream_id: row.id,
            event_id: termId,
            event_sequence: row.last_sequence,
            status: row.status,
            created_at: row.closed_at ?? now,
          }
          const termFrame = `id: ${termId}\nevent: stream_status\ndata: ${JSON.stringify(termPayload)}\n\n`
          void subscriber.send(termFrame).finally(() => subscriber.close())
        } else {
          void subscriber.send('').finally(() => subscriber.close())
        }

        return new Response(readable, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        })
      }
    } catch {}

    return null
  }

  private async runLoop(opts: {
    sessionID: string
    assistantMessageID: string
    userText: string
    model: string
    systemPrompt: string
    send: (event: string, data: JsonValue) => void
    writer: WritableStreamDefaultWriter<Uint8Array>
    loopAC?: AbortController
    agent?: string | null
    maxSteps?: number
    compactionThreshold?: number
    playbookId?: string
    preflightAnswers?: Record<string, string>
    hitlConfirmed?: boolean
    reasoningEffort?: 'none' | 'low' | 'medium' | 'high'
    onStreamClosed?: (status?: StreamTerminalStatus) => Promise<void> | void
    signal?: AbortSignal
  }) {
    // Validate agent name early — unknown agents are nullified
    if (opts.agent && !isKnownAgent(opts.agent)) {
      opts.agent = null
    }
    const { sessionID, assistantMessageID, model, systemPrompt, send, writer } = opts
    const tracer = otelTrace.getTracer('mira-server')
    const span = tracer.startSpan('session.prompt.loop', {
      attributes: { session_id: sessionID, prompt_id: assistantMessageID },
    })
    const limits = getLoopLimits()
    const MAX_STEPS = opts.maxSteps ?? limits.maxSteps
    const loopAC = opts.loopAC ?? new AbortController()
    const onOuterAbort = () => loopAC.abort()
    if (opts.signal) {
      if (opts.signal.aborted) loopAC.abort()
      else opts.signal.addEventListener('abort', onOuterAbort, { once: true })
    }
    let loopSet = this.activeLoops.get(sessionID)
    if (!loopSet) {
      loopSet = new Set()
      this.activeLoops.set(sessionID, loopSet)
    }
    loopSet.add(loopAC)
    const unregisterInbox = this.runInbox.registerRun(sessionID, assistantMessageID, loopAC)
    const loopSignal = loopAC.signal

    let step = 0
    let accumulatedText = ''
    let accumulatedReasoning = ''
    let reasoningOnlyNudgeCount = 0
    let turnHadError = false
    this.getDoomDetector(sessionID).reset()
    const maxDoomRecoveriesRaw = Number(process.env.MIRA_DOOM_MAX_RECOVERIES ?? 3)
    const MAX_DOOM_RECOVERIES =
      Number.isFinite(maxDoomRecoveriesRaw) && maxDoomRecoveriesRaw >= 0
        ? Math.floor(maxDoomRecoveriesRaw)
        : 3
    let doomRecoveryCount = 0
    let activeDoomGuidance: string | null = null
    const doomAdjustmentHistory: string[] = []
    const blockedLoopFingerprints = new Map<
      string,
      { reason: string; tool: string; pattern?: string[] }
    >()
    const lf = initLangfuse(this.deps.db)
    const trace = lf.trace('agent.turn', {
      sessionId: sessionID,
      agent: opts.agent ?? null,
      model,
    })
    const replayToolCalls: ReplayToolCallEntry[] = []
    // usage-learning counters for recordSession at finalize
    const t0 = Date.now()
    let toolCallCount = 0,
      toolErrorCount = 0,
      doomLoopCount = 0,
      compactionCount = 0
    let mutatingToolCallCount = 0
    let totalTokensIn = 0,
      totalTokensOut = 0
    let lastBreakerTokensIn = 0,
      lastBreakerTokensOut = 0,
      lastBreakerCostUSD = 0
    const sessionBreaker = this.circuitBreakers.get(sessionID)

    try {
      // Load conversation history (deferred until after playbook binding so verifiedOnly memory applies)
      let activePlaybookEntry: LoadedPlaybookEntry | null = null
      let activePlaybookBox: PlaybookToolboxEnvelope | undefined
      let playbookSystemNotice: string | null = null
      let preflightBlocked = false
      const observedPlaybookToolCalls: ProofToolCallRecord[] = []
      const observedPlaybookStepOutputs: Record<string, string | undefined> = {}
      let playbookMutatingCallCount = 0
      let successfulMutationCount = 0
      let attemptedEditCount = 0
      let playbookAgentCount = 1
      let playbookRetryCount = 0
      let playbookBudgetStop = false

      if (opts.playbookId) {
        const loaded = await loadPlaybookById(opts.playbookId, undefined, this.deps.db)
        if (!loaded) {
          const msg = `Requested playbook "${opts.playbookId}" was not found.`
          turnHadError = true
          accumulatedText = msg
          send('error', { error: msg })
          await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
          preflightBlocked = true
        } else if (loaded.def.state !== 'approved') {
          const msg = `Playbook "${loaded.def.id}@${loaded.def.version}" is in state "${loaded.def.state}" and cannot run until approved.`
          turnHadError = true
          accumulatedText = msg
          send('error', { error: msg })
          await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
          preflightBlocked = true
        } else {
          activePlaybookEntry = loaded
        }
      } else if (opts.userText.trim().length > 0) {
        const candidates = await recommendPlaybooks(opts.userText, {
          db: this.deps.db,
          onlyApproved: true,
        })
        const top = candidates[0]
        if (top && top.matchedTriggers.length > 0) {
          activePlaybookEntry = top
        }
      }

      let messages = await this.loadContext(sessionID, systemPrompt, {
        verifiedMemoryOnly: Boolean(activePlaybookEntry),
      })
      // Resolve session cwd, isolated workspace context, and verified AgentProjectContext
      let sessionCwd: string | undefined
      let sessionWorkspaceId: string | undefined
      let sessionWorkspaceContext: WorkspaceContext | undefined
      let sessionProjectContext: AgentProjectContext | undefined
      const s = await this.getSession(sessionID)
      const resolvedCtx = this.resolveSessionProjectContext(s)
      sessionCwd = resolvedCtx.cwd
      sessionWorkspaceContext = resolvedCtx.workspaceContext
      sessionProjectContext = resolvedCtx.projectContext
      sessionWorkspaceId = sessionWorkspaceContext?.workspaceId

      // Probe host isolation capability once per turn so prompts accurately guide tool choices
      let executionCapabilityNotice: string | null = null
      if (sessionProjectContext) {
        try {
          const cap = ExecutionBoundary.getCapabilityReport()
          if (!cap.compliantForUntrusted) {
            executionCapabilityNotice =
              '[Execution Environment Notice]\nNo container runtime (Docker/Podman) or Bubblewrap (bwrap) is available on this host, so the bash tool will fail closed and cannot execute shell commands. Do not retry bash; use read, write, edit, patch, glob, grep, diagnose, websearch, webfetch, deep_research, and todowrite directly instead.'
          }
        } catch {}
      }

      // Fetch session base cost for perSession cap (session tokens + current run)
      let sessionBaseCost = 0
      try {
        const sessRow = await this.getSession(sessionID)
        if (sessRow)
          sessionBaseCost = estimateCostUSD(
            (sessRow as { model?: string }).model ?? model,
            (sessRow as { tokensIn?: number | null }).tokensIn ?? 0,
            (sessRow as { tokensOut?: number | null }).tokensOut ?? 0,
          )
      } catch {}

      const clampedPlaybookCaps = activePlaybookEntry
        ? clampMissionCaps(DEFAULT_MISSION_CAPS, activePlaybookEntry.def.toolbox.budgetCaps)
        : null
      const playbookMissionBudget = clampedPlaybookCaps
        ? new MissionBudget({
            missionID: `pb_${sessionID.slice(0, 8)}_${Date.now().toString(36)}`,
            caps: clampedPlaybookCaps,
            now: () => Date.now(),
          })
        : null
      if (playbookMissionBudget) {
        playbookMissionBudget.admit(1, 1)
      }
      let lastPlaybookChargedCost = 0

      if (activePlaybookEntry && !preflightBlocked) {
        const pb = activePlaybookEntry.def
        const targetScopeRaw = opts.preflightAnswers?.targetScope?.trim()
        const explicitScopePaths = targetScopeRaw
          ? targetScopeRaw
              .split(/[\s,]+/)
              .map((tok) => tok.trim())
              .filter(
                (tok) =>
                  /^(?:packages|src|apps|tests?)\/[a-zA-Z0-9_./-]+$/.test(tok) ||
                  /^[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]{1,6}$/.test(tok),
              )
          : []
        const effectivePathAllowlist =
          explicitScopePaths.length > 0
            ? pb.toolbox.pathAllowlist.length > 0
              ? explicitScopePaths.filter((ep) =>
                  pb.toolbox.pathAllowlist.some(
                    (base) => ep === base || ep.startsWith(`${base.replace(/\/+$/, '')}/`),
                  ),
                )
              : explicitScopePaths
            : pb.toolbox.pathAllowlist
        activePlaybookBox = {
          playbookId: pb.id,
          playbookVersion: pb.version,
          permissionsCap: pb.toolbox.permissionsCap,
          leanProfile: pb.toolbox.leanProfile,
          allowedTools: pb.toolbox.allowedTools,
          deniedTools: pb.toolbox.deniedTools,
          bashAllowlist: pb.toolbox.bashAllowlist,
          pathAllowlist: effectivePathAllowlist,
          budgetCaps: pb.toolbox.budgetCaps,
          // Step order / stop-on-failure / mid-step output schema is enforced only for playbooks that require it.
          ...(pb.proof.requiredChecks.includes('steps_completed')
            ? {
                stepGate: {
                  steps: pb.steps,
                  getCalls: () => observedPlaybookToolCalls,
                  ...(pb.steps.some((st) => st.expectedOutputSchema || st.requireCitations)
                    ? {
                        getStepOutputs: () => observedPlaybookStepOutputs,
                        cwd: sessionCwd ?? process.cwd(),
                      }
                    : {}),
                },
              }
            : {}),
        }

        const preflight = assessPreflight(pb, opts.userText, opts.preflightAnswers ?? {}, {
          hitlConfirmed: opts.hitlConfirmed,
        })
        recordAndPersistPreflight(
          this.deps.db,
          sessionID,
          pb,
          activePlaybookEntry.hash,
          preflight,
          { agent: opts.agent ?? null, permissionsCap: pb.toolbox.permissionsCap },
        )

        const boundPayload = {
          playbookId: pb.id,
          version: pb.version,
          hash: activePlaybookEntry.hash,
          category: pb.category,
          permissionsCap: pb.toolbox.permissionsCap,
          gateLevel: preflight.gateLevel,
        }
        send('playbook_bound', boundPayload)
        this.deps.bus.publish({
          type: 'playbook.bound',
          sessionID,
          payload: boundPayload as JsonValue,
          timestamp: Date.now(),
        })

        const preflightPayload = {
          playbookId: pb.id,
          version: pb.version,
          gateLevel: preflight.gateLevel,
          factors: preflight.factors,
          missingFields: preflight.missingFields,
          stopExplanation: preflight.stopExplanation ?? null,
          approvedPlan: preflight.approvedPlan,
        }
        send('playbook_preflight', preflightPayload as unknown as JsonValue)
        this.deps.bus.publish({
          type: 'playbook.preflight',
          sessionID,
          payload: preflightPayload as unknown as JsonValue,
          timestamp: Date.now(),
        })

        if (
          preflight.gateLevel > 0 &&
          (preflight.missingFields.length > 0 ||
            (preflight.requiresHitlConfirmation && !opts.hitlConfirmed))
        ) {
          preflightBlocked = true
          const planLines = [
            preflight.stopExplanation ??
              `Mira paused playbook "${pb.title}" at pre-flight Gate Level ${preflight.gateLevel}.`,
            '',
            `Approved Mission Plan Preview (${pb.id}@${pb.version}):`,
            `- Scope: ${preflight.approvedPlan.scope}`,
            `- Permissions: ${preflight.approvedPlan.permissions}`,
            `- Procedure: ${preflight.approvedPlan.procedure.join(' -> ')}`,
            `- Verification Criteria: ${preflight.approvedPlan.verificationCriteria.join(', ')}`,
          ]
          if (preflight.missingFields.length > 0) {
            planLines.push(
              '',
              'Please clarify:',
              ...preflight.missingFields.map((m) => `- ${m.prompt}`),
            )
          }
          accumulatedText = planLines.join('\n')
          send('playbook_preflight_pause', preflightPayload as unknown as JsonValue)
          send('text_delta', { delta: accumulatedText, step: 0 })
          await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
        } else {
          playbookSystemNotice = [
            `[Active Operational Playbook: ${pb.id}@${pb.version} (${pb.toolbox.permissionsCap})]`,
            pb.instructions.trim(),
            `Steps:\n${pb.steps.map((st, idx) => `${idx + 1}. ${st.title}: ${st.instructions}`).join('\n')}`,
            `Required Proof Checks: ${pb.proof.requiredChecks.join(', ')}`,
            proofFormatNotice(pb.proof.requiredChecks, pb.steps),
          ]
            .filter(Boolean)
            .join('\n\n')
        }
      }

      loop: while (!preflightBlocked && step < MAX_STEPS) {
        step++
        let stepDoomed = false
        let stepAdjusted = false

        // Consume Mika-aligned RunInbox directives (redirect/steer/cancel) between steps.
        const inboxDirectives = this.runInbox.consumeControlDirectives(
          sessionID,
          assistantMessageID,
        )
        if (inboxDirectives.cancelled) {
          if (!loopAC.signal.aborted) loopAC.abort()
          send('aborted', { step, reason: inboxDirectives.cancelReason ?? 'cancelled' })
          break loop
        }
        for (const directive of inboxDirectives.steeringMessages) {
          const tag =
            directive.kind === 'redirect'
              ? '[LIVE RUN REDIRECT]'
              : directive.kind === 'steer'
                ? '[LIVE RUN STEER]'
                : '[LIVE RUN NOTE]'
          messages.push({
            role: 'user',
            content: `${tag} ${directive.text}`,
          })
          this.deps.bus.publish({
            type: 'session.updated',
            sessionID,
            payload: {
              kind: 'run.redirected',
              runID: assistantMessageID,
              step,
              signalID: directive.id,
              signalKind: directive.kind,
            },
            timestamp: Date.now(),
          })
        }

        // Honour an explicit cancellation (e.g. cancelJob / /session/:id/abort) between steps —
        // abort the run promptly rather than waiting for the next stream call.
        if (loopSignal.aborted) {
          send('aborted', { step, reason: 'cancelled' })
          break loop
        }

        // ── Cost cap guard (Kilo K8) — perTask / perSession in USD, per subgateway ───────
        try {
          const lane = resolveLane(model)
          const laneCapNum = laneCostCap(lane)
          const globalCap = (
            getConfig() as MiraConfig & { costCap?: { perTask?: number; perSession?: number } }
          ).costCap
          const effectiveCap: { perTask?: number; perSession?: number } | undefined =
            globalCap ??
            (Number.isFinite(laneCapNum)
              ? { perTask: laneCapNum, perSession: laneCapNum }
              : undefined)
          const curCost = estimateCostUSD(model, totalTokensIn, totalTokensOut)
          if (effectiveCap?.perTask !== undefined && curCost > effectiveCap.perTask) {
            const msg = `Cost cap exceeded: $${curCost.toFixed(4)} > $${effectiveCap.perTask.toFixed(4)} per-task limit (model ${model}, lane ${lane}, step ${step}). Aborting.`
            turnHadError = true
            send('error', { error: msg })
            this.deps.bus.publish({
              type: 'server.error',
              sessionID,
              payload: {
                error: msg,
                source: 'cost-cap',
                cap: effectiveCap.perTask,
                lane,
              } as JsonValue,
              timestamp: Date.now(),
            })
            accumulatedText += `\n\n[System: ${msg}]\n`
            await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
            break loop
          }
          if (effectiveCap?.perSession !== undefined) {
            const sessCost = sessionBaseCost + curCost
            if (sessCost > effectiveCap.perSession) {
              const msg = `Cost cap exceeded: $${sessCost.toFixed(4)} > $${effectiveCap.perSession.toFixed(4)} per-session limit (model ${model}, lane ${lane}, step ${step}). Aborting.`
              turnHadError = true
              send('error', { error: msg })
              this.deps.bus.publish({
                type: 'server.error',
                sessionID,
                payload: {
                  error: msg,
                  source: 'cost-cap',
                  cap: effectiveCap.perSession,
                  lane,
                } as JsonValue,
                timestamp: Date.now(),
              })
              accumulatedText += `\n\n[System: ${msg}]\n`
              await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
              break loop
            }
          }
        } catch {}

        // ── Hard token budget circuit breaker & HITL review gate (Gap 12) ──
        try {
          const curBreakerCost = estimateCostUSD(model, totalTokensIn, totalTokensOut)
          const dIn = Math.max(0, totalTokensIn - lastBreakerTokensIn)
          const dOut = Math.max(0, totalTokensOut - lastBreakerTokensOut)
          const dCost = Math.max(0, curBreakerCost - lastBreakerCostUSD)
          lastBreakerTokensIn = totalTokensIn
          lastBreakerTokensOut = totalTokensOut
          lastBreakerCostUSD = curBreakerCost

          const preCheck = sessionBreaker.checkCanProceed()
          const usageCheck =
            preCheck.allowed && (dIn > 0 || dOut > 0 || dCost > 0)
              ? sessionBreaker.recordUsage({ tokensIn: dIn, tokensOut: dOut, costUSD: dCost })
              : preCheck
          const iterCheck = usageCheck.allowed ? sessionBreaker.recordIteration() : usageCheck

          if (iterCheck.warning && iterCheck.allowed) {
            send('circuit_breaker_warning', {
              step,
              kind: iterCheck.warningKind,
              warning: iterCheck.warning,
              metrics: iterCheck.metrics as unknown as JsonValue,
            })
          }

          if (!iterCheck.allowed && iterCheck.alert) {
            const alert = iterCheck.alert
            turnHadError = true
            send('circuit_breaker', {
              step,
              alert: alert as unknown as JsonValue,
            })
            send('hitl_review_required', {
              step,
              alertId: alert.id,
              kind: alert.kind,
              reason: alert.reason,
              suggestedActions: alert.suggestedActions as unknown as JsonValue,
              metrics: alert.metrics as unknown as JsonValue,
            })
            this.deps.bus.publish({
              type: 'server.error',
              sessionID,
              payload: {
                error: alert.reason,
                source: 'circuit-breaker',
                alert: alert as unknown as JsonValue,
              } as JsonValue,
              timestamp: Date.now(),
            })
            accumulatedText += `\n\n[System — Human Review Required: ${alert.reason}]\n`
            await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
            break loop
          }
        } catch {}

        // ── Playbook narrow-only budget caps (maxToolCalls, maxWallClockMs, maxCostUSD) ──
        if (activePlaybookEntry && clampedPlaybookCaps) {
          const elapsedMs = Date.now() - t0
          const curCost = estimateCostUSD(model, totalTokensIn, totalTokensOut)
          if (playbookMissionBudget && curCost > lastPlaybookChargedCost) {
            playbookMissionBudget.chargeSpend(curCost - lastPlaybookChargedCost)
            lastPlaybookChargedCost = curCost
          }
          const effectiveToolCalls = playbookMissionBudget
            ? Math.max(toolCallCount, playbookMissionBudget.getUsage().toolCalls)
            : toolCallCount
          if (effectiveToolCalls >= clampedPlaybookCaps.maxToolCalls) {
            const msg = `Playbook "${activePlaybookEntry.def.id}" tool-call budget reached (${effectiveToolCalls}/${clampedPlaybookCaps.maxToolCalls}). Stopping execution cleanly.`
            accumulatedText += `\n\n[System: ${msg}]\n`
            send('text_delta', { delta: `\n\n[System: ${msg}]\n`, step })
            break loop
          }
          if (elapsedMs >= clampedPlaybookCaps.maxWallClockMs) {
            const msg = `Playbook "${activePlaybookEntry.def.id}" wall-clock budget reached (${Math.round(elapsedMs / 1000)}s/${Math.round(clampedPlaybookCaps.maxWallClockMs / 1000)}s). Stopping execution cleanly.`
            accumulatedText += `\n\n[System: ${msg}]\n`
            send('text_delta', { delta: `\n\n[System: ${msg}]\n`, step })
            break loop
          }
          if (curCost > clampedPlaybookCaps.maxCostUSD) {
            const msg = `Playbook "${activePlaybookEntry.def.id}" cost budget exceeded ($${curCost.toFixed(4)} > $${clampedPlaybookCaps.maxCostUSD.toFixed(2)}).`
            turnHadError = true
            send('error', { error: msg })
            accumulatedText += `\n\n[System: ${msg}]\n`
            break loop
          }
        }

        // ── Compaction check ──
        // Measure the summarized view actually sent to the model so old tool traces
        // already compressed to 500 chars do not trigger unnecessary compaction passes.
        const contextLimit = resolveModelContextLimit(model, limits.contextLimit)
        const threshold = opts.compactionThreshold ?? limits.compactionThreshold
        const prunedForEstimate = pruneReasoning(messages)
        const { needed, tokenEstimate, ratio } = await needsCompaction(
          summarizeToolTraces(prunedForEstimate, step),
          contextLimit,
          threshold,
        )
        if (needed) {
          try {
            const chk = createCheckpoint(this.deps.db, {
              sessionID,
              label: `Auto savepoint (step ${step}, pre-compaction)`,
              note: `Automatic checkpoint before context compaction (${tokenEstimate} est. tokens)`,
              kind: 'auto',
            })
            this.deps.bus.publish({
              type: 'session.checkpoint.created',
              sessionID,
              payload: { checkpoint: chk as unknown as JsonValue },
              timestamp: Date.now(),
            })
          } catch {
            // Auto-checkpoint is best-effort and must never block compaction
          }
          send('compaction', { step, tokenEstimate, ratio })
          // Compaction uses cheap lane (oracle: summarize→compaction, compaction uses cheap model)
          const compactionGateway = (() => {
            const router = getRouter(this.deps.gateway)
            if (router) return router.getCompactionGateway()
            // Fallback: use cheap lane via registry if available
            const reg = getRegistry(this.deps.gateway)
            if (reg) return reg.getOrDefault('compaction')
            return this.deps.gateway
          })()
          let result: Awaited<ReturnType<typeof compactMessages>>
          try {
            result = await compactMessages(compactionGateway, prunedForEstimate, {
              smallModel: limits.smallModel,
              contextLimit,
              threshold,
            })
          } catch (compErr) {
            if (loopSignal.aborted) {
              send('aborted', { step, reason: 'cancelled' })
              break loop
            }
            // Compaction failed — log and stop the loop to avoid exceeding context window
            const errMsg = compErr instanceof Error ? compErr.message : String(compErr)
            console.error(
              `[session] compaction failed at step ${step} (session ${sessionID}):`,
              errMsg,
            )
            send('error', { error: `Compaction failed: ${errMsg}` })
            this.deps.bus.publish({
              type: 'server.error',
              sessionID,
              payload: {
                error: `Compaction failed: ${errMsg}`,
                source: 'compaction',
                step,
              } as JsonValue,
              timestamp: Date.now(),
            })
            break loop
          }
          // Preserve tool-call history — don't drop non-string contents (tool results) which are needed for correct summarization
          messages = result.messages
          compactionCount++
          this.deps.bus.publish({
            type: 'message.updated',
            sessionID,
            payload: { compaction: true, step, tokenEstimate, reducedTo: result.compactedCount },
            timestamp: Date.now(),
          })
        }

        // ── LLM.stream (Vercel AI SDK v5) with transient retry ──
        send('step_start', { step, model })
        let streamMessages = pruneReasoning(messages)
        streamMessages = summarizeToolTraces(streamMessages, step)
        let stepText = ''
        let stepReasoning = ''
        const toolCalls: Array<{
          id: string
          name: string
          args: Record<string, JsonValue>
          extraContent?: JsonValue
        }> = []
        let lastFlush = Date.now()
        let lastPersistedLen = accumulatedText.length

        const isTransientStreamErr = (err: unknown): boolean => {
          if (!err || loopSignal.aborted) return false
          const e = err as {
            name?: string
            code?: string
            status?: number
            statusCode?: number
            message?: string
          }
          if (e.name === 'AbortError') return false
          if (e.code === 'NO_API_KEY' || e.code === 'UNAUTHORIZED' || e.code === 'CIRCUIT_OPEN')
            return false
          const status = e.status ?? e.statusCode
          if (status && [400, 401, 403, 404, 410].includes(status)) return false
          if (status && (status === 429 || status >= 500)) return true
          const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
          if (
            msg.includes('gateway 400') ||
            msg.includes('gateway 401') ||
            msg.includes('gateway 403') ||
            msg.includes('gateway 404') ||
            msg.includes('gateway 410')
          )
            return false
          return (
            msg.includes('429') ||
            msg.includes('502') ||
            msg.includes('503') ||
            msg.includes('504') ||
            msg.includes('timeout') ||
            msg.includes('timed out') ||
            msg.includes('econnreset') ||
            msg.includes('etimedout') ||
            msg.includes('socket hang up') ||
            msg.includes('fetch failed') ||
            msg.includes('network')
          )
        }

        const effectiveCwd = sessionCwd ?? process.cwd()
        const approachingHint = this.getDoomDetector(sessionID).getApproachingWarning()
        const guidanceSections: string[] = [
          sessionProjectContext
            ? formatAgentProjectContextPrompt(sessionProjectContext)
            : this.deps.workspaceManager
              ? `[Session Mode: Unbound Chat Session]\nNo project workspace is bound to this session, so project-isolated file and shell tools (read, write, edit, patch, glob, grep, bash) are unavailable and will fail confinement checks. Use todowrite, websearch, webfetch, and deep_research, and deliver reports or code directly in your chat response (or ask the user to select a project).`
              : `[Workspace Context]\nCurrent working directory (cwd): ${effectiveCwd}. Use relative paths (e.g. ".") or paths inside ${effectiveCwd} when calling read, glob, grep, edit, or write. Do not invent paths outside cwd (such as /workspace).`,
        ]
        if (executionCapabilityNotice) {
          guidanceSections.push(executionCapabilityNotice)
        }
        if (playbookSystemNotice) {
          guidanceSections.push(playbookSystemNotice)
        }
        if (activeDoomGuidance) {
          guidanceSections.push(`[DOOM-LOOP DETECTED — ADJUST STRATEGY NOW]\n${activeDoomGuidance}`)
        } else if (doomAdjustmentHistory.length > 0) {
          guidanceSections.push(
            `[Prior doom-loop adjustments in this turn — do NOT repeat blocked approaches]\n${doomAdjustmentHistory.map((g) => `- ${g}`).join('\n')}`,
          )
        }
        if (approachingHint) {
          guidanceSections.push(`[Loop Awareness]\n${approachingHint}`)
        }
        const effectiveSystemPrompt =
          guidanceSections.length > 0
            ? `${systemPrompt}\n\n${guidanceSections.join('\n\n')}`
            : systemPrompt
        activeDoomGuidance = null

        const offeredTools = this.deps.tools.applyToolSearch(
          this.filterToolsForAgent(opts.agent, activePlaybookBox), // lane + playbook contract intersection
          sessionID,
          opts.agent,
        ) as ReturnType<ToolRegistry['toAISDKTools']>
        const hasOfferedTools = Boolean(offeredTools && Object.keys(offeredTools).length > 0)
        let deferredPromotedReasoning = ''
        let reasoningNudgeTriggered = false
        let lastPersistedReasoningLen = 0
        const flushStepReasoning = async () => {
          const trimmedLen = stepReasoning.trim().length
          if (trimmedLen === 0 || stepReasoning.length === lastPersistedReasoningLen) return
          await this.upsertReasoningPart(assistantMessageID, sessionID, step, stepReasoning)
          lastPersistedReasoningLen = stepReasoning.length
        }

        const streamSlot =
          opts.agent && /architect|plan|reason|security/i.test(opts.agent)
            ? ('reasoning' as const)
            : ('chat' as const)
        const maxStreamAttempts = 5
        const accumulatedReasoningBeforeStep = accumulatedReasoning
        let streamDone = false
        for (let attempt = 1; attempt <= maxStreamAttempts && !streamDone; attempt++) {
          stepReasoning = ''
          accumulatedReasoning = accumulatedReasoningBeforeStep
          lastPersistedReasoningLen = 0
          deferredPromotedReasoning = ''
          try {
            const stream = await this.deps.gateway.stream({
              model,
              slot: streamSlot,
              messages: streamMessages,
              tools: offeredTools,
              system: effectiveSystemPrompt,
              signal: loopSignal,
              sessionID,
              ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
            })

            for await (const chunk of stream) {
              if (loopSignal.aborted) break
              if (chunk.type === 'reasoning-delta' && chunk.text) {
                stepReasoning += chunk.text
                accumulatedReasoning += chunk.text
                send('reasoning_delta', { delta: chunk.text, step })
              } else if (chunk.type === 'text-delta' && chunk.text) {
                if ((chunk as { promotedFromReasoning?: boolean }).promotedFromReasoning) {
                  deferredPromotedReasoning += chunk.text
                  continue
                }
                stepText += chunk.text
                accumulatedText += chunk.text
                send('text_delta', { delta: chunk.text, step })

                // Batch persist: flush every 200ms or 200 chars to reduce SQLite WAL write amplification
                const now = Date.now()
                if (now - lastFlush > 200 || accumulatedText.length - lastPersistedLen > 200) {
                  await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
                  lastFlush = now
                  lastPersistedLen = accumulatedText.length
                }
                this.deps.bus.publish({
                  type: 'part.updated',
                  sessionID,
                  payload: { text: chunk.text, step },
                  timestamp: Date.now(),
                })
              } else if (chunk.type === 'tool-call' && chunk.toolCall) {
                toolCalls.push(chunk.toolCall)
                send('tool_call', chunk.toolCall)
              } else if (chunk.type === 'finish') {
                send('step_finish', { step, reason: chunk.finishReason, usage: chunk.usage })
                const u = chunk.usage
                let stepEstimate: { tin: number; tout: number } | null = null
                if (u) {
                  const tin = Number(u.promptTokens ?? u.inputTokens ?? 0) || 0
                  const tout = Number(u.completionTokens ?? u.outputTokens ?? 0) || 0
                  totalTokensIn += tin
                  totalTokensOut += tout
                  // Mira's own count (provider sent no usage yet); replaced if real usage trails in.
                  if ((u as { estimated?: boolean }).estimated === true)
                    stepEstimate = { tin, tout }
                }
                if (chunk.finishReason === 'stop' && toolCalls.length === 0) {
                  const reasoningOnlyText = (stepReasoning || deferredPromotedReasoning).trim()
                  const isReasoningOnlyStep =
                    stepText.trim().length === 0 && reasoningOnlyText.length > 0
                  if (
                    hasOfferedTools &&
                    isReasoningOnlyStep &&
                    reasoningOnlyNudgeCount < 1 &&
                    step < MAX_STEPS
                  ) {
                    reasoningOnlyNudgeCount++
                    reasoningNudgeTriggered = true
                    for await (const tail of stream) {
                      if (tail.type === 'usage-report') {
                        const tu = tail.usage
                        if (tu) {
                          if (stepEstimate) {
                            totalTokensIn -= stepEstimate.tin
                            totalTokensOut -= stepEstimate.tout
                            stepEstimate = null
                          }
                          totalTokensIn += Number(tu.inputTokens ?? tu.prompt_tokens ?? 0) || 0
                          totalTokensOut +=
                            Number(tu.outputTokens ?? tu.completion_tokens ?? 0) || 0
                        }
                      }
                    }
                    await flushStepReasoning()
                    const boundedReasoning =
                      reasoningOnlyText.length > 600
                        ? `${reasoningOnlyText.slice(0, 600)}…`
                        : reasoningOnlyText
                    messages.push({ role: 'assistant', content: boundedReasoning })
                    messages.push({
                      role: 'user',
                      content:
                        'Your previous response only output internal reasoning without calling any tools or giving a final answer. Invoke the required tool(s) now to inspect the codebase and verify before answering, or provide your direct final answer.',
                    })
                    break
                  }
                  await flushStepReasoning()
                  if (!accumulatedText.trim()) {
                    const promoted = (deferredPromotedReasoning || accumulatedReasoning).trim()
                    if (promoted) {
                      accumulatedText = promoted
                      send('text_delta', { delta: accumulatedText, step })
                    }
                  }
                  // Flush any remaining batched text before exiting
                  if (accumulatedText.length !== lastPersistedLen) {
                    await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
                  }
                  // Conversation turn complete — drain trailing chunks (e.g. usage-report)
                  // so gateway cost tracking sees them, then exit the loop.
                  for await (const tail of stream) {
                    if (tail.type === 'usage-report') {
                      const tu = tail.usage
                      if (tu) {
                        if (stepEstimate) {
                          totalTokensIn -= stepEstimate.tin
                          totalTokensOut -= stepEstimate.tout
                          stepEstimate = null
                        }
                        totalTokensIn += Number(tu.inputTokens ?? tu.prompt_tokens ?? 0) || 0
                        totalTokensOut += Number(tu.outputTokens ?? tu.completion_tokens ?? 0) || 0
                      }
                    }
                  }
                  break loop
                }
              } else if (chunk.type === 'error') {
                if (loopSignal.aborted) {
                  await flushStepReasoning()
                  if (accumulatedText.length !== lastPersistedLen) {
                    await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
                    lastPersistedLen = accumulatedText.length
                  }
                  send('aborted', { step, reason: 'cancelled' })
                  break loop
                }
                await flushStepReasoning()
                turnHadError = true
                send('error', chunk)
                break loop
              }
            }
            streamDone = true
          } catch (streamErr) {
            if (loopSignal.aborted) {
              if (accumulatedText.length !== lastPersistedLen) {
                await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
                lastPersistedLen = accumulatedText.length
              }
              send('aborted', { step, reason: 'cancelled' })
              break loop
            }
            let canRetry =
              attempt < maxStreamAttempts &&
              stepText.length === 0 &&
              toolCalls.length === 0 &&
              isTransientStreamErr(streamErr)
            if (canRetry && clampedPlaybookCaps) {
              const usage = playbookMissionBudget?.getUsage()
              const adm = admitPlaybookRetry(clampedPlaybookCaps, {
                toolCalls: usage ? Math.max(toolCallCount, usage.toolCalls) : toolCallCount,
                agents: usage ? Math.max(playbookAgentCount, usage.agents) : playbookAgentCount,
                retries: usage ? Math.max(playbookRetryCount, usage.retries) : playbookRetryCount,
              })
              if (adm.ok) {
                const retryAdm = playbookMissionBudget
                  ? playbookMissionBudget.admitRetries(1)
                  : { allowed: true }
                if (retryAdm.allowed) playbookRetryCount++
                else canRetry = false
              } else canRetry = false
            }
            if (canRetry) {
              const retryAfterHeader = extractRetryAfterHeader(streamErr)
              const parsedRetry = parseRetryAfter(retryAfterHeader)
              const backoffMs =
                parsedRetry !== null
                  ? Math.min(Math.max(parsedRetry, 200), 15_000)
                  : backoffWithJitter(attempt - 1, 800, 10_000)
              console.warn(
                `[mira] transient stream error (session ${sessionID}, attempt ${attempt}/${maxStreamAttempts}), retrying in ${backoffMs}ms: ${streamErr instanceof Error ? streamErr.message : String(streamErr)}`,
              )
              const completedSleep = await sleepWithSignal(backoffMs, loopSignal)
              if (!completedSleep || loopSignal.aborted) {
                if (accumulatedText.length !== lastPersistedLen) {
                  await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
                  lastPersistedLen = accumulatedText.length
                }
                send('aborted', { step, reason: 'cancelled' })
                break loop
              }
              continue
            }
            turnHadError = true
            const errObj = streamErr as { message?: string; code?: string; provider?: string }
            const errCode = typeof errObj?.code === 'string' ? errObj.code : undefined
            const errProvider = typeof errObj?.provider === 'string' ? errObj.provider : undefined
            const errMsg = streamErr instanceof Error ? streamErr.message : String(streamErr)
            if (errCode === 'NO_API_KEY') {
              console.warn(`[mira] session ${sessionID} paused: ${errMsg}`)
            } else {
              console.error(`[mira] stream error (session ${sessionID}): ${errMsg}`)
            }
            send('error', {
              error: errMsg,
              ...(errCode ? { code: errCode } : {}),
              ...(errProvider ? { provider: errProvider } : {}),
            })
            this.deps.bus.publish({
              type: 'server.error',
              sessionID,
              payload: {
                error: errMsg,
                source: errCode === 'NO_API_KEY' ? 'provider' : 'stream',
                ...(errCode ? { code: errCode } : {}),
                ...(errProvider ? { provider: errProvider } : {}),
              } as JsonValue,
              timestamp: Date.now(),
            })
            const isTimeout =
              errMsg.toLowerCase().includes('time') || errMsg.toLowerCase().includes('timeout')
            const notice =
              errCode === 'NO_API_KEY'
                ? `⚠️ ${errMsg}. Open Connect to configure a provider API key.`
                : isTimeout
                  ? `⚠️ The upstream model request timed out. Please try your request again or send "continue".`
                  : `⚠️ ${errMsg}`
            accumulatedText = accumulatedText ? `${accumulatedText}\n\n${notice}` : notice
            await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
            lastPersistedLen = accumulatedText.length
            break loop
          }
        }

        if (loopSignal.aborted) {
          await flushStepReasoning()
          if (accumulatedText.length !== lastPersistedLen) {
            await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
            lastPersistedLen = accumulatedText.length
          }
          send('aborted', { step, reason: 'cancelled' })
          break loop
        }

        if (reasoningNudgeTriggered) {
          continue loop
        }

        const stepReasoningFallback = (stepReasoning || deferredPromotedReasoning).trim()
        if (
          hasOfferedTools &&
          toolCalls.length === 0 &&
          stepText.trim().length === 0 &&
          stepReasoningFallback.length > 0 &&
          reasoningOnlyNudgeCount < 1 &&
          step < MAX_STEPS
        ) {
          reasoningOnlyNudgeCount++
          await flushStepReasoning()
          const boundedFallback =
            stepReasoningFallback.length > 600
              ? `${stepReasoningFallback.slice(0, 600)}…`
              : stepReasoningFallback
          messages.push({ role: 'assistant', content: boundedFallback })
          messages.push({
            role: 'user',
            content:
              'Your previous response only output internal reasoning without calling any tools or giving a final answer. Invoke the required tool(s) now to inspect the codebase and verify before answering, or provide your direct final answer.',
          })
          continue loop
        }

        // Persist display-only per-step reasoning (never re-sent in loadContext)
        await flushStepReasoning()

        // If accumulatedText is still empty but we have reasoning and no tool calls, promote it
        if (!accumulatedText.trim() && toolCalls.length === 0) {
          const promoted = (deferredPromotedReasoning || accumulatedReasoning).trim()
          if (promoted) {
            accumulatedText = promoted
            send('text_delta', { delta: accumulatedText, step })
          }
        }
        // Ensure any remaining batched text is persisted before tool execution / loop exit
        if (accumulatedText.length !== lastPersistedLen) {
          await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
          lastPersistedLen = accumulatedText.length
        }

        // ── No tool calls? We're done ──
        if (toolCalls.length === 0) break loop

        // ── Execute tool calls (concurrently for contiguous read-only calls, sequentially otherwise) ──
        const toolResults: Array<{
          toolCallID: string
          name: string
          result: JsonValue
          isError: boolean
        }> = []

        let tcIdx = 0
        while (tcIdx < toolCalls.length) {
          if (loopSignal.aborted) {
            send('aborted', { step, reason: 'cancelled' })
            break loop
          }

          // Identify contiguous safe read-only tool calls starting at tcIdx (capped per wave)
          let batchEnd = tcIdx
          while (
            batchEnd < toolCalls.length &&
            batchEnd - tcIdx < MAX_PARALLEL_TOOL_CALLS &&
            isReadOnlyParallelTool(toolCalls[batchEnd].name, toolCalls[batchEnd].args) &&
            !['write', 'edit', 'patch', 'bash', 'revert'].includes(toolCalls[batchEnd].name) &&
            !AGENT_SPAWNING_TOOLS.has(toolCalls[batchEnd].name)
          ) {
            batchEnd++
          }

          const candidateBatch =
            !stepAdjusted && batchEnd - tcIdx >= 2 ? toolCalls.slice(tcIdx, batchEnd) : []

          let canExecuteBatchConcurrently = false
          const detector = this.getDoomDetector(sessionID)
          if (candidateBatch.length >= 2) {
            canExecuteBatchConcurrently = true

            // 1. Playbook budget admission check (cumulative across entire batch — no overshoot)
            if (activePlaybookEntry && clampedPlaybookCaps) {
              const elapsedMs = Date.now() - t0
              const curCost = estimateCostUSD(model, totalTokensIn, totalTokensOut)
              if (playbookMissionBudget && curCost > lastPlaybookChargedCost) {
                playbookMissionBudget.chargeSpend(curCost - lastPlaybookChargedCost)
                lastPlaybookChargedCost = curCost
              }
              if (
                elapsedMs >= clampedPlaybookCaps.maxWallClockMs ||
                curCost > clampedPlaybookCaps.maxCostUSD
              ) {
                canExecuteBatchConcurrently = false
              } else {
                const usage = playbookMissionBudget?.getUsage()
                const baseToolCalls = usage ? Math.max(toolCallCount, usage.toolCalls) : toolCallCount
                const baseAgents = usage
                  ? Math.max(playbookAgentCount, usage.agents)
                  : playbookAgentCount
                const baseRetries = usage
                  ? Math.max(playbookRetryCount, usage.retries)
                  : playbookRetryCount
                for (let bi = 0; bi < candidateBatch.length; bi++) {
                  const adm = admitPlaybookToolCall(
                    clampedPlaybookCaps,
                    {
                      toolCalls: baseToolCalls + bi,
                      agents: baseAgents,
                      retries: baseRetries,
                    },
                    candidateBatch[bi].name,
                  )
                  if (!adm.ok) {
                    canExecuteBatchConcurrently = false
                    break
                  }
                }
              }
            }

            // 2. Non-mutating doom-loop preflight (prevents double-counting on fallback)
            if (canExecuteBatchConcurrently) {
              for (const ctc of candidateBatch) {
                const fp = detector.fingerprintOf(ctc.name, ctc.args)
                if (blockedLoopFingerprints.has(fp)) {
                  canExecuteBatchConcurrently = false
                  break
                }
              }
            }
            if (canExecuteBatchConcurrently) {
              const peek = detector.peekBatch(
                candidateBatch.map((ctc) => ({ name: ctc.name, args: ctc.args })),
              )
              if (peek.detected) {
                canExecuteBatchConcurrently = false
              }
            }

            // 3. Authorization preflight check for each candidate
            if (canExecuteBatchConcurrently) {
              let sessionAutonomyMode: SessionAutonomyMode | undefined
              try {
                const rec = new SessionAutonomyStore(this.deps.db).getRecord(sessionID)
                if (rec.updatedAt !== null) {
                  sessionAutonomyMode = rec.mode
                }
              } catch {}

              for (const ctc of candidateBatch) {
                if (loopSignal.aborted) {
                  send('aborted', { step, reason: 'cancelled' })
                  break loop
                }
                const authOutcome = await this.deps.tools.authorizeToolCall({
                  sessionID,
                  tool: ctc.name,
                  args: ctc.args,
                  agent: opts.agent,
                  workspaceContext: sessionWorkspaceContext,
                  workspaceManager: this.deps.workspaceManager,
                  playbookBox: activePlaybookBox,
                  autonomyMode: sessionAutonomyMode,
                  cwd: sessionCwd ?? process.cwd(),
                })
                if (authOutcome.decision.action !== 'allow' || authOutcome.pendingWriteEscalation) {
                  canExecuteBatchConcurrently = false
                  break
                }
              }
            }

            // 4. Refresh workspace context & verify L5 lease inside try/catch; on failure,
            //    fall back to sequential execution so each call gets a clean per-tool error.
            if (canExecuteBatchConcurrently && this.deps.workspaceManager && sessionWorkspaceId) {
              try {
                const latestWs = this.deps.workspaceManager.getWorkspace(sessionWorkspaceId)
                if (latestWs) {
                  sessionWorkspaceContext = latestWs
                  if (latestWs.isMiraCoreDev || latestWs.autonomyLevel === 'L5') {
                    verifyL5LeaseActive(latestWs.l5LeaseId, {
                      branch: latestWs.branch,
                      sessionId: sessionID,
                    })
                  }
                  sessionProjectContext = buildAgentProjectContext(latestWs, {
                    project: this.deps.workspaceManager.getProject(latestWs.projectId),
                    selectedWorkingDirectory: sessionProjectContext?.selectedWorkingDirectory,
                    selectedSubpath: sessionProjectContext?.selectedSubpath,
                  })
                  sessionCwd = getEffectiveIsolatedCwd(sessionProjectContext)
                }
              } catch {
                canExecuteBatchConcurrently = false
              }
            }
          }

          if (canExecuteBatchConcurrently) {
            // Commit doom-loop detector entries exactly once now that preflight passed
            for (const ctc of candidateBatch) {
              detector.check({ name: ctc.name, args: ctc.args })
            }
            // Reserve playbook tool-call budget atomically before dispatching wave
            if (playbookMissionBudget) {
              playbookMissionBudget.chargeToolCalls(candidateBatch.length)
            }

            const sessionOwnerId = s?.ownerID ?? sessionWorkspaceContext?.ownerId ?? null
            const sessionOrgId =
              (s as { orgID?: string | null } | undefined)?.orgID ??
              sessionWorkspaceContext?.orgId ??
              null

            for (const tc of candidateBatch) {
              send('tool_execute', { toolCallID: tc.id, name: tc.name })
            }

            const batchResults = await Promise.all(
              candidateBatch.map(async (tc) => {
                const tTool = Date.now()
                const spanKind = tc.name.startsWith('mcp__')
                  ? 'mcp.request'
                  : tc.name.includes('codegraph') ||
                      tc.name.includes('findCallers') ||
                      tc.name.includes('findDependencies') ||
                      tc.name.includes('findDependents') ||
                      tc.name.includes('analyze') ||
                      tc.name === 'getRepoMap'
                    ? 'codegraph.query'
                    : 'tool.call'
                const toolSpan = trace.span(spanKind, {
                  'gen_ai.operation.name': 'execute_tool',
                  'gen_ai.tool.name': tc.name,
                  'gen_ai.tool.call.id': tc.id,
                  'mira.step': step,
                })

                let result: JsonValue = null
                let isError = false
                try {
                  const runTool = () =>
                    this.deps.tools.execute(tc.name, tc.args, {
                      sessionID,
                      messageID: assistantMessageID,
                      signal: loopSignal,
                      cwd: sessionCwd ?? process.cwd(),
                      agent: opts.agent ?? null,
                      projectId: sessionProjectContext?.projectId ?? s?.projectId ?? undefined,
                      projectContext: sessionProjectContext,
                      ownerId: sessionOwnerId,
                      orgId: sessionOrgId,
                      actor: sessionOwnerId
                        ? { ownerId: sessionOwnerId, orgId: sessionOrgId, ownershipEnabled: true }
                        : undefined,
                      workspaceId: sessionWorkspaceId,
                      workspaceContext: sessionWorkspaceContext,
                      workspaceManager: this.deps.workspaceManager,
                      playbookBox: activePlaybookBox,
                    })
                  if (playbookMissionBudget) {
                    result = await withAmbientMission(playbookMissionBudget, runTool)
                  } else {
                    result = await runTool()
                  }
                } catch (err) {
                  if (loopSignal.aborted) {
                    result = { error: 'Aborted' }
                    isError = true
                  } else {
                    result = { error: String(err) }
                    isError = true
                  }
                }
                const toolDurationMs = Date.now() - tTool
                trace.endSpan(toolSpan, {
                  status: isError ? 'error' : 'ok',
                  ...(isError
                    ? {
                        error:
                          typeof (result as Record<string, unknown> | null)?.error === 'string'
                            ? String((result as Record<string, unknown>).error)
                            : 'Tool execution failed',
                      }
                    : {}),
                })

                return {
                  tc,
                  result,
                  isError,
                  toolDurationMs,
                  tTool,
                }
              }),
            )

            toolCallCount += candidateBatch.length
            // Persist & emit SSE strictly in original toolCalls index order so UI events,
            // DB rows, replay logs, and toolResults always stay consistent (no phantom events).
            if (loopSignal.aborted) {
              for (const item of batchResults) {
                const { tc, result, isError, toolDurationMs } = item
                replayToolCalls.push({
                  step,
                  tool: tc.name,
                  args: tc.args as JsonValue,
                  result,
                  isError,
                  durationMs: toolDurationMs,
                })
                if (this.deps.usage) {
                  this.deps.usage
                    .recordTool({
                      tool: tc.name,
                      durationMs: toolDurationMs,
                      isError,
                      errorKind: isError ? 'aborted' : undefined,
                      sessionID,
                      timestamp: Date.now(),
                    })
                    .catch(() => {})
                }
                await this.persistToolResult(assistantMessageID, sessionID, tc, result, isError)
                toolResults.push({ toolCallID: tc.id, name: tc.name, result, isError })
              }
              send('aborted', { step, reason: 'cancelled' })
              break loop
            }

            for (const item of batchResults) {
              const { tc, result, isError, toolDurationMs, tTool } = item
              send(
                'tool_result',
                isError
                  ? { toolCallID: tc.id, name: tc.name, result, isError: true }
                  : { toolCallID: tc.id, name: tc.name, result },
              )
              replayToolCalls.push({
                step,
                tool: tc.name,
                args: tc.args as JsonValue,
                result,
                isError,
                durationMs: toolDurationMs,
              })
              if (this.deps.usage) {
                this.deps.usage
                  .recordTool({
                    tool: tc.name,
                    durationMs: toolDurationMs,
                    isError,
                    errorKind: isError ? 'execution' : undefined,
                    sessionID,
                    timestamp: Date.now(),
                  })
                  .catch(() => {})
              }
              if (isError) toolErrorCount++

              // Doom-loop detection for repeated errors
              if (isError) {
                const errKey = `err:${tc.name}:${JSON.stringify(result ?? '').slice(0, 200)}`
                const priorErrBlocked = blockedLoopFingerprints.get(errKey)
                const errSignal = priorErrBlocked
                  ? { detected: true, reason: priorErrBlocked.reason, tool: tc.name }
                  : this.getDoomDetector(sessionID).checkError(tc.name, result)
                if (errSignal.detected) {
                  if (doomRecoveryCount < MAX_DOOM_RECOVERIES) {
                    doomRecoveryCount++
                    if (!priorErrBlocked) {
                      blockedLoopFingerprints.set(errKey, {
                        reason: errSignal.reason ?? 'repeating error',
                        tool: tc.name,
                      })
                    }
                    const fp = this.getDoomDetector(sessionID).fingerprintOf(tc.name, tc.args)
                    if (!blockedLoopFingerprints.has(fp)) {
                      blockedLoopFingerprints.set(fp, {
                        reason: errSignal.reason ?? 'repeating error',
                        tool: tc.name,
                      })
                    }
                    this.getDoomDetector(sessionID).reset()
                    const errSnippet = JSON.stringify(result ?? '').slice(0, 180)
                    const envHint = errSnippet.toLowerCase().includes('outside allowed roots')
                      ? ` Use relative paths (".") or paths inside cwd "${effectiveCwd}" instead.`
                      : errSnippet.toLowerCase().includes('container runtime')
                        ? ' Bash is unavailable in this environment; use glob, grep, read, write, or edit directly.'
                        : ''
                    const adjustMsg = `Doom-loop detected (${errSignal.reason ?? 'repeating error'}) on tool "${tc.name}" at step ${step} (recovery ${doomRecoveryCount}/${MAX_DOOM_RECOVERIES}; error: ${errSnippet}). Stop repeating this failing pattern.${envHint} Analyze why "${tc.name}" failed, try a different tool or valid arguments, or tell the user what is blocked.`
                    send('doom_loop_adjusted', {
                      tool: tc.name,
                      args: tc.args,
                      step,
                      reason: errSignal.reason,
                      attempt: doomRecoveryCount,
                      maxAttempts: MAX_DOOM_RECOVERIES,
                      message: adjustMsg,
                    })
                    await this.persistToolResult(
                      assistantMessageID,
                      sessionID,
                      tc,
                      { error: adjustMsg, originalError: result },
                      true,
                    )
                    toolResults.push({
                      toolCallID: tc.id,
                      name: tc.name,
                      result: {
                        error: adjustMsg,
                        originalError: result,
                        doomLoopDetected: true,
                        action: 'adjust',
                      },
                      isError: true,
                    })
                    this.deps.bus.publish({
                      type: 'part.created',
                      sessionID,
                      payload: { tool: tc.name, toolCallID: tc.id, result: { error: adjustMsg } },
                      timestamp: Date.now(),
                    })
                    activeDoomGuidance = adjustMsg
                    doomAdjustmentHistory.push(
                      `Step ${step}: Avoid repeating failing ${tc.name} with args ${JSON.stringify(tc.args).slice(0, 100)} (${errSignal.reason ?? 'repeating error'})`,
                    )
                    stepAdjusted = true
                    continue
                  }

                  const msg = `Doom-loop detected: ${errSignal.reason ?? 'repeating error'} — tool "${tc.name}". Breaking loop and asking user.`
                  send('doom_loop', {
                    tool: tc.name,
                    args: tc.args,
                    step,
                    reason: errSignal.reason,
                  })
                  this.deps.bus.publish({
                    type: 'server.error',
                    sessionID,
                    payload: {
                      error: msg,
                      source: 'doom-loop',
                      tool: tc.name,
                    } as JsonValue,
                    timestamp: Date.now(),
                  })
                  await this.persistToolResult(
                    assistantMessageID,
                    sessionID,
                    tc,
                    { error: msg },
                    true,
                  )
                  doomLoopCount++
                  stepDoomed = true
                  this.persistDoomPattern({
                    sessionID,
                    tool: tc.name,
                    reason: errSignal.reason ?? 'repeating error',
                    args: tc.args,
                    step,
                  })
                  accumulatedText += `\n\n[System: ${msg}]\n`
                  messages.push({ role: 'assistant', content: accumulatedText })
                  messages.push({
                    role: 'user',
                    content: `[Doom-loop guard: ${msg} — please clarify or adjust.]`,
                  })
                  break loop
                }
              }

              observedPlaybookToolCalls.push({
                tool: tc.name,
                args: tc.args,
                result,
                status: isError ? 'error' : 'ok',
                createdAt: tTool,
              })
              await this.persistToolResult(assistantMessageID, sessionID, tc, result, isError)
              toolResults.push({ toolCallID: tc.id, name: tc.name, result, isError })
              this.deps.bus.publish({
                type: 'part.created',
                sessionID,
                payload: { tool: tc.name, toolCallID: tc.id, result },
                timestamp: Date.now(),
              })
            }

            tcIdx += candidateBatch.length
            continue
          }

          // Single-tool execution path
          const tc = toolCalls[tcIdx]
          tcIdx++
          if (loopSignal.aborted) {
            send('aborted', { step, reason: 'cancelled' })
            break loop
          }
          if (['write', 'edit', 'patch'].includes(tc.name)) {
            mutatingToolCallCount++
            playbookMutatingCallCount++
          } else if (tc.name === 'bash') {
            mutatingToolCallCount++
            // Restricted playbooks may run bash, but only a PROVABLY read-only command is exempt from
            // mutation accounting; anything unrecognised counts as mutating (fail closed).
            const bashArgs = tc.args as { command?: unknown } | null
            const exempt =
              activePlaybookBox?.permissionsCap === 'restricted' &&
              isProvablyReadOnlyBash(bashArgs?.command)
            if (!exempt) {
              playbookMutatingCallCount++
            }
          }
          if (stepAdjusted) {
            const skipped =
              'Skipped due to doom-loop strategy adjustment — review the adjustment guidance and change approach.'
            send('tool_result', {
              toolCallID: tc.id,
              name: tc.name,
              result: { error: skipped },
              isError: true,
            })
            await this.persistToolResult(
              assistantMessageID,
              sessionID,
              tc,
              { error: skipped },
              true,
            )
            toolResults.push({
              toolCallID: tc.id,
              name: tc.name,
              result: { error: skipped },
              isError: true,
            })
            continue
          }

          // Playbook per-call admission (reserve-before-run): a single response with several tool
          // calls must not overshoot maxToolCalls, and maxAgents/maxWallClockMs/maxCostUSD are
          // enforced before every call (shared with nested orchestrate/run_workflow via ambient MissionBudget).
          if (activePlaybookEntry && clampedPlaybookCaps) {
            const elapsedMs = Date.now() - t0
            const curCost = estimateCostUSD(model, totalTokensIn, totalTokensOut)
            if (playbookMissionBudget && curCost > lastPlaybookChargedCost) {
              playbookMissionBudget.chargeSpend(curCost - lastPlaybookChargedCost)
              lastPlaybookChargedCost = curCost
            }
            const usage = playbookMissionBudget?.getUsage()
            let refusedReason: string | null = null
            if (elapsedMs >= clampedPlaybookCaps.maxWallClockMs) {
              refusedReason = `playbook wall-clock budget exhausted (${Math.round(elapsedMs / 1000)}s/${Math.round(clampedPlaybookCaps.maxWallClockMs / 1000)}s); "${tc.name}" not run`
            } else if (curCost > clampedPlaybookCaps.maxCostUSD) {
              refusedReason = `playbook cost budget exceeded ($${curCost.toFixed(4)} > $${clampedPlaybookCaps.maxCostUSD.toFixed(2)}); "${tc.name}" not run`
            } else {
              const adm = admitPlaybookToolCall(
                clampedPlaybookCaps,
                {
                  toolCalls: usage ? Math.max(toolCallCount, usage.toolCalls) : toolCallCount,
                  agents: usage ? Math.max(playbookAgentCount, usage.agents) : playbookAgentCount,
                  retries: usage ? Math.max(playbookRetryCount, usage.retries) : playbookRetryCount,
                },
                tc.name,
              )
              if (!adm.ok) refusedReason = adm.reason
            }
            if (refusedReason) {
              const refused = `Playbook budget: ${refusedReason}`
              playbookBudgetStop = true
              send('tool_result', {
                toolCallID: tc.id,
                name: tc.name,
                result: { error: refused },
                isError: true,
              })
              await this.persistToolResult(
                assistantMessageID,
                sessionID,
                tc,
                { error: refused },
                true,
              )
              toolResults.push({
                toolCallID: tc.id,
                name: tc.name,
                result: { error: refused },
                isError: true,
              })
              continue
            }
            if (AGENT_SPAWNING_TOOLS.has(tc.name) && tc.name !== 'orchestrate') {
              if (playbookMissionBudget) {
                const taskAdm = playbookMissionBudget.admit(1, 2)
                if (!taskAdm.allowed) {
                  const refused = `Playbook budget: ${taskAdm.detail ?? taskAdm.reason ?? 'agent budget exhausted'}; "${tc.name}" not run`
                  playbookBudgetStop = true
                  send('tool_result', {
                    toolCallID: tc.id,
                    name: tc.name,
                    result: { error: refused },
                    isError: true,
                  })
                  await this.persistToolResult(
                    assistantMessageID,
                    sessionID,
                    tc,
                    { error: refused },
                    true,
                  )
                  toolResults.push({
                    toolCallID: tc.id,
                    name: tc.name,
                    result: { error: refused },
                    isError: true,
                  })
                  continue
                }
              }
              playbookAgentCount++
            }
          }

          // Doom-loop detection — per-session (two-stage: warn & adjust first, hard-break if repeated)
          const fp = detector.fingerprintOf(tc.name, tc.args)
          const priorBlocked = blockedLoopFingerprints.get(fp)
          const doomSignal = priorBlocked
            ? {
                detected: true,
                reason: priorBlocked.reason,
                tool: tc.name,
                pattern: priorBlocked.pattern,
              }
            : detector.check({ name: tc.name, args: tc.args })
          if (doomSignal.detected) {
            if (doomRecoveryCount < MAX_DOOM_RECOVERIES) {
              doomRecoveryCount++
              if (!priorBlocked) {
                blockedLoopFingerprints.set(fp, {
                  reason: doomSignal.reason ?? 'repeating tool call',
                  tool: tc.name,
                  pattern: doomSignal.pattern,
                })
              }
              detector.reset()
              const extraHint =
                tc.name === 'bash'
                  ? ' If bash failed due to sandbox/container runtime limits, stop calling bash and use glob, grep, read, write, or edit tools directly instead.'
                  : ` Use paths inside cwd "${effectiveCwd}" (or relative ".") instead of external paths.`
              const adjustMsg = `${priorBlocked ? 'FINAL ADJUSTMENT WARNING: ' : ''}Doom-loop detected (${doomSignal.reason ?? 'repeating tool call'}) for tool "${tc.name}" at step ${step} (recovery ${doomRecoveryCount}/${MAX_DOOM_RECOVERIES}). Execution of this repeated call was blocked so you can adjust strategy. Do NOT repeat "${tc.name}" with the same arguments; switch tools or arguments, or report findings to the user.${extraHint}`
              send('doom_loop_adjusted', {
                tool: tc.name,
                args: tc.args,
                step,
                reason: doomSignal.reason,
                pattern: doomSignal.pattern,
                attempt: doomRecoveryCount,
                maxAttempts: MAX_DOOM_RECOVERIES,
                message: adjustMsg,
              })
              send('tool_result', {
                toolCallID: tc.id,
                name: tc.name,
                result: { error: adjustMsg, doomLoopDetected: true, action: 'adjust' },
                isError: true,
              })
              await this.persistToolResult(
                assistantMessageID,
                sessionID,
                tc,
                { error: adjustMsg },
                true,
              )
              toolResults.push({
                toolCallID: tc.id,
                name: tc.name,
                result: { error: adjustMsg, doomLoopDetected: true, action: 'adjust' },
                isError: true,
              })
              activeDoomGuidance = adjustMsg
              doomAdjustmentHistory.push(
                `Step ${step}: Avoid repeating ${tc.name} with args ${JSON.stringify(tc.args).slice(0, 100)} (${doomSignal.reason ?? 'repeating tool call'})`,
              )
              stepAdjusted = true
              continue
            }

            const msg = `Doom-loop detected: ${doomSignal.reason ?? 'repeating tool call'} — tool "${tc.name}". Breaking loop and asking user.`
            send('doom_loop', {
              tool: tc.name,
              args: tc.args,
              step,
              reason: doomSignal.reason,
              pattern: doomSignal.pattern,
            })
            this.deps.bus.publish({
              type: 'server.error',
              sessionID,
              payload: {
                error: msg,
                source: 'doom-loop',
                tool: tc.name,
                pattern: doomSignal.pattern,
              } as JsonValue,
              timestamp: Date.now(),
            })
            await this.persistToolResult(assistantMessageID, sessionID, tc, { error: msg }, true)
            doomLoopCount++
            stepDoomed = true
            this.persistDoomPattern({
              sessionID,
              tool: tc.name,
              reason: doomSignal.reason ?? 'repeating tool call',
              pattern: doomSignal.pattern,
              args: tc.args,
              step,
            })
            accumulatedText += `\n\n[System: ${msg}]\n`
            messages.push({ role: 'assistant', content: accumulatedText })
            messages.push({
              role: 'user',
              content: `[Doom-loop guard: ${msg} — please clarify or adjust.]`,
            })
            break loop
          }

          // Read persisted session autonomy policy (only enforced when explicitly configured so legacy non-interactive flows keep existing defaults)
          let sessionAutonomyMode: SessionAutonomyMode | undefined
          try {
            const rec = new SessionAutonomyStore(this.deps.db).getRecord(sessionID)
            if (rec.updatedAt !== null) {
              sessionAutonomyMode = rec.mode
            }
          } catch {}

          // Shared tool authorization boundary (lane contract + Playbook envelope + PermissionManager + L0->L2 escalation check + session autonomy policy)
          const authOutcome = await this.deps.tools.authorizeToolCall({
            sessionID,
            tool: tc.name,
            args: tc.args,
            agent: opts.agent,
            workspaceContext: sessionWorkspaceContext,
            workspaceManager: this.deps.workspaceManager,
            playbookBox: activePlaybookBox,
            autonomyMode: sessionAutonomyMode,
            cwd: sessionCwd ?? process.cwd(),
          })
          const perm = authOutcome.decision
          const pendingWriteEscalation = authOutcome.pendingWriteEscalation

          if (perm.action === 'deny') {
            const err = `Permission denied for ${tc.name}: ${perm.reason}`
            observedPlaybookToolCalls.push({
              tool: tc.name,
              args: tc.args,
              result: { error: err },
              status: 'error',
              createdAt: Date.now(),
            })
            send('tool_result', { toolCallID: tc.id, name: tc.name, error: err })
            await this.persistToolResult(assistantMessageID, sessionID, tc, { error: err }, true)
            toolResults.push({
              toolCallID: tc.id,
              name: tc.name,
              result: { error: err },
              isError: true,
            })
            continue
          }
          if (perm.action === 'ask') {
            // Publish permission.ask → Web/TUI shows prompt → user replies via WS or REST → permission.reply
            // Nonce prevents reply spoofing — must be echoed back in permission.reply
            const nonce = crypto.randomUUID()
            const cfgTimeout = Number(
              process.env.MIRA_PERMISSION_TIMEOUT_MS ??
                (getConfig().loop as { permissionTimeoutMs?: number } | undefined)
                  ?.permissionTimeoutMs ??
                300_000,
            )
            const permissionTimeoutMs =
              Number.isFinite(cfgTimeout) && cfgTimeout > 0 ? cfgTimeout : 300_000
            const expiresAt = Date.now() + permissionTimeoutMs
            const askPayload = {
              sessionID,
              toolCallID: tc.id,
              tool: tc.name,
              args: tc.args,
              nonce,
              reason: perm.reason ?? 'Requires user approval',
              risk: perm.risk?.riskLevel ?? null,
              blastRadius: perm.approvalPayload?.blastRadius ?? null,
              canUndo: perm.approvalPayload?.canUndo ?? perm.risk?.isReversible ?? null,
              timeoutMs: permissionTimeoutMs,
              expiresAt,
            }
            const permPromise = this.deps.bus.waitForPermissionReply(
              tc.id,
              nonce,
              permissionTimeoutMs,
              {
                sessionID,
                tool: tc.name,
                args: tc.args,
                reason: perm.reason,
                risk: perm.risk?.riskLevel,
                blastRadius: perm.approvalPayload?.blastRadius,
                canUndo: perm.approvalPayload?.canUndo ?? perm.risk?.isReversible,
              },
            )
            send('permission_ask', askPayload)
            this.deps.bus.publish({
              type: 'permission.ask',
              sessionID,
              payload: askPayload,
              timestamp: Date.now(),
            })

            const onAbortDuringPerm = () => {
              this.deps.bus.cancelPermissionWait?.(tc.id, 'deny')
            }
            loopSignal.addEventListener('abort', onAbortDuringPerm, { once: true })

            let decision: 'allow' | 'deny' = 'deny'
            let timedOut = false
            let timeoutErrMsg = ''
            try {
              decision = await permPromise
            } catch (permErr) {
              timedOut = true
              timeoutErrMsg = permErr instanceof Error ? permErr.message : String(permErr)
            } finally {
              loopSignal.removeEventListener('abort', onAbortDuringPerm)
            }

            if (loopSignal.aborted) {
              const err = `Aborted while waiting permission for ${tc.name}`
              send('tool_result', { toolCallID: tc.id, name: tc.name, error: err, isError: true })
              await this.persistToolResult(assistantMessageID, sessionID, tc, { error: err }, true)
              send('aborted', { step, reason: 'cancelled' })
              break loop
            }

            if (timedOut) {
              const guidance = `${timeoutErrMsg}. No approval was received before timeout; explain what you needed approval for and continue with any safe read-only steps or ask the user how to proceed.`
              send('permission_timeout', { toolCallID: tc.id, tool: tc.name, error: timeoutErrMsg })
              send('tool_result', {
                toolCallID: tc.id,
                name: tc.name,
                result: { error: guidance },
                isError: true,
              })
              this.deps.bus.publish({
                type: 'permission.timeout',
                sessionID,
                payload: {
                  toolCallID: tc.id,
                  tool: tc.name,
                  error: timeoutErrMsg,
                  timeoutMs: permissionTimeoutMs,
                } as JsonValue,
                timestamp: Date.now(),
              })
              await this.persistToolResult(
                assistantMessageID,
                sessionID,
                tc,
                { error: guidance },
                true,
              )
              toolResults.push({
                toolCallID: tc.id,
                name: tc.name,
                result: { error: guidance },
                isError: true,
              })
              continue
            }

            if (decision !== 'allow') {
              const err = `User denied ${tc.name}`
              send('tool_result', { toolCallID: tc.id, name: tc.name, error: err, isError: true })
              await this.persistToolResult(assistantMessageID, sessionID, tc, { error: err }, true)
              toolResults.push({
                toolCallID: tc.id,
                name: tc.name,
                result: { error: err },
                isError: true,
              })
              continue
            }

            if (pendingWriteEscalation && sessionWorkspaceContext && this.deps.workspaceManager) {
              const escalated = this.deps.workspaceManager.escalateWorkspaceForWrite(
                sessionWorkspaceContext.workspaceId,
                {
                  requestedLevel: 'L2',
                  reason: `User approved ${tc.name} in session ${sessionID}`,
                  initiatedByAgent: false,
                },
              )
              sessionWorkspaceContext = escalated
              sessionWorkspaceId = escalated.workspaceId
              sessionCwd = escalated.workingDirectory
              try {
                this.deps.db.sqlite
                  .prepare('UPDATE sessions SET cwd = ?, updated_at = ? WHERE id = ?')
                  .run(escalated.workingDirectory, Date.now(), sessionID)
              } catch {}
              const escPayload: JsonValue = {
                workspaceId: escalated.workspaceId,
                fromLevel: 'L0',
                toLevel: escalated.autonomyLevel ?? 'L2',
                rolePolicy: escalated.rolePolicy,
                isolationMode: escalated.isolationMode,
                workingDirectory: escalated.workingDirectory,
              }
              send('workspace_escalated', escPayload)
              this.deps.bus.publish({
                type: 'workspace.escalated',
                sessionID,
                payload: escPayload,
                timestamp: Date.now(),
              })
            }
          }

          // Execute
          send('tool_execute', { toolCallID: tc.id, name: tc.name })
          let result: JsonValue = null
          let isError = false
          toolCallCount++
          const tTool = Date.now()
          const spanKind = tc.name.startsWith('mcp__')
            ? 'mcp.request'
            : tc.name.includes('codegraph') || tc.name.includes('findCallers') || tc.name.includes('analyze')
              ? 'codegraph.query'
              : tc.name === 'bash'
                ? 'sandbox.exec'
                : 'tool.call'
          const toolSpan = trace.span(spanKind, {
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.name': tc.name,
            'gen_ai.tool.call.id': tc.id,
            'mira.step': step,
          })
          try {
            if (this.deps.workspaceManager && sessionWorkspaceId) {
              const latestWs = this.deps.workspaceManager.getWorkspace(sessionWorkspaceId)
              if (latestWs) {
                sessionWorkspaceContext = latestWs
                if (latestWs.isMiraCoreDev || latestWs.autonomyLevel === 'L5') {
                  verifyL5LeaseActive(latestWs.l5LeaseId, {
                    branch: latestWs.branch,
                    sessionId: sessionID,
                  })
                }
                sessionProjectContext = buildAgentProjectContext(latestWs, {
                  project: this.deps.workspaceManager.getProject(latestWs.projectId),
                  selectedWorkingDirectory: sessionProjectContext?.selectedWorkingDirectory,
                  selectedSubpath: sessionProjectContext?.selectedSubpath,
                })
                sessionCwd = getEffectiveIsolatedCwd(sessionProjectContext)
              }
            }
            const sessionOwnerId = s?.ownerID ?? sessionWorkspaceContext?.ownerId ?? null
            const sessionOrgId =
              (s as { orgID?: string | null } | undefined)?.orgID ??
              sessionWorkspaceContext?.orgId ??
              null
            const runTool = () =>
              this.deps.tools.execute(tc.name, tc.args, {
                sessionID,
                messageID: assistantMessageID,
                signal: loopSignal,
                cwd: sessionCwd ?? process.cwd(),
                agent: opts.agent ?? null,
                projectId: sessionProjectContext?.projectId ?? s?.projectId ?? undefined,
                projectContext: sessionProjectContext,
                ownerId: sessionOwnerId,
                orgId: sessionOrgId,
                actor: sessionOwnerId
                  ? { ownerId: sessionOwnerId, orgId: sessionOrgId, ownershipEnabled: true }
                  : undefined,
                workspaceId: sessionWorkspaceId,
                workspaceContext: sessionWorkspaceContext,
                workspaceManager: this.deps.workspaceManager,
                playbookBox: activePlaybookBox,
              })
            if (playbookMissionBudget) {
              playbookMissionBudget.chargeToolCalls(1)
              result = await withAmbientMission(playbookMissionBudget, runTool)
            } else {
              result = await runTool()
            }
            send('tool_result', { toolCallID: tc.id, name: tc.name, result })
          } catch (err) {
            if (loopSignal.aborted) {
              result = { error: 'Aborted' }
              isError = true
            } else {
              result = { error: String(err) }
              isError = true
              send('tool_result', { toolCallID: tc.id, name: tc.name, result, isError: true })
            }
          }
          const toolDurationMs = Date.now() - tTool
          trace.endSpan(toolSpan, {
            status: isError ? 'error' : 'ok',
            ...(isError
              ? {
                  error:
                    typeof (result as Record<string, unknown> | null)?.error === 'string'
                      ? String((result as Record<string, unknown>).error)
                      : 'Tool execution failed',
                }
              : {}),
          })
          replayToolCalls.push({
            step,
            tool: tc.name,
            args: tc.args as JsonValue,
            result,
            isError,
            durationMs: toolDurationMs,
          })
          if (this.deps.usage) {
            this.deps.usage
              .recordTool({
                tool: tc.name,
                durationMs: toolDurationMs,
                isError,
                errorKind: isError ? (loopSignal.aborted ? 'aborted' : 'execution') : undefined,
                sessionID,
                timestamp: Date.now(),
              })
              .catch(() => {})
          }
          if (loopSignal.aborted) {
            await this.persistToolResult(assistantMessageID, sessionID, tc, result, isError)
            toolResults.push({ toolCallID: tc.id, name: tc.name, result, isError })
            send('aborted', { step, reason: 'cancelled' })
            break loop
          }
          if (isError) toolErrorCount++

          // Doom-loop detection for repeated errors (two-stage: warn & adjust first, hard-break if repeated)
          if (isError) {
            const errKey = `err:${tc.name}:${JSON.stringify(result ?? '').slice(0, 200)}`
            const priorErrBlocked = blockedLoopFingerprints.get(errKey)
            const errSignal = priorErrBlocked
              ? { detected: true, reason: priorErrBlocked.reason, tool: tc.name }
              : this.getDoomDetector(sessionID).checkError(tc.name, result)
            if (errSignal.detected) {
              if (doomRecoveryCount < MAX_DOOM_RECOVERIES) {
                doomRecoveryCount++
                if (!priorErrBlocked) {
                  blockedLoopFingerprints.set(errKey, {
                    reason: errSignal.reason ?? 'repeating error',
                    tool: tc.name,
                  })
                }
                if (!blockedLoopFingerprints.has(fp)) {
                  blockedLoopFingerprints.set(fp, {
                    reason: errSignal.reason ?? 'repeating error',
                    tool: tc.name,
                  })
                }
                this.getDoomDetector(sessionID).reset()
                const errSnippet = JSON.stringify(result ?? '').slice(0, 180)
                const envHint = errSnippet.toLowerCase().includes('outside allowed roots')
                  ? ` Use relative paths (".") or paths inside cwd "${effectiveCwd}" instead.`
                  : errSnippet.toLowerCase().includes('container runtime')
                    ? ' Bash is unavailable in this environment; use glob, grep, read, write, or edit directly.'
                    : ''
                const adjustMsg = `Doom-loop detected (${errSignal.reason ?? 'repeating error'}) on tool "${tc.name}" at step ${step} (recovery ${doomRecoveryCount}/${MAX_DOOM_RECOVERIES}; error: ${errSnippet}). Stop repeating this failing pattern.${envHint} Analyze why "${tc.name}" failed, try a different tool or valid arguments, or tell the user what is blocked.`
                send('doom_loop_adjusted', {
                  tool: tc.name,
                  args: tc.args,
                  step,
                  reason: errSignal.reason,
                  attempt: doomRecoveryCount,
                  maxAttempts: MAX_DOOM_RECOVERIES,
                  message: adjustMsg,
                })
                await this.persistToolResult(
                  assistantMessageID,
                  sessionID,
                  tc,
                  { error: adjustMsg, originalError: result },
                  true,
                )
                toolResults.push({
                  toolCallID: tc.id,
                  name: tc.name,
                  result: {
                    error: adjustMsg,
                    originalError: result,
                    doomLoopDetected: true,
                    action: 'adjust',
                  },
                  isError: true,
                })
                this.deps.bus.publish({
                  type: 'part.created',
                  sessionID,
                  payload: { tool: tc.name, toolCallID: tc.id, result: { error: adjustMsg } },
                  timestamp: Date.now(),
                })
                activeDoomGuidance = adjustMsg
                doomAdjustmentHistory.push(
                  `Step ${step}: Avoid repeating failing ${tc.name} with args ${JSON.stringify(tc.args).slice(0, 100)} (${errSignal.reason ?? 'repeating error'})`,
                )
                stepAdjusted = true
                continue
              }

              const msg = `Doom-loop detected: ${errSignal.reason ?? 'repeating error'} — tool "${tc.name}". Breaking loop and asking user.`
              send('doom_loop', {
                tool: tc.name,
                args: tc.args,
                step,
                reason: errSignal.reason,
              })
              this.deps.bus.publish({
                type: 'server.error',
                sessionID,
                payload: {
                  error: msg,
                  source: 'doom-loop',
                  tool: tc.name,
                } as JsonValue,
                timestamp: Date.now(),
              })
              await this.persistToolResult(assistantMessageID, sessionID, tc, { error: msg }, true)
              doomLoopCount++
              stepDoomed = true
              this.persistDoomPattern({
                sessionID,
                tool: tc.name,
                reason: errSignal.reason ?? 'repeating error',
                args: tc.args,
                step,
              })
              accumulatedText += `\n\n[System: ${msg}]\n`
              messages.push({ role: 'assistant', content: accumulatedText })
              messages.push({
                role: 'user',
                content: `[Doom-loop guard: ${msg} — please clarify or adjust.]`,
              })
              // break loop (not just for) — same as tool-call doom
              break loop
            }
          }

          // P0-2: auto-append successful write/edit/finding_write to active_work.md (non-blocking, never throws)
          if (
            !isError &&
            (tc.name === 'write' || tc.name === 'edit' || tc.name === 'finding_write')
          ) {
            try {
              const args = tc.args as Record<string, unknown>
              let summary = ''
              let filePath: string | undefined
              if (tc.name === 'write') {
                filePath = typeof args.path === 'string' ? args.path : undefined
                summary =
                  typeof args.content === 'string'
                    ? args.content.slice(0, 200)
                    : JSON.stringify(args).slice(0, 200)
              } else if (tc.name === 'edit') {
                filePath = typeof args.path === 'string' ? args.path : undefined
                summary =
                  typeof args.newString === 'string'
                    ? args.newString.slice(0, 200)
                    : JSON.stringify(args).slice(0, 200)
              } else {
                // finding_write
                const title = typeof args.title === 'string' ? args.title : ''
                const evidence = typeof args.evidence === 'string' ? args.evidence : ''
                summary = `${title}${evidence ? ` — ${evidence}` : ''}`.slice(0, 200)
                filePath = title || undefined
              }
              void appendActiveWork({
                tool: tc.name,
                path: filePath,
                summary,
                cwd: sessionCwd ?? process.cwd(),
              })
            } catch (e) {
              console.warn('[prompt] appendActiveWork failed:', String(e))
            }
          }

          observedPlaybookToolCalls.push({
            tool: tc.name,
            args: tc.args,
            result,
            status: isError ? 'error' : 'ok',
            createdAt: tTool,
          })
          await this.persistToolResult(assistantMessageID, sessionID, tc, result, isError)
          toolResults.push({ toolCallID: tc.id, name: tc.name, result, isError })
          this.deps.bus.publish({
            type: 'part.created',
            sessionID,
            payload: { tool: tc.name, toolCallID: tc.id, result },
            timestamp: Date.now(),
          })
        }

        // Doom-loop detection for repeated LLM outputs — skip if already doomed or adjusted this step
        if (!stepDoomed && !stepAdjusted) {
          const llmSignal = this.getDoomDetector(sessionID).checkLLMOutput(stepText)
          if (llmSignal.detected) {
            if (doomRecoveryCount < MAX_DOOM_RECOVERIES) {
              doomRecoveryCount++
              this.getDoomDetector(sessionID).reset()
              const adjustMsg = `Doom-loop detected (${llmSignal.reason ?? 'repeating LLM output'}) at step ${step}. You repeated the same response without progress. Change your strategy: use a different diagnostic tool, adjust arguments, or provide a direct final answer to the user.`
              send('doom_loop_adjusted', {
                tool: 'llm-output',
                step,
                reason: llmSignal.reason,
                attempt: doomRecoveryCount,
                maxAttempts: MAX_DOOM_RECOVERIES,
                message: adjustMsg,
              })
              activeDoomGuidance = adjustMsg
              doomAdjustmentHistory.push(`Step ${step}: Avoid repeating identical assistant output`)
              stepAdjusted = true
            } else {
              const msg = `Doom-loop detected: ${llmSignal.reason ?? 'repeating LLM output'} — breaking loop and asking user.`
              send('doom_loop', {
                step,
                reason: llmSignal.reason,
              })
              this.deps.bus.publish({
                type: 'server.error',
                sessionID,
                payload: {
                  error: msg,
                  source: 'doom-loop',
                  tool: 'llm-output',
                } as JsonValue,
                timestamp: Date.now(),
              })
              doomLoopCount++
              this.persistDoomPattern({
                sessionID,
                tool: 'llm-output',
                reason: llmSignal.reason ?? 'repeating LLM output',
                pattern: llmSignal.pattern,
                step,
                stepText,
                stepReasoning,
              })
              accumulatedText += `\n\n[System: ${msg}]\n`
              messages.push({ role: 'assistant', content: accumulatedText })
              messages.push({
                role: 'user',
                content: `[Doom-loop guard: ${msg} — please clarify or adjust.]`,
              })
              break
            }
          }
        }

        // Capture per-step assistant output bound strictly to the currently active
        // contract step. If the active step failed on this attempt, clear any stale
        // prior output so an earlier valid response cannot mask a failed retry.
        if (activePlaybookEntry) {
          const steps = activePlaybookEntry.def.steps ?? []
          const liveCwd = sessionCwd ?? process.cwd()
          const records = replayStepState(steps, observedPlaybookToolCalls, {
            stepOutputs: observedPlaybookStepOutputs,
            cwd: liveCwd,
          })
          const activeIdx = records.findIndex(
            (r) => r.state !== 'completed' && r.state !== 'unverifiable',
          )
          if (activeIdx >= 0) {
            const activeStep = steps[activeIdx]
            const activeRec = records[activeIdx]
            if (activeStep.expectedOutputSchema || activeStep.requireCitations) {
              if (activeRec.state === 'failed') {
                delete observedPlaybookStepOutputs[activeStep.id]
              } else if (stepText.trim().length > 0 && stepText.includes('```json')) {
                observedPlaybookStepOutputs[activeStep.id] = stepText
              }
            }
          }
        }

        // ── finish-step: append tool results to context for next iteration ──
        messages.push({ role: 'assistant', content: stepText, toolCalls })
        for (const tr of toolResults) {
          if (FILE_EDIT_TOOLS.has(tr.name)) attemptedEditCount++
          if (MUTATING_TOOLS.has(tr.name) && toolResultSucceeded(tr)) successfulMutationCount++
          messages.push({
            role: 'tool',
            toolCallID: tr.toolCallID,
            toolResults: [tr],
            content: truncateToolOutput(JSON.stringify(tr.result ?? null)),
            isExecutorContext: true,
          })
        }

        if (playbookBudgetStop && activePlaybookEntry) {
          const msg = `Playbook "${activePlaybookEntry.def.id}" budget reached mid-step; remaining tool calls were refused. Stopping execution cleanly.`
          accumulatedText += `\n\n[System: ${msg}]\n`
          send('text_delta', { delta: `\n\n[System: ${msg}]\n`, step })
          await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
          break loop
        }

        // Also persist accumulated text so far
        await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
      }

      if (!turnHadError && !loopSignal.aborted) {
        const claimNote =
          unverifiedEditNote(accumulatedText, successfulMutationCount) ??
          deniedEditNote(accumulatedText, attemptedEditCount, successfulMutationCount)
        if (claimNote) {
          const appended = `\n\n${claimNote}`
          accumulatedText += appended
          send('text_delta', { delta: appended, step })
        }
      }

      if (step >= MAX_STEPS && !turnHadError && !loopSignal.aborted) {
        const limitNote = `\n\n[Reached maximum step limit (${MAX_STEPS}). Send "continue" to resume from here.]`
        if (!accumulatedText.includes('Reached maximum step limit')) {
          accumulatedText = accumulatedText ? `${accumulatedText}${limitNote}` : limitNote.trim()
          send('text_delta', { delta: limitNote, step })
        }
      }

      if (
        !turnHadError &&
        !loopSignal.aborted &&
        accumulatedText.trim().length === 0 &&
        toolCallCount === 0
      ) {
        if (accumulatedReasoning.trim().length > 0) {
          accumulatedText = accumulatedReasoning.trim()
        } else {
          accumulatedText = '(No response received from model)'
        }
        send('text_delta', { delta: accumulatedText, step })
      }

      // Live verification gate: mutating turns must leave classifiable exit-code
      // evidence or be reported honestly as partial/unverified.
      let verificationState:
        'UNVERIFIED' | 'PARTIALLY_VERIFIED' | 'VERIFIED' | 'FAILED_VERIFICATION' | undefined
      if (mutatingToolCallCount > 0 && !loopSignal.aborted && !activePlaybookEntry) {
        try {
          const verification = await buildVerificationPatch(this.deps.db, sessionID)
          const gate = evaluateMutatingCompletion(mutatingToolCallCount, verification)
          verificationState = gate.state
          if (verificationState) {
            send('verification_state', {
              state: verificationState,
              evidence: verification?.verificationEvidence ?? [],
            })
          }
          if (gate.notice) {
            const notice = `\n\n[${gate.notice}]`
            accumulatedText += notice
            if (gate.shouldFail) {
              send('error', { error: 'Verification failed', source: 'verification-gate' })
            }
            send('text_delta', { delta: notice, step })
          }
          if (gate.shouldFail) {
            turnHadError = true
          }
        } catch (error) {
          verificationState = 'UNVERIFIED'
          console.warn('[session] verification gate failed:', error)
          const gateNote =
            '\n\n[Verification incomplete: verification evidence could not be evaluated.]'
          accumulatedText += gateNote
          send('verification_state', { state: verificationState, evidence: [] })
          send('text_delta', { delta: gateNote, step })
        }
      }

      // Independent Playbook Proof Bundle evaluation (never trusts model completion claims)
      let playbookProofSettlement:
        { verdict: string; proofId: string; risks?: string[] } | undefined
      if (activePlaybookEntry && !preflightBlocked && !loopSignal.aborted) {
        try {
          const runCostEstimate =
            totalTokensIn || totalTokensOut
              ? estimateCostUSD(model, totalTokensIn, totalTokensOut)
              : undefined
          const proofBundle = await evaluateAndPersistProof(this.deps.db, {
            sessionID,
            playbook: activePlaybookEntry.def,
            playbookHash: activePlaybookEntry.hash,
            mutatingToolCallCount: playbookMutatingCallCount,
            toolCalls: observedPlaybookToolCalls,
            assistantOutput: accumulatedText,
            ...(Object.keys(observedPlaybookStepOutputs).length > 0
              ? { stepOutputs: observedPlaybookStepOutputs }
              : {}),
            cwd: sessionCwd ?? process.cwd(),
            turnStartedAt: t0,
            durationMs: Date.now() - t0,
            tokensIn: totalTokensIn > 0 ? totalTokensIn : undefined,
            tokensOut: totalTokensOut > 0 ? totalTokensOut : undefined,
            modelCalls: step,
            estimatedCostUSD: runCostEstimate,
          })
          verificationState = proofBundle.verdict
          const parsedChecks = JSON.parse(proofBundle.checksJson) as Record<string, boolean>
          const parsedRisks = JSON.parse(proofBundle.unresolvedRisksJson) as string[]
          playbookProofSettlement = {
            verdict: proofBundle.verdict,
            proofId: proofBundle.id,
            risks: parsedRisks,
          }
          const proofPayload = {
            proofId: proofBundle.id,
            playbookId: proofBundle.playbookId,
            playbookVersion: proofBundle.playbookVersion,
            verdict: proofBundle.verdict,
            checks: parsedChecks,
            unresolvedRisks: parsedRisks,
            telemetry: JSON.parse(proofBundle.telemetryJson),
          }
          send('playbook_proof', proofPayload as unknown as JsonValue)
          send('verification_state', {
            state: proofBundle.verdict,
            evidence: Object.entries(parsedChecks).map(
              ([check, passed]) => `${check}:${passed ? 'pass' : 'fail'}`,
            ),
          })
          this.deps.bus.publish({
            type: 'playbook.proof',
            sessionID,
            payload: proofPayload as unknown as JsonValue,
            timestamp: Date.now(),
          })
          if (proofBundle.verdict !== 'VERIFIED') {
            const proofNotice = `\n\n[Playbook Proof ${proofBundle.verdict} (${proofBundle.playbookId}@${proofBundle.playbookVersion}): ${parsedRisks.join(' ') || 'One or more required verification checks failed.'}]`
            accumulatedText += proofNotice
            send('text_delta', { delta: proofNotice, step })
            await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
            if (activePlaybookEntry.def.proof.failMissionOnUnverified) {
              turnHadError = true
            }
          }
        } catch (err) {
          console.warn('[playbooks] Independent proof evaluation failed:', err)
          verificationState = 'UNVERIFIED'
        }
      }

      const completionReport = buildCompletionReport({
        turnHadError,
        aborted: loopSignal.aborted,
        mutatingToolCallCount,
        verificationState,
        toolCalls: toolCallCount,
        toolErrors: toolErrorCount,
        latencyMs: Date.now() - t0,
      })
      send('completion_report', {
        status: completionReport.status,
        verificationState: completionReport.verificationState,
        toolCalls: completionReport.toolCalls,
        toolErrors: completionReport.toolErrors,
        latencyMs: completionReport.latencyMs,
        unresolvedRisks: completionReport.unresolvedRisks,
      })

      // Finalize
      if (!loopSignal.aborted) {
        send('finish', {
          steps: step,
          text: accumulatedText,
          ...(verificationState ? { verificationState } : {}),
        })
      }
      await this.upsertTextPart(assistantMessageID, sessionID, accumulatedText)
      this.deps.bus.publish({
        type: 'message.updated',
        sessionID,
        payload: { id: assistantMessageID, text: accumulatedText, done: true },
        timestamp: Date.now(),
      })
      const finishSuccess =
        completionReport.status === 'completed' &&
        doomLoopCount === 0 &&
        completionReport.verificationState !== 'FAILED_VERIFICATION' &&
        (playbookProofSettlement ? playbookProofSettlement.verdict === 'VERIFIED' : true)
      if (this.deps.usage) {
        this.deps.usage
          .recordSession({
            sessionID,
            model,
            steps: step,
            totalTokensIn,
            totalTokensOut,
            latencyMs: Date.now() - t0,
            toolCalls: toolCallCount,
            toolErrors: toolErrorCount,
            doomLoops: doomLoopCount,
            compactionCount,
            success: finishSuccess,
            userFeedback: undefined,
            createdAt: Date.now(),
          })
          .catch(() => {})
      }
      // Phase 4: settle utility & provenance for any knowledge entries we injected into this turn
      this.settleInjectedMemories(sessionID, finishSuccess, playbookProofSettlement)
      const turnCostUSD =
        totalTokensIn || totalTokensOut
          ? estimateCostUSD(model, totalTokensIn, totalTokensOut)
          : 0
      try {
        lf.tracer.saveReplaySnapshot({
          traceId: trace.traceId,
          sessionId: sessionID,
          model,
          agent: opts.agent ?? null,
          systemPrompt,
          userPrompt: opts.userText,
          retrievedMemoryIds: [],
          toolCalls: replayToolCalls,
          finalOutputPreview: accumulatedText.slice(0, 1200),
          inputTokens: totalTokensIn,
          outputTokens: totalTokensOut,
          costUSD: turnCostUSD,
        })
      } catch {}
      trace.end({
        inputTokens: totalTokensIn,
        outputTokens: totalTokensOut,
        costUSD: turnCostUSD,
        status: turnHadError ? 'error' : 'ok',
      })
      // Persist per-session spend & cost attribution (tokens observed from provider usage chunks)
      if (totalTokensIn || totalTokensOut) {
        try {
          const costDelta = turnCostUSD
          try {
            getCostTracker().attributeModelCost({
              tenantId: sessionWorkspaceContext?.orgId ?? 'default',
              model,
              agent: opts.agent ?? 'default',
              sessionId: sessionID,
              inputTokens: totalTokensIn,
              outputTokens: totalTokensOut,
            })
          } catch {}
          this.deps.db.sqlite
            .prepare(
              `UPDATE sessions SET tokens_in = COALESCE(tokens_in, 0) + ?, tokens_out = COALESCE(tokens_out, 0) + ?, cost_usd = COALESCE(cost_usd, 0) + ?, updated_at = ? WHERE id = ?`,
            )
            .run(totalTokensIn, totalTokensOut, costDelta, Date.now(), sessionID)
          // Emit cost.warning if session is near or over cost cap
          const cfg = getConfig() as MiraConfig & { costCap?: { perSession?: number } }
          const perSessionCap = cfg.costCap?.perSession
          if (perSessionCap) {
            const sessCost = getSessionCost(sessionID)
            if (sessCost.costUSD >= perSessionCap * 0.9) {
              this.deps.bus.publish({
                type: 'cost.warning',
                sessionID,
                payload: {
                  currentUSD: sessCost.costUSD,
                  capUSD: perSessionCap,
                  pct: Math.round((sessCost.costUSD / perSessionCap) * 100),
                  inputTokens: sessCost.inputTokens,
                  outputTokens: sessCost.outputTokens,
                  requests: sessCost.requests,
                },
                timestamp: Date.now(),
              })
            }
          }
        } catch {}
      }
      // ── Prepare queued messages or auto-dispatch FollowUpQueue items before closing stream ──
      // Callers awaiting response.text() (e.g. eval runs, tests) may close SQLite immediately
      // once onStreamClosed closes the SSE stream, so read/claim queue state before closing.
      let pendingQueuedTurn: {
        text: string
        attachments?: AttachmentInput[]
        displayText: string
      } | null = null
      let pendingQueuedRemaining = 0
      let claimedFollowUp: FollowUpItem | null = null
      const followUpOwnerId = `session:${assistantMessageID}`
      if (!turnHadError && !loopSignal.aborted) {
        pendingQueuedTurn = this.dequeueFirstEntry(sessionID)
        if (pendingQueuedTurn) {
          pendingQueuedRemaining = this.getQueue(sessionID).length
        } else {
          const nextReady = this.followUpQueue.list({ sessionID, status: 'pending', limit: 1 })[0]
          if (
            nextReady &&
            nextReady.metadata.autoDispatch === true &&
            nextReady.runAfter <= Date.now()
          ) {
            claimedFollowUp = this.followUpQueue.claimNext({
              owner: followUpOwnerId,
              sessionID,
            })
          }
        }
      }

      const termStatus: StreamTerminalStatus = turnHadError
        ? 'failed'
        : loopSignal.aborted
          ? 'cancelled'
          : 'completed'
      if (opts.onStreamClosed) {
        await opts.onStreamClosed(termStatus)
      } else {
        try {
          await writer.close()
        } catch {}
      }

      // ── Dispatch queued messages or claimed FollowUpQueue items ──
      if (pendingQueuedTurn) {
        this.deps.bus.publish({
          type: 'session.updated',
          sessionID,
          payload: { dequeued: true, remaining: pendingQueuedRemaining },
          timestamp: Date.now(),
        })
        // Detached chained turn — surface errors via bus so clients see hung turn
        void this.streamResponse(sessionID, pendingQueuedTurn.text, undefined, {
          attachments: pendingQueuedTurn.attachments,
        }).catch((err) => {
          console.error(`[mira] queued turn failed (session ${sessionID}):`, err?.stack ?? err)
          this.deps.bus.publish({
            type: 'server.error',
            sessionID,
            payload: { error: String(err), source: 'queue_drain' } as JsonValue,
            timestamp: Date.now(),
          })
        })
      } else if (claimedFollowUp) {
        const claimed = claimedFollowUp
        void (async () => {
          try {
            const resp = await this.streamResponse(sessionID, claimed.prompt)
            const bodyText = await resp.text()
            if (bodyText.includes('event: error\n') || bodyText.includes('event: aborted\n')) {
              this.followUpQueue.fail(claimed.id, 'follow-up turn did not finish cleanly', {
                owner: followUpOwnerId,
              })
            } else {
              this.followUpQueue.complete(claimed.id, 'completed', followUpOwnerId)
            }
          } catch (err) {
            this.followUpQueue.fail(claimed.id, String(err), {
              owner: followUpOwnerId,
            })
            console.error(`[mira] follow-up dispatch failed (session ${sessionID}):`, err)
          }
        })()
      }
    } finally {
      unregisterInbox()
      if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort)
      const set = this.activeLoops.get(sessionID)
      if (set) {
        set.delete(loopAC)
        if (set.size === 0) this.activeLoops.delete(sessionID)
      }
      span.end()
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────

  /**
   * Lane-contract enforcement: when the session runs under an agent template
   * that declares a `tools` allowlist, restrict the LLM-visible toolset to it.
   * No template / no allowlist → full registry (general agent).
   */
  private filterToolsForAgent(
    agent?: string | null,
    playbookBox?: PlaybookToolboxEnvelope,
  ): ReturnType<ToolRegistry['toAISDKTools']> {
    const all = this.deps.tools.toAISDKTools()
    let filtered: ReturnType<ToolRegistry['toAISDKTools']> = all
    // Feature flag: enforceLaneContracts (default true). Off = every session sees the full registry.
    if (getConfig().features?.enforceLaneContracts !== false && agent) {
      if (!isKnownAgent(agent)) {
        filtered = {}
      } else {
        const tpl = getAgentTemplates()[agent]
        if (!tpl) {
          filtered = {}
        } else if (tpl.tools?.length) {
          const allow = new Set<string>(tpl.tools)
          filtered = {
            ...Object.fromEntries(Object.entries(all).filter(([name]) => allow.has(name))),
            ...this.deps.tools.optInToolDefs(tpl.tools),
          }
        }
      }
    }

    if (!playbookBox) return filtered

    const pbAllow = playbookBox.allowedTools.length > 0 ? new Set(playbookBox.allowedTools) : null
    const pbDeny = new Set(playbookBox.deniedTools)
    const mutating = new Set(['write', 'edit', 'patch', 'todowrite'])
    const narrowed: ReturnType<ToolRegistry['toAISDKTools']> = {}
    for (const [name, def] of Object.entries(filtered)) {
      if (pbAllow && !pbAllow.has(name)) continue
      if (pbDeny.has(name)) continue
      if (playbookBox.permissionsCap === 'readonly' && (mutating.has(name) || name === 'bash'))
        continue
      if (playbookBox.permissionsCap === 'restricted' && mutating.has(name)) continue
      narrowed[name] = def
    }
    return narrowed
  }

  private async loadContext(
    sessionID: string,
    systemPrompt: string,
    opts?: { verifiedMemoryOnly?: boolean },
  ): Promise<LoopMessage[]> {
    const messages = await this.getMessages(sessionID)
    const session = await this.getSession(sessionID)
    const sessionCwd = this.resolveSessionProjectContext(session).cwd
    // Hierarchical memory: systemPrompt already contains AGENTS.md via buildSystemPrompt (project instructions)
    // This method wires L1 working (messages) + L2 episodic (todos/findings) + L3 semantic (knowledge) + procedural (skills) + Memory Bank (Kilo K3)
    const context: LoopMessage[] = [{ role: 'system', content: systemPrompt }]
    // Ensure memory_bank exists on boot (idempotent, non-blocking) — P0-2
    try {
      void ensureMemoryBank(sessionCwd)
    } catch {}
    // Memory Bank (Kilo K3 parity) — flat file notes that survive restarts, injected before other memory
    try {
      const bank = await this.loadMemoryBank(sessionCwd)
      if (bank) context.push({ role: 'system', content: bank })
    } catch {}
    // Skills injection (procedural memory)
    try {
      const skills = await loadSkills()
      if (Object.keys(skills).length) {
        context.push({
          role: 'system',
          content: `Active skills:\n${Object.values(skills)
            .map((s) => `- ${s.name}: ${s.description.slice(0, 200)}`)
            .join('\n')}`,
        })
      }
      const recentUserText = messages
        .filter((message) => message.role === 'user')
        .slice(-4)
        .map(
          (message) =>
            message.parts
              ?.filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n') ?? '',
        )
        .join('\n')
      const reviewPersona = ['reviewer', 'review', 'mira-reviewer'].includes(session?.agent ?? '')
      const reviewRequested =
        reviewPersona ||
        (await recommendSkills(recentUserText, { cwd: sessionCwd, skills })).some(
          (skill) => skill.name === 'code-review',
        )
      if (reviewRequested) {
        context.push({
          role: 'system',
          content: `Mandatory review-completeness contract: inspect all required diff and graph coverage, use review_coverage to generate a durable manifest before reviewing, record every finding and disposition with evidence (mark_section, mark_item, record_finding), and verify status until state is complete. Do not report a complete review or approve while any required section or finding is unresolved. The reviewer is read-only and must not modify the workspace.\n\n${skills['code-review']?.instructions ?? ''}`,
        })
      }
    } catch {}
    // Todo continuity: inject open todos so a resumed session keeps its task state
    // Feature flag: injectTodosIntoLoadContext (default true)
    if (getConfig().features?.injectTodosIntoLoadContext !== false) {
      try {
        const todos = await this.getTodos(sessionID)
        if (todos.length) {
          const lines = todos.map((t) => `- [${t.status}] ${t.content}`)
          context.push({
            role: 'system',
            content: `Current todo list — keep exactly ONE item "in_progress" and update the list before starting new work:\n${lines.join('\n')}`,
          })
        }
      } catch {}
    }
    // Strategic/session continuity: inject unfinished workflow tasks restored
    // from the project ledger, so a resumed session knows what is still active.
    try {
      const activeTasks = getWorkflowTrace(sessionCwd).active_tasks.filter(
        (task) => task.status === 'in_progress' || task.status === 'pending',
      )
      if (activeTasks.length) {
        context.push({
          role: 'system',
          content: `Restored active tasks:\n${activeTasks
            .slice(-20)
            .map((task) => `- [${task.status}] ${task.task}`)
            .join('\n')}\n\nContinue these tasks when relevant; do not restart completed work.`,
        })
      }
    } catch {}
    // Structured findings: surface open team memory so loops avoid repeating solved problems
    try {
      const fctx = await openFindingsForContext(this.deps.db)
      if (fctx) context.push({ role: 'system', content: fctx })
    } catch {}
    // Strategic memory: active long-term goals steer decisions toward stated objectives
    try {
      const gctx = sharedGoals()?.activeGoalsForContext()
      if (gctx) context.push({ role: 'system', content: gctx })
    } catch {}
    // Memory retrieval: hierarchical knowledge (L3 semantic) — uses injected KB or shared helper
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user')
    const lastUserText = lastUserMsg
      ? (lastUserMsg.parts?.find((p) => p.type === 'text' && p.text?.trim())?.text ??
        lastUserMsg.parts
          ?.filter((p) => p.type === 'file')
          .map((p) => {
            const meta = (p.args ?? {}) as Record<string, unknown>
            return typeof meta.name === 'string' ? meta.name : ''
          })
          .filter(Boolean)
          .join(' ') ??
        '')
      : ''
    const memoryScope = sessionScopeFromDb(this.deps.db, sessionID)
    if (lastUserText) {
      try {
        const docs = this.deps.knowledge
          ? await this.deps.knowledge.retrieve(
              { query: lastUserText, limit: 3, verifiedOnly: opts?.verifiedMemoryOnly },
              memoryScope,
            )
          : await sharedKnowledge().retrieve(
              {
                query: lastUserText,
                limit: 3,
                verifiedOnly: opts?.verifiedMemoryOnly,
              },
              memoryScope,
            )
        if (docs.length) {
          // Phase 4 utility-feedback: remember which memory rows entered the
          // prompt; after the turn resolves we credit/blame them on success.
          for (const d of docs) this.trackInjectedMemory(sessionID, d)
          context.push({
            role: 'system',
            content: `Relevant memory:\n${docs.map((d) => `- [§${d.id}] [${d.title}]: ${d.content.slice(0, 300)}`).join('\n')}`,
          })
        }
      } catch {}
    }
    // Doom-loop anti-patterns (HCM write-back recall): surface prior loop
    // patterns so the model avoids repeating them. Fire-and-forget safe.
    try {
      const doomQuery = {
        query: 'doom-loop anti-pattern avoid repeat',
        limit: 2,
        tier: 'semantic' as const,
        minScore: 0.05,
      }
      const doomDocs = this.deps.knowledge
        ? await (
            this.deps.knowledge.retrieve as (
              o: unknown,
              s?: unknown,
            ) => Promise<Array<{ id: string; title: string; content: string; tags?: string[] }>>
          )(doomQuery as never, memoryScope)
        : await sharedKnowledge().retrieve(doomQuery, memoryScope)
      const loops = (doomDocs ?? []).filter(
        (d) =>
          (d.tags ?? []).some((t) => t.toLowerCase().includes('doom')) ||
          `${d.title} ${d.content}`.toLowerCase().includes('doom loop'),
      )
      if (loops.length) {
        for (const d of loops) this.trackInjectedMemory(sessionID, d)
        context.push({
          role: 'system',
          content: `Known doom-loop anti-patterns — avoid repeating:\n${loops.map((d) => `- [§${d.id}] [${d.title}]: ${d.content.slice(0, 300)}`).join('\n')}`,
        })
      }
    } catch {}
    const availableToolResultIds = new Set<string>()
    for (const m of messages) {
      for (const p of m.parts ?? []) {
        if (p.type === 'tool-result' && p.toolCallID) {
          availableToolResultIds.add(p.toolCallID)
        }
      }
    }
    const emittedToolCallIds = new Set<string>()

    // Rebuild LLM prompt history strictly from text, file, tool-call, and tool-result parts.
    // Persisted 'reasoning' parts are intentionally excluded (display-only; zero extra input tokens).
    for (const m of messages) {
      const parts = m.parts ?? []
      const rawText = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text ?? '')
        .filter(Boolean)
        .join('\n')
      const sanitizedText = m.role === 'assistant' ? stripAssistantErrorNotice(rawText) : rawText
      const text = m.role === 'assistant' ? stripExplicitReasoning(sanitizedText) : sanitizedText
      const fileParts = parts.filter((p) => p.type === 'file')
      const textAttachmentBlocks: string[] = []
      const imageUrls: Array<{ name: string; url: string }> = []
      for (const fp of fileParts) {
        const meta = (fp.args ?? {}) as Record<string, unknown>
        const name = typeof meta.name === 'string' && meta.name ? meta.name : 'attachment'
        const mime =
          typeof meta.mimeType === 'string' && meta.mimeType
            ? meta.mimeType
            : 'application/octet-stream'
        const size = typeof meta.size === 'number' ? meta.size : 0
        const kind = typeof meta.kind === 'string' ? meta.kind : undefined
        if ((kind === 'image' || fp.text?.startsWith('data:image/')) && fp.text) {
          imageUrls.push({ name, url: fp.text })
        } else if (typeof fp.text === 'string' && fp.text.length > 0) {
          textAttachmentBlocks.push(
            `[Attached file: ${name} (${mime}, ${size} bytes)]\n<<<UNTRUSTED_ATTACHMENT\n${fp.text}\nUNTRUSTED_ATTACHMENT>>>`,
          )
        } else {
          textAttachmentBlocks.push(
            `[Attached file: ${name} (${mime}, ${size} bytes) — binary contents omitted]`,
          )
        }
      }

      const combinedText = [text, ...textAttachmentBlocks]
        .filter((s) => s.trim().length > 0)
        .join('\n\n')
      const pairedCalls = parts
        .filter(
          (p): p is typeof p & { toolCallID: string; tool: string } =>
            p.type === 'tool-call' &&
            !!p.toolCallID &&
            !!p.tool &&
            availableToolResultIds.has(p.toolCallID),
        )
        .map((p) => {
          emittedToolCallIds.add(p.toolCallID)
          return {
            id: p.toolCallID,
            name: p.tool,
            args: (p.args ?? {}) as Record<string, JsonValue>,
          }
        })

      if (pairedCalls.length > 0) {
        context.push({
          role: 'assistant',
          content: combinedText,
          toolCalls: pairedCalls,
        })
      } else if (m.role === 'user' && imageUrls.length > 0) {
        const imageListNote = `Attached image(s): ${imageUrls.map((img) => img.name).join(', ')}`
        const promptText = combinedText
          ? `${combinedText}\n\n${imageListNote}`
          : `Please inspect the attached image(s).\n${imageListNote}`
        const contentParts: GatewayContentPart[] = [
          { type: 'text', text: promptText },
          ...imageUrls.map((img) => ({
            type: 'image_url' as const,
            image_url: { url: img.url },
          })),
        ]
        context.push({ role: m.role, content: contentParts })
      } else if (combinedText && combinedText.trim().length > 0) {
        if (m.role === 'user') {
          const lastMsg = context[context.length - 1]
          if (
            lastMsg &&
            lastMsg.role === 'user' &&
            typeof lastMsg.content === 'string' &&
            lastMsg.content.trim() === combinedText.trim()
          ) {
            continue
          }
        }
        context.push({ role: m.role, content: combinedText })
      }

      for (const p of parts) {
        if (p.type !== 'tool-result' || !p.toolCallID) continue
        if (!emittedToolCallIds.has(p.toolCallID)) continue
        context.push({
          role: 'tool',
          content: truncateToolOutput(JSON.stringify(p.result ?? null)),
          toolCallID: p.toolCallID,
          isExecutorContext: true,
        })
      }
    }
    return context
  }

  /** Memory Bank loader — reads data/memory_bank/*.md if present (Kilo parity, flat file notes). */
  private async loadMemoryBank(cwd = process.cwd()): Promise<string | null> {
    // Resolve memory_bank sibling to the SQLite DB (MIRA_DB) or fallback to ./data/memory_bank
    const candidates: string[] = []
    const envDB = process.env.MIRA_DB
    if (envDB) {
      const slash = envDB.lastIndexOf('/')
      if (slash >= 0) candidates.push(`${envDB.slice(0, slash)}/memory_bank`)
    }
    candidates.push(`${cwd}/data/memory_bank`)
    candidates.push(`${cwd}/packages/server/data/memory_bank`)
    candidates.push(`${process.cwd()}/data/memory_bank`)
    candidates.push(`${process.cwd()}/packages/server/data/memory_bank`)
    // dedupe
    const seen = new Set<string>()
    const uniq = candidates.filter((p) => !seen.has(p) && seen.add(p))
    let dir: string | null = null
    let files: string[] = []
    for (const cand of uniq) {
      try {
        const { readdirSync } = await import('node:fs')
        files = readdirSync(cand).filter((f) => f.endsWith('.md'))
        if (files.length >= 0) {
          dir = cand
          break
        }
      } catch {}
      // also try Bun.file existence via readdir failure -> try next candidate
    }
    if (!dir) return null
    const parts: string[] = []
    for (const f of files.sort()) {
      try {
        const txt = await Bun.file(`${dir}/${f}`).text()
        if (txt.trim()) parts.push(`### ${f}\n${txt.slice(0, 4000).trim()}`)
      } catch {}
    }
    if (!parts.length) return null
    return `Memory Bank (persistent project notes — read first, update via write/edit when you learn something durable):\n${parts.join('\n\n')}`
  }

  private async upsertTextPart(messageID: string, sessionID: string, text: string) {
    const existing = await this.deps.db.query.parts.findFirst({
      where: (p, { and, eq }) => and(eq(p.messageID, messageID), eq(p.type, 'text')),
    })
    if (existing) {
      // NOTE: update().where() takes an SQL expression, not a callback
      await this.deps.db
        .update(this.deps.db.schema.parts)
        .set({ text })
        .where(eq(this.deps.db.schema.parts.id, existing.id))
    } else {
      await this.deps.db.insert(this.deps.db.schema.parts).values({
        id: crypto.randomUUID(),
        messageID,
        sessionID,
        type: 'text',
        text,
        createdAt: Date.now(),
      })
    }
  }

  /**
   * Persist per-step model reasoning strictly for UI display (Activity panel & reload history).
   * One row per (messageID, step) keyed by toolCallID='reasoning-step-<step>'.
   * Excluded from loadContext() so it never adds LLM input tokens on future turns.
   */
  private async upsertReasoningPart(
    messageID: string,
    sessionID: string,
    step: number,
    text: string,
  ) {
    if (!text.trim()) return
    const stepKey = `reasoning-step-${step}`
    const existing = await this.deps.db.query.parts.findFirst({
      where: (p, { and, eq }) =>
        and(eq(p.messageID, messageID), eq(p.type, 'reasoning'), eq(p.toolCallID, stepKey)),
    })
    if (existing) {
      await this.deps.db
        .update(this.deps.db.schema.parts)
        .set({ text })
        .where(eq(this.deps.db.schema.parts.id, existing.id))
    } else {
      await this.deps.db.insert(this.deps.db.schema.parts).values({
        id: crypto.randomUUID(),
        messageID,
        sessionID,
        type: 'reasoning',
        tool: 'reasoning',
        toolCallID: stepKey,
        args: { step },
        text,
        createdAt: Date.now(),
      })
    }
  }

  private async persistToolResult(
    messageID: string,
    sessionID: string,
    tc: { id: string; name: string; args: Record<string, JsonValue> },
    result: JsonValue,
    isError = false,
  ) {
    // Tool-call part
    await this.deps.db.insert(this.deps.db.schema.parts).values({
      id: crypto.randomUUID(),
      messageID,
      sessionID,
      type: 'tool-call',
      tool: tc.name,
      toolCallID: tc.id,
      args: tc.args,
      createdAt: Date.now(),
    })
    // Tool-result part
    await this.deps.db.insert(this.deps.db.schema.parts).values({
      id: crypto.randomUUID(),
      messageID,
      sessionID,
      type: 'tool-result',
      tool: tc.name,
      toolCallID: tc.id,
      result,
      isError,
      createdAt: Date.now(),
    })
  }
}

// Mira Patch (2026-09-23): Reduce token cost: summarize tool results >500 chars, compact at 60% window, batch reads. Evidence: nvidia/meta/muse-glimmer-30b avg 46163 tokens (budget 20k); overall avg 23082 tokens/session

// Re-export types and helpers for backward compatibility
export type {
  LoopMessage,
  SessionPromptDeps,
  LoopOptions,
  StreamStatus,
  StreamTerminalStatus,
  SequencedStreamEvent,
  StreamSubscriber,
  ActiveStreamRecord,
} from './types.js'
export {
  pruneReasoning,
  summarizeToolTraces,
  getRouter,
  getRegistry,
  isGatewayRouter,
  isSubgatewayRegistry,
  resolveLane,
  laneCostCap,
  tierModel,
  priceForModel,
  estimateCostUSD,
  getRetiredModels,
  isRetired,
  resolveEffectiveModel,
  resolveModelViaGateway,
} from './helpers.js'
