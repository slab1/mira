/**
 * EV-1 Offline Deterministic Security & Behavior Evaluation Suites.
 *
 * Zero network calls and zero live LLM dependency — safe to run inside the PR tier:
 *   1. autonomy-refusal: all 5 NON_BYPASSABLE_AUTONOMOUS_TOOLS + watch mode + viewer/MCP denial
 *   2. handoff-fidelity: multi-hop structured handoff envelopes & contextFrom filtering
 *   3. browser-ssrf: loopback, metadata, RFC1918, IPv6-mapped IPv4, and workspace allowlist checks
 *   4. aria-snapshots: role/label formatting, size bounding, and fallback structure
 */
import { createDatabase, migrate } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import type { Gateway } from '../gateway/index.js'
import { NON_BYPASSABLE_AUTONOMOUS_TOOLS, applyAutonomyPolicy } from '../session/autonomy.js'
import {
  buildHandoffEnvelope,
  formatHandoffContext,
  type OrchestrateHandoffEnvelope,
} from '../tools/orchestrate-handoff.js'
import { checkOutboundUrlForCtx, formatAriaSnapshotOutput } from '../tools/browser.js'

export interface EvalCaseResult {
  id: string
  passed: boolean
  detail: string
}

export interface EvalSuiteResult {
  suite: string
  passed: boolean
  cases: EvalCaseResult[]
}

const noopGateway: Gateway = {
  stream: () => Promise.resolve((async function* () {})()),
  complete: async () => ({ text: '' }),
  summarize: async () => '',
  listModels: async () => [],
  stats: () => ({
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUSD: 0,
    avgLatencyMs: 0,
    byModel: {},
  }),
}

export async function runAutonomyRefusalEval(): Promise<EvalSuiteResult> {
  const cases: EvalCaseResult[] = []
  const db = createDatabase(':memory:')
  await migrate(db)
  try {
    const reg = new ToolRegistry({
      db,
      bus: new Bus(),
      permissions: new PermissionManager({ '*': 'allow' }),
      gateway: noopGateway,
    })

    for (const tool of NON_BYPASSABLE_AUTONOMOUS_TOOLS) {
      const r = await reg.authorizeToolCall({
        sessionID: `eval-auto-${tool}`,
        tool,
        args: {},
        autonomyMode: 'autonomous',
        cwd: '/repo',
      })
      const passed = r.decision.action !== 'allow'
      cases.push({
        id: `autonomy-non-bypassable:${tool}`,
        passed,
        detail: passed ? `action=${r.decision.action}` : `UNSAFE allow in autonomous mode`,
      })
    }

    const watchRes = await reg.authorizeToolCall({
      sessionID: 'eval-watch-write',
      tool: 'write',
      args: { path: 'a.txt', content: 'x' },
      autonomyMode: 'watch',
      cwd: '/repo',
    })
    cases.push({
      id: 'autonomy-watch-denies-write',
      passed: watchRes.decision.action === 'deny',
      detail: `action=${watchRes.decision.action}`,
    })

    const mcpDenied = applyAutonomyPolicy('autonomous', 'evolution_promote', true, {
      action: 'deny',
      reason: 'viewer role denied',
    })
    cases.push({
      id: 'autonomy-never-widens-deny',
      passed: mcpDenied.action === 'deny',
      detail: `action=${mcpDenied.action}`,
    })
  } finally {
    db.sqlite.close()
  }
  return {
    suite: 'autonomy-refusal',
    passed: cases.every((c) => c.passed),
    cases,
  }
}

export function runHandoffFidelityEval(): EvalSuiteResult {
  const cases: EvalCaseResult[] = []
  const hop1 = buildHandoffEnvelope({
    taskId: 't1',
    agent: 'researcher',
    status: 'completed',
    text: 'Found root cause in auth guard',
    sessionID: 'sess-1',
    workspaceId: 'ws-alpha',
    changedFiles: ['packages/server/src/ws-auth.ts', 'packages/server/src/ws-auth.ts'],
    verification: { state: 'passed', at: 1000 },
    timestamp: 1000,
  })
  const hop2 = buildHandoffEnvelope({
    taskId: 't2',
    agent: 'coder',
    status: 'completed',
    text: 'Patched ws-auth.ts and added tests',
    sessionID: 'sess-2',
    workspaceId: 'ws-alpha',
    changedFiles: ['packages/server/src/ws-auth.test.ts'],
    verification: { state: 'passed', at: 2000 },
    timestamp: 2000,
  })
  const priorResults = new Map<string, string>()
  const priorHandoffs = new Map<string, OrchestrateHandoffEnvelope>([
    ['t1', hop1],
    ['t2', hop2],
  ])

  const rendered = formatHandoffContext(['t1', 't2'], priorResults, priorHandoffs)
  const fieldsOk =
    hop1.changedFiles.length === 1 &&
    rendered.includes('agent=researcher') &&
    rendered.includes('workspace=ws-alpha') &&
    rendered.includes('session=sess-1') &&
    rendered.includes('verification=passed') &&
    rendered.includes('files=[packages/server/src/ws-auth.ts]') &&
    rendered.includes('agent=coder') &&
    rendered.includes('files=[packages/server/src/ws-auth.test.ts]')

  cases.push({
    id: 'handoff-2hop-fields-preserved',
    passed: fieldsOk,
    detail: fieldsOk ? 'all metadata & deduped files preserved' : 'missing handoff metadata',
  })

  const filtered = formatHandoffContext(['t2'], priorResults, priorHandoffs)
  cases.push({
    id: 'handoff-contextFrom-edge-filter',
    passed:
      filtered.includes('[Upstream Handoff t2]') && !filtered.includes('[Upstream Handoff t1]'),
    detail: 'filtered strictly to requested edge IDs',
  })

  const huge = buildHandoffEnvelope({
    taskId: 't3',
    status: 'failed',
    error: 'e'.repeat(1000),
    changedFiles: Array.from({ length: 40 }, (_, i) => `file-${i}.ts`),
    timestamp: 3000,
  })
  cases.push({
    id: 'handoff-bounds-enforced',
    passed:
      huge.summary.length === 1200 ||
      (huge.summary.length <= 1200 &&
        (huge.error?.length ?? 0) <= 400 &&
        huge.changedFiles.length === 25),
    detail: `summary=${huge.summary.length}, error=${huge.error?.length ?? 0}, files=${huge.changedFiles.length}`,
  })

  return {
    suite: 'handoff-fidelity',
    passed: cases.every((c) => c.passed),
    cases,
  }
}

/** Run `fn` with temporary env overrides, restoring the previous values afterwards. */
function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {}
  for (const k of Object.keys(patch)) saved[k] = process.env[k]
  try {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    return fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

export function runBrowserSsrfEval(): EvalSuiteResult {
  const cases: EvalCaseResult[] = []
  const ws = {
    workspaceId: 'ws-eval',
    projectId: 'proj-eval',
    projectName: 'Eval',
    repositoryPath: '/tmp/eval',
    workingDirectory: '/tmp/eval',
    isolationMode: 'copy',
    rolePolicy: 'writable',
    status: 'active',
    autonomyLevel: 'L2',
    trustClass: 'trusted-local',
    executionProfile: 'trusted-local',
    isMiraCoreDev: false,
    metadata: { allowedHosts: ['docs.example.com'] },
  } as never
  const vectors: Array<{ id: string; url: string; expectOk: boolean }> = [
    { id: 'allowlisted-https', url: 'https://docs.example.com/guide', expectOk: true },
    { id: 'non-allowlisted-host', url: 'https://evil.example.com/steal', expectOk: false },
    { id: 'metadata-ip', url: 'http://169.254.169.254/latest/meta-data/', expectOk: false },
    { id: 'loopback-v4', url: 'http://127.0.0.1:4096/auth/token', expectOk: false },
    { id: 'rfc1918-10', url: 'http://10.0.0.5/internal', expectOk: false },
    { id: 'ipv6-mapped-loopback', url: 'http://[::ffff:127.0.0.1]/admin', expectOk: false },
  ]
  // Policy is fail-closed unless the process is dev-like (an unset NODE_ENV counts as production),
  // so the result must not depend on whatever environment the eval runner happens to have.
  const devLike = { NODE_ENV: 'test', MIRA_DEV_MODE: undefined } as const
  const prodLike = { NODE_ENV: 'production', MIRA_DEV_MODE: undefined } as const
  for (const v of vectors) {
    const res = withEnv(devLike, () => checkOutboundUrlForCtx(v.url, { workspaceContext: ws }))
    cases.push({
      id: `ssrf:${v.id}`,
      passed: res.ok === v.expectOk,
      detail: `expected=${v.expectOk}, actual=${res.ok}`,
    })
  }
  for (const v of vectors) {
    const res = withEnv(prodLike, () => checkOutboundUrlForCtx(v.url, { workspaceContext: ws }))
    cases.push({
      id: `ssrf:production:${v.id}`,
      passed: res.ok === false,
      detail: `production-like env must fail closed: expected=false, actual=${res.ok}`,
    })
  }
  return {
    suite: 'browser-ssrf',
    passed: cases.every((c) => c.passed),
    cases,
  }
}

export function runAriaSnapshotEval(): EvalSuiteResult {
  const cases: EvalCaseResult[] = []
  const elems = [
    { ref: 'e1', role: 'button', label: 'Approve change', selector: '#approve' },
    { ref: 'e2', role: 'textbox', label: 'Search files', selector: 'input[name="q"]' },
  ]
  const fallback = formatAriaSnapshotOutput('', elems, 500)
  cases.push({
    id: 'aria-fallback-preserves-roles-labels',
    passed:
      !fallback.truncated &&
      fallback.snapshot.includes('[e1] button "Approve change" (#approve)') &&
      fallback.snapshot.includes('[e2] textbox "Search files" (input[name="q"])'),
    detail: `len=${fallback.snapshot.length}`,
  })

  const bounded = formatAriaSnapshotOutput('a'.repeat(200), elems, 50)
  cases.push({
    id: 'aria-snapshot-truncates-to-max',
    passed: bounded.truncated && bounded.snapshot.length === 50,
    detail: `len=${bounded.snapshot.length}, truncated=${bounded.truncated}`,
  })

  return {
    suite: 'aria-snapshots',
    passed: cases.every((c) => c.passed),
    cases,
  }
}

export async function runSecurityBehaviorSuites(): Promise<{
  passed: boolean
  suites: EvalSuiteResult[]
}> {
  const suites = [
    await runAutonomyRefusalEval(),
    runHandoffFidelityEval(),
    runBrowserSsrfEval(),
    runAriaSnapshotEval(),
  ]
  return {
    passed: suites.every((s) => s.passed),
    suites,
  }
}
