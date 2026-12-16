/**
 * Host-side runner: drives one workflow script over a SandboxRpcStream.
 * Sends the script, routes tool-call lines through the WorkflowDispatcher, and returns
 * the script's result with the evidence log. It never throws and always closes the stream.
 */
import type { SandboxRpcStream } from '../sandbox/provider.js'
import type { JsonValue } from '../types/index.js'
import { PROTOCOL_VERSION, type WorkflowCallRecord, type WorkflowDispatcher } from './dispatcher.js'

export const MAX_SCRIPT_BYTES = 64_000
export const MAX_FINAL_RESULT_BYTES = 64_000
const MAX_STDERR_BYTES = 4_000
const EXIT_GRACE_MS = 150

export type WorkflowRunErrorCode =
  | 'SCRIPT_TOO_LARGE'
  | 'SCRIPT_ERROR'
  | 'RESULT_TOO_LARGE'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'STREAM_CLOSED'

export type WorkflowRunResult =
  | { ok: true; result: JsonValue; evidence: WorkflowCallRecord[]; stderr: string }
  | {
      ok: false
      code: WorkflowRunErrorCode
      message: string
      evidence: WorkflowCallRecord[]
      stderr: string
    }

export interface RunWorkflowOptions {
  /** `exited` (optional) resolves with the process exit code; an early exit fails the run immediately. */
  stream: SandboxRpcStream & { exited?: Promise<number> }
  dispatcher: WorkflowDispatcher
  script: string
  totalTimeoutMs?: number
  maxFinalResultBytes?: number
  signal?: AbortSignal
}

interface ControlMessage {
  type?: unknown
  result?: unknown
  message?: unknown
}

/** Control lines ({type:'done'|'error'}) are the only non-request lines the container sends. */
function parseControl(line: string): ControlMessage | null {
  try {
    const v: unknown = JSON.parse(line)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as ControlMessage) : null
  } catch {
    return null // not JSON: the dispatcher answers BAD_REQUEST
  }
}

export async function runWorkflow(opts: RunWorkflowOptions): Promise<WorkflowRunResult> {
  const { stream, dispatcher, script } = opts
  const maxFinal = opts.maxFinalResultBytes ?? MAX_FINAL_RESULT_BYTES
  let stderr = ''
  const evidence = () => dispatcher.evidence()
  const fail = (code: WorkflowRunErrorCode, message: string): WorkflowRunResult => ({
    ok: false,
    code,
    message,
    evidence: evidence(),
    stderr,
  })

  if (Buffer.byteLength(script, 'utf8') > MAX_SCRIPT_BYTES) {
    try {
      await stream.close()
    } catch {}
    return fail('SCRIPT_TOO_LARGE', `script exceeds ${MAX_SCRIPT_BYTES} bytes`)
  }

  let closed = false
  let settle!: (r: WorkflowRunResult) => void
  const done = new Promise<WorkflowRunResult>((r) => (settle = r))
  const safeWrite = (line: string) => {
    if (closed) return
    try {
      stream.writeLine(line)
    } catch {
      /* stream gone; the run is ending anyway */
    }
  }

  const offLine = stream.onLine((line) => {
    const msg = parseControl(line)
    if (msg && msg.type === 'done') {
      const serialized = JSON.stringify(msg.result ?? null)
      if (Buffer.byteLength(serialized, 'utf8') > maxFinal) {
        settle(fail('RESULT_TOO_LARGE', `final result exceeds ${maxFinal} bytes`))
      } else {
        settle({
          ok: true,
          result: (msg.result ?? null) as JsonValue,
          evidence: evidence(),
          stderr,
        })
      }
      return
    }
    if (msg && msg.type === 'error') {
      settle(fail('SCRIPT_ERROR', String(msg.message ?? 'script failed').slice(0, 500)))
      return
    }
    void dispatcher.handleLine(line).then(safeWrite)
  })
  const offErr = stream.onErrorLine((line) => {
    if (stderr.length < MAX_STDERR_BYTES) stderr = (stderr + line + '\n').slice(0, MAX_STDERR_BYTES)
  })

  const onAbort = () => {
    dispatcher.cancel('workflow cancelled')
    settle(fail('CANCELLED', 'workflow cancelled'))
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  const timeoutMs = opts.totalTimeoutMs ?? 120_000
  const timer = setTimeout(() => {
    dispatcher.cancel('workflow time budget exhausted')
    settle(fail('TIMEOUT', `workflow exceeded ${timeoutMs}ms`))
  }, timeoutMs)

  try {
    if (opts.signal?.aborted) onAbort()
    else safeWrite(JSON.stringify({ v: PROTOCOL_VERSION, type: 'run', script }))
    // Grace period: the process can exit before its last stdout line (the result) is delivered.
    void opts.stream.exited?.then((code) => {
      setTimeout(
        () => settle(fail('STREAM_CLOSED', `workflow container exited early (code ${code})`)),
        EXIT_GRACE_MS,
      )
    })
    const result = await done
    return result
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    offLine()
    offErr()
    closed = true
    try {
      await stream.close()
    } catch {
      /* best effort */
    }
  }
}
