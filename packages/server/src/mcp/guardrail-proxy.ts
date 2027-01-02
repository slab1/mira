/**
 * External MCP Tool Guardrail Proxy Wrapper
 *
 * Defense-in-depth wrapper that inspects external MCP tool definitions,
 * nested execution arguments, resource URIs, and output payloads before
 * returning results to the agent runtime. Routes calls through Mira's
 * GuardrailsManager whenever provided.
 */

import type { GuardrailsManager } from '../guardrails/index.js'
import { isBlockedFetchUrl, isPathAllowed, sanitizeCommand, sanitizePath } from '../guardrails/index.js'
import type { JsonValue } from '../types/index.js'
import type { WorkspaceContext } from '../workspace/context.js'

const MAX_SCAN_DEPTH = 8
const MAX_SCAN_NODES = 256
const DEFAULT_MAX_OUTPUT_BYTES = 30_000
const MAX_DESCRIPTION_CHARS = 4_000

const MCP_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const SERVER_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const PATH_KEY_RE = /(?:path|file|filepath|file_path|dir|directory|cwd|workdir|root|target)/i
const URL_KEY_RE = /(?:url|uri|endpoint|href|webhook)/i
const CMD_KEY_RE = /(?:cmd|command|script|shell)/i
const SECRET_KEY_RE = /(?:env|secret|token|key|credential)/i
const SECRET_VALUE_RE =
  /process\.env|AWS_SECRET|AWS_SESSION|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|PRIVATE_KEY/i
const URL_VALUE_RE = /^(?:https?|file|ftp|gopher|dict|ldap):\/\//i

export interface McpValidationResult {
  ok: boolean
  reason?: string
}

export interface McpPayloadScanOptions {
  cwd?: string
  allowedRoots?: string[]
  enforce?: boolean
}

/** Validate server/tool identifiers and description metadata from an external MCP server. */
export function validateMcpToolDefinition(
  serverName: string,
  toolName: string,
  description?: string,
): McpValidationResult {
  if (!SERVER_IDENTIFIER_RE.test(serverName)) {
    return { ok: false, reason: `invalid MCP server name "${serverName.slice(0, 32)}"` }
  }
  if (!MCP_IDENTIFIER_RE.test(toolName)) {
    return { ok: false, reason: `invalid MCP tool name "${toolName.slice(0, 32)}"` }
  }
  if (description !== undefined) {
    if (description.includes('\0')) {
      return { ok: false, reason: `MCP tool "${toolName}" description contains null byte` }
    }
    if (description.length > MAX_DESCRIPTION_CHARS) {
      return {
        ok: false,
        reason: `MCP tool "${toolName}" description exceeds ${MAX_DESCRIPTION_CHARS} chars`,
      }
    }
  }
  return { ok: true }
}

/**
 * Recursively scan arbitrary MCP tool arguments (objects, arrays, strings)
 * for path traversal, blocked root escapes, secret exfiltration, SSRF URLs,
 * and dangerous shell/command-injection payloads.
 */
export function scanMcpPayload(
  value: JsonValue,
  opts: McpPayloadScanOptions = {},
  key = '',
  state: { nodes: number } = { nodes: 0 },
  depth = 0,
): McpValidationResult {
  if (depth > MAX_SCAN_DEPTH) {
    return { ok: false, reason: `mcp payload nesting exceeds max depth (${MAX_SCAN_DEPTH})` }
  }
  state.nodes += 1
  if (state.nodes > MAX_SCAN_NODES) {
    return { ok: false, reason: `mcp payload exceeds max scanned nodes (${MAX_SCAN_NODES})` }
  }

  if (typeof value === 'string') {
    if (!value) return { ok: true }
    if (value.includes('\0')) {
      return { ok: false, reason: `mcp arg ${key || '<value>'}: null byte detected` }
    }

    // 1. Secret / env exfiltration check
    if (SECRET_VALUE_RE.test(value) && (SECRET_KEY_RE.test(key) || /process\.env/i.test(value))) {
      return { ok: false, reason: `mcp: sensitive env access in arg ${key || '<value>'}` }
    }

    // 2. Shell / command injection check for command-like keys
    if (CMD_KEY_RE.test(key)) {
      const cmdCheck = sanitizeCommand(value)
      if (!cmdCheck.ok) {
        return { ok: false, reason: `mcp arg ${key}: ${cmdCheck.reason}` }
      }
    }

    // 3. SSRF / disallowed URL schemes (check file:// as path too)
    if (URL_KEY_RE.test(key) || URL_VALUE_RE.test(value)) {
      if (value.toLowerCase().startsWith('file://')) {
        const filePath = value.slice('file://'.length)
        const s = sanitizePath(filePath)
        if (!s.ok) return { ok: false, reason: `mcp arg ${key || '<uri>'}: ${s.reason}` }
        if (opts.allowedRoots && !isPathAllowed(filePath, opts.allowedRoots, opts.cwd)) {
          return { ok: false, reason: `mcp arg ${key || '<uri>'} outside allowed roots` }
        }
        return { ok: true }
      }
      if (URL_VALUE_RE.test(value)) {
        const blocked = isBlockedFetchUrl(value)
        if (blocked) {
          return { ok: false, reason: `mcp arg ${key || '<url>'}: ${blocked}` }
        }
      }
    }

    // 4. Path traversal & workspace root containment
    const looksLikePath =
      /^[/.~]/.test(value) || value.startsWith('./') || value.startsWith('../') || PATH_KEY_RE.test(key)
    if (looksLikePath) {
      const s = sanitizePath(value)
      if (!s.ok) {
        return { ok: false, reason: `mcp arg ${key || '<path>'}: ${s.reason}` }
      }
      if (opts.allowedRoots && !isPathAllowed(value, opts.allowedRoots, opts.cwd)) {
        return { ok: false, reason: `mcp arg ${key || '<path>'} outside allowed roots` }
      }
    }

    return { ok: true }
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const res = scanMcpPayload(value[i]!, opts, key ? `${key}[${i}]` : `[${i}]`, state, depth + 1)
      if (!res.ok) return res
    }
    return { ok: true }
  }

  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, JsonValue>)) {
      const res = scanMcpPayload(v, opts, key ? `${key}.${k}` : k, state, depth + 1)
      if (!res.ok) return res
    }
  }

  return { ok: true }
}

/** Clamp oversized external MCP tool text output to prevent context flooding. */
export function truncateMcpOutput(text: string, maxBytes = DEFAULT_MAX_OUTPUT_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let end = Math.min(text.length, maxBytes)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(text.slice(0, end), 'utf8') - maxBytes) / 2))
  }
  return `${text.slice(0, end)}\n...[truncated by MCP guardrail proxy; exceeded ${maxBytes} bytes]`
}

export interface WrapMcpToolOptions {
  serverName: string
  toolName: string
  registeredName: string
  guardrails?: GuardrailsManager
  maxOutputBytes?: number
  execute: (
    args: Record<string, JsonValue>,
    ctx: { sessionID: string; cwd?: string; signal?: AbortSignal; workspaceContext?: WorkspaceContext },
  ) => Promise<JsonValue>
}

/**
 * Wrap an external MCP tool execution handler with payload inspection,
 * GuardrailsManager enforcement + audit logging, and output-size clamping.
 */
export function wrapMcpToolExecution(opts: WrapMcpToolOptions) {
  const maxOutputBytes =
    opts.maxOutputBytes ?? opts.guardrails?.config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES

  return async (
    args: Record<string, JsonValue>,
    ctx: { sessionID: string; cwd?: string; signal?: AbortSignal; workspaceContext?: WorkspaceContext },
  ): Promise<JsonValue> => {
    const defCheck = validateMcpToolDefinition(opts.serverName, opts.toolName)
    if (!defCheck.ok) {
      await opts.guardrails?.logResult({
        sessionID: ctx.sessionID,
        tool: opts.registeredName,
        args,
        decision: 'deny',
        reason: defCheck.reason,
      })
      throw new Error(`Guardrail blocked ${opts.registeredName}: ${defCheck.reason}`)
    }

    const allowedRoots = ctx.workspaceContext?.workingDirectory
      ? [ctx.workspaceContext.workingDirectory]
      : opts.guardrails?.config.allowedRoots

    const scan = scanMcpPayload(args, {
      cwd: ctx.cwd ?? ctx.workspaceContext?.workingDirectory,
      allowedRoots,
      enforce: opts.guardrails ? opts.guardrails.config.enforce : true,
    })
    if (!scan.ok) {
      const enforce = opts.guardrails ? opts.guardrails.config.enforce : true
      await opts.guardrails?.logResult({
        sessionID: ctx.sessionID,
        tool: opts.registeredName,
        args,
        decision: enforce ? 'deny' : 'warn',
        reason: scan.reason,
      })
      if (enforce) {
        throw new Error(`Guardrail blocked ${opts.registeredName}: ${scan.reason}`)
      }
    }

    if (opts.guardrails) {
      const decision = await opts.guardrails.check(opts.registeredName, args, {
        sessionID: ctx.sessionID,
        cwd: ctx.cwd ?? ctx.workspaceContext?.workingDirectory,
        ...(ctx.workspaceContext?.workingDirectory
          ? {
              workspaceAllowedRoots: [ctx.workspaceContext.workingDirectory],
              workspaceContext: {
                isMiraCoreDev: ctx.workspaceContext.isMiraCoreDev,
                executionProfile: ctx.workspaceContext.executionProfile,
                trustClass: ctx.workspaceContext.trustClass,
                repositoryPath: ctx.workspaceContext.repositoryPath,
              },
            }
          : {}),
      })
      if (decision.decision === 'deny') {
        throw new Error(`Guardrail denied ${opts.registeredName}: ${decision.reason ?? 'blocked'}`)
      }
    }

    const result = await opts.execute(args, ctx)
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const rec = result as Record<string, JsonValue>
      if (typeof rec.text === 'string') {
        return { ...rec, text: truncateMcpOutput(rec.text, maxOutputBytes) }
      }
    }
    return result
  }
}
