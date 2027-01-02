/**
 * Deterministic Session Cassette (VCR) Recorder for CI Regression Evals
 *
 * Captures LLM response stream chunks and tool I/O into a secret-redacted
 * JSON cassette file so integration tests and CI regression evals can replay
 * exact multi-turn agent runs offline without live API calls or flakiness.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { redactValue } from '../compliance/redact.js'
import type { JsonValue } from '../types/index.js'

export type CassetteMode = 'record' | 'replay' | 'passthrough'

export interface CassetteLLMEntry {
  kind: 'llm'
  key: string
  model?: string
  request: JsonValue
  chunks: JsonValue[]
  recordedAt: string
}

export interface CassetteToolEntry {
  kind: 'tool'
  key: string
  tool: string
  args: JsonValue
  result?: JsonValue
  error?: string
  recordedAt: string
}

export type CassetteEntry = CassetteLLMEntry | CassetteToolEntry

export interface CassetteFile {
  version: 1
  name: string
  createdAt: string
  entries: CassetteEntry[]
}

export interface SessionCassetteOptions {
  name?: string
  mode?: CassetteMode
  /** Throw on unexpected/missing entries in replay mode (default: true). */
  strict?: boolean
  /** Redact secrets/PII before storing entries (default: true). */
  redact?: boolean
  /** Also redact emails/phones when redact=true (default: true). */
  redactPii?: boolean
  /** Initial entries (when loading from disk or fixture). */
  entries?: CassetteEntry[]
  createdAt?: string
}

export class CassetteMismatchError extends Error {
  readonly code = 'CASSETTE_MISMATCH'
  constructor(message: string) {
    super(message)
    this.name = 'CassetteMismatchError'
  }
}

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v)).join(',')}]`
  }
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(rec[k])}`).join(',')}}`
}

/** Compute a stable SHA-256 fingerprint for an LLM request or tool invocation. */
export function hashCassetteRequest(kind: 'llm' | 'tool', payload: JsonValue): string {
  const hash = createHash('sha256')
    .update(`${kind}:${canonicalize(payload)}`)
    .digest('hex')
    .slice(0, 24)
  return `${kind}_${hash}`
}

export class SessionCassette {
  readonly name: string
  readonly mode: CassetteMode
  readonly strict: boolean
  readonly redact: boolean
  readonly redactPii: boolean
  readonly createdAt: string

  private entries: CassetteEntry[]
  private cursor = 0

  constructor(opts: SessionCassetteOptions = {}) {
    this.name = opts.name ?? 'unnamed-cassette'
    this.mode = opts.mode ?? 'replay'
    this.strict = opts.strict !== false
    this.redact = opts.redact !== false
    this.redactPii = opts.redactPii !== false
    this.createdAt = opts.createdAt ?? new Date().toISOString()
    this.entries = opts.entries ? [...opts.entries] : []
  }

  private sanitize<T>(value: T): T {
    if (!this.redact) return value
    return redactValue(value, { pii: this.redactPii })
  }

  private consumeNext(expectedKind: 'llm' | 'tool', key: string): CassetteEntry | undefined {
    if (this.cursor < this.entries.length) {
      const next = this.entries[this.cursor]
      if (next && next.kind === expectedKind && next.key === key) {
        this.cursor += 1
        return next
      }
      if (this.strict) {
        throw new CassetteMismatchError(
          `Cassette "${this.name}" mismatch at index ${this.cursor}: expected ${expectedKind}:${key}, found ${next ? `${next.kind}:${next.key}` : 'EOF'}`,
        )
      }
    }
    // Non-strict fallback: locate the first unused matching entry
    if (!this.strict) {
      const found = this.entries.find((e) => e.kind === expectedKind && e.key === key)
      if (found) return found
      return undefined
    }
    throw new CassetteMismatchError(
      `Cassette "${this.name}" exhausted at index ${this.cursor} while replaying ${expectedKind}:${key}`,
    )
  }

  /** Record an LLM interaction and its full ordered stream of chunks. */
  recordLLM(opts: { model?: string; request: JsonValue; chunks: JsonValue[] }): CassetteLLMEntry {
    const safeRequest = this.sanitize(opts.request)
    const entry: CassetteLLMEntry = {
      kind: 'llm',
      key: hashCassetteRequest('llm', { model: opts.model ?? null, request: safeRequest }),
      ...(opts.model ? { model: opts.model } : {}),
      request: safeRequest,
      chunks: opts.chunks.map((c) => this.sanitize(c)),
      recordedAt: new Date().toISOString(),
    }
    this.entries.push(entry)
    return entry
  }

  /** Replay a recorded LLM interaction's chunks deterministically offline. */
  replayLLM(opts: { model?: string; request: JsonValue }): JsonValue[] | undefined {
    const safeRequest = this.sanitize(opts.request)
    const key = hashCassetteRequest('llm', { model: opts.model ?? null, request: safeRequest })
    const entry = this.consumeNext('llm', key)
    if (!entry || entry.kind !== 'llm') return undefined
    return entry.chunks
  }

  /** Wrap an async-iterable LLM stream so it records in `record` mode and replays in `replay` mode. */
  async *wrapLLMStream<T extends JsonValue>(
    opts: { model?: string; request: JsonValue },
    liveStream: () => AsyncIterable<T>,
  ): AsyncGenerator<T> {
    if (this.mode === 'passthrough') {
      for await (const chunk of liveStream()) yield chunk
      return
    }
    if (this.mode === 'replay') {
      const chunks = this.replayLLM(opts)
      if (!chunks) {
        throw new CassetteMismatchError(
          `Cassette "${this.name}" has no replay entry for LLM model=${opts.model ?? 'unknown'}`,
        )
      }
      for (const chunk of chunks) yield chunk as T
      return
    }
    const captured: JsonValue[] = []
    for await (const chunk of liveStream()) {
      captured.push(chunk)
      yield chunk
    }
    this.recordLLM({ model: opts.model, request: opts.request, chunks: captured })
  }

  /** Record a tool invocation and its outcome (result or error message). */
  recordTool(opts: {
    tool: string
    args: JsonValue
    result?: JsonValue
    error?: string
  }): CassetteToolEntry {
    const safeArgs = this.sanitize(opts.args)
    const entry: CassetteToolEntry = {
      kind: 'tool',
      key: hashCassetteRequest('tool', { tool: opts.tool, args: safeArgs }),
      tool: opts.tool,
      args: safeArgs,
      ...(opts.result !== undefined ? { result: this.sanitize(opts.result) } : {}),
      ...(opts.error !== undefined ? { error: this.sanitize(opts.error) } : {}),
      recordedAt: new Date().toISOString(),
    }
    this.entries.push(entry)
    return entry
  }

  /** Wrap a tool executor so it records/replays deterministic tool I/O. */
  async wrapToolExecutor<T extends JsonValue>(
    tool: string,
    args: JsonValue,
    liveExecute: () => Promise<T>,
  ): Promise<T> {
    if (this.mode === 'passthrough') return liveExecute()
    const safeArgs = this.sanitize(args)
    const key = hashCassetteRequest('tool', { tool, args: safeArgs })

    if (this.mode === 'replay') {
      const entry = this.consumeNext('tool', key)
      if (!entry || entry.kind !== 'tool') {
        throw new CassetteMismatchError(
          `Cassette "${this.name}" has no replay entry for tool "${tool}"`,
        )
      }
      if (entry.error !== undefined) {
        throw new Error(entry.error)
      }
      return entry.result as T
    }

    try {
      const result = await liveExecute()
      this.recordTool({ tool, args, result })
      return result
    } catch (err) {
      this.recordTool({
        tool,
        args,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
  }

  /** Number of recorded/loaded entries. */
  get size(): number {
    return this.entries.length
  }

  /** Number of entries remaining to replay. */
  get remaining(): number {
    return Math.max(0, this.entries.length - this.cursor)
  }

  /** Reset replay cursor to the start of the cassette. */
  rewind(): void {
    this.cursor = 0
  }

  /** Serialize cassette payload to a deterministic JSON object. */
  toJSON(): CassetteFile {
    return {
      version: 1,
      name: this.name,
      createdAt: this.createdAt,
      entries: [...this.entries],
    }
  }

  /** Persist cassette JSON to disk. */
  save(filePath: string): void {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify(this.toJSON(), null, 2) + '\n', 'utf-8')
  }

  /** Load a cassette JSON file from disk for replay or inspection. */
  static load(
    filePath: string,
    opts: Omit<SessionCassetteOptions, 'entries' | 'name' | 'createdAt'> = {},
  ): SessionCassette {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as CassetteFile
    if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) {
      throw new Error(`Invalid cassette file format: ${filePath}`)
    }
    return new SessionCassette({
      ...opts,
      name: raw.name,
      createdAt: raw.createdAt,
      entries: raw.entries,
      mode: opts.mode ?? 'replay',
    })
  }
}

export {
  DeterministicReplayMismatchError,
  VirtualizedExecutionEnvironment,
  type DeterministicReplaySnapshot,
  type ReplayLedgerEvent,
  type ReplayMode,
  type VirtualizedEnvOptions,
} from './deterministic-replay.js'

