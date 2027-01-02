/**
 * Two-Phase Transactional Tool Coordinator — Saga Pattern (Gap 15)
 *
 * Prevents partial state corruption across multi-step tool execution chains
 * (e.g., file writes + DB updates + external API calls):
 *  1. Phase 1 (Prepare / WAL Log): records every saga intent in a durable log
 *     before executing the step so crashes leave a recoverable audit trail.
 *  2. Phase 2 (Execute & Commit / LIFO Compensate): runs each step in order.
 *     If any step fails, times out, or aborts, runs inverse compensation actions
 *     for every previously completed step in reverse (LIFO) order with retries.
 *  3. Never stops compensating remaining steps when an individual compensator
 *     fails — records failures in `compensationFailures` for operator alerting.
 *  4. Includes `createFileWriteSagaStep()` built on top of `atomicWriteFile()`
 *     (Gap 10) for byte-exact filesystem rollback.
 */

import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { executeAtomicFileTransaction } from './atomic-tx.js'
import { safeWorkspacePath } from '../storage/snapshot-paths.js'

export type SagaStatus =
  | 'prepared'
  | 'running'
  | 'committed'
  | 'compensating'
  | 'rolled_back'
  | 'rollback_partial'

export interface SagaContext {
  readonly sagaId: string
  readonly signal?: AbortSignal
  /** Shared mutable scratchpad for passing outputs between steps cleanly. */
  readonly state: Record<string, unknown>
}

export interface SagaStep<TResult = unknown> {
  id: string
  name: string
  /** Forward action executed during Phase 2. */
  execute(ctx: SagaContext): Promise<TResult>
  /** Inverse compensation action executed in LIFO order on downstream failure. */
  compensate?(result: TResult, ctx: SagaContext): Promise<void>
  /** Optional per-step execution timeout in milliseconds. */
  timeoutMs?: number
  /** Retry count for transient compensation failures (default: 2). */
  maxCompensationRetries?: number
  /** Optional serializable metadata recorded in the WAL for crash recovery. */
  metadata?: Record<string, unknown>
}

export type SagaLogEntryType =
  | 'saga_started'
  | 'step_prepared'
  | 'step_completed'
  | 'step_failed'
  | 'compensation_started'
  | 'compensation_succeeded'
  | 'compensation_failed'
  | 'saga_committed'
  | 'saga_rolled_back'
  | 'saga_rollback_partial'

export interface SagaLogEntry {
  sagaId: string
  type: SagaLogEntryType
  timestamp: number
  stepId?: string
  stepName?: string
  error?: string
  metadata?: Record<string, unknown>
}

export interface SagaLogStore {
  append(entry: SagaLogEntry): void
  list(sagaId?: string): SagaLogEntry[]
}

export class InMemorySagaLogStore implements SagaLogStore {
  private readonly entries: SagaLogEntry[] = []

  append(entry: SagaLogEntry): void {
    this.entries.push(entry)
  }

  list(sagaId?: string): SagaLogEntry[] {
    if (!sagaId) return [...this.entries]
    return this.entries.filter((e) => e.sagaId === sagaId)
  }
}

export class JsonlSagaLogStore implements SagaLogStore {
  constructor(private readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true })
  }

  append(entry: SagaLogEntry): void {
    appendFileSync(this.filePath, JSON.stringify(entry) + '\n', 'utf8')
  }

  list(sagaId?: string): SagaLogEntry[] {
    if (!existsSync(this.filePath)) return []
    const lines = readFileSync(this.filePath, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
    const parsed: SagaLogEntry[] = []
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as SagaLogEntry
        if (!sagaId || entry.sagaId === sagaId) parsed.push(entry)
      } catch {
        // Ignore truncated trailing WAL line from a hard crash
      }
    }
    return parsed
  }
}

export interface CompensationFailure {
  stepId: string
  stepName: string
  error: string
  attempts: number
}

export interface SagaExecutionResult {
  sagaId: string
  status: SagaStatus
  ok: boolean
  completedSteps: string[]
  compensatedSteps: string[]
  compensationFailures: CompensationFailure[]
  failedStepId?: string
  error?: string
  results: Record<string, unknown>
}

export interface SagaCoordinatorOptions {
  logStore?: SagaLogStore
  /** Base backoff delay between compensation retries in ms (default: 20ms). */
  compensationRetryBaseMs?: number
  /** Abort signal shared by all steps. */
  signal?: AbortSignal
}

async function runWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new Error(`Saga aborted: ${String(signal.reason ?? 'signal aborted')}`)
  }
  if (!timeoutMs || timeoutMs <= 0) {
    return fn()
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Step timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Coordinates a multi-step tool execution chain with write-ahead logging and
 * automatic LIFO compensation rollbacks on failure, timeout, or cancellation.
 */
export class SagaCoordinator {
  private readonly logStore: SagaLogStore
  private readonly retryBaseMs: number

  constructor(private readonly opts: SagaCoordinatorOptions = {}) {
    this.logStore = opts.logStore ?? new InMemorySagaLogStore()
    this.retryBaseMs = Math.max(0, opts.compensationRetryBaseMs ?? 20)
  }

  async execute(steps: readonly SagaStep<unknown>[], sagaId?: string): Promise<SagaExecutionResult> {
    const id = sagaId ?? `saga-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const ctx: SagaContext = { sagaId: id, signal: this.opts.signal, state: {} }
    const results: Record<string, unknown> = {}
    const completedStack: Array<{ step: SagaStep<unknown>; result: unknown }> = []

    this.logStore.append({ sagaId: id, type: 'saga_started', timestamp: Date.now() })

    // Phase 1: Prepare / record intent for all steps in WAL before executing mutations
    for (const step of steps) {
      this.logStore.append({
        sagaId: id,
        type: 'step_prepared',
        stepId: step.id,
        stepName: step.name,
        metadata: step.metadata,
        timestamp: Date.now(),
      })
    }

    // Phase 2: Execute forward steps sequentially
    let failure: { stepId: string; error: string } | null = null
    for (const step of steps) {
      try {
        const res = await runWithTimeout(() => step.execute(ctx), step.timeoutMs, this.opts.signal)
        results[step.id] = res
        completedStack.push({ step, result: res })
        this.logStore.append({
          sagaId: id,
          type: 'step_completed',
          stepId: step.id,
          stepName: step.name,
          timestamp: Date.now(),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        failure = { stepId: step.id, error: msg }
        this.logStore.append({
          sagaId: id,
          type: 'step_failed',
          stepId: step.id,
          stepName: step.name,
          error: msg,
          timestamp: Date.now(),
        })
        break
      }
    }

    if (!failure) {
      this.logStore.append({ sagaId: id, type: 'saga_committed', timestamp: Date.now() })
      return {
        sagaId: id,
        status: 'committed',
        ok: true,
        completedSteps: completedStack.map((c) => c.step.id),
        compensatedSteps: [],
        compensationFailures: [],
        results,
      }
    }

    // Rollback phase: execute inverse compensations in strict LIFO order
    const compensatedSteps: string[] = []
    const compensationFailures: CompensationFailure[] = []

    for (let i = completedStack.length - 1; i >= 0; i--) {
      const { step, result } = completedStack[i]!
      if (!step.compensate) continue

      const maxRetries = Math.max(0, step.maxCompensationRetries ?? 2)
      this.logStore.append({
        sagaId: id,
        type: 'compensation_started',
        stepId: step.id,
        stepName: step.name,
        timestamp: Date.now(),
      })

      let succeeded = false
      let lastErr = ''
      let attempts = 0
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        attempts++
        try {
          await step.compensate(result, ctx)
          succeeded = true
          break
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err)
          if (attempt < maxRetries && this.retryBaseMs > 0) {
            await new Promise((r) => setTimeout(r, this.retryBaseMs * 2 ** attempt))
          }
        }
      }

      if (succeeded) {
        compensatedSteps.push(step.id)
        this.logStore.append({
          sagaId: id,
          type: 'compensation_succeeded',
          stepId: step.id,
          stepName: step.name,
          timestamp: Date.now(),
        })
      } else {
        compensationFailures.push({
          stepId: step.id,
          stepName: step.name,
          error: lastErr,
          attempts,
        })
        this.logStore.append({
          sagaId: id,
          type: 'compensation_failed',
          stepId: step.id,
          stepName: step.name,
          error: lastErr,
          timestamp: Date.now(),
        })
      }
    }

    const status: SagaStatus = compensationFailures.length === 0 ? 'rolled_back' : 'rollback_partial'
    this.logStore.append({
      sagaId: id,
      type: status === 'rolled_back' ? 'saga_rolled_back' : 'saga_rollback_partial',
      error: failure.error,
      timestamp: Date.now(),
    })

    return {
      sagaId: id,
      status,
      ok: false,
      completedSteps: completedStack.map((c) => c.step.id),
      compensatedSteps,
      compensationFailures,
      failedStepId: failure.stepId,
      error: failure.error,
      results,
    }
  }
}

export interface IncompleteSagaRecord {
  sagaId: string
  completedSteps: string[]
  lastEventType: SagaLogEntryType
}

/**
 * Inspect a durable WAL log store after a crash/restart and return every saga
 * that started without reaching `saga_committed` or `saga_rolled_back`.
 */
export function findIncompleteSagas(store: SagaLogStore): IncompleteSagaRecord[] {
  const bySaga = new Map<string, SagaLogEntry[]>()
  for (const entry of store.list()) {
    const arr = bySaga.get(entry.sagaId) ?? []
    arr.push(entry)
    bySaga.set(entry.sagaId, arr)
  }

  const incomplete: IncompleteSagaRecord[] = []
  for (const [sagaId, entries] of bySaga) {
    const last = entries[entries.length - 1]
    if (!last) continue
    if (last.type === 'saga_committed' || last.type === 'saga_rolled_back') continue
    const compensated = new Set(
      entries.filter((e) => e.type === 'compensation_succeeded' && e.stepId).map((e) => e.stepId!),
    )
    const completedSteps = entries
      .filter((e) => e.type === 'step_completed' && e.stepId && !compensated.has(e.stepId))
      .map((e) => e.stepId!)
    incomplete.push({
      sagaId,
      completedSteps,
      lastEventType: last.type,
    })
  }
  return incomplete
}

/**
 * Build a compensatable file-write saga step backed by Gap 10's `atomicWriteFile`.
 * Restores exact prior bytes on rollback, or deletes newly created files.
 */
export function createFileWriteSagaStep(opts: {
  id: string
  workspaceRoot: string
  path: string
  content: string | Buffer
}): SagaStep<{ targetPath: string; existed: boolean; previousContent: Buffer | null }> {
  return {
    id: opts.id,
    name: `write:${opts.path}`,
    metadata: { path: opts.path, workspaceRoot: opts.workspaceRoot },
    async execute() {
      const targetPath = safeWorkspacePath(opts.workspaceRoot, opts.path)
      if (!targetPath) {
        throw new Error(`Path escapes workspace root: ${opts.path}`)
      }
      const existed = existsSync(targetPath)
      const previousContent = existed ? readFileSync(targetPath) : null
      const tx = await executeAtomicFileTransaction(
        [{ kind: 'write', path: targetPath, content: opts.content }],
        { workspaceRoot: opts.workspaceRoot },
      )
      if (!tx.ok || tx.committedPaths.length === 0) {
        throw new Error(tx.error ?? `Atomic write failed for ${opts.path}`)
      }
      return { targetPath: tx.committedPaths[0]!, existed, previousContent }
    },
    async compensate(res) {
      if (res.existed && res.previousContent !== null) {
        const restore = await executeAtomicFileTransaction(
          [{ kind: 'write', path: res.targetPath, content: res.previousContent }],
          { workspaceRoot: opts.workspaceRoot },
        )
        if (!restore.ok) {
          throw new Error(restore.error ?? `Failed to restore ${res.targetPath}`)
        }
      } else if (existsSync(res.targetPath)) {
        unlinkSync(res.targetPath)
      }
    },
  }
}
