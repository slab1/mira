/**
 * Host-side dispatcher for the MPEE sandbox bridge (docs/MPEE_GAP_ANALYSIS.md).
 *
 * Code running inside the sandbox talks to the host over JSON lines. This module is the
 * trusted end: it parses one request line, enforces the read-only allowlist and the
 * resource limits, forwards the call to an injected `execute` (in production
 * `ToolRegistry.authorizeAndExecute`, which authorizes every call independently and
 * never receives an approval token, so `ask` decisions are denied), and returns exactly
 * one response line. It never throws.
 *
 * Wire format (v1):
 *   request : {"v":1,"id":"<1-64 chars>","tool":"read","args":{...}}
 *   response: {"v":1,"id":"...","ok":true,"result":<json>}
 *           | {"v":1,"id":"...|null","ok":false,"error":{"code":"...","message":"..."}}
 */
import { createHash } from 'node:crypto'
import type { JsonValue } from '../types/index.js'

export const PROTOCOL_VERSION = 1

/** v1 allows only these tools. Explicit names (not metadata): few tools declare metadata. */
export const READ_ONLY_WORKFLOW_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'memory_search',
  'session_list',
  'findCallers',
  'findDependencies',
  'findDependents',
])

export type WorkflowErrorCode =
  | 'BAD_REQUEST'
  | 'DUPLICATE_ID'
  | 'TOOL_NOT_ALLOWED'
  | 'PERMISSION_DENIED'
  | 'SCHEMA_INVALID'
  | 'LIMIT_EXCEEDED'
  | 'OUTPUT_TOO_LARGE'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'TOOL_ERROR'

export interface WorkflowLimits {
  maxCalls: number
  maxInFlight: number
  maxLineBytes: number
  maxResultBytes: number
  maxTotalResultBytes: number
  callTimeoutMs: number
  totalTimeoutMs: number
}

export const DEFAULT_WORKFLOW_LIMITS: WorkflowLimits = {
  maxCalls: 50,
  maxInFlight: 4,
  maxLineBytes: 1_000_000,
  maxResultBytes: 256_000,
  maxTotalResultBytes: 2_000_000,
  callTimeoutMs: 30_000,
  totalTimeoutMs: 120_000,
}

export type DispatchExecute = (
  tool: string,
  args: JsonValue,
  ctx: { signal: AbortSignal },
) => Promise<JsonValue>

/** One evidence record per request. Holds hashes and sizes, never raw args or results. */
export interface WorkflowCallRecord {
  seq: number
  id: string | null
  tool: string | null
  argsSha256: string | null
  ok: boolean
  errorCode: WorkflowErrorCode | null
  durationMs: number
  resultBytes: number
}

export interface WorkflowDispatcherOptions {
  execute: DispatchExecute
  allowedTools?: ReadonlySet<string>
  limits?: Partial<WorkflowLimits>
  /** parent cancellation (session abort) */
  signal?: AbortSignal
  now?: () => number
}

const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

function codeOf(err: unknown): string | undefined {
  const c = (err as { code?: unknown } | null)?.code
  return typeof c === 'string' ? c : undefined
}

export class WorkflowDispatcher {
  private readonly limits: WorkflowLimits
  private readonly allowed: ReadonlySet<string>
  private readonly now: () => number
  private readonly startedAt: number
  private readonly controller = new AbortController()
  private readonly seen = new Set<string>()
  private readonly records: WorkflowCallRecord[] = []
  private calls = 0
  private inFlight = 0
  private totalResultBytes = 0
  private cancelReason: string | null = null

  constructor(private readonly opts: WorkflowDispatcherOptions) {
    this.limits = { ...DEFAULT_WORKFLOW_LIMITS, ...opts.limits }
    this.allowed = opts.allowedTools ?? READ_ONLY_WORKFLOW_TOOLS
    this.now = opts.now ?? Date.now
    this.startedAt = this.now()
    opts.signal?.addEventListener('abort', () => this.cancel('parent aborted'), { once: true })
    if (opts.signal?.aborted) this.cancel('parent aborted')
  }

  /** Abort in-flight calls and reject all later ones. */
  cancel(reason = 'cancelled'): void {
    if (this.cancelReason) return
    this.cancelReason = reason
    this.controller.abort()
  }

  /** Audit trail of every request seen so far (copy). */
  evidence(): WorkflowCallRecord[] {
    return this.records.map((r) => ({ ...r }))
  }

  summary(): { calls: number; failed: number; totalResultBytes: number; cancelled: boolean } {
    return {
      calls: this.records.length,
      failed: this.records.filter((r) => !r.ok).length,
      totalResultBytes: this.totalResultBytes,
      cancelled: this.cancelReason !== null,
    }
  }

  /** Handle one request line; always resolves to one response line (no trailing newline). */
  async handleLine(line: string): Promise<string> {
    const t0 = this.now()
    const seq = this.records.length + 1
    const rec: WorkflowCallRecord = {
      seq,
      id: null,
      tool: null,
      argsSha256: null,
      ok: false,
      errorCode: null,
      durationMs: 0,
      resultBytes: 0,
    }
    const finish = (
      res:
        { ok: true; result: JsonValue } | { ok: false; code: WorkflowErrorCode; message: string },
    ) => {
      rec.durationMs = Math.max(0, this.now() - t0)
      rec.ok = res.ok
      let out: string
      if (res.ok) {
        out = JSON.stringify({ v: PROTOCOL_VERSION, id: rec.id, ok: true, result: res.result })
      } else {
        rec.errorCode = res.code
        out = JSON.stringify({
          v: PROTOCOL_VERSION,
          id: rec.id,
          ok: false,
          error: { code: res.code, message: res.message.slice(0, 500) },
        })
      }
      this.records.push(rec)
      return out
    }
    const fail = (code: WorkflowErrorCode, message: string) => finish({ ok: false, code, message })

    if (Buffer.byteLength(line, 'utf8') > this.limits.maxLineBytes) {
      return fail('BAD_REQUEST', 'request line too large')
    }
    let req: unknown
    try {
      req = JSON.parse(line)
    } catch {
      return fail('BAD_REQUEST', 'invalid JSON')
    }
    if (!req || typeof req !== 'object' || Array.isArray(req))
      return fail('BAD_REQUEST', 'request must be an object')
    const r = req as Record<string, unknown>
    if (typeof r.id === 'string' && ID_RE.test(r.id)) rec.id = r.id
    if (r.v !== PROTOCOL_VERSION)
      return fail('BAD_REQUEST', `unsupported protocol version (want ${PROTOCOL_VERSION})`)
    if (rec.id === null) return fail('BAD_REQUEST', 'id must be 1-64 chars of [A-Za-z0-9_.:-]')
    if (typeof r.tool !== 'string' || r.tool.length === 0 || r.tool.length > 128) {
      return fail('BAD_REQUEST', 'tool must be a non-empty string')
    }
    rec.tool = r.tool
    const args = (r.args ?? {}) as JsonValue
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return fail('BAD_REQUEST', 'args must be an object')
    }
    rec.argsSha256 = sha256(JSON.stringify(args))

    if (this.seen.has(rec.id)) return fail('DUPLICATE_ID', 'request id already used')
    this.seen.add(rec.id)

    if (this.cancelReason) return fail('CANCELLED', this.cancelReason)
    if (this.now() - this.startedAt > this.limits.totalTimeoutMs)
      return fail('TIMEOUT', 'workflow time budget exhausted')
    if (!this.allowed.has(r.tool))
      return fail('TOOL_NOT_ALLOWED', `tool "${r.tool}" is not available to workflows`)
    if (this.calls >= this.limits.maxCalls)
      return fail('LIMIT_EXCEEDED', `call limit ${this.limits.maxCalls} reached`)
    if (this.inFlight >= this.limits.maxInFlight)
      return fail('LIMIT_EXCEEDED', 'too many calls in flight')
    if (this.totalResultBytes >= this.limits.maxTotalResultBytes) {
      return fail('LIMIT_EXCEEDED', 'total result size limit reached')
    }

    this.calls += 1
    this.inFlight += 1
    const callAbort = new AbortController()
    const onAbort = () => callAbort.abort()
    this.controller.signal.addEventListener('abort', onAbort, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('call timed out'), { code: 'WORKFLOW_TIMEOUT' }))
          callAbort.abort()
        }, this.limits.callTimeoutMs)
      })
      const cancelled = new Promise<never>((_, reject) => {
        this.controller.signal.addEventListener(
          'abort',
          () =>
            reject(
              Object.assign(new Error(this.cancelReason ?? 'cancelled'), {
                code: 'WORKFLOW_CANCELLED',
              }),
            ),
          { once: true },
        )
        if (this.controller.signal.aborted) {
          reject(
            Object.assign(new Error(this.cancelReason ?? 'cancelled'), {
              code: 'WORKFLOW_CANCELLED',
            }),
          )
        }
      })
      cancelled.catch(() => {})
      const result = await Promise.race([
        this.opts.execute(r.tool, args, { signal: callAbort.signal }),
        timeout,
        cancelled,
      ])
      const serialized = JSON.stringify(result ?? null)
      const bytes = Buffer.byteLength(serialized, 'utf8')
      if (bytes > this.limits.maxResultBytes) {
        return fail(
          'OUTPUT_TOO_LARGE',
          `result is ${bytes} bytes (limit ${this.limits.maxResultBytes})`,
        )
      }
      this.totalResultBytes += bytes
      rec.resultBytes = bytes
      return finish({ ok: true, result: (result ?? null) as JsonValue })
    } catch (err) {
      const code = codeOf(err)
      const message = err instanceof Error ? err.message : String(err)
      if (code === 'WORKFLOW_TIMEOUT') return fail('TIMEOUT', message)
      if (code === 'WORKFLOW_CANCELLED') return fail('CANCELLED', message)
      if (code === 'TOOL_PERMISSION_DENIED') return fail('PERMISSION_DENIED', message)
      if (code === 'TOOL_TIMEOUT') return fail('TIMEOUT', message)
      if (
        (code && /INVALID|VALIDATION|SCHEMA/i.test(code)) ||
        message.startsWith('Invalid args for ')
      ) {
        return fail('SCHEMA_INVALID', message)
      }
      return fail('TOOL_ERROR', message)
    } finally {
      if (timer) clearTimeout(timer)
      this.controller.signal.removeEventListener('abort', onAbort)
      this.inFlight -= 1
    }
  }
}
