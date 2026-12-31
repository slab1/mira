import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import {
  isAllowedRuntimeDownloadUrl,
  ManagedRuntimeInstaller,
  resolveManagedLlamaServerPath,
  validateArchiveEntryPaths,
  validateTarListing,
  verifySha256Hex,
  type RuntimeReleaseAsset,
} from './runtime-installer.js'
import {
  detectLocalRuntimes,
  resolveLocalRuntimeExecutable,
} from './offline-models.js'
import { LocalModelRunner, type LocalRunnerSpawnedProcess } from './local-runner.js'
import { mountOfflineModelRoutes } from '../routes/offline-models.js'

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeFakeProc(): LocalRunnerSpawnedProcess & { signals: string[] } {
  const ee = new EventEmitter()
  const signals: string[] = []
  const proc = Object.assign(ee, {
    pid: 4242,
    exitCode: null as number | null,
    killed: false,
    signals,
    stderr: Object.assign(new EventEmitter(), {}),
    kill(signal?: NodeJS.Signals | number) {
      signals.push(String(signal ?? 'SIGTERM'))
      this.killed = true
      this.exitCode = 0
      queueMicrotask(() => ee.emit('exit', 0, signal ?? null))
      return true
    },
  })
  return proc as unknown as LocalRunnerSpawnedProcess & { signals: string[] }
}

function makeTempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'mira-rt-test-'))
  return {
    root,
    runtimeDir: join(root, 'runtime-bin'),
    modelsDir: join(root, 'models'),
    homeDir: join(root, 'home'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('runtime installer security checks', () => {
  test('isAllowedRuntimeDownloadUrl allows strictly pinned GitHub HTTPS hosts', () => {
    expect(
      isAllowedRuntimeDownloadUrl(
        'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-b13815-bin-ubuntu-x64.tar.gz',
      ),
    ).toBe(true)
    expect(
      isAllowedRuntimeDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123'),
    ).toBe(true)
    expect(
      isAllowedRuntimeDownloadUrl('https://release-assets.githubusercontent.com/abc/def'),
    ).toBe(true)

    expect(isAllowedRuntimeDownloadUrl('http://github.com/ggml-org/llama.cpp')).toBe(false)
    expect(isAllowedRuntimeDownloadUrl('https://user:pass@github.com/repo')).toBe(false)
    expect(isAllowedRuntimeDownloadUrl('https://127.0.0.1/llama.tar.gz')).toBe(false)
    expect(isAllowedRuntimeDownloadUrl('https://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isAllowedRuntimeDownloadUrl('https://evil.example.com/llama.tar.gz')).toBe(false)
    expect(isAllowedRuntimeDownloadUrl('https://github.com.evil.com/llama.tar.gz')).toBe(false)
  })

  test('validateArchiveEntryPaths and validateTarListing block traversal, absolute paths, and unsafe links', () => {
    expect(() => validateArchiveEntryPaths(['llama-b13815/llama-server', 'llama-b13815/libllama.so'])).not.toThrow()
    expect(() => validateArchiveEntryPaths(['../escape'])).toThrow(/traversal/i)
    expect(() => validateArchiveEntryPaths(['/etc/passwd'])).toThrow(/absolute/i)
    expect(() => validateArchiveEntryPaths(['C:\\Windows\\System32\\evil.dll'])).toThrow(/absolute/i)

    expect(() =>
      validateTarListing(
        [
          '-rwxr-xr-x root/root 100 2026-12-29 10:00 llama-b13815/llama-server',
          'lrwxrwxrwx root/root 0 2026-12-29 10:00 llama-b13815/libllama.so -> libllama.so.0',
        ].join('\n'),
      ),
    ).not.toThrow()

    expect(() =>
      validateTarListing('lrwxrwxrwx root/root 0 2026-12-29 10:00 bad -> /etc/passwd'),
    ).toThrow(/unsafe symlink/i)
    expect(() =>
      validateTarListing('lrwxrwxrwx root/root 0 2026-12-29 10:00 bad -> ../outside'),
    ).toThrow(/unsafe symlink/i)
    expect(() =>
      validateTarListing('hrwxr-xr-x root/root 0 2026-12-29 10:00 hardlink link to other'),
    ).toThrow(/disallowed entry type/i)
  })

  test('verifySha256Hex uses exact 64-char hex comparison', () => {
    const digest = sha256('hello')
    expect(verifySha256Hex(digest, digest.toUpperCase())).toBe(true)
    expect(verifySha256Hex(digest, sha256('world'))).toBe(false)
    expect(verifySha256Hex('short', digest)).toBe(false)
  })
})

describe('ManagedRuntimeInstaller lifecycle', () => {
  test('installs verified binary + sibling shared library via allowlisted redirect', async () => {
    const ws = makeTempWorkspace()
    try {
      const payload = Buffer.from('fake-verified-tarball-bytes')
      const asset: RuntimeReleaseAsset = {
        platform: 'linux',
        arch: 'x64',
        filename: 'llama-test.tar.gz',
        url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-test.tar.gz',
        sizeBytes: payload.byteLength,
        sha256: sha256(payload),
        archiveType: 'tar.gz',
      }
      const seenUrls: string[] = []
      const installer = new ManagedRuntimeInstaller({
        env: { MIRA_RUNTIME_DIR: ws.runtimeDir, PATH: '' },
        homeDir: ws.homeDir,
        platform: 'linux',
        arch: 'x64',
        assets: [asset],
        fetchFn: (async (url: string | URL | Request) => {
          const u = String(url)
          seenUrls.push(u)
          if (u.startsWith('https://github.com/')) {
            return new Response(null, {
              status: 302,
              headers: {
                location: 'https://objects.githubusercontent.com/releases/llama-test.tar.gz',
              },
            })
          }
          return new Response(payload, {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) },
          })
        }) as unknown as typeof fetch,
        extractFn: async (_archivePath, destDir) => {
          const { symlinkSync } = await import('node:fs')
          writeFileSync(join(destDir, 'llama-server'), '#!/bin/sh\necho ok\n')
          chmodSync(join(destDir, 'llama-server'), 0o755)
          writeFileSync(join(destDir, 'libllama.so.1.2.0'), 'shared-lib-bytes')
          symlinkSync('libllama.so.1.2.0', join(destDir, 'libllama.so.1'))
          symlinkSync('libllama.so.1', join(destDir, 'libllama.so'))
        },
      })

      expect(installer.getStatus().installed).toBe(false)
      const { job } = installer.startInstall()
      expect(job.status).toBe('downloading')
      await installer.waitForIdle()

      const finalStatus = installer.getStatus()
      expect(finalStatus.installed).toBe(true)
      expect(finalStatus.source).toBe('managed')
      expect(finalStatus.job?.status).toBe('ready')
      expect(seenUrls).toHaveLength(2)
      expect(existsSync(join(ws.runtimeDir, 'llama-server'))).toBe(true)
      expect(existsSync(join(ws.runtimeDir, 'libllama.so.1.2.0'))).toBe(true)
      expect(existsSync(join(ws.runtimeDir, 'libllama.so.1'))).toBe(true)
      expect(existsSync(join(ws.runtimeDir, 'libllama.so'))).toBe(true)

      const env = { MIRA_RUNTIME_DIR: ws.runtimeDir, PATH: '' }
      expect(resolveManagedLlamaServerPath(env, ws.homeDir, 'linux')).toBe(
        join(ws.runtimeDir, 'llama-server'),
      )
      expect(resolveLocalRuntimeExecutable('llama-server', env, { homeDir: ws.homeDir, platform: 'linux', includeSystemBinDirs: false })).toBe(
        join(ws.runtimeDir, 'llama-server'),
      )
      expect(
        resolveLocalRuntimeExecutable('llama-server', env, {
          homeDir: ws.homeDir,
          platform: 'linux',
          includeSystemBinDirs: false,
          includeManagedRuntime: false,
        }),
      ).toBeNull()
      expect(
        detectLocalRuntimes(env, { homeDir: ws.homeDir, platform: 'linux' }).find(
          (r) => r.id === 'llama-server',
        )?.installed,
      ).toBe(true)
    } finally {
      ws.cleanup()
    }
  })

  test('rejects tampered archive bytes and disallowed redirect targets', async () => {
    const ws = makeTempWorkspace()
    try {
      const asset: RuntimeReleaseAsset = {
        platform: 'linux',
        arch: 'x64',
        filename: 'llama-test.tar.gz',
        url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-test.tar.gz',
        sizeBytes: 10,
        sha256: sha256('expected-good-bytes'),
        archiveType: 'tar.gz',
      }

      const tamperedInstaller = new ManagedRuntimeInstaller({
        env: { MIRA_RUNTIME_DIR: ws.runtimeDir, PATH: '' },
        homeDir: ws.homeDir,
        platform: 'linux',
        arch: 'x64',
        assets: [asset],
        fetchFn: (async () =>
          new Response(Buffer.from('tampered-bytes'), { status: 200 })) as unknown as typeof fetch,
        extractFn: async () => {
          throw new Error('extract should not be called on checksum mismatch')
        },
      })
      tamperedInstaller.startInstall()
      await tamperedInstaller.waitForIdle()
      expect(tamperedInstaller.getStatus().job?.status).toBe('failed')
      expect(tamperedInstaller.getStatus().job?.error).toMatch(/SHA-256/i)
      expect(tamperedInstaller.getStatus().installed).toBe(false)

      const redirectInstaller = new ManagedRuntimeInstaller({
        env: { MIRA_RUNTIME_DIR: ws.runtimeDir, PATH: '' },
        homeDir: ws.homeDir,
        platform: 'linux',
        arch: 'x64',
        assets: [asset],
        fetchFn: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example.com/payload.tar.gz' },
          })) as unknown as typeof fetch,
      })
      redirectInstaller.startInstall()
      await redirectInstaller.waitForIdle()
      expect(redirectInstaller.getStatus().job?.status).toBe('failed')
      expect(redirectInstaller.getStatus().job?.error).toMatch(/blocked disallowed/i)
    } finally {
      ws.cleanup()
    }
  })
})

describe('LocalModelRunner RAM guard, idle auto-unload, and shared lib env', () => {
  test('fails cleanly before spawning when free RAM is below threshold', async () => {
    const ws = makeTempWorkspace()
    try {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(ws.modelsDir, { recursive: true })
      writeFileSync(join(ws.modelsDir, 'tiny.gguf'), Buffer.alloc(1024 * 1024))

      let spawned = false
      const runner = new LocalModelRunner({
        env: { MIRA_MODELS_DIR: ws.modelsDir, PATH: '' },
        homeDir: ws.homeDir,
        detectBinaryFn: () => true,
        freeMemFn: () => 64 * 1024 * 1024,
        minFreeRamBytes: 256 * 1024 * 1024,
        spawnFn: () => {
          spawned = true
          return makeFakeProc()
        },
      })
      await expect(
        runner.start({ runtime: 'llama-server', model: 'tiny.gguf' }),
      ).rejects.toThrow(/insufficient free memory/i)
      expect(spawned).toBe(false)
    } finally {
      ws.cleanup()
    }
  })

  test('auto-unloads after idle timeout and resets timer on touch()', async () => {
    const ws = makeTempWorkspace()
    try {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(ws.modelsDir, { recursive: true })
      writeFileSync(join(ws.modelsDir, 'tiny.gguf'), Buffer.alloc(1024))

      const proc = makeFakeProc()
      const runner = new LocalModelRunner({
        env: { MIRA_MODELS_DIR: ws.modelsDir, PATH: '' },
        homeDir: ws.homeDir,
        detectBinaryFn: () => true,
        freeMemFn: () => 2 * 1024 * 1024 * 1024,
        idleTimeoutMs: 80,
        stopTimeoutMs: 100,
        spawnFn: () => proc,
      })

      const started = await runner.start({ runtime: 'llama-server', model: 'tiny.gguf' })
      expect(started.running).toBe(true)
      expect(started.idleTimeoutMs).toBe(80)
      expect(typeof started.lastUsedAt).toBe('number')

      await new Promise((r) => setTimeout(r, 45))
      runner.touch()
      await new Promise((r) => setTimeout(r, 50))
      expect((await runner.status({ probe: false })).running).toBe(true)

      await new Promise((r) => setTimeout(r, 90))
      expect((await runner.status({ probe: false })).running).toBe(false)
      expect(proc.signals).toContain('SIGTERM')
    } finally {
      ws.cleanup()
    }
  })

  test('adds managed binary dir to LD_LIBRARY_PATH on Linux when spawning llama-server', async () => {
    const ws = makeTempWorkspace()
    try {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(ws.modelsDir, { recursive: true })
      mkdirSync(ws.runtimeDir, { recursive: true })
      writeFileSync(join(ws.modelsDir, 'tiny.gguf'), Buffer.alloc(1024))
      const binPath = join(ws.runtimeDir, 'llama-server')
      writeFileSync(binPath, '#!/bin/sh\necho ok\n')
      chmodSync(binPath, 0o755)

      let capturedEnv: NodeJS.ProcessEnv | undefined
      const runner = new LocalModelRunner({
        env: { MIRA_MODELS_DIR: ws.modelsDir, MIRA_RUNTIME_DIR: ws.runtimeDir, PATH: '' },
        homeDir: ws.homeDir,
        freeMemFn: () => 2 * 1024 * 1024 * 1024,
        idleTimeoutMs: 0,
        spawnFn: (_cmd, _args, opts) => {
          capturedEnv = opts.env
          return makeFakeProc()
        },
      })
      await runner.start({ runtime: 'llama-server', model: 'tiny.gguf' })
      if (process.platform === 'linux') {
        expect(capturedEnv?.LD_LIBRARY_PATH).toContain(ws.runtimeDir)
      }
      await runner.stop()
    } finally {
      ws.cleanup()
    }
  })
})

describe('offline runtime HTTP routes and RBAC', () => {
  test('GET /models/offline/runtime and admin-gated POST /models/offline/runtime/install', async () => {
    const ws = makeTempWorkspace()
    try {
      const payload = Buffer.from('ok-bytes')
      const asset: RuntimeReleaseAsset = {
        platform: 'linux',
        arch: 'x64',
        filename: 'llama-test.tar.gz',
        url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13815/llama-test.tar.gz',
        sizeBytes: payload.byteLength,
        sha256: sha256(payload),
        archiveType: 'tar.gz',
      }
      const installer = new ManagedRuntimeInstaller({
        env: { MIRA_RUNTIME_DIR: ws.runtimeDir, PATH: '' },
        homeDir: ws.homeDir,
        platform: 'linux',
        arch: 'x64',
        assets: [asset],
        fetchFn: (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch,
        extractFn: async (_archivePath, destDir) => {
          writeFileSync(join(destDir, 'llama-server'), '#!/bin/sh\necho ok\n')
          chmodSync(join(destDir, 'llama-server'), 0o755)
        },
      })

      const app = new Hono<{ Variables: { requestId: string } }>()
      mountOfflineModelRoutes(app, {
        runtimeInstaller: installer,
        bearerOf: (auth) => (auth ?? '').replace(/^Bearer\s+/i, ''),
        resolveOwner: (token) => ({ 'admin-tok': 'root', 'op-tok': 'dev' })[token],
        resolveRole: (token) => (token === 'admin-tok' ? 'admin' : 'operator'),
        getLocalProviders: async () => [],
      })

      const getRes = await app.request('/models/offline/runtime')
      expect(getRes.status).toBe(200)
      const getBody = (await getRes.json()) as { ok: boolean; runtime: { installed: boolean } }
      expect(getBody.ok).toBe(true)
      expect(getBody.runtime.installed).toBe(false)

      const opRes = await app.request('/models/offline/runtime/install', {
        method: 'POST',
        headers: { authorization: 'Bearer op-tok' },
      })
      expect(opRes.status).toBe(403)

      const adminRes = await app.request('/models/offline/runtime/install', {
        method: 'POST',
        headers: { authorization: 'Bearer admin-tok' },
      })
      expect(adminRes.status).toBe(202)
      await installer.waitForIdle()

      const afterRes = await app.request('/models/offline/runtime')
      const afterBody = (await afterRes.json()) as {
        runtime: { installed: boolean; source: string | null }
      }
      expect(afterBody.runtime.installed).toBe(true)
      expect(afterBody.runtime.source).toBe('managed')

      const runnerRes = await app.request('/models/offline/runner?probe=0')
      const runnerBody = (await runnerRes.json()) as {
        managedRuntime?: { installed: boolean; source: string | null }
      }
      expect(runnerBody.managedRuntime?.installed).toBe(true)
      expect(runnerBody.managedRuntime?.source).toBe('managed')
    } finally {
      ws.cleanup()
    }
  })
})
