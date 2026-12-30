/**
 * Mira CLI smoke tests — offline-safe subprocess checks.
 *
 * Runs `bun src/cli.ts` with trivial args only (--version/--help/unknown).
 * Anything needing a server (session/agent/…) is covered by server E2E tests.
 */
import { describe, test, expect } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = `${import.meta.dir}/cli.ts`
const BUN = process.execPath

async function runCli(...args: string[]): Promise<{ code: number; out: string }> {
  return runCliWithEnv({}, ...args)
}

async function runCliWithEnv(
  overrides: Record<string, string | undefined>,
  ...args: string[]
): Promise<{ code: number; out: string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    MIRA_API_URL: 'http://127.0.0.1:1', // unroutable: no scan
  }
  delete env.MIRA_TOKEN // login test must see "no token"
  Object.assign(env, overrides)
  const proc = Bun.spawn([BUN, CLI, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, out: `${out}${err}` }
}

// Bun cold-start + CLI import can take 6–8s under load (measured ~7s isolated,
// 5.8s under bun test). Default 5000ms kills the child (exit 143) before it
// finishes printing — raise the per-test ceiling for all spawn checks.
const CLI_TIMEOUT = 20_000

describe('mira CLI basics', () => {
  test(
    '--version prints version',
    async () => {
      const r = await runCli('--version')
      expect(r.code).toBe(0)
      expect(r.out).toContain('mira 0.1.0')
    },
    CLI_TIMEOUT,
  )

  test(
    '--help documents finding resolve + checkpoint + login/logout',
    async () => {
      const r = await runCli('--help')
      expect(r.code).toBe(0)
      expect(r.out).toContain('finding resolve <id>')
      expect(r.out).toContain('checkpoint list --session <id>')
      expect(r.out).toContain('checkpoint restore --session <id> --id <chkId>')
      expect(r.out).toContain('login --token')
      expect(r.out).toContain('logout')
      expect(r.out).toContain('[--daemon]')
    },
    CLI_TIMEOUT,
  )

  test(
    'unknown command exits 1',
    async () => {
      const r = await runCli('frobnicate')
      expect(r.code).toBe(1)
      expect(r.out).toContain('unknown command')
    },
    CLI_TIMEOUT,
  )

  test(
    'finding resolve without id exits 1 (no server needed)',
    async () => {
      const r = await runCli('finding', 'resolve')
      expect(r.code).toBe(1)
      expect(r.out).toContain('requires <id>')
    },
    CLI_TIMEOUT,
  )

  test(
    'checkpoint list without --session exits 1 (no server needed)',
    async () => {
      const r = await runCli('checkpoint', 'list')
      expect(r.code).toBe(1)
      expect(r.out).toContain('requires --session')
    },
    CLI_TIMEOUT,
  )

  test(
    'login without token exits 1 (no server needed)',
    async () => {
      const r = await runCli('login')
      expect(r.code).toBe(1)
      expect(r.out).toContain('requires a token')
    },
    CLI_TIMEOUT,
  )

  test(
    'login creates and repairs private token storage without printing credentials',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'mira-cli-home-'))
      try {
        const first = await runCliWithEnv(
          { HOME: home, USERPROFILE: home },
          'login',
          '--token',
          'first-secret',
        )
        expect(first.code).toBe(0)
        expect(first.out).not.toContain('first-secret')

        const dir = join(home, '.mira')
        const file = join(dir, 'mira.env')
        if (process.platform !== 'win32') {
          expect(statSync(dir).mode & 0o777).toBe(0o700)
          expect(statSync(file).mode & 0o777).toBe(0o600)
        }

        writeFileSync(file, 'OTHER=value\nMIRA_TOKEN=old-secret\n', { mode: 0o644 })
        chmodSync(file, 0o644)
        chmodSync(dir, 0o777)
        const repaired = await runCliWithEnv(
          { HOME: home, USERPROFILE: home },
          'login',
          '--token',
          'replacement-secret',
        )
        expect(repaired.code).toBe(0)
        expect(repaired.out).not.toContain('old-secret')
        expect(repaired.out).not.toContain('replacement-secret')
        if (process.platform !== 'win32') {
          expect(statSync(dir).mode & 0o777).toBe(0o700)
          expect(statSync(file).mode & 0o777).toBe(0o600)
        }
        expect(readFileSync(file, 'utf-8')).toBe('OTHER=value\nMIRA_TOKEN=replacement-secret\n')
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    },
    CLI_TIMEOUT * 2,
  )

  test(
    '--help documents sandbox status | doctor and dispose',
    async () => {
      const r = await runCli('--help')
      expect(r.code).toBe(0)
      expect(r.out).toContain('sandbox status | doctor')
      expect(r.out).toContain('sandbox dispose <workspaceId>')
    },
    CLI_TIMEOUT,
  )

  test(
    'sandbox status --offline outputs JSON capability probe and dispose rejects missing id',
    async () => {
      const st = await runCli('sandbox', 'status', '--offline')
      expect(st.code).toBe(0)
      const parsed = JSON.parse(st.out) as {
        ok: boolean
        source: string
        preferredProvider: string
      }
      expect(parsed.ok).toBe(true)
      expect(parsed.source).toBe('offline-probe')
      expect(typeof parsed.preferredProvider).toBe('string')

      const badDispose = await runCli('sandbox', 'dispose')
      expect(badDispose.code).toBe(1)
      expect(badDispose.out).toContain('requires <workspaceId>')
    },
    CLI_TIMEOUT * 2,
  )

  test(
    'doctor --offline --json reports adaptive profile and missing ids exit 1 cleanly',
    async () => {
      const doc = await runCli('doctor', '--offline', '--json')
      expect(doc.code).toBe(0)
      const parsed = JSON.parse(doc.out) as {
        ok: boolean
        profile: string
        checks: Array<{ name: string; ok: boolean }>
      }
      expect(parsed.ok).toBe(true)
      expect(['lite', 'standard', 'full']).toContain(parsed.profile)
      expect(Array.isArray(parsed.checks)).toBe(true)

      const badApprove = await runCli('evolution', 'approve')
      expect(badApprove.code).toBe(1)
      expect(badApprove.out).toContain('requires <id>')

      const badRevoke = await runCli('l5', 'revoke')
      expect(badRevoke.code).toBe(1)
      expect(badRevoke.out).toContain('requires <workspaceId>')
    },
    CLI_TIMEOUT * 2,
  )

  test(
    'evolution approve auto-binds expectedHash from /evolution/approvals and l5 revoke posts bearer',
    async () => {
      const seen: Array<{ path: string; body?: string; auth?: string | null }> = []
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          const body = req.method === 'POST' ? await req.text() : undefined
          seen.push({ path: url.pathname, body, auth: req.headers.get('authorization') })
          if (url.pathname === '/healthz') return Response.json({ ok: true })
          if (url.pathname === '/evolution/approvals') {
            return Response.json({
              ok: true,
              pending: [{ id: 'prop-42', title: 'Fix bug', artifactHash: 'sha256-abc123' }],
            })
          }
          if (url.pathname === '/evolution/approve/prop-42') {
            return Response.json({ ok: true, approved: true })
          }
          if (url.pathname === '/evolution/rollback/prop-42') {
            return Response.json({ ok: true, rolledBack: true })
          }
          if (url.pathname === '/workspaces/mira-dev') {
            const includeRevoked = url.searchParams.get('all') === '1'
            const leases = [
              {
                leaseId: 'lease-1',
                workspaceId: 'ws-l5',
                branch: 'mira/evolve-1',
                actorId: 'maintainer-1',
                issuedAt: 1_700_000_000_000,
                expiresAt: 1_900_000_000_000,
                revokedAt: null,
                expired: false,
              },
              ...(includeRevoked
                ? [
                    {
                      leaseId: 'lease-0',
                      workspaceId: 'ws-l5-old',
                      branch: 'mira/evolve-0',
                      actorId: 'maintainer-1',
                      issuedAt: 1_600_000_000_000,
                      expiresAt: 1_600_003_600_000,
                      revokedAt: 1_600_001_000_000,
                      expired: true,
                    },
                  ]
                : []),
            ]
            return Response.json({ ok: true, count: leases.length, leases })
          }
          if (url.pathname === '/workspaces/mira-dev/ws-l5/revoke') {
            return Response.json({ ok: true, revoked: true })
          }
          if (url.pathname === '/evolution/proposals/prop-42/github-markdown') {
            return new Response('# Mira Evolution Proposal: prop-42\n\n```diff\n+ test\n```', {
              headers: { 'Content-Type': 'text/markdown' },
            })
          }
          if (url.pathname === '/gateway/capabilities') {
            return Response.json({
              ok: true,
              fallbackOrder: ['cloud', 'local', 'offline'],
              slots: {
                chat: {
                  tier: 'local',
                  model: 'ollama/qwen3:8b',
                  mode: 'llm',
                  available: true,
                  isRuleBasedFallback: false,
                },
                embed: {
                  tier: 'offline',
                  model: null,
                  mode: 'keyword-fallback',
                  available: false,
                  isRuleBasedFallback: true,
                },
              },
              offlineModels: {
                installedRuntimes: [{ id: 'ollama', installed: true }],
                onDiskModels: [],
              },
            })
          }
          if (url.pathname === '/evolution/proposals') {
            return Response.json({
              proposals: [
                { id: 'prop-42', state: 'PROPOSED', targetFile: 'src/a.ts', change: '+ test' },
              ],
            })
          }
          if (url.pathname === '/models/offline/runner') {
            return Response.json({
              ok: true,
              runner: {
                running: false,
                runtime: null,
                model: null,
                host: '127.0.0.1',
                port: 8080,
                baseURL: 'http://127.0.0.1:8080',
                pid: null,
                startedAt: null,
                healthy: false,
                lastError: null,
                availableRuntimes: { 'llama-server': true, 'mlx-lm': false },
              },
            })
          }
          if (url.pathname === '/models/offline/runner/start') {
            return Response.json({
              ok: true,
              runner: {
                running: true,
                runtime: 'llama-server',
                model: 'tiny.gguf',
                host: '127.0.0.1',
                port: 8080,
                baseURL: 'http://127.0.0.1:8080',
                pid: 4321,
                startedAt: 1_700_000_000_000,
                healthy: true,
                lastError: null,
                availableRuntimes: { 'llama-server': true, 'mlx-lm': false },
              },
            })
          }
          if (url.pathname === '/models/offline/runner/stop') {
            return Response.json({
              ok: true,
              runner: {
                running: false,
                runtime: null,
                model: null,
                host: '127.0.0.1',
                port: 8080,
                baseURL: 'http://127.0.0.1:8080',
                pid: null,
                startedAt: null,
                healthy: false,
                lastError: null,
                availableRuntimes: { 'llama-server': true, 'mlx-lm': false },
              },
            })
          }
          if (url.pathname === '/evolution/roi') {
            return Response.json({
              ok: true,
              roi: {
                totalCycles: 4,
                promoted: 2,
                rejected: 1,
                rolledBack: 1,
                blocked: 0,
                pending: 0,
                recentCycles: 3,
                recentPromoted: 2,
                successRate: 0.5,
                rollbackRate: 0.25,
                avgTimeToPromoteMs: 2500,
                windowDays: 30,
              },
            })
          }
          if (url.pathname === '/evolution/drift') {
            return Response.json({ ok: true, total: 1, regressed: 0, entries: [] })
          }
          if (url.pathname === '/evolution/drift/replay') {
            return Response.json({
              ok: true,
              report: {
                checkedAt: Date.now(),
                drifted: 1,
                clean: 1,
                regressed: 0,
                currentFingerprint: 'fp-new',
                results: [],
              },
            })
          }
          if (url.pathname === '/evolution/pruning') {
            return Response.json({
              ok: true,
              count: 1,
              staleDays: 45,
              candidates: [
                {
                  id: 'old-skill',
                  kind: 'skill',
                  reason: 'high_failure_rate',
                  detail: '3/4 failures',
                  uses: 4,
                  failures: 3,
                },
              ],
            })
          }
          if (url.pathname === '/admin/training/dpo') {
            return new Response('{"prompt":"p","chosen":"c","rejected":"r"}\n', {
              status: 200,
              headers: { 'content-type': 'application/x-ndjson' },
            })
          }
          if (url.pathname === '/models/offline/catalog') {
            return Response.json({
              ok: true,
              hardware: { totalRamGb: 16, freeRamGb: 10, freeDiskGb: 50, modelsDirLabel: '~/models' },
              catalog: [
                {
                  id: 'nomic-embed-text',
                  name: 'Nomic Embed Text',
                  purposes: ['embed'],
                  primaryPurpose: 'embed',
                  sizeBytes: 274 * 1024 * 1024,
                  minRamGb: 2,
                  fit: 'recommended',
                  fitReason: 'Recommended for 16 GB RAM',
                  installed: false,
                  installedInOllama: false,
                  installedOnDisk: false,
                  assignedSlots: [],
                  recommendedModelId: 'ollama/nomic-embed-text:latest',
                },
                {
                  id: 'huge-model',
                  name: 'Huge Model',
                  purposes: ['reasoning'],
                  primaryPurpose: 'reasoning',
                  sizeBytes: 40 * 1024 ** 3,
                  minRamGb: 48,
                  fit: 'too-large',
                  fitReason: 'Needs 48 GB RAM',
                  installed: false,
                  installedInOllama: false,
                  installedOnDisk: false,
                  assignedSlots: [],
                  recommendedModelId: 'ollama/huge',
                },
              ],
            })
          }
          if (url.pathname === '/models/offline/download') {
            return Response.json({
              ok: true,
              job: {
                id: 'dl_1',
                catalogId: 'nomic-embed-text',
                modelName: 'Nomic Embed Text',
                method: 'ollama',
                status: 'ready',
                detail: 'Ready and saved for embed',
                progressPct: 100,
              },
            })
          }
          if (url.pathname === '/models/offline/assign') {
            return Response.json({
              ok: true,
              slot: 'embed',
              model: 'ollama/nomic-embed-text:latest',
              policy: 'local-only',
            })
          }
          return new Response('not found', { status: 404 })
        },
      })
      try {
        const base = `http://127.0.0.1:${server.port}`
        const doctorRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'doctor',
          '--json',
        )
        expect(doctorRes.code).toBe(0)
        const doctorParsed = JSON.parse(doctorRes.out) as {
          checks: Array<{ name: string; ok: boolean; detail: string }>
          gatewayCapabilities?: { slots?: { chat?: { model?: string | null } } } | null
        }
        const capCheck = doctorParsed.checks.find((c) => c.name === 'gateway capabilities')
        expect(capCheck?.ok).toBe(true)
        expect(capCheck?.detail).toContain('chat=local:ollama/qwen3:8b (llm)')
        expect(doctorParsed.gatewayCapabilities?.slots?.chat?.model).toBe('ollama/qwen3:8b')

        const approveRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'approve',
          'prop-42',
        )
        expect(approveRes.code).toBe(0)
        const approveCall = seen.find((s) => s.path === '/evolution/approve/prop-42')
        expect(approveCall?.auth).toBe('Bearer cli-test-tok')
        expect(JSON.parse(approveCall?.body ?? '{}')).toEqual({ expectedHash: 'sha256-abc123' })

        const approveFlagFirstRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'approve',
          '--hash',
          'deadbeef',
          'prop-42',
        )
        expect(approveFlagFirstRes.code).toBe(0)
        const approveFlagFirstCall = seen
          .filter((s) => s.path === '/evolution/approve/prop-42')
          .at(-1)
        expect(JSON.parse(approveFlagFirstCall?.body ?? '{}')).toEqual({
          expectedHash: 'deadbeef',
        })

        const rollbackRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'rollback',
          '--idempotency-key',
          'rk-1',
          'prop-42',
        )
        expect(rollbackRes.code).toBe(0)
        const rollbackCall = seen.find((s) => s.path === '/evolution/rollback/prop-42')
        expect(JSON.parse(rollbackCall?.body ?? '{}')).toEqual({ idempotencyKey: 'rk-1' })

        const l5ListRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'l5',
          'list',
        )
        expect(l5ListRes.code).toBe(0)
        expect(l5ListRes.out).toContain('ws-l5')
        expect(l5ListRes.out).toContain('branch:mira/evolve-1')

        const l5AllJsonRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'l5',
          'list',
          '--all',
          '--json',
        )
        expect(l5AllJsonRes.code).toBe(0)
        const parsedLeases = JSON.parse(l5AllJsonRes.out) as {
          count: number
          leases: Array<{ leaseId: string }>
        }
        expect(parsedLeases.count).toBe(2)
        expect(parsedLeases.leases.map((l) => l.leaseId)).toEqual(['lease-1', 'lease-0'])

        const revokeRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'l5',
          'revoke',
          '--reason',
          'done',
          'ws-l5',
        )
        expect(revokeRes.code).toBe(0)
        const revokeCall = seen.find((s) => s.path === '/workspaces/mira-dev/ws-l5/revoke')
        expect(JSON.parse(revokeCall?.body ?? '{}')).toEqual({ reason: 'done' })

        const exportRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'export',
          'prop-42',
        )
        expect(exportRes.code).toBe(0)
        expect(exportRes.out).toContain('# Mira Evolution Proposal: prop-42')

        const exportJsonRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'export',
          '--json',
          'prop-42',
        )
        expect(exportJsonRes.code).toBe(0)
        const parsedProposal = JSON.parse(exportJsonRes.out) as { id: string; state: string }
        expect(parsedProposal).toMatchObject({ id: 'prop-42', state: 'PROPOSED' })

        const exportAliasRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'pr',
          'prop-42',
        )
        expect(exportAliasRes.code).toBe(0)
        expect(exportAliasRes.out).toContain('# Mira Evolution Proposal: prop-42')

        const modelsRecRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'models',
          'recommend',
          '--json',
        )
        expect(modelsRecRes.code).toBe(0)
        const parsedModels = JSON.parse(modelsRecRes.out) as { catalog: Array<{ id: string }> }
        expect(parsedModels.catalog.map((m) => m.id)).toEqual(['nomic-embed-text'])

        const modelsPullRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'models',
          'pull',
          'nomic-embed-text',
          '--for',
          'embed',
          '--policy',
          'local-only',
        )
        expect(modelsPullRes.code).toBe(0)
        const pullCall = seen.find((s) => s.path === '/models/offline/download')
        expect(JSON.parse(pullCall?.body ?? '{}')).toEqual({
          catalogId: 'nomic-embed-text',
          method: 'auto',
          assignSlots: ['embed'],
          assignPolicy: 'local-only',
        })

        const modelsAssignRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'models',
          'assign',
          'embed',
          'ollama/nomic-embed-text:latest',
          '--policy',
          'local-only',
        )
        expect(modelsAssignRes.code).toBe(0)
        const assignCall = seen.find((s) => s.path === '/models/offline/assign')
        expect(JSON.parse(assignCall?.body ?? '{}')).toEqual({
          slot: 'embed',
          model: 'ollama/nomic-embed-text:latest',
          policy: 'local-only',
        })

        seen.length = 0
        const pullFlagsFirst = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'models',
          'pull',
          '--for',
          'embed',
          'nomic-embed-text',
        )
        expect(pullFlagsFirst.code).toBe(0)
        const pullFlagsFirstCall = seen.find((s) => s.path === '/models/offline/download')
        expect(JSON.parse(pullFlagsFirstCall?.body ?? '{}')).toEqual({
          catalogId: 'nomic-embed-text',
          method: 'auto',
          assignSlots: ['embed'],
        })

        const assignFlagsFirst = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'models',
          'assign',
          '--policy',
          'local-only',
          'embed',
          'ollama/nomic-embed-text:latest',
        )
        expect(assignFlagsFirst.code).toBe(0)
        const assignFlagsFirstCall = seen.find((s) => s.path === '/models/offline/assign')
        expect(JSON.parse(assignFlagsFirstCall?.body ?? '{}')).toEqual({
          slot: 'embed',
          model: 'ollama/nomic-embed-text:latest',
          policy: 'local-only',
        })

        const runnerStatusRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'models',
          'runner',
          'status',
          '--json',
        )
        expect(runnerStatusRes.code).toBe(0)
        expect(JSON.parse(runnerStatusRes.out).runner.port).toBe(8080)

        const runnerStartRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'models',
          'runner',
          'start',
          'tiny.gguf',
          '--runtime',
          'llama-server',
          '--port',
          '8080',
        )
        expect(runnerStartRes.code).toBe(0)
        expect(runnerStartRes.out).toContain('tiny.gguf')

        const runnerStopRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'models',
          'runner',
          'stop',
        )
        expect(runnerStopRes.code).toBe(0)

        const evoRoiRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'roi',
          '--json',
        )
        expect(evoRoiRes.code).toBe(0)
        expect(JSON.parse(evoRoiRes.out).roi.promoted).toBe(2)

        const evoDriftRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'drift',
          '--replay',
          '--force',
        )
        expect(evoDriftRes.code).toBe(0)
        expect(evoDriftRes.out).toContain('clean=1')

        const evoPruningRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'pruning',
        )
        expect(evoPruningRes.code).toBe(0)
        expect(evoPruningRes.out).toContain('old-skill')

        const evoDpoRes = await runCliWithEnv(
          { MIRA_API_URL: base, MIRA_TOKEN: 'cli-test-tok' },
          'evolution',
          'dpo',
        )
        expect(evoDpoRes.code).toBe(0)
        expect(evoDpoRes.out).toContain('"chosen":"c"')
      } finally {
        server.stop(true)
      }
    },
    CLI_TIMEOUT * 2,
  )
})
