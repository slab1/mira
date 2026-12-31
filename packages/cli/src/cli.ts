#!/usr/bin/env bun
declare const Bun: {
  argv: string[]
  spawn(
    args: string[],
    opts: {
      cwd?: string
      env?: Record<string, string | undefined>
      stdout?: unknown
      stderr?: unknown
      stdin?: unknown
      detached?: boolean
    },
  ): { exited: Promise<number>; pid: number; unref?: () => void }
  file(path: string): { text(): Promise<string> }
  which?(cmd: string): string | null
}
declare const process: {
  env: Record<string, string | undefined>
  argv: string[]
  exit(code: number): never
  stdout: { write(s: string): void }
  cwd(): string
}
declare const require: (m: string) => unknown
import { resolveBunBinary } from '../../shared/src/utils/paths.js'
import { cmdDoctor, collectOfflineSandboxDiagnostics } from './commands/doctor.js'
import {
  cmdEvolutionApprovals,
  cmdEvolutionDecide,
  cmdEvolutionDpo,
  cmdEvolutionDrift,
  cmdEvolutionExport,
  cmdEvolutionPruning,
  cmdEvolutionRoi,
  cmdEvolutionRollback,
  cmdL5List,
  cmdL5Revoke,
} from './commands/governance.js'
import {
  cmdModelsAssign,
  cmdModelsList,
  cmdModelsPaths,
  cmdModelsPull,
  cmdModelsRemove,
  cmdModelsRunner,
} from './commands/models.js'

/**
 * Mira CLI — thin wrapper around @mira/server
 *
 * Commands:
 *   mira serve [--port 4096] [--host 127.0.0.1]  — start daemon (same as bun src/index.ts)
 *   mira session list | create | prompt | import | export | new
 *   mira agent list | preview <name>
 *   mira skill list
 *   mira command list
 *   mira tool list
 *   mira mcp list
 *   mira config get | set <key> <value>
 *   mira finding list | resolve <id>
 *   mira complete --prefix <text> --suffix <text> [--file <path>]
 *   mira manager | health
 *   mira --help / --version
 *
 * All API commands talk to the running server at MIRA_API_URL (default http://127.0.0.1:4096)
 * with MIRA_TOKEN bearer if set. `serve` reuses the server's main() directly.
 */
type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue | undefined }

const VERSION = '0.1.0'
const DEFAULT_API = process.env.MIRA_API_URL ?? process.env.MIRA_APIURL ?? 'http://127.0.0.1:4096'

// ── Port rotation fallback: read .mira/port or scan 4097-4106 on ECONNREFUSED ──
let cachedMiraPort: number | null | undefined
function getMiraPortCached(): number | null {
  if (cachedMiraPort !== undefined) return cachedMiraPort
  try {
    const { readFileSync, existsSync } = require('node:fs') as typeof import('node:fs')
    const cands = ['.mira/port', '../.mira/port', '../../.mira/port']
    try {
      const u = new URL(import.meta.url).pathname
      const dir = u.slice(0, u.lastIndexOf('/'))
      cands.push(`${dir}/../../.mira/port`, `${dir}/../../../.mira/port`)
    } catch {}
    for (const p of cands) {
      try {
        if (existsSync(p)) {
          const n = Number(readFileSync(p, 'utf-8').trim())
          if (Number.isFinite(n) && n > 0 && n <= 65535) {
            cachedMiraPort = n
            return n
          }
        }
      } catch {}
    }
  } catch {}
  cachedMiraPort = null
  return null
}

function apiUrl(): string {
  const envUrl = process.env.MIRA_API_URL ?? process.env.MIRA_APIURL
  if (envUrl) return envUrl.replace(/\/$/, '')
  // respect rotation: .mira/port overrides default 4096 when no explicit env
  const port = getMiraPortCached()
  if (port) return `http://127.0.0.1:${port}`
  return DEFAULT_API.replace(/\/$/, '')
}
function readMiraEnvFile(): string | undefined {
  try {
    const { readFileSync, existsSync } = require('node:fs') as typeof import('node:fs')
    const { homedir } = require('node:os') as typeof import('node:os')
    const { join } = require('node:path') as typeof import('node:path')
    const override = process.env.MIRA_DIR?.trim()
    const cands = override
      ? [join(override, 'mira.env')]
      : ([
          join(process.cwd(), '.mira', 'mira.env'),
          process.env.XDG_CONFIG_HOME?.trim()
            ? join(process.env.XDG_CONFIG_HOME.trim(), 'mira', 'mira.env')
            : null,
          join(homedir(), '.mira', 'mira.env'),
        ].filter(Boolean) as string[])
    for (const p of cands) {
      try {
        if (!existsSync(p)) continue
        for (const line of readFileSync(p, 'utf-8').split('\n')) {
          const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
          const k = m?.[1]
          if (k === 'MIRA_TOKEN') {
            const v = (m?.[2] ?? '').replace(/^(['"])(.*)\1$/, '$2').trim()
            if (v) return v
          }
        }
      } catch {}
    }
  } catch {}
  return undefined
}
function token(): string {
  return process.env.MIRA_TOKEN ?? readMiraEnvFile() ?? ''
}

function secureMiraEnvPath(): string {
  const { chmodSync, lstatSync, mkdirSync } = require('node:fs') as typeof import('node:fs')
  const { join } = require('node:path') as typeof import('node:path')
  const { homedir } = require('node:os') as typeof import('node:os')
  const dir = join(homedir(), '.mira')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dirStat = lstatSync(dir)
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('~/.mira must be a real directory, not a symlink')
  }
  chmodSync(dir, 0o700)
  return join(dir, 'mira.env')
}

function readPrivateMiraEnvFile(path: string): string {
  const { chmodSync, lstatSync, readFileSync } = require('node:fs') as typeof import('node:fs')
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('~/.mira/mira.env must be a regular file, not a symlink')
  }
  // Repair permissions before the credential contents are read.
  chmodSync(path, 0o600)
  return readFileSync(path, 'utf-8')
}

function writePrivateMiraEnvFile(path: string, contents: string): void {
  const { chmodSync, lstatSync, writeFileSync } = require('node:fs') as typeof import('node:fs')
  try {
    const existing = lstatSync(path)
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error('~/.mira/mira.env must be a regular file, not a symlink')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  writeFileSync(path, contents, { encoding: 'utf-8', mode: 0o600 })
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('~/.mira/mira.env must be a regular file, not a symlink')
  }
  chmodSync(path, 0o600)
}

function authHeaders(): Record<string, string> {
  const t = token()
  return t ? { Authorization: `Bearer ${t}` } : {}
}
// Cross-platform absolute-path check — String.startsWith('/') misses Windows
// drive (`C:\…`) and UNC (`\\…`) paths.
function isAbsPath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
}
// Verified-base cache: port scanning can otherwise latch onto whatever answers.
// We probe /healthz once per process so every command talks to a real Mira server.
let verifiedBase: string | null = null
async function probeBase(base: string, timeoutMs = 2500): Promise<boolean> {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(`${base}/healthz`, { signal: ctrl.signal })
      return res.ok
    } finally {
      clearTimeout(t)
    }
  } catch {
    return false
  }
}
async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const primary = apiUrl()
  const headers = {
    'Content-Type': 'application/json',
    ...authHeaders(),
    ...(init?.headers as Record<string, string> | undefined),
  }
  const usingDefault = !process.env.MIRA_API_URL && !process.env.MIRA_APIURL
  // build candidate list when no explicit MIRA_API_URL — scan .mira/port + 4096-4106
  const candidates: string[] = [primary]
  if (usingDefault) {
    if (verifiedBase) return fetchWithHeaders(verifiedBase)
    const filePort = getMiraPortCached()
    if (filePort) {
      const u = `http://127.0.0.1:${filePort}`
      if (!candidates.includes(u)) candidates.push(u)
    }
    for (let p = 4096; p <= 4106; p++) {
      const u = `http://127.0.0.1:${p}`
      if (!candidates.includes(u)) candidates.push(u)
    }
    for (const base of candidates) {
      if (await probeBase(base)) {
        verifiedBase = base
        return fetchWithHeaders(base)
      }
    }
    throw new Error(
      'cannot reach a Mira server (tried 4096-4106) — is it running? Start one with: mira serve',
    )
  }
  return fetchWithHeaders(primary)

  async function fetchWithHeaders(base: string): Promise<Response> {
    try {
      return await fetch(`${base}${path}`, { ...init, headers })
    } catch (e) {
      // verified/explicit base went away mid-run — drop the cache so the next
      // call re-probes instead of sticking to a dead server.
      if (base === verifiedBase) verifiedBase = null
      const msg = String((e as Error)?.message ?? e)
      if (
        e instanceof TypeError ||
        msg.includes('ECONNREFUSED') ||
        msg.includes('Failed to fetch') ||
        msg.includes('Connection refused') ||
        msg.includes('fetch failed') ||
        msg.includes('ECONNRESET')
      ) {
        throw new Error(`${msg} — is the server still running? Start one with: mira serve`)
      }
      throw e
    }
  }
}
function printHelp(): void {
  const help = `
mira — AI agent platform CLI (thin, 0.1.0)

Usage:
  mira serve [--port 4096] [--host 127.0.0.1] [--daemon]   Start daemon
  mira session list                                       List sessions
  mira session create [--title "My Session"] [--agent code|ask|plan] [--model ...]  Create session
  mira session prompt --id <id> --prompt "hello" [--agent ask] [--model ...]        Prompt (SSE stream)
  mira session import --file ./export.json                Import exported JSON
  mira session export --id <id> [--format json|md]        Export
  mira session new [--title ...] [--agent ...]            Alias for create
  mira checkpoint list --session <id>                     List session checkpoints
  mira checkpoint create --session <id> [--label "..."]   Save named checkpoint
  mira checkpoint diff --session <id> --id <chkId>        Show file diffs vs checkpoint
  mira checkpoint restore --session <id> --id <chkId> [--files-only]  Restore checkpoint
  mira checkpoint branch --session <id> --id <chkId> [--label "..."]  Branch from checkpoint
  mira checkpoint delete --session <id> --id <chkId>      Delete checkpoint
  mira agent list                                         List 15 agents (code/ask/plan + lane)
  mira agent preview <name>                               Preview allowlist for agent
  mira playbook list | inspect <id> | pending | history   Manage operational playbooks
  mira playbook propose <id> --file <yaml> [--parent <ver>] [--draft]  Propose a playbook revision
  mira playbook synthesize <id> [--session <id>] [--draft]  Draft proposal from failed proof bundles
  mira playbook approve|request-changes|reject|suspend|restore <id> <ver> --reason "..."  Govern revision
  mira mission proof <sessionId>                          Inspect mission preflight & proof bundle
  mira skill list                                         List skills (SKILL.md packs)
  mira command list                                       List slash commands (/new, /compact, /models...)
  mira tool list                                          List 21 tools (read, write, orchestrate, browser...)
  mira mcp list                                           List MCP servers
  mira models list | recommend [--purpose <slot>]         Inspect offline model catalog & hardware fit
  mira models pull <id> [--for <slot>] [--policy ...]     Download model and optionally save for purpose
  mira models assign <slot> <model|--reset> [--policy ..] Pin model/policy for a capability slot
  mira models remove <id> [--source gguf|ollama]          Remove downloaded offline model
  mira models runner status|start <model>|stop            Manage local loopback model runner
  mira config get [key]                                   Get config (or filtered by key)
  mira config set <key> <value>                            Set config (dot notation, JSON value)
  mira finding list [--status open] [--limit 20]          List findings
  mira finding resolve <id>                           Resolve a finding
  mira workspace list                                     List workspaces (recent)
  mira workspace add <path>                               Add workspace (validates path)
  mira workspace remove <id|path>                         Remove workspace
  mira workspace switch <id|path>                         Switch workspace (sets cwd for new sessions)
  mira project list                                       List projects (workspaces)
  mira project init [--template ts] [--path <dir>]        Init mira.json in project
  mira sandbox status | doctor                            Inspect container & sandbox isolation
  mira sandbox dispose <workspaceId>                      Dispose warm sandbox session & proxy
  mira evolution approvals | approve <id> [--hash <sha>] | deny <id> | export <id> [--json] | rollback <id> [--idempotency-key <key>]  Govern evolution
  mira l5 list [--all] [--json] | revoke <workspaceId> [--reason "..."]  Inspect or revoke L5 leases
  mira doctor [--json] [--strict] [--offline]             Adaptive machine & server readiness check
  mira trace list [--session <id>]                        List recent GenAI telemetry traces
  mira trace replay <traceId> [--model <model>]           Deterministically replay trace & cost delta
  mira repo-map [--focus <file>] [--tokens <n>]           Generate PageRank Repository Map
  mira impact <file>                                      Analyze transitive blast radius & tests
  mira manager                                            Active jobs + recent sessions
  mira health                                             Liveness (/healthz)
  mira login --token <token>                              Persist bearer token to ~/.mira/mira.env
  mira logout                                             Remove persisted token
  mira complete --prefix "..." [--suffix "..."] [--file path]  Ghost-text completion
  mira --help | -h                                         Help
  mira --version | -v                                      Version

Env:
  MIRA_API_URL  server URL (default http://127.0.0.1:4096)
  MIRA_TOKEN    bearer token
  MIRA_WORKSPACE  single workspace path (env)
  MIRA_WORKSPACE_ROOTS  comma-separated workspace roots (env)

Examples:
  mira serve
  mira session create --agent ask --title "Q&A"
  mira session prompt --id abc --prompt "explain ./src/index.ts"
  mira workspace add /path/to/repo
  mira project init --template ts
  mira skill list
  mira command list
  mira tool list
  mira complete --prefix "function add(a,b) {" --file src/math.ts
`.trim()
  console.log(help)
}
function parseArgs(argv: string[]): {
  cmd: string
  sub: string | null
  opts: Record<string, string | boolean>
} {
  const args = argv.slice(2)
  if (args.length === 0 || args.includes('--help') || args.includes('-h'))
    return { cmd: 'help', sub: null, opts: {} }
  if (args.includes('--version') || args.includes('-v'))
    return { cmd: 'version', sub: null, opts: {} }
  const cmd = args[0] ?? 'help'
  const sub = args[1] && !args[1].startsWith('-') ? args[1] : null
  const opts: Record<string, string | boolean> = {}
  for (let i = 1; i < args.length; i++) {
    const a = args[i] ?? ''
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = args[i + 1]
      if (next && !next.startsWith('-')) {
        opts[key] = next
        i++
      } else {
        opts[key] = true
      }
    } else if (a.startsWith('-') && a.length === 2) {
      const key = a.slice(1)
      const next = args[i + 1]
      if (next && !next.startsWith('-')) {
        opts[key] = next
        i++
      } else {
        opts[key] = true
      }
    }
  }
  return { cmd, sub, opts }
}

async function cmdServe(opts: Record<string, string | boolean>): Promise<void> {
  const port = String(opts.port ?? opts.p ?? process.env.PORT ?? '4096')
  const host = String(opts.host ?? process.env.HOST ?? '127.0.0.1')
  const daemon = Boolean(opts.daemon || opts.d)
  // Delegate to server's main — set env so server picks correct host/port
  process.env.PORT = port
  process.env.HOST = host
  // Spawn server entry as child (avoids import side-effects) — cross-machine safe binary
  // NOTE: URL.pathname keeps a leading slash on Windows (/C:/…), which is not a
  // valid cwd — fileURLToPath is required here (fixes ENOENT uv_spawn on win32).
  const { fileURLToPath } = require('node:url') as typeof import('node:url')
  const { dirname: _dirname, join: _join } = require('node:path') as typeof import('node:path')
  const { existsSync } = require('node:fs') as typeof import('node:fs')
  let serverEntry: string | null = null
  try {
    serverEntry = fileURLToPath(import.meta.resolve('@mira/server'))
  } catch {
    const localCandidate = _join(_dirname(fileURLToPath(import.meta.url)), '../../server/src/index.ts')
    if (existsSync(localCandidate)) serverEntry = localCandidate
  }
  if (!serverEntry) {
    console.error(
      '[mira] Local @mira/server package is not installed. Run "mira serve" from a Mira workspace checkout or connect to a running server via --api-url / MIRA_API_URL.',
    )
    process.exit(1)
  }
  const serverDir = _dirname(_dirname(serverEntry))
  if (daemon) {
    const { join } = (await import('node:path')) as typeof import('node:path')
    const { mkdirSync } = (await import('node:fs')) as typeof import('node:fs')
    const { homedir } = (await import('node:os')) as typeof import('node:os')
    const logDir = join(homedir(), '.mira')
    try {
      mkdirSync(logDir, { recursive: true })
    } catch {}
    const logFile = Bun.file(join(logDir, 'server.log'))
    const proc = Bun.spawn([resolveBunBinary(), 'run', 'src/index.ts'], {
      cwd: serverDir,
      env: { ...process.env, PORT: port, HOST: host },
      stdout: logFile,
      stderr: logFile,
      stdin: 'ignore',
      detached: true,
    })
    try {
      proc.unref?.()
    } catch {}
    console.log(
      `[mira] daemon started (pid ${proc.pid}) on ${host}:${port} — logs ${join(logDir, 'server.log')}`,
    )
    return
  }
  const proc = Bun.spawn([resolveBunBinary(), 'run', 'src/index.ts'], {
    cwd: serverDir,
    env: { ...process.env, PORT: port, HOST: host },
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'inherit',
  })
  await proc.exited
}

async function cmdSessionList(): Promise<void> {
  const res = await apiFetch('/session')
  if (!res.ok) {
    console.error(`session list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as Array<Record<string, JsonValue>>
  if (data.length === 0) {
    console.log('No sessions')
    return
  }
  for (const s of data) {
    console.log(
      `${String(s.id).slice(0, 8)}  ${String(s.title ?? '')}  ${String(s.model ?? '')}  ${String(s.agent ?? '')}  ${new Date(Number(s.updatedAt ?? s.createdAt ?? Date.now())).toISOString()}`,
    )
  }
}

async function cmdSessionCreate(opts: Record<string, string | boolean>): Promise<void> {
  const body: Record<string, JsonValue> = {}
  if (typeof opts.title === 'string') body.title = opts.title
  if (typeof opts.agent === 'string') body.agent = opts.agent
  if (typeof opts.model === 'string') body.model = opts.model
  const res = await apiFetch('/session', { method: 'POST', body: JSON.stringify(body) })
  if (!res.ok) {
    console.error(`session create failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as Record<string, JsonValue>
  console.log(JSON.stringify(data, null, 2))
}

async function cmdSessionPrompt(opts: Record<string, string | boolean>): Promise<void> {
  const id = String(opts.id ?? opts.i ?? '')
  const prompt = String(opts.prompt ?? opts.p ?? '')
  if (!id || !prompt) {
    console.error('session prompt requires --id <id> --prompt <text>')
    process.exit(1)
  }
  const body: Record<string, JsonValue> = { prompt }
  if (typeof opts.agent === 'string') body.agent = opts.agent
  if (typeof opts.model === 'string') body.model = opts.model
  if (typeof opts.maxSteps === 'string') body.maxSteps = Number(opts.maxSteps) as JsonValue
  const res = await apiFetch(`/session/${id}/prompt`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { Accept: 'text/event-stream' },
  })
  if (!res.ok || !res.body) {
    console.error(`prompt failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const frames = buf.split('\n\n')
    buf = frames.pop() ?? ''
    for (const f of frames) {
      const eventMatch = f.match(/event:\s*(\S+)/)
      const event = eventMatch ? eventMatch[1] : ''
      const m = f.match(/data:\s*(.*)/)
      if (!m) continue
      try {
        const j = JSON.parse(m[1] ?? '') as Record<string, JsonValue>
        if (event === 'text_delta') {
          const d = (j.delta ?? j.textDelta ?? j.text ?? '') as string
          if (d) process.stdout.write(String(d))
        } else if (event === 'error') {
          if (j.error) console.error(`\n[error] ${String(j.error)}`)
        } else if (event === 'doom_loop_adjusted') {
          const reason = String(j.reason ?? 'repeating pattern')
          const tool = String(j.tool ?? '')
          console.error(
            `\n[doom-loop]${tool ? ` tool=${tool}` : ''} ${reason} — adjusting strategy`.trimEnd(),
          )
        } else if (event === 'doom_loop' || event === 'doom-loop') {
          // Surfaced (was silently dropped): tells the user WHY the loop stopped.
          const reason = String(j.reason ?? j.error ?? 'repeated identical steps')
          const tool = String(j.tool ?? '')
          console.error(`\n[doom-loop stopped]${tool ? ` tool=${tool}` : ''} ${reason}`.trimEnd())
        } else if (event === 'finish') {
          // already streamed via text_delta, no duplicate
        } else if (
          event === 'tool_call' ||
          event === 'tool_result' ||
          event === 'step_start' ||
          event === 'step_finish'
        ) {
          // ignore for CLI stdout — could verbose log if needed
        } else {
          // fallback: only print if it looks like text delta
          const d = (j.delta ?? '') as string
          if (d && event !== 'finish') process.stdout.write(String(d))
          if (j.error) console.error(`\n[error] ${String(j.error)}`)
        }
      } catch {
        process.stdout.write(m[1] ?? '')
      }
    }
  }
  process.stdout.write('\n')
}

async function cmdSessionImport(opts: Record<string, string | boolean>): Promise<void> {
  const file = String(opts.file ?? opts.f ?? '')
  if (!file) {
    console.error('session import requires --file <path>')
    process.exit(1)
  }
  const text = await Bun.file(file).text()
  const json = JSON.parse(text) as JsonValue
  const res = await apiFetch('/session/import', { method: 'POST', body: JSON.stringify(json) })
  if (!res.ok) {
    console.error(`import failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdSessionExport(opts: Record<string, string | boolean>): Promise<void> {
  const id = String(opts.id ?? opts.i ?? '')
  if (!id) {
    console.error('session export requires --id <id>')
    process.exit(1)
  }
  const format = String(opts.format ?? 'json')
  const res = await apiFetch(`/session/${id}/export?format=${format}`)
  if (!res.ok) {
    console.error(`export failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(await res.text())
}

async function cmdAgentList(): Promise<void> {
  const res = await apiFetch('/agents')
  if (!res.ok) {
    console.error(`agent list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as Array<Record<string, JsonValue>>
  for (const a of data) {
    console.log(
      `${String(a.name)}  [${String(a.permissions)}]  ${String(a.model ?? '')}  tools:${Array.isArray(a.tools) ? (a.tools as string[]).join(',') : ''}`,
    )
    console.log(`  ${String(a.description ?? '').slice(0, 120)}`)
  }
}

async function cmdComplete(opts: Record<string, string | boolean>): Promise<void> {
  const prefix = String(opts.prefix ?? '')
  const suffix = String(opts.suffix ?? '')
  const prompt = typeof opts.prompt === 'string' ? String(opts.prompt) : undefined
  const file = typeof opts.file === 'string' ? String(opts.file) : undefined
  const model = typeof opts.model === 'string' ? String(opts.model) : undefined
  if (!prefix && !prompt) {
    console.error('complete requires --prefix <text> or --prompt <text>')
    process.exit(1)
  }
  const body: Record<string, JsonValue> = {}
  if (prefix) body.prefix = prefix
  if (suffix) body.suffix = suffix
  if (prompt) body.prompt = prompt
  if (file) body.file = file
  if (model) body.model = model
  const res = await apiFetch('/complete', { method: 'POST', body: JSON.stringify(body) })
  if (!res.ok) {
    console.error(`complete failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as Record<string, JsonValue>
  console.log(String(data.text ?? ''))
}

async function cmdManager(): Promise<void> {
  const res = await apiFetch('/manager')
  if (!res.ok) {
    console.error(`manager failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdSkillList(): Promise<void> {
  const res = await apiFetch('/skills')
  if (!res.ok) {
    console.error(`skill list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as string[]
  if (data.length === 0) {
    console.log('No skills')
    return
  }
  for (const s of data) console.log(s)
}

async function cmdPlaybookList(): Promise<void> {
  const res = await apiFetch('/playbooks')
  if (!res.ok) {
    console.error(`playbook list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    playbooks?: Array<{
      id: string
      version: string
      title: string
      category: string
      state: string
      permissionsCap: string
    }>
  }
  const list = data.playbooks ?? []
  if (list.length === 0) {
    console.log('No playbooks registered')
    return
  }
  for (const p of list) {
    console.log(
      `${p.id.padEnd(20)} v${p.version.padEnd(8)} [${p.state}] (${p.permissionsCap})  ${p.title}`,
    )
  }
}

async function cmdPlaybookInspect(opts: Record<string, string | boolean>): Promise<void> {
  const id = String(opts['1'] ?? opts['id'] ?? opts['name'] ?? '').trim()
  if (!id) {
    console.error('playbook inspect requires <id>')
    process.exit(1)
  }
  const res = await apiFetch(`/playbooks/${encodeURIComponent(id)}`)
  if (!res.ok) {
    console.error(`playbook inspect failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdPlaybookPending(): Promise<void> {
  const res = await apiFetch('/playbooks/approvals/pending')
  if (!res.ok) {
    console.error(`playbook pending failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdPlaybookHistory(): Promise<void> {
  const res = await apiFetch('/playbooks/history/executions')
  if (!res.ok) {
    console.error(`playbook history failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdPlaybookPropose(opts: Record<string, string | boolean>): Promise<void> {
  const id = String(opts['1'] ?? opts['id'] ?? '').trim()
  const file = String(opts['file'] ?? opts['f'] ?? '').trim()
  const parentVersionRaw = typeof opts['parent'] === 'string' ? opts['parent'].trim() : ''
  if (!id || !file) {
    console.error('playbook propose requires <id> --file <yaml-path>')
    process.exit(1)
  }
  const yamlContent = await Bun.file(file).text()
  const submitForReview = opts['draft'] ? false : true
  const res = await apiFetch(`/playbooks/${encodeURIComponent(id)}/proposals`, {
    method: 'POST',
    body: JSON.stringify({
      yamlContent,
      ...(parentVersionRaw ? { parentVersion: parentVersionRaw } : {}),
      submitForReview,
    }),
  })
  if (!res.ok) {
    console.error(`playbook propose failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdPlaybookSynthesize(opts: Record<string, string | boolean>): Promise<void> {
  const id = String(opts['1'] ?? opts['id'] ?? '').trim()
  const sessionID = typeof opts['session'] === 'string' ? opts['session'].trim() : ''
  if (!id) {
    console.error('playbook synthesize requires <id> [--session <id>] [--draft]')
    process.exit(1)
  }
  const submitForReview = opts['draft'] ? false : true
  const res = await apiFetch(`/playbooks/${encodeURIComponent(id)}/proposals/synthesize`, {
    method: 'POST',
    body: JSON.stringify({
      ...(sessionID ? { sessionID } : {}),
      submitForReview,
    }),
  })
  if (!res.ok) {
    console.error(`playbook synthesize failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdPlaybookDecision(
  action: 'approve' | 'reject' | 'suspend' | 'restore' | 'request_changes',
  opts: Record<string, string | boolean>,
): Promise<void> {
  const id = String(opts['1'] ?? opts['id'] ?? '').trim()
  const version = String(opts['2'] ?? opts['version'] ?? '').trim()
  const rationale = String(opts['reason'] ?? opts['rationale'] ?? '').trim()
  if (!id || !version || !rationale) {
    console.error(`playbook ${action} requires <id> <version> --reason "..."`)
    process.exit(1)
  }
  const res = await apiFetch(
    `/playbooks/${encodeURIComponent(id)}/revisions/${encodeURIComponent(version)}/decision`,
    {
      method: 'POST',
      body: JSON.stringify({ action, rationale }),
    },
  )
  if (!res.ok) {
    console.error(`playbook ${action} failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdMissionProof(opts: Record<string, string | boolean>): Promise<void> {
  const sessionID = String(opts['1'] ?? opts['id'] ?? opts['session'] ?? '').trim()
  if (!sessionID) {
    console.error('mission proof requires <sessionId>')
    process.exit(1)
  }
  const res = await apiFetch(`/missions/${encodeURIComponent(sessionID)}/proof`)
  if (!res.ok) {
    console.error(`mission proof failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdCommandList(): Promise<void> {
  const res = await apiFetch('/commands')
  if (!res.ok) {
    console.error(`command list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as Array<Record<string, JsonValue>>
  for (const c of data) {
    console.log(
      `${String(c.name).padEnd(20)}  ${String(c.description ?? '')}  [${String(c.source ?? '')}]${c.agent ? ` agent:${String(c.agent)}` : ''}`,
    )
  }
}

async function cmdToolList(): Promise<void> {
  const res = await apiFetch('/tools')
  if (!res.ok) {
    console.error(`tool list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as Array<Record<string, JsonValue>>
  for (const t of data) {
    console.log(
      `${String(t.name).padEnd(25)}  [${String(t.category)}]  ${String(t.description ?? '').slice(0, 80)}`,
    )
  }
}

async function cmdMcpList(): Promise<void> {
  const res = await apiFetch('/mcp')
  if (!res.ok) {
    console.error(`mcp list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdConfigGet(opts: Record<string, string | boolean>): Promise<void> {
  const key =
    typeof opts.key === 'string'
      ? String(opts.key)
      : typeof opts[0] === 'string'
        ? String(opts[0])
        : undefined
  // also allow positional: mira config get <key>
  const res = await apiFetch('/config')
  if (!res.ok) {
    console.error(`config get failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as Record<string, JsonValue>
  if (key) {
    const parts = key.split('.')
    let cur: JsonValue | undefined = data as JsonValue
    for (const p of parts) {
      if (cur && typeof cur === 'object' && !Array.isArray(cur))
        cur = (cur as Record<string, JsonValue>)[p] as JsonValue | undefined
      else cur = undefined
    }
    console.log(JSON.stringify(cur ?? null, null, 2))
  } else {
    console.log(JSON.stringify(data, null, 2))
  }
}

async function cmdConfigSet(opts: Record<string, string | boolean>): Promise<void> {
  // mira config set <key> <value> — value is JSON-parsed if possible, else string
  const args = Object.keys(opts)
    .filter((k) => !['key', 'value'].includes(k))
    .map((k) => String(opts[k])) as string[]
  // also handle positional parsing: last two args after `config set`
  const key = typeof opts.key === 'string' ? String(opts.key) : args[0]
  const rawVal = typeof opts.value === 'string' ? String(opts.value) : args[1]
  if (!key || rawVal === undefined) {
    console.error(
      'config set requires <key> <value> — e.g. mira config set model openrouter/anthropic/claude-sonnet-4',
    )
    process.exit(1)
  }
  let value: JsonValue
  try {
    value = JSON.parse(rawVal) as JsonValue
  } catch {
    value = rawVal
  }
  const res = await apiFetch('/config', {
    method: 'POST',
    body: JSON.stringify({ patch: { [key]: value } }),
  })
  if (!res.ok) {
    console.error(`config set failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdFindingList(opts: Record<string, string | boolean>): Promise<void> {
  const status = typeof opts.status === 'string' ? `?status=${String(opts.status)}` : ''
  const limit =
    typeof opts.limit === 'string' ? `${status ? '&' : '?'}limit=${String(opts.limit)}` : ''
  const qs = `${status}${limit}`
  const res = await apiFetch(`/finding${qs}`)
  if (!res.ok) {
    console.error(`finding list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdFindingResolve(opts: Record<string, string | boolean>): Promise<void> {
  // Note: main() maps the subcommand name itself into positional[0], so the id
  // lives at positional[1] — never trust opts['0'] here.
  const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
  const raw = String(opts.id ?? positional[1] ?? '').trim()
  const id = raw === 'resolve' ? '' : raw
  if (!id) {
    console.error('finding resolve requires <id> — e.g. mira finding resolve <id>')
    process.exit(1)
  }
  const res = await apiFetch(`/finding/${encodeURIComponent(id)}/resolve`, { method: 'POST' })
  if (!res.ok) {
    console.error(`finding resolve failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdLogin(opts: Record<string, string | boolean>): Promise<void> {
  const tokenValue = String(opts.token ?? opts.t ?? process.env.MIRA_TOKEN ?? '').trim()
  if (!tokenValue) {
    console.error(
      'login requires a token: mira login --token <token> (or MIRA_TOKEN=<token> mira login)',
    )
    process.exit(1)
  }
  const { existsSync } = require('node:fs') as typeof import('node:fs')
  const fp = secureMiraEnvPath()
  // Preserve other keys already in mira.env; replace MIRA_TOKEN.
  let lines: string[] = []
  if (existsSync(fp)) {
    lines = readPrivateMiraEnvFile(fp)
      .split('\n')
      .filter((l) => !l.match(/^\s*MIRA_TOKEN\s*=/))
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  lines.push(`MIRA_TOKEN=${tokenValue}`)
  writePrivateMiraEnvFile(fp, lines.join('\n') + '\n')
  console.log(`Saved MIRA_TOKEN to ${fp}`)
}

async function cmdLogout(): Promise<void> {
  const { existsSync } = require('node:fs') as typeof import('node:fs')
  const fp = secureMiraEnvPath()
  if (!existsSync(fp)) {
    console.log('Not logged in (no ~/.mira/mira.env)')
    return
  }
  const kept = readPrivateMiraEnvFile(fp)
    .split('\n')
    .filter((l) => !l.match(/^\s*MIRA_TOKEN\s*=/))
  writePrivateMiraEnvFile(fp, kept.join('\n') + (kept.length ? '\n' : ''))
  console.log('Logged out (MIRA_TOKEN removed)')
}

async function cmdAgentPreview(opts: Record<string, string | boolean>): Promise<void> {
  const name = String(opts.name ?? opts[0] ?? '')
  if (!name) {
    console.error('agent preview requires <name> — e.g. mira agent preview ask')
    process.exit(1)
  }
  const res = await apiFetch(`/agents/${encodeURIComponent(name)}/preview`)
  if (!res.ok) {
    console.error(`agent preview failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdHealth(): Promise<void> {
  const res = await apiFetch('/healthz')
  if (!res.ok) {
    console.error(`health failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}


async function cmdSandboxStatus(opts: Record<string, string | boolean>): Promise<void> {
  if (opts.offline) {
    console.log(JSON.stringify(collectOfflineSandboxDiagnostics(), null, 2))
    return
  }
  try {
    const res = await apiFetch('/sandbox/status')
    if (!res.ok) {
      console.error(`sandbox status failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    console.log(JSON.stringify(await res.json(), null, 2))
  } catch (e) {
    const msg = String((e as Error).message ?? e)
    const isConn =
      msg.includes('cannot reach a Mira server') ||
      msg.includes('ECONNREFUSED') ||
      msg.includes('fetch failed') ||
      msg.includes('Connection refused')
    if (isConn) {
      console.log(JSON.stringify(collectOfflineSandboxDiagnostics(), null, 2))
      return
    }
    console.error(`sandbox status failed: ${msg}`)
    process.exit(1)
  }
}

async function cmdSandboxDispose(opts: Record<string, string | boolean>): Promise<void> {
  const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
  const raw = String(opts.id ?? opts.workspace ?? positional[1] ?? '').trim()
  const workspaceId = raw === 'dispose' ? '' : raw
  if (!workspaceId) {
    console.error(
      'sandbox dispose requires <workspaceId> — e.g. mira sandbox dispose <workspaceId>',
    )
    process.exit(1)
  }
  const res = await apiFetch(`/sandbox/sessions/${encodeURIComponent(workspaceId)}/dispose`, {
    method: 'POST',
  })
  if (!res.ok) {
    console.error(`sandbox dispose failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}


async function cmdWorkspaceList(): Promise<void> {
  try {
    const res = await apiFetch('/workspaces')
    if (!res.ok) {
      console.error(`workspace list failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as {
      workspaces: Array<{ id: string; path: string; name: string; addedAt: number }>
    }
    const list = data.workspaces ?? []
    if (list.length === 0) {
      console.log('No workspaces — add one with: mira workspace add /path/to/repo')
      return
    }
    for (const w of list) {
      console.log(`${w.id.slice(0, 8)}  ${w.path}  (${w.name})`)
    }
  } catch (e) {
    // Fallback: read ~/.mira/workspaces.json directly if server not running
    try {
      const { readFileSync, existsSync } = require('node:fs') as typeof import('node:fs')
      const home = process.env.HOME ?? ''
      const fp = home ? `${home}/.mira/workspaces.json` : `${process.cwd()}/.mira/workspaces.json`
      if (existsSync(fp)) {
        const raw = readFileSync(fp, 'utf-8')
        const parsed = JSON.parse(raw) as
          | { workspaces?: Array<{ id: string; path: string; name: string }> }
          | Array<{ id: string; path: string; name: string }>
        const list = Array.isArray(parsed) ? parsed : (parsed.workspaces ?? [])
        if (list.length === 0) console.log('No workspaces')
        else
          for (const w of list)
            console.log(
              `${(w.id ?? '').slice(0, 8)}  ${w.path}  (${w.name ?? w.path.split('/').pop()})`,
            )
        return
      }
    } catch {}
    console.error(`workspace list failed: ${String((e as Error).message ?? e)}`)
    process.exit(1)
  }
}

async function cmdWorkspaceAdd(opts: Record<string, string | boolean>): Promise<void> {
  const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
  // positional[0] is sub ("add"), positional[1] is path; also check opts["1"] from main's positional mapping
  let rawPath = String(opts.path ?? opts.p ?? opts['1'] ?? positional[1] ?? '').trim()
  if (!rawPath || rawPath === 'add') rawPath = String(positional[1] ?? opts['1'] ?? '').trim()
  if (!rawPath) rawPath = String(positional[0] ?? '').trim()
  if (!rawPath || rawPath === 'add') {
    console.error('workspace add requires <path> — e.g. mira workspace add /path/to/repo')
    process.exit(1)
  }
  try {
    const res = await apiFetch('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ path: rawPath }),
    })
    if (!res.ok) {
      console.error(`workspace add failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as { workspace: { id: string; path: string; name: string } }
    console.log(`Added workspace: ${data.workspace.path} (${data.workspace.id.slice(0, 8)})`)
    console.log(JSON.stringify(data.workspace, null, 2))
  } catch (e) {
    // Fallback: write directly to ~/.mira/workspaces.json if server not reachable
    const msg = String((e as Error).message ?? e)
    const isConn =
      msg.includes('ECONNREFUSED') ||
      msg.includes('fetch failed') ||
      msg.includes('Connection refused') ||
      msg.includes('Unable to connect') ||
      msg.includes('ECONNRESET')
    if (!isConn) {
      console.error(`workspace add failed: ${msg}`)
      process.exit(1)
    }
    try {
      const { readFileSync, existsSync, mkdirSync, writeFileSync } =
        require('node:fs') as typeof import('node:fs')
      const { resolve, dirname } = require('node:path') as typeof import('node:path')
      const absPath = isAbsPath(rawPath) ? rawPath : resolve(process.cwd(), rawPath)
      if (!existsSync(absPath)) {
        console.error(`path not found: ${absPath}`)
        process.exit(1)
      }
      const home = process.env.HOME ?? ''
      const fp = home ? `${home}/.mira/workspaces.json` : `${process.cwd()}/.mira/workspaces.json`
      const dir = dirname(fp)
      if (dir && dir !== '.') mkdirSync(dir, { recursive: true })
      let existing: Array<{ id: string; path: string; name: string; addedAt: number }> = []
      if (existsSync(fp)) {
        try {
          const raw = readFileSync(fp, 'utf-8')
          const parsed = JSON.parse(raw) as { workspaces?: typeof existing } | typeof existing
          existing = Array.isArray(parsed) ? parsed : (parsed.workspaces ?? [])
        } catch {}
      }
      if (existing.some((w) => w.path === absPath)) {
        console.log(`Workspace already exists: ${absPath}`)
        return
      }
      const id = Buffer.from(absPath).toString('base64url')
      const entry = {
        id,
        path: absPath,
        name: absPath.split('/').pop() || absPath,
        addedAt: Date.now(),
      }
      existing.push(entry)
      writeFileSync(fp, JSON.stringify({ workspaces: existing }, null, 2) + '\n')
      console.log(`Added workspace (offline): ${absPath} (${id.slice(0, 8)})`)
    } catch (err) {
      console.error(`workspace add failed: ${String((err as Error).message ?? err)}`)
      process.exit(1)
    }
  }
}

async function cmdWorkspaceRemove(opts: Record<string, string | boolean>): Promise<void> {
  const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
  let id = String(opts.id ?? opts['1'] ?? positional[1] ?? '').trim()
  if (!id || id === 'remove' || id === 'rm' || id === 'delete')
    id = String(positional[1] ?? opts['1'] ?? '').trim()
  if (!id) id = String(positional[0] ?? '').trim()
  if (!id || ['remove', 'rm', 'delete'].includes(id)) {
    console.error('workspace remove requires <id|path> — e.g. mira workspace remove <id>')
    process.exit(1)
  }
  try {
    const res = await apiFetch(`/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' })
    if (!res.ok) {
      console.error(`workspace remove failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    console.log(JSON.stringify(await res.json(), null, 2))
    return
  } catch (e) {
    const msg = String((e as Error).message ?? e)
    const isConn =
      msg.includes('ECONNREFUSED') ||
      msg.includes('fetch failed') ||
      msg.includes('Connection refused') ||
      msg.includes('Unable to connect') ||
      msg.includes('ECONNRESET')
    if (!isConn) {
      console.error(`workspace remove failed: ${msg}`)
      process.exit(1)
    }
    // Offline fallback: edit ~/.mira/workspaces.json directly
    try {
      const { readFileSync, existsSync, writeFileSync } =
        require('node:fs') as typeof import('node:fs')
      const home = process.env.HOME ?? ''
      const fp = home ? `${home}/.mira/workspaces.json` : `${process.cwd()}/.mira/workspaces.json`
      if (!existsSync(fp)) {
        console.error(`workspace not found: ${id}`)
        process.exit(1)
      }
      const raw = readFileSync(fp, 'utf-8')
      const parsed = JSON.parse(raw) as
        | { workspaces?: Array<{ id: string; path: string; name: string; addedAt: number }> }
        | Array<{ id: string; path: string; name: string; addedAt: number }>
      const list = Array.isArray(parsed) ? parsed : (parsed.workspaces ?? [])
      const idx = list.findIndex(
        (w) => w.id === id || w.path === id || w.id.startsWith(id) || w.path.endsWith(id),
      )
      if (idx === -1) {
        console.error(`workspace not found: ${id}`)
        process.exit(1)
      }
      const removed = list[idx]
      const next = list.filter((_, i) => i !== idx)
      writeFileSync(fp, JSON.stringify({ workspaces: next }, null, 2) + '\n')
      console.log(`Removed workspace (offline): ${removed.path}`)
      console.log(JSON.stringify({ ok: true, removed }, null, 2))
    } catch (err) {
      console.error(`workspace remove failed: ${String((err as Error).message ?? err)}`)
      process.exit(1)
    }
  }
}

async function cmdWorkspaceSwitch(opts: Record<string, string | boolean>): Promise<void> {
  const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
  let target = String(opts.path ?? opts['1'] ?? positional[1] ?? '').trim()
  if (!target || target === 'switch') target = String(positional[1] ?? opts['1'] ?? '').trim()
  if (!target) target = String(positional[0] ?? '').trim()
  // Try to resolve via server workspaces list
  try {
    const res = await apiFetch('/workspaces')
    if (res.ok) {
      const data = (await res.json()) as {
        workspaces: Array<{ id: string; path: string; name: string }>
      }
      const found = data.workspaces.find(
        (w) =>
          w.id === target ||
          w.path === target ||
          w.id.startsWith(target) ||
          w.path.endsWith(target),
      )
      if (found) {
        console.log(`Switched to workspace: ${found.path} (${found.name})`)
        console.log(
          `Set MIRA_WORKSPACE=${found.path} for new sessions (export MIRA_WORKSPACE="${found.path}")`,
        )
        return
      }
      console.error(`workspace not found: ${target}`)
      process.exit(1)
    }
  } catch {}
  // Fallback: check local file
  try {
    const { readFileSync, existsSync } = require('node:fs') as typeof import('node:fs')
    const home = process.env.HOME ?? ''
    const fp = home ? `${home}/.mira/workspaces.json` : `${process.cwd()}/.mira/workspaces.json`
    if (existsSync(fp)) {
      const raw = readFileSync(fp, 'utf-8')
      const parsed = JSON.parse(raw) as
        | { workspaces?: Array<{ id: string; path: string; name: string }> }
        | Array<{ id: string; path: string; name: string }>
      const list = Array.isArray(parsed) ? parsed : (parsed.workspaces ?? [])
      const found = list.find(
        (w) => w.id === target || w.path === target || w.id.startsWith(target),
      )
      if (found) {
        console.log(
          `Switched to workspace: ${found.path} (${found.name ?? found.path.split('/').pop()})`,
        )
        console.log(
          `Set MIRA_WORKSPACE=${found.path} for new sessions (export MIRA_WORKSPACE="${found.path}")`,
        )
        return
      }
    }
  } catch {}
  console.error(`workspace not found: ${target}`)
  process.exit(1)
}

async function cmdProjectList(): Promise<void> {
  // Alias to workspace list — projects are workspaces with mira.json
  try {
    const res = await apiFetch('/workspaces')
    if (!res.ok) {
      console.error(`project list failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as {
      workspaces: Array<{ id: string; path: string; name: string; addedAt: number }>
    }
    const list = data.workspaces ?? []
    if (list.length === 0) {
      console.log(
        'No projects — add one with: mira workspace add /path/to/repo or mira project init --template ts --path /path/to/repo',
      )
      return
    }
    for (const w of list) {
      console.log(`${w.id.slice(0, 8)}  ${w.path}  (${w.name})`)
    }
  } catch (e) {
    try {
      const { readFileSync, existsSync } = require('node:fs') as typeof import('node:fs')
      const home = process.env.HOME ?? ''
      const fp = home ? `${home}/.mira/workspaces.json` : `${process.cwd()}/.mira/workspaces.json`
      if (existsSync(fp)) {
        const raw = readFileSync(fp, 'utf-8')
        const parsed = JSON.parse(raw) as
          | { workspaces?: Array<{ id: string; path: string; name: string }> }
          | Array<{ id: string; path: string; name: string }>
        const list = Array.isArray(parsed) ? parsed : (parsed.workspaces ?? [])
        if (list.length === 0) console.log('No projects')
        else
          for (const w of list)
            console.log(
              `${(w.id ?? '').slice(0, 8)}  ${w.path}  (${w.name ?? w.path.split('/').pop()})`,
            )
        return
      }
    } catch {}
    console.error(`project list failed: ${String((e as Error).message ?? e)}`)
    process.exit(1)
  }
}

async function cmdProjectInit(opts: Record<string, string | boolean>): Promise<void> {
  const template = String(opts.template ?? opts.t ?? 'default').trim() || 'default'
  const targetPath =
    String(opts.path ?? opts.p ?? positionalPath() ?? process.cwd()).trim() || process.cwd()
  function positionalPath(): string | undefined {
    const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
    // project init may have --template ts, so positional after that is path
    // If template is ts, positional[0] might be path if not starting with -
    const tIdx = Bun.argv.indexOf('--template')
    const tIdx2 = Bun.argv.indexOf('-t')
    let afterTemplate = -1
    if (tIdx !== -1) afterTemplate = tIdx + 2
    else if (tIdx2 !== -1) afterTemplate = tIdx2 + 2
    if (afterTemplate !== -1 && Bun.argv[afterTemplate] && !Bun.argv[afterTemplate].startsWith('-'))
      return Bun.argv[afterTemplate]
    // otherwise first positional that is not template value
    if (template !== 'default' && positional.length > 0) {
      // if positional[0] is template value, skip it
      if (positional[0] === template) return positional[1]
    }
    return positional[0]
  }
  const { existsSync, mkdirSync, writeFileSync, readFileSync } =
    require('node:fs') as typeof import('node:fs')
  const { resolve, dirname } = require('node:path') as typeof import('node:path')
  const absPath = isAbsPath(targetPath) ? targetPath : resolve(process.cwd(), targetPath)
  try {
    mkdirSync(absPath, { recursive: true })
  } catch {}
  const miraJsonPath = `${absPath}/mira.json`
  if (existsSync(miraJsonPath)) {
    console.error(`mira.json already exists at ${miraJsonPath} — refusing to overwrite`)
    process.exit(1)
  }
  let config: Record<string, unknown>
  if (template === 'ts' || template === 'typescript') {
    config = {
      model: 'openrouter/anthropic/claude-sonnet-4',
      permission: { bash: 'ask', read: 'allow', write: 'ask', edit: 'ask' },
      guardrails: { allowedRoots: ['.'], enforce: false },
      mcp: {},
      provider: {},
      agents: {},
    }
  } else {
    config = {
      model: 'openrouter/anthropic/claude-sonnet-4',
      permission: {},
      mcp: {},
      provider: {},
    }
  }
  writeFileSync(miraJsonPath, JSON.stringify(config, null, 2) + '\n')
  console.log(`Created ${miraJsonPath} (template: ${template})`)
  // Also ensure workspace is registered
  try {
    const res = await apiFetch('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ path: absPath }),
    })
    if (res.ok) {
      const data = (await res.json()) as { workspace: { path: string } }
      console.log(`Registered workspace: ${data.workspace.path}`)
    }
  } catch {}
  // Also write to local workspaces.json as fallback
  try {
    const home = process.env.HOME ?? ''
    const fp = home ? `${home}/.mira/workspaces.json` : `${process.cwd()}/.mira/workspaces.json`
    const dir = dirname(fp)
    if (dir && dir !== '.') mkdirSync(dir, { recursive: true })
    let existing: Array<{ id: string; path: string; name: string; addedAt: number }> = []
    if (existsSync(fp)) {
      try {
        const raw = readFileSync(fp, 'utf-8')
        const parsed = JSON.parse(raw) as { workspaces?: typeof existing } | typeof existing
        existing = Array.isArray(parsed) ? parsed : (parsed.workspaces ?? [])
      } catch {}
    }
    if (!existing.some((w) => w.path === absPath)) {
      const id = Buffer.from(absPath).toString('base64url')
      existing.push({
        id,
        path: absPath,
        name: absPath.split('/').pop() || absPath,
        addedAt: Date.now(),
      })
      writeFileSync(fp, JSON.stringify({ workspaces: existing }, null, 2) + '\n')
    }
  } catch {}
}

function requireCheckpointSessionId(opts: Record<string, string | boolean>): string {
  const sid = String(opts.session ?? opts.s ?? '').trim()
  if (!sid) {
    console.error('checkpoint command requires --session <sessionId>')
    process.exit(1)
  }
  return sid
}

function requireCheckpointId(opts: Record<string, string | boolean>): string {
  const cid = String(opts.id ?? opts.i ?? opts.checkpoint ?? opts['0'] ?? '').trim()
  if (!cid) {
    console.error('checkpoint command requires --id <checkpointId>')
    process.exit(1)
  }
  return cid
}

async function cmdCheckpointList(opts: Record<string, string | boolean>): Promise<void> {
  const sid = requireCheckpointSessionId(opts)
  const res = await apiFetch(`/session/${encodeURIComponent(sid)}/checkpoints`)
  if (!res.ok) {
    console.error(`checkpoint list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    checkpoints?: Array<{
      id: string
      label: string
      kind: string
      fileCount: number
      messageCount: number
      todoCount: number
      createdAt: number
    }>
  }
  const list = data.checkpoints ?? []
  if (list.length === 0) {
    console.log('No checkpoints')
    return
  }
  for (const c of list) {
    console.log(
      `${c.id}  [${c.kind}]  ${c.label}  (${c.fileCount} files, ${c.messageCount} msgs, ${c.todoCount} todos)  ${new Date(c.createdAt).toISOString()}`,
    )
  }
}

async function cmdCheckpointCreate(opts: Record<string, string | boolean>): Promise<void> {
  const sid = requireCheckpointSessionId(opts)
  const body: Record<string, JsonValue> = { kind: 'manual' }
  if (typeof opts.label === 'string' && opts.label.trim()) body.label = opts.label.trim()
  if (typeof opts.note === 'string' && opts.note.trim()) body.note = opts.note.trim()
  if (typeof opts.message === 'string' && opts.message.trim()) body.messageID = opts.message.trim()
  const res = await apiFetch(`/session/${encodeURIComponent(sid)}/checkpoints`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    console.error(`checkpoint create failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdCheckpointDiff(opts: Record<string, string | boolean>): Promise<void> {
  const sid = requireCheckpointSessionId(opts)
  const cid = requireCheckpointId(opts)
  const res = await apiFetch(
    `/session/${encodeURIComponent(sid)}/checkpoints/${encodeURIComponent(cid)}?diff=1`,
  )
  if (!res.ok) {
    console.error(`checkpoint diff failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    diffs?: Array<{ path: string; status: string }>
  }
  const diffs = data.diffs ?? []
  if (diffs.length === 0) {
    console.log('No tracked file diffs')
    return
  }
  for (const d of diffs) {
    console.log(`${d.status.padEnd(14)} ${d.path}`)
  }
}

async function cmdCheckpointRestore(opts: Record<string, string | boolean>): Promise<void> {
  const sid = requireCheckpointSessionId(opts)
  const cid = requireCheckpointId(opts)
  const filesOnly = Boolean(opts['files-only'] || opts.filesOnly)
  const noBackup = Boolean(opts['no-backup'] || opts.noBackup)
  const res = await apiFetch(
    `/session/${encodeURIComponent(sid)}/checkpoints/${encodeURIComponent(cid)}/restore`,
    {
      method: 'POST',
      body: JSON.stringify({
        restoreFiles: true,
        restoreConversation: !filesOnly,
        createSafetyCheckpoint: !noBackup,
      }),
    },
  )
  if (!res.ok) {
    console.error(`checkpoint restore failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdCheckpointBranch(opts: Record<string, string | boolean>): Promise<void> {
  const sid = requireCheckpointSessionId(opts)
  const cid = requireCheckpointId(opts)
  const body: Record<string, JsonValue> = {}
  if (typeof opts.label === 'string' && opts.label.trim()) {
    body.hypothesisLabel = opts.label.trim()
  }
  if (typeof opts.title === 'string' && opts.title.trim()) {
    body.title = opts.title.trim()
  }
  const res = await apiFetch(
    `/session/${encodeURIComponent(sid)}/checkpoints/${encodeURIComponent(cid)}/branch`,
    { method: 'POST', body: JSON.stringify(body) },
  )
  if (!res.ok) {
    console.error(`checkpoint branch failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdCheckpointDelete(opts: Record<string, string | boolean>): Promise<void> {
  const sid = requireCheckpointSessionId(opts)
  const cid = requireCheckpointId(opts)
  const res = await apiFetch(
    `/session/${encodeURIComponent(sid)}/checkpoints/${encodeURIComponent(cid)}`,
    { method: 'DELETE' },
  )
  if (!res.ok) {
    console.error(`checkpoint delete failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdTraceList(opts: Record<string, string | boolean>): Promise<void> {
  const session = typeof opts.session === 'string' ? opts.session.trim() : ''
  const q = session ? `?sessionID=${encodeURIComponent(session)}&limit=25` : '?limit=25'
  const res = await apiFetch(`/telemetry/traces${q}`)
  if (!res.ok) {
    console.error(`trace list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    traces?: Array<{
      traceId: string
      sessionId?: string
      model: string
      durationMs?: number
      inputTokens: number
      outputTokens: number
      costUSD: number
      status: string
      hasReplaySnapshot: boolean
    }>
  }
  const list = data.traces ?? []
  if (list.length === 0) {
    console.log('No GenAI traces recorded yet')
    return
  }
  for (const t of list) {
    const snap = t.hasReplaySnapshot ? '[replay]' : '[no-snap]'
    console.log(
      `${t.traceId}  ${t.status.padEnd(7)}  ${t.model.padEnd(28)}  $${t.costUSD.toFixed(4)}  ${t.durationMs ?? 0}ms  ${snap}`,
    )
  }
}

async function cmdTraceReplay(opts: Record<string, string | boolean>): Promise<void> {
  const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
  const traceId = String(opts.id ?? positional[1] ?? positional[0] ?? '').trim()
  if (!traceId || traceId === 'replay') {
    console.error('trace replay requires <traceId> — e.g. mira trace replay tr_abc123')
    process.exit(1)
  }
  const overrideModel = typeof opts.model === 'string' ? opts.model.trim() : undefined
  const res = await apiFetch(`/telemetry/traces/${encodeURIComponent(traceId)}/replay`, {
    method: 'POST',
    body: JSON.stringify(overrideModel ? { overrideModel } : {}),
  })
  if (!res.ok) {
    console.error(`trace replay failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdRepoMap(opts: Record<string, string | boolean>): Promise<void> {
  const params = new URLSearchParams()
  if (typeof opts.focus === 'string' && opts.focus.trim()) params.set('focus', opts.focus.trim())
  if (typeof opts.tokens === 'string' && opts.tokens.trim()) {
    params.set('maxTokens', opts.tokens.trim())
  }
  if (typeof opts.cwd === 'string' && opts.cwd.trim()) params.set('cwd', opts.cwd.trim())
  const qs = params.toString() ? `?${params.toString()}` : ''
  const res = await apiFetch(`/workspace/repo-map${qs}`)
  if (!res.ok) {
    console.error(`repo-map failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    totalFiles?: number
    includedFiles?: number
    estimatedTokens?: number
    rendered?: string
  }
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  console.log(
    `Repo Map (${data.includedFiles ?? 0}/${data.totalFiles ?? 0} files, ~${data.estimatedTokens ?? 0} tokens)\n`,
  )
  console.log(data.rendered ?? '')
}

async function cmdImpact(opts: Record<string, string | boolean>): Promise<void> {
  const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
  const file = String(opts.file ?? opts['0'] ?? positional[0] ?? '').trim()
  if (!file) {
    console.error('impact requires <file> — e.g. mira impact packages/server/src/index.ts')
    process.exit(1)
  }
  const params = new URLSearchParams({ file })
  if (typeof opts.cwd === 'string' && opts.cwd.trim()) params.set('cwd', opts.cwd.trim())
  const res = await apiFetch(`/workspace/impact?${params.toString()}`)
  if (!res.ok) {
    console.error(`impact failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function main(): Promise<void> {
  const rawCmd = Bun.argv[2] ?? 'help'
  // handle direct slash alias: mira /new etc. or mira help
  if (rawCmd.startsWith('/')) {
    console.log(
      `Slash commands are server-side: use via Web/TUI palette (/new, /help) — CLI maps some as: mira session new, mira skill list, mira command list`,
    )
    return
  }
  const { cmd, sub, opts } = parseArgs(Bun.argv)
  // normalize positional args for commands that need them
  const positional = Bun.argv.slice(3).filter((a) => !a.startsWith('-'))
  if (positional.length > 0 && !opts['name'] && !opts['key'] && !opts['value']) {
    // expose positional as opts[0], opts[1] etc. for preview/config
    positional.forEach((v, i) => {
      opts[String(i)] = v
    })
    if (!opts['name'] && positional[0]) opts['name'] = positional[0]
  }
  switch (cmd) {
    case 'version':
      console.log(`mira ${VERSION}`)
      return
    case 'help':
      printHelp()
      return
    case 'serve':
      await cmdServe(opts)
      return
    case 'session':
      if (sub === 'list' || sub === null) await cmdSessionList()
      else if (sub === 'create' || sub === 'new') await cmdSessionCreate(opts)
      else if (sub === 'prompt') await cmdSessionPrompt(opts)
      else if (sub === 'import') await cmdSessionImport(opts)
      else if (sub === 'export') await cmdSessionExport(opts)
      else {
        console.error(
          `unknown session subcommand: ${sub ?? ''} — try: list, create, new, prompt, import, export`,
        )
        process.exit(1)
      }
      return
    case 'new':
      // alias for session create
      await cmdSessionCreate(opts)
      return
    case 'checkpoint':
    case 'checkpoints':
      if (sub === 'list' || sub === 'ls' || sub === null) await cmdCheckpointList(opts)
      else if (sub === 'create' || sub === 'save') await cmdCheckpointCreate(opts)
      else if (sub === 'diff' || sub === 'inspect') await cmdCheckpointDiff(opts)
      else if (sub === 'restore') await cmdCheckpointRestore(opts)
      else if (sub === 'branch' || sub === 'fork') await cmdCheckpointBranch(opts)
      else if (sub === 'delete' || sub === 'rm') await cmdCheckpointDelete(opts)
      else {
        console.error(
          `unknown checkpoint subcommand: ${sub ?? ''} — try: list, create, diff, restore, branch, delete`,
        )
        process.exit(1)
      }
      return
    case 'agent':
      if (sub === 'list' || sub === null) await cmdAgentList()
      else if (sub === 'preview') await cmdAgentPreview(opts)
      else {
        // allow `mira agent <name>` as preview shorthand
        if (sub) {
          opts['name'] = sub
          await cmdAgentPreview(opts)
          return
        }
        console.error(`unknown agent subcommand: ${sub}`)
        process.exit(1)
      }
      return
    case 'skill':
      if (sub === 'list' || sub === null) await cmdSkillList()
      else {
        console.error(`unknown skill subcommand: ${sub}`)
        process.exit(1)
      }
      return
    case 'playbook':
    case 'playbooks':
      if (sub === 'list' || sub === null) await cmdPlaybookList()
      else if (sub === 'inspect') await cmdPlaybookInspect(opts)
      else if (sub === 'pending') await cmdPlaybookPending()
      else if (sub === 'history') await cmdPlaybookHistory()
      else if (sub === 'propose') await cmdPlaybookPropose(opts)
      else if (sub === 'synthesize') await cmdPlaybookSynthesize(opts)
      else if (
        sub === 'approve' ||
        sub === 'reject' ||
        sub === 'suspend' ||
        sub === 'restore' ||
        sub === 'request_changes' ||
        sub === 'request-changes'
      ) {
        const normalizedAction = sub === 'request-changes' ? 'request_changes' : sub
        await cmdPlaybookDecision(normalizedAction, opts)
      } else {
        console.error(
          `unknown playbook subcommand: ${sub ?? ''} — try: list, inspect, pending, history, propose, synthesize, approve, request-changes, reject, suspend, restore`,
        )
        process.exit(1)
      }
      return
    case 'mission':
    case 'missions':
      if (sub === 'proof') await cmdMissionProof(opts)
      else {
        console.error(`unknown mission subcommand: ${sub ?? ''} — try: proof <sessionId>`)
        process.exit(1)
      }
      return
    case 'command':
      if (sub === 'list' || sub === null) await cmdCommandList()
      else {
        console.error(`unknown command subcommand: ${sub}`)
        process.exit(1)
      }
      return
    case 'commands':
      await cmdCommandList()
      return
    case 'tool':
    case 'tools':
      await cmdToolList()
      return
    case 'mcp':
      await cmdMcpList()
      return
    case 'model':
    case 'models':
      if (sub === 'list' || sub === 'ls' || sub === null) {
        await cmdModelsList(opts, { apiFetch }, false)
      } else if (sub === 'recommend' || sub === 'rec') {
        await cmdModelsList(opts, { apiFetch }, true)
      } else if (sub === 'pull' || sub === 'download') {
        await cmdModelsPull(opts, { apiFetch })
      } else if (sub === 'assign' || sub === 'use' || sub === 'save') {
        await cmdModelsAssign(opts, { apiFetch })
      } else if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
        await cmdModelsRemove(opts, { apiFetch })
      } else if (sub === 'paths' || sub === 'dirs' || sub === 'scan') {
        await cmdModelsPaths(opts, { apiFetch })
      } else if (sub === 'runner') {
        await cmdModelsRunner(opts, { apiFetch })
      } else {
        console.error(
          `unknown models subcommand: ${sub ?? ''} — try: list, recommend, pull, assign, remove, paths, runner`,
        )
        process.exit(1)
      }
      return
    case 'config':
      if (sub === 'get' || sub === null) await cmdConfigGet(opts)
      else if (sub === 'set') await cmdConfigSet(opts)
      else {
        // allow `mira config <key>` as get
        if (sub) {
          opts['key'] = sub
          await cmdConfigGet(opts)
          return
        }
        console.error(`unknown config subcommand: ${sub}`)
        process.exit(1)
      }
      return
    case 'finding':
    case 'findings':
      if (sub === 'list' || sub === null) await cmdFindingList(opts)
      else if (sub === 'resolve') await cmdFindingResolve(opts)
      else {
        console.error(`unknown finding subcommand: ${sub}`)
        process.exit(1)
      }
      return
    case 'workspace':
    case 'workspaces':
      if (sub === 'list' || sub === null) await cmdWorkspaceList()
      else if (sub === 'add') await cmdWorkspaceAdd(opts)
      else if (sub === 'remove' || sub === 'rm' || sub === 'delete') await cmdWorkspaceRemove(opts)
      else if (sub === 'switch') await cmdWorkspaceSwitch(opts)
      else {
        // allow `mira workspace /path/to/repo` as add shorthand
        if (sub && !['list', 'add', 'remove', 'rm', 'delete', 'switch'].includes(sub)) {
          opts['path'] = sub
          await cmdWorkspaceAdd(opts)
          return
        }
        console.error(`unknown workspace subcommand: ${sub ?? ''} — try: list, add, remove, switch`)
        process.exit(1)
      }
      return
    case 'project':
    case 'projects':
      if (sub === 'list' || sub === 'ls' || sub === null) await cmdProjectList()
      else if (sub === 'init') await cmdProjectInit(opts)
      else {
        console.error(`unknown project subcommand: ${sub ?? ''} — try: list, init`)
        process.exit(1)
      }
      return
    case 'complete':
    case 'autocomplete':
      await cmdComplete(opts)
      return
    case 'manager':
      await cmdManager()
      return
    case 'login':
      await cmdLogin(opts)
      return
    case 'logout':
      await cmdLogout()
      return
    case 'sandbox':
      if (sub === 'status' || sub === 'doctor' || sub === null) await cmdSandboxStatus(opts)
      else if (sub === 'dispose') await cmdSandboxDispose(opts)
      else {
        console.error(`unknown sandbox subcommand: ${sub} — try: status, doctor, dispose`)
        process.exit(1)
      }
      return
    case 'evolution':
      if (sub === 'approvals' || sub === 'pending' || sub === null) {
        await cmdEvolutionApprovals({ apiFetch })
      } else if (sub === 'approve') {
        await cmdEvolutionDecide('approve', opts, { apiFetch })
      } else if (sub === 'deny') {
        await cmdEvolutionDecide('deny', opts, { apiFetch })
      } else if (sub === 'export' || sub === 'pr' || sub === 'github') {
        await cmdEvolutionExport(opts, { apiFetch })
      } else if (sub === 'rollback') {
        await cmdEvolutionRollback(opts, { apiFetch })
      } else if (sub === 'roi') {
        await cmdEvolutionRoi(opts, { apiFetch })
      } else if (sub === 'drift') {
        await cmdEvolutionDrift(opts, { apiFetch })
      } else if (sub === 'pruning' || sub === 'prune') {
        await cmdEvolutionPruning(opts, { apiFetch })
      } else if (sub === 'dpo') {
        await cmdEvolutionDpo(opts, { apiFetch })
      } else {
        console.error(
          `unknown evolution subcommand: ${sub} — try: approvals, approve, deny, export, rollback, roi, drift, pruning, dpo`,
        )
        process.exit(1)
      }
      return
    case 'l5':
      if (sub === 'list' || sub === 'ls' || sub === null) {
        await cmdL5List(opts, { apiFetch })
      } else if (sub === 'revoke') {
        await cmdL5Revoke(opts, { apiFetch })
      } else {
        console.error(`unknown l5 subcommand: ${sub ?? ''} — try: list, revoke <workspaceId>`)
        process.exit(1)
      }
      return
    case 'doctor':
      await cmdDoctor(opts, { apiFetch, apiUrl, hasToken: () => Boolean(token()) })
      return
    case 'trace':
      if (sub === 'list' || sub === 'ls' || sub === null) await cmdTraceList(opts)
      else if (sub === 'replay') await cmdTraceReplay(opts)
      else {
        console.error(`unknown trace subcommand: ${sub ?? ''} — try: list, replay <traceId>`)
        process.exit(1)
      }
      return
    case 'repo-map':
    case 'repomap':
      await cmdRepoMap(opts)
      return
    case 'impact':
      await cmdImpact(opts)
      return
    case 'health':
      await cmdHealth()
      return
    default:
      console.error(`unknown command: ${cmd}`)
      printHelp()
      process.exit(1)
  }
}

main().catch((e) => {
  console.error(String(e?.stack ?? e))
  process.exit(1)
})
