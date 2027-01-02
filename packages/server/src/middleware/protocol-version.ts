/**
 * API Schema Versioning & Backward-Compatible Payload Adapters (Gap 18)
 *
 * Protects cached Tauri desktop apps and browser web UIs from breaking when
 * server tool schemas, event payloads, or API endpoints evolve:
 *  1. Declares canonical protocol headers (`X-Mira-Protocol-Version`,
 *     `X-Mira-Min-Protocol-Version`, `X-Mira-Schema-Adapter`).
 *  2. Negotiates client protocol versions via semver compatibility checks,
 *     returning a structured `426 Upgrade Required` for unsupported majors.
 *  3. Adapts legacy tool-call payloads (renamed fields across v1 -> v2) cleanly
 *     before Zod validation runs, eliminating silent deserialization crashes.
 *  4. Tags SSE/WebSocket event envelopes with `protocolVersion` without breaking
 *     existing payload consumers.
 */

import type { Context, MiddlewareHandler } from 'hono'
import type { JsonValue } from '../types/index.js'

export const PROTOCOL_VERSION_HEADER = 'X-Mira-Protocol-Version'
export const MIN_PROTOCOL_VERSION_HEADER = 'X-Mira-Min-Protocol-Version'
export const SCHEMA_ADAPTER_HEADER = 'X-Mira-Schema-Adapter'

export const CURRENT_PROTOCOL_VERSION = '2.0.0'
export const MIN_SUPPORTED_PROTOCOL_VERSION = '1.0.0'

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  raw: string
}

export type CompatibilityStatus = 'current' | 'adapted' | 'unsupported'

export interface ProtocolNegotiation {
  status: CompatibilityStatus
  clientVersion: string
  serverVersion: string
  adapterApplied: string | null
  reason?: string
}

export function parseProtocolVersion(raw: string | undefined | null): ParsedVersion | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^v/i, '')
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(trimmed)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    raw: trimmed,
  }
}

export function evaluateProtocolCompatibility(
  clientRaw?: string | null,
): ProtocolNegotiation {
  const current = parseProtocolVersion(CURRENT_PROTOCOL_VERSION)!
  const min = parseProtocolVersion(MIN_SUPPORTED_PROTOCOL_VERSION)!

  // Missing header = legacy client; treat as v1.0.0 so backward adapters run cleanly.
  if (!clientRaw || !clientRaw.trim()) {
    return {
      status: 'adapted',
      clientVersion: '1.0.0',
      serverVersion: CURRENT_PROTOCOL_VERSION,
      adapterApplied: 'v1_to_v2_default',
    }
  }

  const client = parseProtocolVersion(clientRaw)
  if (!client) {
    return {
      status: 'unsupported',
      clientVersion: clientRaw.trim(),
      serverVersion: CURRENT_PROTOCOL_VERSION,
      adapterApplied: null,
      reason: `Unparseable protocol version "${clientRaw.trim()}". Expected semver >= ${MIN_SUPPORTED_PROTOCOL_VERSION}.`,
    }
  }

  if (client.major < min.major || client.major > current.major) {
    return {
      status: 'unsupported',
      clientVersion: client.raw,
      serverVersion: CURRENT_PROTOCOL_VERSION,
      adapterApplied: null,
      reason: `Protocol version ${client.raw} is outside supported range [${MIN_SUPPORTED_PROTOCOL_VERSION}, ${CURRENT_PROTOCOL_VERSION}].`,
    }
  }

  if (client.major < current.major) {
    return {
      status: 'adapted',
      clientVersion: client.raw,
      serverVersion: CURRENT_PROTOCOL_VERSION,
      adapterApplied: `v${client.major}_to_v${current.major}`,
    }
  }

  return {
    status: 'current',
    clientVersion: client.raw,
    serverVersion: CURRENT_PROTOCOL_VERSION,
    adapterApplied: null,
  }
}

// ── Legacy tool payload field adapters (v1 -> v2) ───────────────────

interface ToolFieldAliasRule {
  from: string
  to: string
}

const TOOL_FIELD_ALIASES: Record<string, readonly ToolFieldAliasRule[]> = {
  read: [
    { from: 'file_path', to: 'path' },
    { from: 'filePath', to: 'path' },
    { from: 'filename', to: 'path' },
  ],
  write: [
    { from: 'file_path', to: 'path' },
    { from: 'filePath', to: 'path' },
    { from: 'filename', to: 'path' },
    { from: 'contents', to: 'content' },
  ],
  edit: [
    { from: 'file_path', to: 'path' },
    { from: 'filePath', to: 'path' },
    { from: 'old_string', to: 'oldString' },
    { from: 'new_string', to: 'newString' },
    { from: 'replace_all', to: 'replaceAll' },
  ],
  bash: [
    { from: 'cmd', to: 'command' },
    { from: 'commandLine', to: 'command' },
  ],
  grep: [
    { from: 'query', to: 'pattern' },
    { from: 'search', to: 'pattern' },
  ],
  webfetch: [
    { from: 'max_chars', to: 'maxChars' },
  ],
  browser: [
    { from: 'max_chars', to: 'maxChars' },
  ],
}

export interface AdaptedToolPayload {
  args: JsonValue
  adapted: boolean
  remappedFields: string[]
}

/**
 * Adapt legacy client tool-call payloads onto the current canonical schema.
 * Never overwrites an already-present canonical field.
 */
export function adaptLegacyToolPayload(
  toolName: string,
  args: JsonValue,
): AdaptedToolPayload {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { args, adapted: false, remappedFields: [] }
  }
  const rules = TOOL_FIELD_ALIASES[toolName]
  if (!rules || rules.length === 0) {
    return { args, adapted: false, remappedFields: [] }
  }

  const record = args as Record<string, JsonValue>
  let cloned: Record<string, JsonValue> | null = null
  const remappedFields: string[] = []

  for (const rule of rules) {
    if (Object.prototype.hasOwnProperty.call(record, rule.from)) {
      if (!cloned) cloned = { ...record }
      if (!Object.prototype.hasOwnProperty.call(cloned, rule.to) || cloned[rule.to] === undefined) {
        cloned[rule.to] = cloned[rule.from]!
        remappedFields.push(`${rule.from}->${rule.to}`)
      }
      delete cloned[rule.from]
    }
  }

  return {
    args: cloned ?? args,
    adapted: remappedFields.length > 0,
    remappedFields,
  }
}

/**
 * Tag an SSE or WebSocket event payload with the server's canonical protocol version.
 */
export function tagProtocolEvent<T extends Record<string, unknown>>(
  event: string,
  payload: T,
  version = CURRENT_PROTOCOL_VERSION,
): T & { event: string; protocolVersion: string } {
  return {
    ...payload,
    event,
    protocolVersion: version,
  }
}

/**
 * Hono middleware enforcing protocol-version negotiation headers on all responses
 * and rejecting incompatible major versions cleanly with HTTP 426.
 */
export function createProtocolVersionMiddleware(): MiddlewareHandler {
  return async (c: Context, next: () => Promise<void>) => {
    const rawHeader =
      c.req.header(PROTOCOL_VERSION_HEADER) ??
      c.req.header('x-mira-protocol-version') ??
      c.req.query('protocol')

    const negotiation = evaluateProtocolCompatibility(rawHeader)
    if (negotiation.status === 'unsupported') {
      const res = c.json(
        {
          error: 'Unsupported protocol version',
          code: 'PROTOCOL_VERSION_UNSUPPORTED',
          message: negotiation.reason,
          clientVersion: negotiation.clientVersion,
          serverVersion: negotiation.serverVersion,
          minSupportedVersion: MIN_SUPPORTED_PROTOCOL_VERSION,
        },
        426,
      )
      res.headers.set(PROTOCOL_VERSION_HEADER, CURRENT_PROTOCOL_VERSION)
      res.headers.set(MIN_PROTOCOL_VERSION_HEADER, MIN_SUPPORTED_PROTOCOL_VERSION)
      return res
    }

    await next()
    c.res.headers.set(PROTOCOL_VERSION_HEADER, CURRENT_PROTOCOL_VERSION)
    c.res.headers.set(MIN_PROTOCOL_VERSION_HEADER, MIN_SUPPORTED_PROTOCOL_VERSION)
    if (negotiation.adapterApplied) {
      c.res.headers.set(SCHEMA_ADAPTER_HEADER, negotiation.adapterApplied)
    }
  }
}
