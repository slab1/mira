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
  registerRootfsDirectory,
  validateRootfsDirectory,
} from './rootfs-manager.js'
import { listSandboxPresets, resolveSandboxPreset } from './presets.js'
import {
  disposeWorkspaceViaSidecar,
  makeSessionKey,
  resolveContainerUserFlags,
  SandboxSessionManager,
} from './session-manager.js'
import { createSandboxSidecarApp } from './sidecar-server.js'
import { SandboxError } from './isolation.js'
import { buildIsolatedMounts } from '../workspace/mount-manager.js'
import { EgressProxyRegistry, WorkspaceEgressProxy } from '../workspace/egress-proxy.js'
import { dockerNetworkFlags, resolveNetworkPolicy, sandboxProxyEnv } from '../workspace/network-policy.js'
import { isolationAudit } from '../workspace/isolation-audit.js'
import { ExecutionBoundary } from '../workspace/execution-boundary.js'
import { mountWorkspaceRoutes } from '../routes/workspace.js'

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
    expect(presets.map((p) => p.id)).toEqual(expect.arrayContaining(['minimal', 'base-js', 'polyglot']))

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

  test('makeSessionKey isolates writable vs readonly and network modes cleanly', () => {
    const baseSpec = {
      workspaceId: 'ws_1',
      workingDirectory: tempDir,
      writable: true,
      profile: 'isolated-experiment' as const,
      trustClass: 'restricted' as const,
      networkMode: 'none' as const,
      allowedHosts: [],
      image: 'oven/bun:1.4.0-alpine',
    }
    const kRw = makeSessionKey(baseSpec)
    const kRo = makeSessionKey({ ...baseSpec, writable: false })
    const kNet = makeSessionKey({ ...baseSpec, networkMode: 'allowlist' })
    expect(kRw).not.toBe(kRo)
    expect(kRw).not.toBe(kNet)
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

    const allowPolicy = resolveNetworkPolicy({ mode: 'allowlist', allowedHosts: ['registry.npmjs.org'] })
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
      const metadataRes = await sendRaw('CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n')
      expect(metadataRes).toContain('403 Forbidden')

      const blockedDomainRes = await sendRaw('CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n')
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
  test('createSandboxSidecarApp enforces bearer token and blocks unsafe commands', async () => {
    const sidecar = createSandboxSidecarApp({ token: 'sidecar-secret' })
    const unauth = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'pwd', cwd: tempDir }),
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
      body: JSON.stringify({ command: 'rm -rf /', cwd: tempDir }),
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
    expect(resolveContainerUserFlags('docker', 'production', true)).toEqual(['--user', '65534:65534'])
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
      [
        'tar',
        '-czf',
        tarPath,
        '--transform',
        's|.*|../escape.txt|',
        '-C',
        srcDir,
        'sub/evil.txt',
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    if (createRes.exitCode !== 0) {
      // Fallback for tar variants without --transform: pack absolute path /tmp entry via -P
      const pRes = Bun.spawnSync(
        ['tar', '-czf', tarPath, '-P', join(srcDir, 'sub', 'evil.txt')],
        { stdout: 'pipe', stderr: 'pipe' },
      )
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
    const sidecar = createSandboxSidecarApp({ token: 'sidecar-secret' })
    const blockedRes = await sidecar.request('/v1/exec', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sidecar-secret',
      },
      body: JSON.stringify({ command: 'pwd', cwd: '/' }),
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
})

