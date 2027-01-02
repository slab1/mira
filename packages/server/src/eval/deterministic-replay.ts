/**
 * Deterministic Execution Replay & Virtualized Environment Mocking (Gap 25)
 *
 * Eliminates non-deterministic drift when debugging or time-traveling through
 * prior agent sessions:
 *  1. Captures every non-deterministic input (wall-clock timestamps, CSPRNG
 *     hex tokens, file reads/writes, environment lookups, LLM responses, and
 *     tool I/O) into an append-only ordered trace ledger with turn markers.
 *  2. In `replay` mode, mocks clock, RNG, filesystem reads, env reads, LLM
 *     responses, and tool results directly from the recorded ledger so execution
 *     tracks bit-for-bit deterministically without touching live APIs or disk.
 *  3. Supports time-travel cursor rewinding (`rewindToTurn(turn)`) to re-run
 *     execution from any recorded turn boundary.
 *  4. Redacts secret-bearing env/payload fields on record via `redactValue`.
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { redactValue } from '../compliance/redact.js'
import type { JsonValue } from '../types/index.js'

export type ReplayMode = 'live' | 'record' | 'replay'

export type ReplayEventKind =
  | 'turn_marker'
  | 'clock'
  | 'random'
  | 'fs_read'
  | 'fs_write'
  | 'env_get'
  | 'llm_call'
  | 'tool_call'

export interface ReplayEventBase {
  seq: number
  turn: number
  kind: ReplayEventKind
  timestampMs: number
}

export interface ReplayTurnMarkerEvent extends ReplayEventBase {
  kind: 'turn_marker'
  label?: string
}

export interface ReplayClockEvent extends ReplayEventBase {
  kind: 'clock'
  valueMs: number
}

export interface ReplayRandomEvent extends ReplayEventBase {
  kind: 'random'
  bytesHex: string
}

export interface ReplayFsReadEvent extends ReplayEventBase {
  kind: 'fs_read'
  path: string
  exists: boolean
  content: string | null
  sha256: string | null
}

export interface ReplayFsWriteEvent extends ReplayEventBase {
  kind: 'fs_write'
  path: string
  sha256: string
  bytes: number
}

export interface ReplayEnvGetEvent extends ReplayEventBase {
  kind: 'env_get'
  name: string
  value: string | null
}

export interface ReplayLlmCallEvent extends ReplayEventBase {
  kind: 'llm_call'
  model: string
  requestHash: string
  response: JsonValue
}

export interface ReplayToolCallEvent extends ReplayEventBase {
  kind: 'tool_call'
  tool: string
  argsHash: string
  result?: JsonValue
  error?: string
}

export type ReplayLedgerEvent =
  | ReplayTurnMarkerEvent
  | ReplayClockEvent
  | ReplayRandomEvent
  | ReplayFsReadEvent
  | ReplayFsWriteEvent
  | ReplayEnvGetEvent
  | ReplayLlmCallEvent
  | ReplayToolCallEvent

export interface DeterministicReplaySnapshot {
  version: 1
  sessionId: string
  createdAtMs: number
  events: ReplayLedgerEvent[]
}

export class DeterministicReplayMismatchError extends Error {
  readonly code = 'REPLAY_DIVERGENCE'
  constructor(message: string) {
    super(message)
    this.name = 'DeterministicReplayMismatchError'
  }
}

function stableHash(value: unknown): string {
  const json = JSON.stringify(value ?? null)
  return createHash('sha256').update(json, 'utf8').digest('hex').slice(0, 24)
}

export interface VirtualizedEnvOptions {
  sessionId: string
  mode?: ReplayMode
  strict?: boolean
  redactSecrets?: boolean
  events?: ReplayLedgerEvent[]
  /** Live clock override used during `record` / `live`. Default: Date.now. */
  liveNow?: () => number
  /** Live file reader override used during `record` / `live`. */
  liveReadFile?: (path: string) => { exists: boolean; content: string | null }
  /** Live env reader override used during `record` / `live`. */
  liveGetEnv?: (name: string) => string | undefined
}

const SENSITIVE_ENV_RE = /(?:KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|AUTH)/i

/**
 * Virtualized execution environment recording and replaying all non-deterministic
 * external interactions (clock, RNG, filesystem, env, LLM responses, tools).
 */
export class VirtualizedExecutionEnvironment {
  readonly sessionId: string
  readonly mode: ReplayMode
  readonly strict: boolean
  readonly redactSecrets: boolean

  private readonly events: ReplayLedgerEvent[]
  private cursor = 0
  private currentTurn = 0
  private virtualFiles = new Map<string, string | null>()

  private readonly liveNow: () => number
  private readonly liveReadFile: (path: string) => { exists: boolean; content: string | null }
  private readonly liveGetEnv: (name: string) => string | undefined

  constructor(opts: VirtualizedEnvOptions) {
    this.sessionId = opts.sessionId
    this.mode = opts.mode ?? 'live'
    this.strict = opts.strict !== false
    this.redactSecrets = opts.redactSecrets !== false
    this.events = opts.events ? [...opts.events] : []
    this.liveNow = opts.liveNow ?? Date.now
    this.liveReadFile =
      opts.liveReadFile ??
      ((p: string) => {
        if (!existsSync(p)) return { exists: false, content: null }
        return { exists: true, content: readFileSync(p, 'utf8') }
      })
    this.liveGetEnv = opts.liveGetEnv ?? ((name: string) => process.env[name])
  }

  private sanitize<T>(val: T): T {
    return this.redactSecrets ? redactValue(val, { pii: true }) : val
  }

  private append<T extends ReplayLedgerEvent>(partial: Omit<T, 'seq' | 'turn' | 'timestampMs'>): T {
    const event = {
      ...partial,
      seq: this.events.length,
      turn: this.currentTurn,
      timestampMs: this.liveNow(),
    } as T
    this.events.push(event)
    return event
  }

  private consume<T extends ReplayLedgerEvent>(
    kind: T['kind'],
    matcher?: (ev: T) => boolean,
    label?: string,
  ): T {
    if (this.cursor < this.events.length) {
      const candidate = this.events[this.cursor]
      if (candidate && candidate.kind === kind && (!matcher || matcher(candidate as T))) {
        this.cursor++
        return candidate as T
      }
      if (this.strict) {
        throw new DeterministicReplayMismatchError(
          `Replay diverged at seq=${this.cursor}: expected ${kind}${label ? ` (${label})` : ''}, found ${candidate ? candidate.kind : 'EOF'}`,
        )
      }
    }
    if (!this.strict) {
      for (let i = this.cursor; i < this.events.length; i++) {
        const ev = this.events[i]
        if (ev && ev.kind === kind && (!matcher || matcher(ev as T))) {
          this.cursor = i + 1
          return ev as T
        }
      }
    }
    throw new DeterministicReplayMismatchError(
      `Replay ledger exhausted waiting for ${kind}${label ? ` (${label})` : ''} at seq=${this.cursor}`,
    )
  }

  /** Advance or record a logical turn boundary for time-travel debugging. */
  markTurn(turn: number, label?: string): number {
    this.currentTurn = turn
    if (this.mode === 'record') {
      this.append<ReplayTurnMarkerEvent>({ kind: 'turn_marker', label })
    } else if (this.mode === 'replay') {
      this.consume<ReplayTurnMarkerEvent>('turn_marker', (e) => e.turn === turn, `turn=${turn}`)
    }
    return this.currentTurn
  }

  /**
   * Time-travel rewind: position the replay cursor at the start of `turn`
   * and rebuild the virtualized filesystem view up to that exact turn.
   */
  rewindToTurn(turn: number): { cursor: number; turn: number } {
    if (this.mode !== 'replay') {
      throw new Error('rewindToTurn() is only supported in replay mode')
    }
    this.virtualFiles.clear()
    let targetIdx = this.events.length
    for (let i = 0; i < this.events.length; i++) {
      const ev = this.events[i]!
      if (ev.turn >= turn && ev.kind === 'turn_marker') {
        targetIdx = i
        break
      }
      if (ev.kind === 'fs_read') {
        this.virtualFiles.set(ev.path, ev.exists ? ev.content : null)
      }
    }
    this.cursor = targetIdx
    this.currentTurn = turn
    return { cursor: this.cursor, turn: this.currentTurn }
  }

  now(): number {
    if (this.mode === 'replay') {
      return this.consume<ReplayClockEvent>('clock').valueMs
    }
    const val = this.liveNow()
    if (this.mode === 'record') {
      this.append<ReplayClockEvent>({ kind: 'clock', valueMs: val })
    }
    return val
  }

  randomHex(byteCount = 16): string {
    if (this.mode === 'replay') {
      return this.consume<ReplayRandomEvent>('random').bytesHex
    }
    const bytesHex = randomBytes(byteCount).toString('hex')
    if (this.mode === 'record') {
      this.append<ReplayRandomEvent>({ kind: 'random', bytesHex })
    }
    return bytesHex
  }

  readTextFile(path: string): { exists: boolean; content: string | null } {
    if (this.mode === 'replay') {
      const ev = this.consume<ReplayFsReadEvent>('fs_read', (e) => e.path === path, path)
      this.virtualFiles.set(path, ev.exists ? ev.content : null)
      return { exists: ev.exists, content: ev.content }
    }
    const live = this.liveReadFile(path)
    if (this.mode === 'record') {
      const sha256 =
        live.exists && live.content !== null
          ? createHash('sha256').update(live.content, 'utf8').digest('hex')
          : null
      this.append<ReplayFsReadEvent>({
        kind: 'fs_read',
        path,
        exists: live.exists,
        content: live.content,
        sha256,
      })
    }
    return live
  }

  recordFileWrite(path: string, content: string): void {
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex')
    this.virtualFiles.set(path, content)
    if (this.mode === 'record') {
      this.append<ReplayFsWriteEvent>({
        kind: 'fs_write',
        path,
        sha256,
        bytes: Buffer.byteLength(content, 'utf8'),
      })
    } else if (this.mode === 'replay') {
      this.consume<ReplayFsWriteEvent>(
        'fs_write',
        (e) => e.path === path && e.sha256 === sha256,
        `${path}@${sha256.slice(0, 8)}`,
      )
    }
  }

  getEnv(name: string): string | undefined {
    if (this.mode === 'replay') {
      const ev = this.consume<ReplayEnvGetEvent>('env_get', (e) => e.name === name, name)
      return ev.value ?? undefined
    }
    const val = this.liveGetEnv(name)
    if (this.mode === 'record') {
      const stored =
        val === undefined
          ? null
          : this.redactSecrets && SENSITIVE_ENV_RE.test(name)
            ? '[REDACTED]'
            : val
      this.append<ReplayEnvGetEvent>({ kind: 'env_get', name, value: stored })
    }
    return val
  }

  async runLlmCall<T extends JsonValue>(
    model: string,
    request: JsonValue,
    liveFn: () => Promise<T>,
  ): Promise<T> {
    const safeReq = this.sanitize(request)
    const requestHash = stableHash({ model, request: safeReq })
    if (this.mode === 'replay') {
      const ev = this.consume<ReplayLlmCallEvent>(
        'llm_call',
        (e) => e.model === model && e.requestHash === requestHash,
        `${model}:${requestHash}`,
      )
      return ev.response as T
    }
    const response = await liveFn()
    if (this.mode === 'record') {
      this.append<ReplayLlmCallEvent>({
        kind: 'llm_call',
        model,
        requestHash,
        response: this.sanitize(response),
      })
    }
    return response
  }

  async runToolCall<T extends JsonValue>(
    tool: string,
    args: JsonValue,
    liveFn: () => Promise<T>,
  ): Promise<T> {
    const safeArgs = this.sanitize(args)
    const argsHash = stableHash({ tool, args: safeArgs })
    if (this.mode === 'replay') {
      const ev = this.consume<ReplayToolCallEvent>(
        'tool_call',
        (e) => e.tool === tool && e.argsHash === argsHash,
        `${tool}:${argsHash}`,
      )
      if (ev.error) throw new Error(ev.error)
      return ev.result as T
    }
    try {
      const result = await liveFn()
      if (this.mode === 'record') {
        this.append<ReplayToolCallEvent>({
          kind: 'tool_call',
          tool,
          argsHash,
          result: this.sanitize(result),
        })
      }
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (this.mode === 'record') {
        this.append<ReplayToolCallEvent>({
          kind: 'tool_call',
          tool,
          argsHash,
          error: msg,
        })
      }
      throw err
    }
  }

  exportSnapshot(): DeterministicReplaySnapshot {
    return {
      version: 1,
      sessionId: this.sessionId,
      createdAtMs: this.events[0]?.timestampMs ?? this.liveNow(),
      events: [...this.events],
    }
  }

  saveToFile(filePath: string): void {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify(this.exportSnapshot(), null, 2), 'utf8')
  }

  static loadFromFile(
    filePath: string,
    opts?: Omit<VirtualizedEnvOptions, 'sessionId' | 'events'>,
  ): VirtualizedExecutionEnvironment {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as DeterministicReplaySnapshot
    if (parsed.version !== 1 || !Array.isArray(parsed.events)) {
      throw new Error(`Invalid deterministic replay snapshot: ${filePath}`)
    }
    return new VirtualizedExecutionEnvironment({
      sessionId: parsed.sessionId,
      mode: 'replay',
      ...opts,
      events: parsed.events,
    })
  }

  getCursor(): { cursor: number; total: number; turn: number } {
    return { cursor: this.cursor, total: this.events.length, turn: this.currentTurn }
  }
}
