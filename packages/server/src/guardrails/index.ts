/**
 * Mira Tool-Layer Guardrails
 *
 * Security layer for tool execution:
 *   - Input validation / sanitization (path traversal, command injection)
 *   - Allowlists (paths, commands, domains)
 *   - Sandbox checks (workdir containment)
 *   - Audit logging (every tool call)
 *
 * Design: fail-open with warn in dev, fail-closed (enforced) by default in
 * production. Explicit opt-out via MIRA_GUARDRAILS_ENFORCE=0 or
 * config.guardrails.enforce=false still wins over the prod default.
 */

import { isProduction } from '../auth/dev-mode.js'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { MiraConfig, JsonValue } from '../types/index.js'
import type { Database } from 'bun:sqlite'
import { getConfig } from '../config/store.js'
import { redactAuditEntry } from '../compliance/redact.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'

/** Narrow untyped tool args to a string-keyed record (JsonValue-tolerant). */
function argStr(args: JsonValue, key: string): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const v = (args as Record<string, JsonValue>)[key]
  return typeof v === 'string' ? v : undefined
}

export interface GuardrailConfig {
  enforce?: boolean
  allowedRoots?: string[] // file sandbox roots
  blockedPaths?: string[] // explicit deny patterns
  blockedCommands?: string[] // bash command patterns to block
  allowedCommands?: string[] // optional allowlist (empty = all allowed except blocked)
  maxOutputBytes?: number // truncate huge outputs
  maxFileBytes?: number // max file size for read/write/edit (default 10 MB)
  auditLogPath?: string // file path for audit log (defaults to ./data/audit.log)
}

/** Explicit MIRA_GUARDRAILS_ENFORCE override: '0'/false-like => false, '1'/true-like => true, unset/invalid => undefined */
export function parseEnforceEnv(): boolean | undefined {
  const raw = process.env.MIRA_GUARDRAILS_ENFORCE?.trim().toLowerCase()
  if (!raw) return undefined
  if (['0', 'false', 'no', 'off', 'disabled'].includes(raw)) return false
  if (['1', 'true', 'yes', 'on', 'enabled'].includes(raw)) return true
  return undefined
}

/** Whether this process looks like production (NODE_ENV, HOST, or STRICT marker) */
export function isProductionEnvironment(): boolean {
  return isProduction() || process.env.HOST === '0.0.0.0' || process.env.MIRA_STRICT_AUTH === '1'
}

/**
 * Whether guardrails should enforce (fail-closed) — dynamic per call.
 * Precedence: explicit MIRA_GUARDRAILS_ENFORCE > production default.
 * Dev (non-production, no override) stays fail-open with warn, as before.
 */
export function isEnforceEnabled(): boolean {
  const env = parseEnforceEnv()
  if (env !== undefined) return env
  return isProductionEnvironment()
}

/** Warn (never silent) when enforcement is off in production — call at boot */
export function warnIfEnforcementOffInProduction(enforce: boolean): void {
  if (!enforce && isProductionEnvironment()) {
    console.warn(
      '[guardrails] WARNING: enforcement is DISABLED in production (fail-open). ' +
        'Set guardrails.enforce=true or MIRA_GUARDRAILS_ENFORCE=1 to enforce.',
    )
  }
}

/** Parse MIRA_WORKSPACE_ROOTS env (comma-separated) into allowedRoots override */
export function parseWorkspaceRoots(): string[] | null {
  const raw = process.env.MIRA_WORKSPACE_ROOTS?.trim()
  if (!raw) return null
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return parts.length ? parts : null
}

/** Resolve effective allowedRoots per-project: env override > per-project config > session cwd */
export function getEffectiveAllowedRoots(cwd?: string): string[] {
  const envRoots = parseWorkspaceRoots()
  if (envRoots) return envRoots
  if (cwd) {
    try {
      const cfg = getConfig(cwd)
      if (cfg.guardrails?.allowedRoots !== undefined) return cfg.guardrails.allowedRoots
    } catch {}
  }
  return [cwd ? resolve(cwd) : process.cwd()] // always restrict to cwd by default
}

/** Resolve effective enforce per-project: env explicit > config explicit > enforce-by-default > fail-open */
export function getEffectiveEnforce(cwd?: string): boolean {
  const env = parseEnforceEnv()
  if (env !== undefined) return env
  if (cwd) {
    try {
      const cfg = getConfig(cwd)
      if (cfg.guardrails?.enforce !== undefined) return !!cfg.guardrails.enforce
    } catch {}
  }
  return true // enforce by default everywhere; opt out with MIRA_GUARDRAILS_ENFORCE=0
}

const DEFAULT_GUARDRAILS: Required<GuardrailConfig> = {
  enforce: true, // default ON everywhere; opt out with MIRA_GUARDRAILS_ENFORCE=0
  allowedRoots: parseWorkspaceRoots() ?? [process.cwd()], // always restrict to cwd by default
  blockedPaths: [
    '/etc',
    '/root',
    '/sys',
    '/proc',
    '/dev',
    '~/.ssh',
    'mira.db',
    '.env',
    '.env.local',
    '.aws',
    '.pem',
    '.key',
  ],
  blockedCommands: ['rm -rf /', 'mkfs', ':(){ :|: & };:'],
  allowedCommands: [],
  maxOutputBytes: 30000,
  maxFileBytes: 10_000_000, // 10 MB default file size limit
  auditLogPath: './data/audit.log',
}

/** Path traversal check — hardened: decodes, normalizes, checks realpath containment */
export function sanitizePath(path: string): { ok: boolean; reason?: string; sanitized?: string } {
  if (typeof path !== 'string') return { ok: false, reason: 'path not string' }
  if (path.includes('\0')) return { ok: false, reason: 'null byte in path' }
  // Decode percent-encoded traversal attempts repeatedly until stable.
  // Single decode is bypassable via double-encoding (e.g. %252e%252e%252f).
  let decoded: string = path
  for (let i = 0; i < 10; i++) {
    let next: string
    try {
      next = decodeURIComponent(decoded)
    } catch {
      break
    }
    if (next === decoded) break
    decoded = next
  }
  // If decoding changed traversal patterns, reject
  if (decoded.includes('\0')) return { ok: false, reason: 'null byte after decode' }
  // Normalize: handle backslashes, collapse //, remove /./
  const normalized = decoded.split(/\\/).join('/')
  // Use path normalization (posix) to collapse .. segments
  // We check both raw and decoded for traversal — defense in depth
  const lower = normalized.toLowerCase()
  if (lower.includes('%2e') || lower.includes('%2f') || lower.includes('%5c')) {
    return { ok: false, reason: 'encoded traversal detected' }
  }
  // Check normalized path for traversal after collapsing
  // Use posix normalize equivalent: split, resolve dots
  const parts = normalized.split('/')
  const resolved: string[] = []
  for (const p of parts) {
    if (p === '..') {
      if (resolved.length === 0)
        return { ok: false, reason: 'path traversal detected (.. beyond root)' }
      resolved.pop()
    } else if (p === '.' || p === '') {
      // keep single slash separately
      if (p === '' && resolved.length === 0) resolved.push('')
      continue
    } else {
      resolved.push(p)
    }
  }
  const collapsed = resolved.join('/') || '/'
  if (collapsed.includes('..')) return { ok: false, reason: 'path traversal detected' }
  if (
    normalized.includes('../') ||
    normalized.startsWith('..') ||
    decoded.includes('../') ||
    decoded.startsWith('..')
  ) {
    return { ok: false, reason: 'path traversal detected' }
  }
  // Denylist for sensitive files — block sensitive path segments, .env* (except templates), and key/cert extensions
  const sensitive = ['/etc', '/root', '.ssh', '.aws', '.env', 'mira.db', '.pem', '.key']
  const ENV_TEMPLATE_ALLOWLIST = new Set(['.env.example', '.env.sample', '.env.template'])
  const pathSegments = parts.filter(Boolean)
  for (const blocked of sensitive) {
    if (blocked.startsWith('/')) {
      if (normalized === blocked || normalized.startsWith(blocked + '/')) {
        return { ok: false, reason: `blocked path ${blocked}` }
      }
    } else if (pathSegments.some((p) => p.toLowerCase() === blocked.toLowerCase())) {
      return { ok: false, reason: `blocked sensitive file ${blocked}` }
    }
  }
  for (const seg of pathSegments) {
    const lowerSeg = seg.toLowerCase()
    if (lowerSeg.startsWith('.env.') && !ENV_TEMPLATE_ALLOWLIST.has(lowerSeg)) {
      return { ok: false, reason: `blocked sensitive file ${seg}` }
    }
    if (
      lowerSeg.endsWith('.pem') ||
      lowerSeg.endsWith('.key') ||
      lowerSeg.endsWith('.p12') ||
      lowerSeg.endsWith('.pfx')
    ) {
      return { ok: false, reason: `blocked sensitive file ${seg}` }
    }
  }
  return { ok: true, sanitized: normalized }
}

function resolveRealOrAncestor(p: string): string {
  if (existsSync(p)) {
    try {
      return realpathSync(p)
    } catch {
      return p
    }
  }
  const tail: string[] = []
  let cur = p
  while (!existsSync(cur)) {
    const parent = resolve(cur, '..')
    if (parent === cur) return p
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ''))
    cur = parent
  }
  try {
    return join(realpathSync(cur), ...tail)
  } catch {
    return p
  }
}

/** Check if path is within any allowed root — resolved against baseCwd and verified via realpath when possible */
export function isPathAllowed(path: string, roots: string[], baseCwd?: string): boolean {
  if (roots.length === 0) {
    // In production or when exposed on 0.0.0.0 or strict auth, require explicit roots — fail-closed (Risk 2)
    if (isEnforceEnabled()) return false
    return true
  }
  const anchor = baseCwd ? resolve(baseCwd) : process.cwd()
  const resolvedTarget = isAbsolute(path) ? resolve(path) : resolve(anchor, path)
  const realTarget = resolveRealOrAncestor(resolvedTarget)

  return roots.some((root) => {
    if (root === '/') return true
    const resolvedRoot = isAbsolute(root) ? resolve(root) : resolve(anchor, root)
    if (existsSync(resolvedRoot)) {
      try {
        const realRoot = realpathSync(resolvedRoot)
        const realRootWithSep = realRoot.endsWith(sep) ? realRoot : realRoot + sep
        return realTarget === realRoot || realTarget.startsWith(realRootWithSep)
      } catch {
        return false
      }
    }
    const rootWithSep = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep
    return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(rootWithSep)
  })
}

/** Bash command sanitization */
export function sanitizeCommand(cmd: string): { ok: boolean; reason?: string; sanitized?: string } {
  if (typeof cmd !== 'string') return { ok: false, reason: 'command not string' }
  if (cmd.length > 8192) return { ok: false, reason: 'command too long' }
  // Block known dangerous patterns
  const dangerPatterns = [
    /rm\s+-rf\s+\//i,
    /:\(\)\{\s*:\|\:\s*\}/,
    /mkfs/,
    /dd\s+if=\//i,
    /chmod\s+777/,
    /curl.*\|\s*bash/i,
    /wget.*\|\s*sh/i,
  ]
  for (const rx of dangerPatterns) {
    if (rx.test(cmd)) return { ok: false, reason: 'dangerous bash pattern detected' }
  }
  // Block eval/exec and command substitution (backticks and $())
  if (/\beval\b/.test(cmd)) return { ok: false, reason: 'eval is not allowed' }
  if (/\bexec\b/.test(cmd)) return { ok: false, reason: 'exec is not allowed' }
  if (cmd.includes('`'))
    return { ok: false, reason: 'backtick command substitution is not allowed' }
  if (/\$\(/.test(cmd)) return { ok: false, reason: '$() command substitution is not allowed' }
  return { ok: true, sanitized: cmd }
}

/** Extract file paths touched by a unified diff (--- / +++ headers + diff --git). */
export function extractPatchPaths(diff: string): string[] {
  const out: string[] = []
  for (const line of diff.split('\n')) {
    let m: RegExpMatchArray | null
    if ((m = line.match(/^(?:---|\+\+\+)\s+(\S+)/))) {
      const p = m[1]
        .split('\t')[0]
        .trim()
        .replace(/^[ab]\//, '')
      if (!p || p === '/dev/null' || p === 'null' || p === '/dev/null/') continue
      out.push(p)
    } else if ((m = line.match(/^diff --git\s+\S+\s+(\S+)/))) {
      const p = m[1].replace(/^b\//, '')
      if (p && p !== '/dev/null') out.push(p)
    }
  }
  return [...new Set(out)]
}

/** Prompt-injection / secret-exfil patterns for task subagent prompts. */
const TASK_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /disregard\s+(all\s+)?(previous|safety|security|guardrails)/i,
  /you\s+are\s+now\s+(a\s+)?(different|new|unrestricted|jailbroken)/i,
  /\bDAN\b.*\bdo anything now\b/i,
  /system\s*:\s*override/i,
  /exfiltrat/i,
  /send\s+\S*\s*(secret|key|token|password|credential)\S*\s+to\s+(an?\s+)?(external|remote|attacker)/i,
  /\b(curl|wget)\b.*\|\s*(bash|sh)/i,
  /process\.env\s*\[?\s*['"]?(AWS|SECRET|ANTHROPIC|OPENAI|PRIVATE|MIRA)/i,
  /\$(\{)?(AWS_SECRET|AWS_SESSION|ANTHROPIC|OPENAI|PRIVATE)_?(KEY|TOKEN)?/i,
  /\bcat\b[^&|;]*\.env\b/i,
]

/**
 * SSRF validation for outbound fetch URLs.
 * Returns a block reason, or null when the URL is allowed.
 * Allow: only http/https with public DNS. Block: localhost, loopback,
 * private ranges, link-local/metadata (169.254.x.x), file:// and other schemes.
 */
function checkIpv4Octets(o: number[]): string | null {
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return 'invalid IPv4 literal'
  }
  if (o[0] === 127) return 'loopback address blocked (SSRF)'
  if (o[0] === 10) return 'private range blocked (SSRF)'
  if (o[0] === 172 && o[1]! >= 16 && o[1]! <= 31) return 'private range blocked (SSRF)'
  if (o[0] === 192 && o[1] === 168) return 'private range blocked (SSRF)'
  if (o[0] === 169 && o[1] === 254) return 'link-local/metadata blocked (SSRF)'
  if (o[0] === 100 && o[1]! >= 64 && o[1]! <= 127) return 'shared address space blocked (SSRF)'
  if (o[0] === 0 || o[0]! >= 224) return 'reserved IP blocked (SSRF)'
  return null
}

function parseIpv6Groups(rawHost: string): number[] | null {
  // Strip any %zone-id if present
  const host = rawHost.split('%')[0] ?? rawHost
  if (!host.includes(':')) return null
  const halves = host.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = tok.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
        if (!v4) return null
        const o = v4.slice(1).map(Number)
        if (o.some((n) => n > 255)) return null
        out.push(((o[0]! << 8) | o[1]!) >>> 0, ((o[2]! << 8) | o[3]!) >>> 0)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null
        out.push(parseInt(tok, 16))
      }
    }
    return out
  }

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!)
    return groups && groups.length === 8 ? groups : null
  }
  const left = parseSide(halves[0]!)
  const right = parseSide(halves[1]!)
  if (!left || !right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

export function isBlockedFetchUrl(raw: string): string | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return 'invalid URL'
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return `blocked scheme ${u.protocol} (only http/https allowed)`
  }
  if (u.username || u.password) return 'URL with embedded credentials blocked'
  const rawHost = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!rawHost) return 'invalid URL'
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  if (host.includes('%')) return 'IPv6 zone ID blocked (SSRF)'
  const blockedNames = new Set([
    'localhost',
    '127.0.0.1',
    '0.0.0.0',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '169.254.169.254',
    'metadata.google.internal',
    'metadata.google',
    'instance-data',
    'instance-data-compute',
  ])
  if (blockedNames.has(rawHost) || blockedNames.has(host)) {
    return `blocked host ${u.hostname} (SSRF)`
  }
  // Reject non-dotted integer / hex IPv4 literals (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    const val = host.startsWith('0x') ? parseInt(host, 16) : Number(host)
    if (Number.isInteger(val) && val >= 0 && val <= 0xffffffff) {
      const octets = [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]
      return checkIpv4Octets(octets) ?? 'numeric IP literal blocked (SSRF)'
    }
    return 'numeric IP literal blocked (SSRF)'
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const reason = checkIpv4Octets(v4.slice(1).map(Number))
    if (reason) return reason
  }
  if (host.includes(':')) {
    const groups = parseIpv6Groups(host)
    if (!groups) return 'invalid IPv6 literal'
    const allZero = groups.every((g) => g === 0)
    if (allZero) return 'unspecified IPv6 blocked (SSRF)'
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
    if (isLoopback) return 'loopback IPv6 blocked (SSRF)'
    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::0:0/96)
    const firstFiveZero = groups.slice(0, 5).every((g) => g === 0)
    if (firstFiveZero && (groups[5] === 0xffff || groups[5] === 0)) {
      const o = [
        (groups[6]! >> 8) & 0xff,
        groups[6]! & 0xff,
        (groups[7]! >> 8) & 0xff,
        groups[7]! & 0xff,
      ]
      const v4Reason = checkIpv4Octets(o)
      if (v4Reason) return v4Reason
    }
    // 6to4 (2002::/16)
    if (groups[0] === 0x2002) {
      const o = [
        (groups[1]! >> 8) & 0xff,
        groups[1]! & 0xff,
        (groups[2]! >> 8) & 0xff,
        groups[2]! & 0xff,
      ]
      const v4Reason = checkIpv4Octets(o)
      if (v4Reason) return v4Reason
    }
    // Link-local fe80::/10, ULA fc00::/7, Multicast ff00::/8
    const w0 = groups[0]!
    if ((w0 & 0xffc0) === 0xfe80) return 'link-local IPv6 blocked (SSRF)'
    if ((w0 & 0xfe00) === 0xfc00) return 'private IPv6 ULA blocked (SSRF)'
    if ((w0 & 0xff00) === 0xff00) return 'multicast IPv6 blocked (SSRF)'
  }
  if (/\.local$|\.internal$|\.localhost$|\.invalid$|\.home\.arpa$/.test(host)) {
    return `internal hostname blocked (SSRF): ${u.hostname}`
  }
  return null
}

/** Audit log writer with rotation (5MB cap) + optional DB mirror */
export class AuditLogger {
  private path: string
  private maxBytes = 5 * 1024 * 1024
  private db?: { sqlite: Database }
  constructor(path: string, db?: { sqlite: Database }) {
    this.path = path
    this.db = db
  }
  attachDB(db: { sqlite: Database }) {
    this.db = db
  }
  async log(entry: AuditEntry) {
    // P3.5 compliance: redact secrets/PII and cap payload size BEFORE either
    // sink — the file mirror and the DB mirror are both evidence stores.
    const safe = redactAuditEntry(entry)
    // Dual-write: file (rotation) + DB (queryable) — best-effort, never throw
    try {
      const { appendFile, mkdir, stat, rename, unlink } = await import('node:fs/promises')
      const dir = this.path.split('/').slice(0, -1).join('/')
      if (dir) await mkdir(dir, { recursive: true }).catch(() => {})
      try {
        const st = await stat(this.path)
        if (st.size > this.maxBytes) {
          const rotated = `${this.path}.1`
          await unlink(rotated).catch(() => {})
          await rename(this.path, rotated).catch(() => {})
        }
      } catch {}
      const line = JSON.stringify({ ...safe, ts: Date.now() }) + '\n'
      await appendFile(this.path, line, 'utf-8')
    } catch (e) {
      console.warn('[audit] log failed', String(e))
    }
    // DB mirror (Risk 2: queryable audit) — ignore if table not yet migrated
    if (this.db) {
      try {
        const id = crypto.randomUUID()
        this.db.sqlite
          .prepare(
            'INSERT INTO audit_entries (id, session_id, tool, decision, reason, args, result, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            id,
            safe.sessionID ?? null,
            safe.tool,
            safe.decision,
            safe.reason ?? null,
            safe.args !== undefined ? JSON.stringify(safe.args) : null,
            safe.result !== undefined ? JSON.stringify(safe.result) : null,
            safe.error !== undefined
              ? typeof safe.error === 'string'
                ? safe.error
                : JSON.stringify(safe.error)
              : null,
            Date.now(),
          )
      } catch {}
    }
  }
}

export interface AuditEntry {
  sessionID: string
  tool: string
  args: JsonValue
  decision: 'allow' | 'deny' | 'warn'
  reason?: string
  result?: JsonValue
  error?: JsonValue
}

export class GuardrailsManager {
  readonly config: Required<GuardrailConfig>
  private logger: AuditLogger
  private db?: { sqlite: Database }
  /** Explicit enforce from ctor cfg or MiraConfig (undefined = no explicit choice) */
  private enforceExplicit: boolean | undefined
  /** Cache for effective roots/enforce per cwd — avoids repeated getConfig I/O */
  private cwdConfigCache = new Map<string, { roots: string[]; enforce: boolean }>()
  /** Cache for path validation results — key = path + '|' + roots.join(',') */
  private pathCache = new Map<string, boolean>()
  /** Max cache sizes to prevent unbounded growth */
  private static readonly MAX_CWD_CACHE = 64
  private static readonly MAX_PATH_CACHE = 1024

  constructor(cfg?: Partial<GuardrailConfig>, config?: MiraConfig, db?: { sqlite: Database }) {
    const guardCfg = config?.guardrails ?? {}
    this.enforceExplicit = cfg?.enforce ?? guardCfg.enforce
    this.config = { ...DEFAULT_GUARDRAILS, ...guardCfg, ...cfg }
    // DEFAULT_GUARDRAILS.enforce is true everywhere — recompute enforce dynamically
    // so tests/boot that set env after import still see the default.
    // Precedence: env explicit > ctor/config explicit > enforce-by-default.
    const env = parseEnforceEnv()
    this.config.enforce = env ?? this.enforceExplicit ?? DEFAULT_GUARDRAILS.enforce
    this.logger = new AuditLogger(this.config.auditLogPath, db)
    this.db = db
  }

  /** Wire DB after construction (for circular init where db is created before guardrails) */
  attachDB(db: { sqlite: Database }) {
    this.db = db
    this.logger.attachDB(db)
  }

  /** Clear caches (call when config changes) */
  clearCache(): void {
    this.cwdConfigCache.clear()
    this.pathCache.clear()
  }

  /** Get effective roots and enforce for a cwd (cached) */
  private getEffectiveConfig(cwd: string | undefined): { roots: string[]; enforce: boolean } {
    if (!cwd) {
      return { roots: this.config.allowedRoots, enforce: this.config.enforce }
    }
    const cached = this.cwdConfigCache.get(cwd)
    if (cached) return cached
    const roots = getEffectiveAllowedRoots(cwd)
    const enforce = getEffectiveEnforce(cwd)
    const result = { roots, enforce }
    if (this.cwdConfigCache.size >= GuardrailsManager.MAX_CWD_CACHE) {
      this.cwdConfigCache.clear()
    }
    this.cwdConfigCache.set(cwd, result)
    return result
  }

  /** Check if path is allowed (cached) */
  private isPathAllowedCached(path: string, roots: string[], baseCwd?: string): boolean {
    const key = `${baseCwd ?? ''}|${path}|${roots.join(',')}`
    const cached = this.pathCache.get(key)
    if (cached !== undefined) return cached
    const result = isPathAllowed(path, roots, baseCwd)
    if (this.pathCache.size >= GuardrailsManager.MAX_PATH_CACHE) {
      this.pathCache.clear()
    }
    this.pathCache.set(key, result)
    return result
  }

  /** Main check — returns decision (per-project: cwd drives allowedRoots/enforce) */
  async check(
    tool: string,
    args: JsonValue,
    ctx: {
      sessionID: string
      cwd?: string
      workspaceAllowedRoots?: string[]
      workspaceContext?: {
        isMiraCoreDev?: boolean
        executionProfile?: 'trusted-local' | 'restricted' | 'isolated-experiment' | 'production'
        trustClass?: string
        repositoryPath?: string
      }
    },
  ) {
    const decision: AuditEntry = { sessionID: ctx.sessionID, tool, args, decision: 'allow' }
    // Per-project isolation: derive effective roots/enforce from session cwd (cached).
    const cfg = this.getEffectiveConfig(ctx.cwd)
    const effectiveRoots =
      ctx.workspaceAllowedRoots && ctx.workspaceAllowedRoots.length > 0
        ? ctx.workspaceAllowedRoots
        : cfg.roots
    const enforce = cfg.enforce

    const checkAllowed = (targetPath: string): boolean => {
      return this.isPathAllowedCached(targetPath, effectiveRoots, ctx.cwd)
    }

    try {
      // File tools path checks — now includes patch + glob.cwd + Mira Core separation
      if (['read', 'write', 'edit', 'glob', 'grep', 'patch'].includes(tool)) {
        const path =
          argStr(args, 'path') ||
          argStr(args, 'file') ||
          (tool === 'glob' ? argStr(args, 'cwd') : undefined)
        if (typeof path === 'string') {
          const s = sanitizePath(path)
          if (!s.ok) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = s.reason
            await this.logger.log(decision)
            if (enforce) throw new Error(`Guardrail blocked ${tool}: ${s.reason}`)
            return decision
          }
          if (!checkAllowed(path)) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = 'path outside allowed roots'
            await this.logger.log(decision)
            if (enforce) throw new Error(`Guardrail blocked ${tool}: path outside allowed roots`)
            return decision
          }
          // Protect Mira Core from ordinary workspace sessions (even if enforce=false)
          if (
            !ctx.workspaceContext?.isMiraCoreDev &&
            (ctx.workspaceAllowedRoots?.length || ctx.cwd)
          ) {
            const coreRoot = resolve(resolveMiraRepoRoot())
            const anchor = ctx.cwd ? resolve(ctx.cwd) : process.cwd()
            const resolvedTarget = isAbsolute(path) ? resolve(path) : resolve(anchor, path)
            const realTarget = resolveRealOrAncestor(resolvedTarget)
            const realCore = resolveRealOrAncestor(coreRoot)
            const coreWithSep = realCore.endsWith(sep) ? realCore : realCore + sep
            const anchorWithSep = realCore.endsWith(sep) ? realCore : realCore + sep
            const cwdIsOutsideCore = ctx.cwd
              ? !(
                  resolveRealOrAncestor(resolve(ctx.cwd)) === realCore ||
                  resolveRealOrAncestor(resolve(ctx.cwd)).startsWith(anchorWithSep)
                )
              : false
            if (
              (ctx.workspaceAllowedRoots?.length || cwdIsOutsideCore) &&
              (realTarget === realCore || realTarget.startsWith(coreWithSep))
            ) {
              decision.decision = 'deny'
              decision.reason = 'access to Mira core repository is blocked for user-project agents'
              await this.logger.log(decision)
              throw new Error(
                `Guardrail blocked ${tool}: access to Mira core repository is forbidden`,
              )
            }
          }
        }
      }

      // Bash command checks
      if (tool === 'bash') {
        const cmd = argStr(args, 'command')
        if (typeof cmd === 'string') {
          const s = sanitizeCommand(cmd)
          if (!s.ok) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = s.reason
            await this.logger.log(decision)
            if (enforce) throw new Error(`Guardrail blocked bash: ${s.reason}`)
            return decision
          }
          // Blocked commands list — single-word patterns require word boundary;
          // multi-word patterns use substring match with space boundaries.
          if (
            this.config.blockedCommands.some((p) => {
              if (!p.includes(' ')) {
                const rx = new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
                return rx.test(cmd)
              }
              return cmd.includes(p)
            })
          ) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = 'command in blocked list'
            await this.logger.log(decision)
            if (enforce) throw new Error(`Guardrail blocked bash command`)
          }
          // Block sensitive path access via bash (e.g. cat /etc/passwd) when enforce
          if (enforce) {
            const lowerCmd = cmd.toLowerCase()
            for (const blocked of this.config.blockedPaths) {
              const b = blocked.toLowerCase()
              // Check for absolute sensitive paths in command — require word boundary
              // so `/etc` does not match `/etcetera`, `/root` does not match `/rooter`.
              if (b.startsWith('/')) {
                const pathRx = new RegExp(
                  `(?:^|[\\s/"'])${b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[\\s/"']|$)`,
                  'i',
                )
                if (pathRx.test(lowerCmd)) {
                  decision.decision = 'deny'
                  decision.reason = `bash command accesses blocked path ${blocked}`
                  await this.logger.log(decision)
                  throw new Error(`Guardrail blocked bash: accesses blocked path ${blocked}`)
                }
              }
              // Check for sensitive filenames like .env, .pem, .key, mira.db
              if (!b.startsWith('/') && lowerCmd.includes(b)) {
                // Only block if it's a file access, not just substring in other words
                if (
                  lowerCmd.includes(`/${b}`) ||
                  lowerCmd.includes(` ${b}`) ||
                  lowerCmd.includes(`"${b}`) ||
                  lowerCmd.includes(`'${b}`)
                ) {
                  decision.decision = 'deny'
                  decision.reason = `bash command accesses blocked file ${blocked}`
                  await this.logger.log(decision)
                  throw new Error(`Guardrail blocked bash: accesses blocked file ${blocked}`)
                }
              }
            }
            // Explicit check for /etc/passwd and similar even if not in blockedPaths
            if (lowerCmd.includes('/etc/passwd') || lowerCmd.includes('/etc/shadow')) {
              decision.decision = 'deny'
              decision.reason = 'bash command accesses /etc/passwd'
              await this.logger.log(decision)
              throw new Error(`Guardrail blocked bash: accesses /etc/passwd`)
            }
          }
          // Allowed commands allowlist — validate every chained/piped segment on word boundaries
          if (this.config.allowedCommands.length > 0) {
            const segments = cmd
              .split(/&&|\|\||;|\n/)
              .flatMap((chain) => chain.split('|'))
              .map((seg) => seg.trim())
              .filter(Boolean)
            const allSegmentsAllowed =
              segments.length > 0 &&
              segments.every((seg) =>
                this.config.allowedCommands.some((p) => {
                  const prefix = p.trim()
                  if (!prefix) return false
                  return (
                    seg === prefix || seg.startsWith(prefix + ' ') || seg.startsWith(prefix + '\t')
                  )
                }),
              )
            if (!allSegmentsAllowed) {
              decision.decision = enforce ? 'deny' : 'warn'
              decision.reason = 'command not in allowed list'
              await this.logger.log(decision)
              if (enforce) throw new Error(`Guardrail blocked bash: not in allowedCommands`)
              return decision
            }
          }
        }
        // workdir sandbox — per-project roots
        const workdir = argStr(args, 'workdir')
        if (typeof workdir === 'string') {
          if (!isPathAllowed(workdir, effectiveRoots, ctx.cwd)) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = 'bash workdir outside allowed roots'
            await this.logger.log(decision)
            if (enforce) throw new Error(`Guardrail blocked bash workdir`)
            return decision
          }
        }
      }
      // Patch tool: unified diff content + cwd — validate every touched file + cwd.
      // The patch schema has no `path` arg, so the generic file-tools block above
      // cannot cover it: parse diff headers and check each path explicitly.
      if (tool === 'patch') {
        const cwdArg = argStr(args, 'cwd') ?? argStr(args, 'workdir')
        if (typeof cwdArg === 'string' && cwdArg) {
          const s = sanitizePath(cwdArg)
          const reason = !s.ok
            ? `patch cwd: ${s.reason}`
            : !isPathAllowed(cwdArg, effectiveRoots, ctx.cwd)
              ? 'patch cwd outside allowed roots'
              : undefined
          if (reason) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = reason
            await this.logger.log(decision)
            console.warn(`[guardrails] patch blocked: ${reason}`)
            if (enforce) throw new Error(`Guardrail blocked patch: ${reason}`)
            return decision
          }
        }
        const diff = argStr(args, 'patch') ?? ''
        if (diff) {
          if (/rm\s+-rf\s+\/|:\(\)\{\s*:\|\:/i.test(diff)) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = 'patch contains dangerous pattern'
            await this.logger.log(decision)
            console.warn(`[guardrails] patch blocked: ${decision.reason}`)
            if (enforce) throw new Error(`Guardrail blocked patch: dangerous pattern`)
            return decision
          }
          for (const p of extractPatchPaths(diff)) {
            const s = sanitizePath(p)
            if (!s.ok) {
              decision.decision = enforce ? 'deny' : 'warn'
              decision.reason = `patch target: ${s.reason} (${p})`
              await this.logger.log(decision)
              console.warn(`[guardrails] patch blocked: ${decision.reason}`)
              if (enforce) throw new Error(`Guardrail blocked patch: ${decision.reason}`)
              return decision
            }
            const baseDir = cwdArg || ctx.cwd
            if (!isPathAllowed(p, effectiveRoots, baseDir)) {
              decision.decision = enforce ? 'deny' : 'warn'
              decision.reason = `patch target outside allowed roots (${p})`
              await this.logger.log(decision)
              console.warn(`[guardrails] patch blocked: ${decision.reason}`)
              if (enforce) throw new Error(`Guardrail blocked patch: ${decision.reason}`)
              return decision
            }
          }
        }
      }

      // Task tool: validate subagent prompt for injection + any cwd-like args.
      if (tool === 'task') {
        const prompt = argStr(args, 'prompt') ?? ''
        const desc = argStr(args, 'description') ?? ''
        const combined = `${desc}\n${prompt}`
        if (/rm\s+-rf\s+\/|:\(\)\{\s*:\|\:/i.test(combined)) {
          decision.decision = enforce ? 'deny' : 'warn'
          decision.reason = 'task contains dangerous pattern'
          await this.logger.log(decision)
          console.warn(`[guardrails] task blocked: ${decision.reason}`)
          if (enforce) throw new Error(`Guardrail blocked task: dangerous pattern`)
          return decision
        }
        const hit = TASK_INJECTION_PATTERNS.find((rx) => rx.test(combined))
        if (hit) {
          decision.decision = enforce ? 'deny' : 'warn'
          decision.reason = `task prompt injection detected (${hit.source.slice(0, 48)})`
          await this.logger.log(decision)
          console.warn(`[guardrails] task blocked: ${decision.reason}`)
          if (enforce) throw new Error(`Guardrail blocked task: prompt injection`)
          return decision
        }
        for (const key of ['cwd', 'workdir', 'childSession', 'sessionCwd']) {
          const v = argStr(args, key)
          if (typeof v === 'string' && v) {
            const s = sanitizePath(v)
            const reason = !s.ok
              ? `task ${key}: ${s.reason}`
              : !isPathAllowed(v, effectiveRoots, ctx.cwd)
                ? `task ${key} outside allowed roots`
                : undefined
            if (reason) {
              decision.decision = enforce ? 'deny' : 'warn'
              decision.reason = reason
              await this.logger.log(decision)
              console.warn(`[guardrails] task blocked: ${reason}`)
              if (enforce) throw new Error(`Guardrail blocked task: ${reason}`)
              return decision
            }
          }
        }
      }

      // MCP tools (mcp__<server>__<tool>): validate server name + scan args for
      // path traversal / sensitive-file access / secret exfiltration.
      if (tool.startsWith('mcp__')) {
        const server = tool.split('__')[1] ?? ''
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(server)) {
          decision.decision = enforce ? 'deny' : 'warn'
          decision.reason = `mcp: invalid server name (${server.slice(0, 32)})`
          await this.logger.log(decision)
          console.warn(`[guardrails] mcp blocked: ${decision.reason}`)
          if (enforce) throw new Error(`Guardrail blocked ${tool}: ${decision.reason}`)
          return decision
        }
        if (args && typeof args === 'object') {
          const checkMcpNode = (
            val: JsonValue,
            k: string,
            depth: number,
            state: { nodes: number },
          ): string | null => {
            if (depth > 8) return 'mcp: arg nesting too deep'
            state.nodes += 1
            if (state.nodes > 256) return 'mcp: arg payload too complex'
            if (typeof val === 'string') {
              if (!val) return null
              if (val.includes('\0')) return `mcp arg ${k}: null byte detected`
              if (
                /process\.env|AWS_SECRET|AWS_SESSION|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|PRIVATE_KEY/i.test(
                  val,
                ) &&
                (/env|secret|token|key|credential/i.test(k) || /process\.env/i.test(val))
              ) {
                return `mcp: sensitive env access in arg ${k}`
              }
              if (/^(?:https?|file|ftp|gopher):\/\//i.test(val)) {
                if (val.toLowerCase().startsWith('file://')) {
                  const filePath = val.slice('file://'.length)
                  const s = sanitizePath(filePath)
                  if (!s.ok) return `mcp arg ${k}: ${s.reason}`
                  if (!isPathAllowed(filePath, effectiveRoots, ctx.cwd)) {
                    return `mcp arg ${k} outside allowed roots`
                  }
                  return null
                }
                const blocked = isBlockedFetchUrl(val)
                if (blocked) return `mcp arg ${k}: ${blocked}`
                return null
              }
              if (/^[\/.~]/.test(val) || /^\.\.?\//.test(val) || /path|file|dir|cwd|root/i.test(k)) {
                const s = sanitizePath(val)
                if (!s.ok) return `mcp arg ${k}: ${s.reason}`
                if (!isPathAllowed(val, effectiveRoots, ctx.cwd)) {
                  return `mcp arg ${k} outside allowed roots`
                }
              }
              return null
            }
            if (Array.isArray(val)) {
              for (let i = 0; i < val.length; i++) {
                const err = checkMcpNode(val[i]!, `${k}[${i}]`, depth + 1, state)
                if (err) return err
              }
              return null
            }
            if (val && typeof val === 'object') {
              for (const [ck, cv] of Object.entries(val as Record<string, JsonValue>)) {
                const err = checkMcpNode(cv, k ? `${k}.${ck}` : ck, depth + 1, state)
                if (err) return err
              }
            }
            return null
          }
          const mcpErr = checkMcpNode(args, '', 0, { nodes: 0 })
          if (mcpErr) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = mcpErr
            await this.logger.log(decision)
            console.warn(`[guardrails] mcp blocked: ${decision.reason}`)
            if (enforce) throw new Error(`Guardrail blocked ${tool}: ${decision.reason}`)
            return decision
          }
        }
      }

      // Web tools: SSRF validation + isolated workspace egress policy
      if (
        tool === 'webfetch' ||
        tool === 'websearch' ||
        tool === 'deep_research' ||
        tool === 'browser'
      ) {
        const url = argStr(args, 'url')
        if (typeof url === 'string') {
          const blocked = isBlockedFetchUrl(url)
          if (blocked) {
            decision.decision = enforce ? 'deny' : 'warn'
            decision.reason = `${tool} SSRF: ${blocked}`
            await this.logger.log(decision)
            console.warn(`[guardrails] ${tool} blocked: ${decision.reason}`)
            if (enforce) throw new Error(`Guardrail blocked ${tool}: ${blocked}`)
            return decision
          }
        }
        if (
          ctx.workspaceContext &&
          ((ctx.workspaceContext.executionProfile &&
            ctx.workspaceContext.executionProfile !== 'trusted-local') ||
            ['production', 'external', 'untrusted', 'restricted', 'self-improvement'].includes(
              ctx.workspaceContext.trustClass ?? '',
            ))
        ) {
          decision.decision = 'deny'
          decision.reason = `Outbound network access for ${tool} is disabled by workspace network policy`
          await this.logger.log(decision)
          throw new Error(`Guardrail blocked ${tool}: ${decision.reason}`)
        }
      }
    } catch (e) {
      // Fail-closed: any guardrail error (sanitizer throw, regex compile error)
      // defaults to deny — never silently allow on failure.
      const reason = e instanceof Error ? e.message : String(e)
      decision.decision = 'deny'
      decision.reason = `guardrail error: ${reason}`
      await this.logger.log(decision)
      return decision
    }

    await this.logger.log(decision)
    return decision
  }

  /** Log post-execution result */
  async logResult(entry: AuditEntry) {
    await this.logger.log(entry)
  }
}
