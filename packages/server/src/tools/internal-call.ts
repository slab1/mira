/**
 * Audited entrypoint for SYSTEM-origin tool calls (research engine, planning engine, HTTP
 * routes) that previously called tool objects such as `websearchTool.execute` directly.
 *
 * These calls are not agent-initiated, so they do not go through PermissionManager (there is
 * no agent/session to ask). Instead they get: (1) an explicit allowlist of tools and origins,
 * (2) schema validation of args, (3) an audit record for every call and outcome.
 * Agent-initiated calls must keep using ToolRegistry.authorizeAndExecute.
 */
import type { JsonValue } from '../types/index.js'

export type InternalOrigin = 'research' | 'planning' | 'route:brio'

/** tool name -> origins allowed to call it internally */
export const INTERNAL_TOOL_ALLOWLIST: Readonly<Record<string, readonly InternalOrigin[]>> = {
  websearch: ['research'],
  webfetch: ['research'],
  todowrite: ['planning'],
  brio: ['route:brio'],
}

export interface InternalCallRecord {
  at: number
  origin: InternalOrigin
  tool: string
  ok: boolean
  durationMs: number
  error?: string
}

const AUDIT_LIMIT = 500
const audit: InternalCallRecord[] = []

export function getInternalCallAudit(): readonly InternalCallRecord[] {
  return audit
}
export function clearInternalCallAudit(): void {
  audit.length = 0
}
function record(r: InternalCallRecord): void {
  audit.push(r)
  if (audit.length > AUDIT_LIMIT) audit.splice(0, audit.length - AUDIT_LIMIT)
}

export async function runInternalTool(
  tool: { execute?: unknown; schema?: unknown },
  name: string,
  args: unknown,
  ctx: { sessionID: string; messageID: string } & Record<string, unknown>,
  origin: InternalOrigin,
): Promise<JsonValue> {
  const started = Date.now()
  const finish = (ok: boolean, error?: string) =>
    record({ at: started, origin, tool: name, ok, durationMs: Date.now() - started, error })
  try {
    if (!INTERNAL_TOOL_ALLOWLIST[name]?.includes(origin)) {
      throw new Error(`INTERNAL_TOOL_NOT_ALLOWED: ${name} from ${origin}`)
    }
    const schema = tool.schema as
      | {
          safeParse?: (v: unknown) => {
            success: boolean
            data?: unknown
            error?: { message: string }
          }
        }
      | undefined
    let parsed = args
    if (typeof schema?.safeParse === 'function') {
      const r = schema.safeParse(args)
      if (!r.success)
        throw new Error(`INTERNAL_TOOL_BAD_ARGS: ${name}: ${r.error?.message ?? 'invalid'}`)
      parsed = r.data
    }
    const out = await (tool.execute as (a: unknown, c: unknown) => Promise<JsonValue>)(parsed, ctx)
    finish(true)
    return out
  } catch (e) {
    finish(false, e instanceof Error ? e.message : String(e))
    throw e
  }
}
