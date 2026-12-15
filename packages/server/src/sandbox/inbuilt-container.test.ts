import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as net from 'node:net'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import {
  cleanupWorkspaceSandboxDirs,
  inspectEmbeddedRootfs,
  installRootfsFromTarball,
  probeBwrapRuntime,
  registerRootfsDirectory,
  resetBwrapProbeCache,
  validateRootfsDirectory,
} from './rootfs-manager.js'
import { listSandboxPresets, resolveSandboxPreset } from './presets.js'
import {
  computePolicyFingerprint,
  disposeWorkspaceViaSidecar,
  evaluateOrphanCandidate,
  makeSessionKey,
  resolveContainerUserFlags,
  SandboxSessionManager,
} from './session-manager.js'
import { createSandboxSidecarApp } from './sidecar-server.js'
import { SandboxError } from './isolation.js'
import { buildIsolatedMounts } from '../workspace/mount-manager.js'
import { EgressProxyRegistry, WorkspaceEgressProxy } from '../workspace/egress-proxy.js'
import {
  dockerNetworkFlags,
  resolveNetworkPolicy,
  sandboxProxyEnv,
} from '../workspace/network-policy.js'
import { isolationAudit } from '../workspace/isolation-audit.js'
import {
  detectIsolationProviders,
  ExecutionBoundary,
  probeBwrapIsolation,
} from '../workspace/execution-boundary.js'
import { mountWorkspaceRoutes } from '../routes/workspace.js'
import { freezeWorkspaceContext, type WorkspaceContext } from '../workspace/context.js'

let tempDir = ''
const savedEnv: Record<string, string | undefined> = {}

function setEnv(k: string, v: string | undefined) {
  if (!(k in savedEnv)) savedEnv[k] = process.env[k]
  if (v === undefined) delete process.env[k]
  else process.env[k] = v
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'mira-inbuilt-container-'))
  setEnv('MIRA_SANDBOX_DIR', join(tempDir, 'sandbox'))
})

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const k of Object.keys(savedEnv)) delete savedEnv[k]
  try {
    rmSync(tempDir, { recursive: true, force: true })
  } catch {}
})

describe('MICE Phase 1: Toolchain Presets & Warm Session Keys', () => {
  test('lists built-in presets and resolves requested toolchain images', () => {
    const presets = listSandboxPresets()
    expect(presets.map((p) => p.id)).toEqual(
      expect.arrayContaining(['minimal', 'base-js', 'polyglot']),
    )

    const baseJs = resolveSandboxPreset({ preset: 'base-js', profile: 'isolated-experiment' })
    expect(baseJs.presetId).toBe('base-js')
    expect(baseJs.tools).toContain('bun')

    expect(() =>
      resolveSandboxPreset({
        customImage: 'node:latest',
        profile: 'production',
      }),
    ).toThrow(SandboxError)
  })

  test('makeSessionKey isolates across writable, network, trustClass, profile, allowedHosts, and core-dev policy', () => {
    const baseSpec = {
      workspaceId: 'ws_1',
      workingDirectory: tempDir,
      writable: true,
      isMiraCoreDev: false,
      profile: 'isolated-experiment' as const,
      trustClass: 'restricted' as const,
      networkMode: 'none' as const,
      allowedHosts: [] as string[],
      image: 'oven/bun:1.4.0-alpine',
      preset: 'base-js',
    }
    const kRw = makeSessionKey(baseSpec)
    const kRo = makeSessionKey({ ...baseSpec, writable: false })
    const kNet = makeSessionKey({ ...baseSpec, networkMode: 'allowlist' })
    const kTrust = makeSessionKey({ ...baseSpec, trustClass: 'untrusted' })
    const kProfile = makeSessionKey({ ...baseSpec, profile: 'production' })
    const kCoreDev = makeSessionKey({ ...baseSpec, isMiraCoreDev: true })
    const kHostsA = makeSessionKey({
      ...baseSpec,
      networkMode: 'allowlist',
      allowedHosts: ['registry.npmjs.org', 'api.github.com'],
    })
    const kHostsSameNormalized = makeSessionKey({
      ...baseSpec,
      networkMode: 'allowlist',
      allowedHosts: ['API.GITHUB.COM', 'registry.npmjs.org', 'registry.npmjs.org'],
    })
    const kHostsDiff = makeSessionKey({
      ...baseSpec,
      networkMode: 'allowlist',
      allowedHosts: ['registry.npmjs.org'],
    })

    expect(kRw).not.toBe(kRo)
    expect(kRw).not.toBe(kNet)
    expect(kRw).not.toBe(kTrust)
    expect(kRw).not.toBe(kProfile)
    expect(kRw).not.toBe(kCoreDev)
    expect(kHostsA).toBe(kHostsSameNormalized)
    expect(kHostsA).not.toBe(kHostsDiff)
    expect(computePolicyFingerprint(baseSpec)).not.toBe(
      computePolicyFingerprint({ ...baseSpec, trustClass: 'untrusted' }),
    )
    expect(kRw.startsWith('mira-ws-ws_1-')).toBe(true)
  })

  test('SandboxSessionManager disposes idle sessions and workspace sessions', async () => {
    const mgr = new SandboxSessionManager({ idleTtlMs: 50, enableReapTimer: false })
    let disposedCount = 0
    const now = Date.now()
    // Inject synthetic warm session into internal map via typed interface test helper
    const fakeSession = {
      id: 'mira-ws-test-1',
      workspaceId: 'ws_idle',
      provider: 'container' as const,
      runtime: 'docker',
      image: 'oven/bun:1.4.0-alpine',
      startedAt: now - 500,
      lastUsedAt: now - 200,
      execCount: 3,
      async isAlive() {
        return true
      },
      async exec() {
        return {
          stdout: 'ok',
          stderr: '',
          exitCode: 0,
          provider: 'container' as const,
          isolated: true,
          trustClass: 'restricted' as const,
        }
      },
      async dispose() {
        disposedCount += 1
      },
      info() {
        return {
          sessionId: this.id,
          workspaceId: this.workspaceId,
          provider: this.provider,
          runtime: this.runtime,
          image: this.image,
          writable: true,
          networkMode: 'none' as const,
          startedAt: this.startedAt,
          lastUsedAt: this.lastUsedAt,
          execCount: this.execCount,
        }
      },
    }
    ;(mgr as unknown as { sessions: Map<string, typeof fakeSession> }).sessions.set(
      fakeSession.id,
      fakeSession,
    )
    expect(mgr.listSessions()).toHaveLength(1)
    const evicted = await mgr.disposeIdle(now)
    expect(evicted).toBe(1)
    expect(disposedCount).toBe(1)
    expect(mgr.listSessions()).toHaveLength(0)
    await mgr.disposeAll()
  })
})

describe('MICE Phase 2: Controlled Unix-Socket Egress Proxy', () => {
  test('sandboxProxyEnv exposes loopback proxy only when socket mount exists and mode != none', () => {
    const nonePolicy = resolveNetworkPolicy({ mode: 'none' })
    expect(dockerNetworkFlags(nonePolicy)).toEqual(['--network', 'none'])
    expect(sandboxProxyEnv(nonePolicy, true)).toEqual({})

    const allowPolicy = resolveNetworkPolicy({
      mode: 'allowlist',
      allowedHosts: ['registry.npmjs.org'],
    })
    expect(dockerNetworkFlags(allowPolicy)).toEqual(['--network', 'none'])
    const env = sandboxProxyEnv(allowPolicy, true)
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:3128')
    expect(env.MIRA_EGRESS_PROXY_SOCKET).toBe('/run/mira-proxy.sock')
  })

  test('WorkspaceEgressProxy blocks metadata IPs and non-allowlisted hosts while auditing attempts', async () => {
    isolationAudit.clearForTests()
    const sockPath = join(tempDir, 'egress.sock')
    const proxy = new WorkspaceEgressProxy({
      workspaceId: 'ws_net',
      policy: { mode: 'allowlist', allowedHosts: ['registry.npmjs.org'] },
      socketPath: sockPath,
    })
    await proxy.start()
    expect(existsSync(sockPath)).toBe(true)

    const sendRaw = (payload: string) =>
      new Promise<string>((resolve, reject) => {
        const client = net.createConnection({ path: sockPath }, () => {
          client.write(payload)
        })
        let data = ''
        client.on('data', (chunk) => {
          data += chunk.toString('utf-8')
        })
        client.on('end', () => resolve(data))
        client.on('error', reject)
      })

    try {
      const metadataRes = await sendRaw(
        'CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n',
      )
      expect(metadataRes).toContain('403 Forbidden')

      const blockedDomainRes = await sendRaw(
        'CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n',
      )
      expect(blockedDomainRes).toContain('403 Forbidden')

      const audits = isolationAudit.list(20).filter((a) => a.category === 'network-policy')
      expect(audits.length).toBeGreaterThanOrEqual(2)
      expect(audits.every((a) => a.allowed === false)).toBe(true)
    } finally {
      await proxy.stop()
    }
    expect(existsSync(sockPath)).toBe(false)
  })

  test('EgressProxyRegistry acquires, reuses, and disposes workspace sockets', async () => {
    const reg = new EgressProxyRegistry()
    const sock = await reg.acquire({
      workspaceId: 'ws_reg',
      policy: { mode: 'allowlist', allowedHosts: ['registry.npmjs.org'] },
    })
    expect(sock).toBeTruthy()
    expect(existsSync(sock!)).toBe(true)
    expect(reg.listActive()).toHaveLength(1)

    await reg.disposeWorkspace('ws_reg')
    expect(reg.listActive()).toHaveLength(0)
    expect(existsSync(sock!)).toBe(false)
  })
})

describe('MICE Phase 3: Embedded Rootless OCI Rootfs', () => {
  test('registers rootfs manifest and pivots bwrap mounts off host /usr', () => {
    const rootfsDir = join(tempDir, 'sandbox', 'rootfs', 'base-js-test')
    mkdirSync(join(rootfsDir, 'bin'), { recursive: true })
    writeFileSync(join(rootfsDir, 'bin', 'sh'), '#!/bin/sh\n', { mode: 0o755 })

    const manifest = registerRootfsDirectory({
      dir: rootfsDir,
      preset: 'base-js',
      runtimeBins: ['sh', 'bun'],
    })
    expect(manifest.preset).toBe('base-js')
    expect(validateRootfsDirectory(rootfsDir).ok).toBe(true)

    // Mock bwrap binary so inspectEmbeddedRootfs succeeds even on hosts without system bwrap
    const fakeBwrap = join(tempDir, 'bwrap')
    writeFileSync(fakeBwrap, '#!/bin/sh\n', { mode: 0o755 })
    setEnv('MIRA_SANDBOX_BWRAP_BIN', fakeBwrap)

    const status = inspectEmbeddedRootfs('base-js')
    if (existsSync('/proc')) {
      expect(status.available).toBe(true)
      expect(status.rootfsDir).toBe(rootfsDir)
    }

    const workDir = join(tempDir, 'work')
    mkdirSync(workDir, { recursive: true })
    const mounts = buildIsolatedMounts({
      workspaceId: 'ws_rootfs',
      workingDirectory: workDir,
      writable: true,
      embeddedRootfsDir: rootfsDir,
    })

    // Pivots root to embedded rootfs rather than leaking host /usr
    expect(mounts.bwrapMountFlags.slice(0, 5)).toEqual([
      '--unshare-all',
      '--die-with-parent',
      '--ro-bind',
      rootfsDir,
      '/',
    ])
    expect(mounts.bwrapMountFlags).not.toContain('/usr')

    cleanupWorkspaceSandboxDirs('ws_rootfs')
  })
})

describe('MICE Phase 4: Sidecar Endpoint & /sandbox/status API', () => {
  function makeTestWorkspace(overrides?: Partial<WorkspaceContext>): WorkspaceContext {
    const workDir = join(tempDir, 'ws-dir')
    mkdirSync(workDir, { recursive: true })
    const now = Date.now()
    return freezeWorkspaceContext({
      workspaceId: 'ws_sidecar_1',
      projectId: 'proj_1',
      projectName: 'sidecar-test',
      repositoryPath: workDir,
      workingDirectory: workDir,
      branch: 'main',
      commitHash: 'abc123',
      sourceHash: 'def456',
      isolationMode: 'copy',
      rolePolicy: 'writable',
      trustClass: 'restricted',
      executionProfile: 'isolated-experiment',
      sandboxVerified: false,
      status: 'active',
      cleanupStatus: 'none',
      cleanupAttempts: 0,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    })
  }

  test('createSandboxSidecarApp enforces bearer token and blocks unsafe commands', async () => {
    const ws = makeTestWorkspace()
    const sidecar = createSandboxSidecarApp({
      token: 'sidecar-secret',
      resolveWorkspace: (id) => (id === ws.workspaceId ? ws : undefined),
    })
    const unauth = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: ws.workspaceId,
        command: 'pwd',
        cwd: ws.workingDirectory,
      }),
    })
    expect(unauth.status).toBe(401)

    const health = await sidecar.request('/healthz')
    expect(health.status).toBe(200)

    const dangerous = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sidecar-secret',
      },
      body: JSON.stringify({
        workspaceId: ws.workspaceId,
        command: 'rm -rf /',
        cwd: ws.workingDirectory,
      }),
    })
    expect(dangerous.status).toBe(403)
  })

  test('GET /sandbox/status and POST /sandbox/sessions/:id/dispose respond cleanly', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountWorkspaceRoutes(app)

    const statusRes = await app.request('/sandbox/status')
    expect(statusRes.status).toBe(200)
    const statusJson = (await statusRes.json()) as {
      ok: boolean
      preferredProvider: string
      presets: Array<{ id: string }>
      warmSessionsEnabled: boolean
    }
    expect(statusJson.ok).toBe(true)
    expect(Array.isArray(statusJson.presets)).toBe(true)
    expect(typeof statusJson.warmSessionsEnabled).toBe('boolean')

    const disposeRes = await app.request('/sandbox/sessions/ws_missing/dispose', {
      method: 'POST',
    })
    expect(disposeRes.status).toBe(200)
    const disposeJson = (await disposeRes.json()) as { ok: boolean; disposedSessions: number }
    expect(disposeJson.ok).toBe(true)
    expect(disposeJson.disposedSessions).toBe(0)

    const cap = ExecutionBoundary.getCapabilityReport(() => ({
      containerRuntime: null,
      bwrapAvailable: false,
      sidecarAvailable: true,
      embeddedRootfsAvailable: false,
    }))
    expect(cap.sidecarAvailable).toBe(true)
    expect(cap.preferredProvider).toBe('sidecar')
    expect(cap.compliantForUntrusted).toBe(true)
  })
})

describe('MICE Hardening Findings 1-4', () => {
  test('resolveContainerUserFlags enforces 65534:65534 for production/readonly and keeps host/keep-id for writable non-prod', () => {
    expect(resolveContainerUserFlags('docker', 'production', true)).toEqual([
      '--user',
      '65534:65534',
    ])
    expect(resolveContainerUserFlags('docker', 'isolated-experiment', false)).toEqual([
      '--user',
      '65534:65534',
    ])
    expect(resolveContainerUserFlags('podman', 'isolated-experiment', true)).toEqual([
      '--userns=keep-id',
    ])

    const dockerWritable = resolveContainerUserFlags('docker', 'isolated-experiment', true)
    expect(dockerWritable[0]).toBe('--user')
    const uid = typeof process.getuid === 'function' ? process.getuid() : 65534
    const gid = typeof process.getgid === 'function' ? process.getgid() : 65534
    const expected = uid > 0 && gid > 0 ? `${uid}:${gid}` : '65534:65534'
    expect(dockerWritable[1]).toBe(expected)
  })

  test('installRootfsFromTarball rejects path traversal entries before extraction', async () => {
    const srcDir = join(tempDir, 'bad-tar-src')
    mkdirSync(join(srcDir, 'sub'), { recursive: true })
    writeFileSync(join(srcDir, 'sub', 'evil.txt'), 'nope')
    const tarPath = join(tempDir, 'traversal.tar.gz')

    // Build archive with an explicit relative ../escape member
    const createRes = Bun.spawnSync(
      ['tar', '-czf', tarPath, '--transform', 's|.*|../escape.txt|', '-C', srcDir, 'sub/evil.txt'],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    if (createRes.exitCode !== 0) {
      // Fallback for tar variants without --transform: pack absolute path /tmp entry via -P
      const pRes = Bun.spawnSync(['tar', '-czf', tarPath, '-P', join(srcDir, 'sub', 'evil.txt')], {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(pRes.exitCode).toBe(0)
    }

    const sha = createHash('sha256').update(readFileSync(tarPath)).digest('hex')
    await expect(
      installRootfsFromTarball({
        tarballPath: tarPath,
        preset: 'base-js',
        expectedSha256: sha,
      }),
    ).rejects.toThrow(/Unsafe archive entry rejected/)
  })

  test('sidecar rejects blocked root cwd and supports /v1/sessions/:id/dispose + disposeWorkspaceViaSidecar', async () => {
    const wsDir = join(tempDir, 'ws-dispose')
    mkdirSync(wsDir, { recursive: true })
    const sidecar = createSandboxSidecarApp({
      token: 'sidecar-secret',
      workspacesRoot: tempDir,
    })
    const blockedRes = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sidecar-secret',
      },
      body: JSON.stringify({ workspaceId: 'ws_dispose_test', command: 'pwd', cwd: '/' }),
    })
    expect(blockedRes.status).toBe(403)
    const blockedJson = (await blockedRes.json()) as { error: string }
    expect(blockedJson.error).toContain('Refusing blocked workspace cwd')

    const disposeRes = await sidecar.request('/v1/sessions/ws_test_dispose/dispose', {
      method: 'POST',
      headers: { Authorization: 'Bearer sidecar-secret' },
    })
    expect(disposeRes.status).toBe(200)
    expect(await disposeRes.json()).toEqual({
      ok: true,
      workspaceId: 'ws_test_dispose',
      disposedSessions: 0,
    })

    const srv = Bun.serve({ port: 0, fetch: sidecar.fetch })
    try {
      const disposed = await disposeWorkspaceViaSidecar(
        { httpUrl: `http://127.0.0.1:${srv.port}`, token: 'sidecar-secret' },
        'ws_test_dispose',
      )
      expect(disposed).toBe(0)
    } finally {
      await srv.stop(true)
    }
  })

  test('Finding 1: acquireOciSession never reuses an existing session across incompatible policy dimensions', async () => {
    const started: Array<{ key: string; trustClass: string }> = []
    const mgr = new SandboxSessionManager({
      enableReapTimer: false,
      instanceId: 'inst-a',
      // Hermetic: never start a real container (CI hosts have a working docker).
      startSession: async (_rt, spec, key) => {
        started.push({ key, trustClass: String(spec.trustClass) })
        return {
          id: key,
          workspaceId: spec.workspaceId,
          provider: 'container' as const,
          runtime: 'docker',
          image: spec.image,
          async isAlive() {
            return true
          },
          async exec() {
            return { stdout: '', stderr: '', exitCode: 0 } as never
          },
          async dispose() {},
          info() {
            return { sessionId: key } as never
          },
        } as never
      },
    })
    const baseSpec = {
      workspaceId: 'ws_policy',
      workingDirectory: tempDir,
      writable: true,
      isMiraCoreDev: false,
      profile: 'isolated-experiment' as const,
      trustClass: 'restricted' as const,
      networkMode: 'none' as const,
      allowedHosts: [],
      image: 'oven/bun:1.4.0-alpine',
    }
    const existingKey = makeSessionKey(baseSpec)
    let execs = 0
    const mockSession = {
      id: existingKey,
      workspaceId: 'ws_policy',
      provider: 'container' as const,
      runtime: 'docker',
      image: baseSpec.image,
      startedAt: Date.now(),
      lastUsedAt: Date.now(),
      execCount: 0,
      async isAlive() {
        return true
      },
      async exec() {
        execs += 1
        return {
          stdout: 'from-existing',
          stderr: '',
          exitCode: 0,
          provider: 'container' as const,
          isolated: true,
          trustClass: baseSpec.trustClass,
        }
      },
      async dispose() {},
      info() {
        return {
          sessionId: this.id,
          workspaceId: this.workspaceId,
          provider: this.provider,
          runtime: this.runtime,
          image: this.image,
          writable: true,
          networkMode: 'none' as const,
          startedAt: this.startedAt,
          lastUsedAt: this.lastUsedAt,
          execCount: this.execCount,
        }
      },
    }
    ;(mgr as unknown as { sessions: Map<string, typeof mockSession> }).sessions.set(
      existingKey,
      mockSession,
    )

    // Matching policy reuses existing session cleanly
    const reused = await mgr.acquireOciSession('docker', { ...baseSpec })
    expect(reused.id).toBe(existingKey)
    await reused.exec({ command: 'true', cwd: tempDir, env: {}, timeoutMs: 1000 })
    expect(execs).toBe(1)

    // Incompatible policy (e.g. different trustClass) will NOT match existingKey and tries to start a fresh session
    const fresh = await mgr.acquireOciSession('docker', { ...baseSpec, trustClass: 'untrusted' })
    expect(fresh.id).not.toBe(existingKey)
    expect(started).toHaveLength(1)
    expect(started[0].trustClass).toBe('untrusted')
    await mgr.disposeAll()
  })

  test('Finding 2: evaluateOrphanCandidate & reapOrphans protect active foreign instances and reap only proven orphans', async () => {
    const now = 1_700_000_000_000

    // Foreign instance with valid lease -> NOT orphan
    expect(
      evaluateOrphanCandidate(
        {
          containerId: 'c-foreign-valid',
          containerName: '/mira-ws-ws1-abc',
          labels: {
            'mira.sandbox': '1',
            'mira.instance': 'inst-other',
            'mira.pid': '999999',
            'mira.workspace': 'ws_active',
            'mira.lease_until': String(now + 60_000),
          },
        },
        {
          instanceId: 'inst-self',
          trackedSessionIds: new Set(),
          activeWorkspaceIds: new Set(['ws_active']),
          now,
          isPidAlive: () => false,
        },
      ).orphan,
    ).toBe(false)

    // Foreign instance with expired lease and dead PID -> ORPHAN
    expect(
      evaluateOrphanCandidate(
        {
          containerId: 'c-foreign-dead',
          containerName: '/mira-ws-ws2-def',
          labels: {
            'mira.sandbox': '1',
            'mira.instance': 'inst-other',
            'mira.pid': '888888',
            'mira.workspace': 'ws_gone',
            'mira.lease_until': String(now - 5_000),
          },
        },
        {
          instanceId: 'inst-self',
          trackedSessionIds: new Set(),
          activeWorkspaceIds: new Set(['ws_active']),
          now,
          isPidAlive: () => false,
        },
      ).orphan,
    ).toBe(true)

    // Legacy container without ownership/lease labels and no activeWorkspaceIds proof -> NOT blindly reaped
    expect(
      evaluateOrphanCandidate(
        {
          containerId: 'c-legacy-unknown',
          containerName: '/mira-ws-legacy',
          labels: { 'mira.sandbox': '1' },
        },
        {
          instanceId: 'inst-self',
          trackedSessionIds: new Set(),
          now,
        },
      ).orphan,
    ).toBe(false)

    // Integration check with SandboxSessionManager.reapOrphans using stubbed docker spawnSync
    const mgr = new SandboxSessionManager({ enableReapTimer: false, instanceId: 'inst-self' })
    const removedBatches: string[][] = []
    const enc = (s: string) => new TextEncoder().encode(s)
    const stubSpawn = ((argv: string[]) => {
      if (argv[1] === 'ps') {
        return { exitCode: 0, stdout: enc('c1\nc2\nc3\n'), stderr: enc('') }
      }
      if (argv[1] === 'inspect') {
        const lines = [
          `c1\t/mira-ws-foreign-live\t${JSON.stringify({
            'mira.sandbox': '1',
            'mira.instance': 'inst-other',
            'mira.pid': '4242',
            'mira.workspace': 'ws_live',
            'mira.lease_until': String(now + 120_000),
          })}`,
          `c2\t/mira-ws-self-stale\t${JSON.stringify({
            'mira.sandbox': '1',
            'mira.instance': 'inst-self',
            'mira.pid': String(process.pid),
            'mira.workspace': 'ws_old',
            'mira.lease_until': String(now - 10_000),
          })}`,
          `c3\t/mira-ws-foreign-crashed\t${JSON.stringify({
            'mira.sandbox': '1',
            'mira.instance': 'inst-crashed',
            'mira.pid': '77777',
            'mira.workspace': 'ws_gone',
            'mira.lease_until': String(now - 10_000),
          })}`,
        ].join('\n')
        return { exitCode: 0, stdout: enc(lines), stderr: enc('') }
      }
      if (argv[1] === 'rm') {
        removedBatches.push(argv.slice(3))
        return { exitCode: 0, stdout: enc(''), stderr: enc('') }
      }
      return { exitCode: 1, stdout: enc(''), stderr: enc('unexpected') }
    }) as unknown as typeof Bun.spawnSync

    const reaped = mgr.reapOrphans('docker', {
      activeWorkspaceIds: new Set(['ws_live']),
      now,
      spawnSyncFn: stubSpawn,
      isPidAlive: (pid) => pid === 4242,
    })
    expect(reaped).toBe(2)
    expect(removedBatches).toEqual([['c2', 'c3']])
    await mgr.disposeAll()
  })

  test('Finding 3: sidecar fails closed on startup when token is missing unless explicitly allowed for tests, and Compose requires token', () => {
    setEnv('MIRA_SANDBOX_SIDECAR_TOKEN', undefined)
    expect(() => createSandboxSidecarApp()).toThrow(/MIRA_SANDBOX_SIDECAR_TOKEN is required/)

    const testApp = createSandboxSidecarApp({
      allowUnauthenticatedForTests: true,
      workspacesRoot: tempDir,
    })
    expect(testApp).toBeTruthy()

    const composePath = join(import.meta.dir, '..', '..', '..', '..', 'docker-compose.yml')
    const composeYaml = readFileSync(composePath, 'utf-8')
    expect(composeYaml).not.toContain('MIRA_SANDBOX_SIDECAR_TOKEN:-')
    expect(composeYaml).toContain(
      '${MIRA_SANDBOX_SIDECAR_TOKEN:?MIRA_SANDBOX_SIDECAR_TOKEN must be set}',
    )
  })

  test('Finding 4: sidecar /v1/exec enforces allocated workspace containment, ignores forged trustClass, and blocks writable escalation', async () => {
    const wsDir = join(tempDir, 'allocated-ws')
    const outsideDir = join(tempDir, 'outside-ws')
    mkdirSync(wsDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const now = Date.now()

    const roWorkspace: WorkspaceContext = freezeWorkspaceContext({
      workspaceId: 'ws_ro_bound',
      projectId: 'proj_bound',
      projectName: 'bound',
      repositoryPath: wsDir,
      workingDirectory: wsDir,
      branch: 'main',
      commitHash: 'abc',
      sourceHash: 'def',
      isolationMode: 'copy',
      rolePolicy: 'readonly',
      trustClass: 'untrusted',
      executionProfile: 'isolated-experiment',
      sandboxVerified: false,
      status: 'active',
      cleanupStatus: 'none',
      cleanupAttempts: 0,
      createdAt: now,
      updatedAt: now,
    })

    const completedWorkspace: WorkspaceContext = freezeWorkspaceContext({
      ...roWorkspace,
      workspaceId: 'ws_done',
      status: 'completed',
    })

    const rwLocalWorkspace: WorkspaceContext = freezeWorkspaceContext({
      ...roWorkspace,
      workspaceId: 'ws_local',
      rolePolicy: 'writable',
      trustClass: 'trusted-local',
      executionProfile: 'trusted-local',
    })

    const store = new Map<string, WorkspaceContext>([
      [roWorkspace.workspaceId, roWorkspace],
      [completedWorkspace.workspaceId, completedWorkspace],
      [rwLocalWorkspace.workspaceId, rwLocalWorkspace],
    ])

    const sidecar = createSandboxSidecarApp({
      token: 'sidecar-secret',
      resolveWorkspace: (id) => store.get(id),
    })
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer sidecar-secret',
    }

    // Missing or ephemeral workspaceId -> 400
    const missingWs = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'pwd', cwd: wsDir }),
    })
    expect(missingWs.status).toBe(400)

    // Unknown workspaceId -> 403
    const unknownWs = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws_unknown', command: 'pwd', cwd: wsDir }),
    })
    expect(unknownWs.status).toBe(403)

    // Terminal workspace -> 403
    const doneWs = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws_done', command: 'pwd', cwd: wsDir }),
    })
    expect(doneWs.status).toBe(403)

    // Cwd escape outside allocated workspace -> 403
    const escapedCwd = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws_ro_bound', command: 'pwd', cwd: outsideDir }),
    })
    expect(escapedCwd.status).toBe(403)

    // Writable escalation on readonly workspace -> 403
    const writeEsc = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: 'ws_ro_bound',
        command: 'pwd',
        cwd: wsDir,
        writable: true,
      }),
    })
    expect(writeEsc.status).toBe(403)

    // Forged trustClass: 'trusted-local' on an untrusted workspace is ignored.
    // With a working bwrap shim, execution proceeds using the server-resolved
    // 'untrusted' policy and server-resolved writable=false.
    const binDir = join(tempDir, 'bin-working-bwrap')
    mkdirSync(binDir, { recursive: true })
    const bwrapShim = join(binDir, 'bwrap')
    writeFileSync(bwrapShim, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    setEnv('MIRA_SANDBOX_BWRAP_BIN', bwrapShim)
    setEnv('PATH', binDir)
    resetBwrapProbeCache()

    const forgedTrust = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: 'ws_ro_bound',
        command: 'pwd',
        cwd: wsDir,
        writable: false,
        trustClass: 'trusted-local',
      }),
    })
    expect(forgedTrust.status).toBe(200)
    const okJson = (await forgedTrust.json()) as {
      trustClass: string
      writable: boolean
      isolated: boolean
    }
    expect(okJson.trustClass).toBe('untrusted')
    expect(okJson.writable).toBe(false)
    expect(okJson.isolated).toBe(true)

    // Legitimate writable trusted-local workspace succeeds with server-derived trustClass
    const validLocal = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: 'ws_local',
        command: 'pwd',
        cwd: wsDir,
      }),
    })
    expect(validLocal.status).toBe(200)
    const okLocal = (await validLocal.json()) as { trustClass: string; writable: boolean }
    expect(okLocal.trustClass).toBe('trusted-local')
    expect(okLocal.writable).toBe(true)
  })

  test('Finding 6: broken bwrap binary failing namespace probe reports bwrapAvailable=false, embeddedRootfsAvailable=false, and compliantForUntrusted=false', () => {
    resetBwrapProbeCache()
    const rootfsDir = join(tempDir, 'sandbox', 'rootfs', 'base-js-probe')
    mkdirSync(join(rootfsDir, 'bin'), { recursive: true })
    writeFileSync(join(rootfsDir, 'bin', 'sh'), '#!/bin/sh\n', { mode: 0o755 })
    registerRootfsDirectory({ dir: rootfsDir, preset: 'base-js', runtimeBins: ['sh'] })

    // Simulate a bwrap binary present on disk while outer container blocks user namespaces
    const blockedBwrap = join(tempDir, 'bwrap-blocked')
    writeFileSync(
      blockedBwrap,
      '#!/bin/sh\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n',
      { mode: 0o755 },
    )
    setEnv('MIRA_SANDBOX_BWRAP_BIN', blockedBwrap)
    // Also place it first on PATH with no docker/podman so detectIsolationProviders has only bwrap
    const binDir = join(tempDir, 'bin-only-bwrap')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(
      join(binDir, 'bwrap'),
      '#!/bin/sh\necho "bwrap: No permissions to create new namespace" >&2\nexit 1\n',
      { mode: 0o755 },
    )
    setEnv('PATH', binDir)
    setEnv('MIRA_SANDBOX_SIDECAR_SOCK', undefined)
    setEnv('MIRA_SANDBOX_SIDECAR_URL', undefined)

    const probe = probeBwrapRuntime({ bwrapBin: blockedBwrap, rootfsDir, resetCache: true })
    expect(probe.ok).toBe(false)
    expect(probe.reason).toContain('Permission denied')

    expect(probeBwrapIsolation({ resetCache: true })).toBe(false)

    const rootfsStatus = inspectEmbeddedRootfs('base-js')
    expect(rootfsStatus.available).toBe(false)

    const avail = detectIsolationProviders()
    expect(avail.bwrapAvailable).toBe(false)
    expect(avail.embeddedRootfsAvailable).toBe(false)

    const report = ExecutionBoundary.getCapabilityReport()
    expect(report.bwrapAvailable).toBe(false)
    expect(report.embeddedRootfsAvailable).toBe(false)
    expect(report.compliantForUntrusted).toBe(false)
    expect(report.diagnostics.some((d) => d.includes('namespace/isolation probe failed'))).toBe(
      true,
    )
  })
})
