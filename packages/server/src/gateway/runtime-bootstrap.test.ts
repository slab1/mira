import { describe, expect, test } from 'bun:test'
import {
  bootstrapLocalLlamaServers,
  resolveDesiredLlamaModels,
} from './runtime-bootstrap.js'
import type { MiraConfig } from '../types/index.js'
import type { OfflineInventory } from './offline-models.js'
import type { LocalRunnerStartOptions, LocalRunnerStatus } from './local-runner.js'
import type { ManagedRuntimeStatus, RuntimeInstallJob } from './runtime-installer.js'

function makeConfig(slots?: Record<string, string>): MiraConfig {
  return {
    model: 'auto',
    permission: {},
    mcp: {},
    provider: {},
    routing: {
      aliases: {},
      fallbacks: [],
      ...(slots ? { slots } : {}),
    },
  }
}

function makeInventory(names: Array<{ name: string; family: 'chat' | 'embed'; sizeBytes?: number }>): OfflineInventory {
  return {
    installedRuntimes: [{ id: 'llama-server', bin: 'llama-server', installed: true }],
    onDiskModels: names.map((item) => ({
      name: item.name,
      format: 'gguf',
      source: 'home',
      family: item.family,
      status: 'on-disk',
      sizeBytes: item.sizeBytes ?? 10_000_000,
      suggestedRuntime: 'llama-server',
    })),
    builtIn: {
      id: 'offline/mira-local',
      name: 'Mira Built-in Offline Mode',
      status: 'ready',
      capabilities: ['chat', 'compact', 'classify', 'extract', 'reasoning'],
    },
  }
}

function makeFakeStatus(opts: LocalRunnerStartOptions & { slot?: string }): LocalRunnerStatus {
  const port = opts.slot === 'embed' || opts.embeddingMode ? 11451 : 11450
  return {
    running: true,
    runtime: opts.runtime,
    model: opts.model,
    host: '127.0.0.1',
    port,
    baseURL: `http://127.0.0.1:${port}`,
    pid: 12345,
    startedAt: Date.now(),
    lastUsedAt: Date.now(),
    idleTimeoutMs: 600_000,
    nCtx: opts.ctxSize ?? 4096,
    supportsTools: false,
    healthy: true,
    lastError: null,
    availableRuntimes: { 'llama-server': true, 'mlx-lm': false },
  }
}

describe('runtime-bootstrap', () => {
  test('resolveDesiredLlamaModels resolves configured slots and falls back to smallest on-disk GGUFs while rejecting traversal', () => {
    const inv = makeInventory([
      { name: 'SmolLM2-135M-Instruct-Q8_0', family: 'chat', sizeBytes: 144_000_000 },
      { name: 'snowflake-arctic-embed-xs.Q8_0', family: 'embed', sizeBytes: 25_000_000 },
    ])

    const explicit = resolveDesiredLlamaModels(
      makeConfig({
        compact: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf',
        embed: 'llama-server/snowflake-arctic-embed-xs.Q8_0.gguf',
      }),
      inv,
      {},
    )
    expect(explicit).toEqual({
      slmModel: 'SmolLM2-135M-Instruct-Q8_0.gguf',
      embedModel: 'snowflake-arctic-embed-xs.Q8_0.gguf',
      hasExplicitLlamaSlot: true,
      hasOnDiskGguf: true,
    })

    const traversal = resolveDesiredLlamaModels(
      makeConfig({
        chat: 'llama-server/../../etc/passwd.gguf',
        embed: 'llama-server/snowflake-arctic-embed-xs.Q8_0.gguf',
      }),
      inv,
      {},
    )
    // Rejects traversal filename and falls back safely to verified on-disk chat GGUF
    expect(traversal.slmModel).toBe('SmolLM2-135M-Instruct-Q8_0.gguf')
    expect(traversal.embedModel).toBe('snowflake-arctic-embed-xs.Q8_0.gguf')
  })

  test('bootstrapLocalLlamaServers starts installed llama-server SLM and Embed slots', async () => {
    const startedOpts: Array<LocalRunnerStartOptions & { slot?: string }> = []
    const res = await bootstrapLocalLlamaServers({
      config: makeConfig({
        compact: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf',
        embed: 'llama-server/snowflake-arctic-embed-xs.Q8_0.gguf',
      }),
      env: {},
      detectOfflineFn: () =>
        makeInventory([
          { name: 'SmolLM2-135M-Instruct-Q8_0', family: 'chat' },
          { name: 'snowflake-arctic-embed-xs.Q8_0', family: 'embed' },
        ]),
      runtimeInstaller: {
        getStatus: (): ManagedRuntimeStatus => ({
          supported: true,
          platform: 'linux',
          arch: 'x64',
          releaseTag: 'b13815',
          asset: { filename: 'llama.tar.gz', sizeBytes: 1000 },
          installed: true,
          source: 'managed',
          job: null,
        }),
        startInstall: () => {
          throw new Error('should not install when already present')
        },
        waitForIdle: async () => {},
      },
      dualRunner: {
        status: async () => ({
          slots: {
            slm: makeFakeStatus({ runtime: 'llama-server', model: 'SmolLM2-135M-Instruct-Q8_0.gguf' }),
            embed: makeFakeStatus({
              slot: 'embed',
              runtime: 'llama-server',
              model: 'snowflake-arctic-embed-xs.Q8_0.gguf',
              embeddingMode: true,
            }),
          },
        }),
        ensureRunning: async (opts) => {
          startedOpts.push(opts)
          return makeFakeStatus(opts)
        },
      },
      logFn: () => {},
      warnFn: () => {},
    })

    expect(res.action).toBe('started')
    expect(res.installed).toBe(true)
    expect(res.slm?.healthy).toBe(true)
    expect(res.slm?.port).toBe(11450)
    expect(res.embed?.healthy).toBe(true)
    expect(res.embed?.port).toBe(11451)
    expect(startedOpts.map((o) => [o.slot, o.model, o.embeddingMode ?? false])).toEqual([
      ['slm', 'SmolLM2-135M-Instruct-Q8_0.gguf', false],
      ['embed', 'snowflake-arctic-embed-xs.Q8_0.gguf', true],
    ])
  })

  test('bootstrapLocalLlamaServers auto-installs missing runtime when slots reference llama-server and then starts runners', async () => {
    let installed = false
    let installStarted = false
    const startedModels: string[] = []

    const res = await bootstrapLocalLlamaServers({
      config: makeConfig({
        compact: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf',
      }),
      env: {},
      detectOfflineFn: () =>
        makeInventory([{ name: 'SmolLM2-135M-Instruct-Q8_0', family: 'chat' }]),
      runtimeInstaller: {
        getStatus: (): ManagedRuntimeStatus => ({
          supported: true,
          platform: 'linux',
          arch: 'x64',
          releaseTag: 'b13815',
          asset: { filename: 'llama.tar.gz', sizeBytes: 1000 },
          installed,
          source: installed ? 'managed' : null,
          job: null,
        }),
        startInstall: () => {
          installStarted = true
          const job: RuntimeInstallJob = {
            id: 'rt-1',
            status: 'downloading',
            detail: 'Downloading',
            bytesDownloaded: 0,
            totalBytes: 100,
            progressPct: 0,
            sha256: null,
            startedAt: Date.now(),
            updatedAt: Date.now(),
          }
          return {
            status: {
              supported: true,
              platform: 'linux',
              arch: 'x64',
              releaseTag: 'b13815',
              asset: { filename: 'llama.tar.gz', sizeBytes: 1000 },
              installed: false,
              source: null,
              job,
            },
            job,
          }
        },
        waitForIdle: async () => {
          installed = true
        },
      },
      dualRunner: {
        status: async () => ({
          slots: {
            slm: makeFakeStatus({ runtime: 'llama-server', model: 'SmolLM2-135M-Instruct-Q8_0.gguf' }),
            embed: makeFakeStatus({
              slot: 'embed',
              runtime: 'llama-server',
              model: 'snowflake-arctic-embed-xs.Q8_0.gguf',
              embeddingMode: true,
            }),
          },
        }),
        ensureRunning: async (opts) => {
          startedModels.push(opts.model)
          return makeFakeStatus(opts)
        },
      },
      logFn: () => {},
      warnFn: () => {},
    })

    expect(installStarted).toBe(true)
    expect(res.action).toBe('installed-and-started')
    expect(res.installed).toBe(true)
    expect(startedModels).toEqual(['SmolLM2-135M-Instruct-Q8_0.gguf'])
  })

  test('bootstrapLocalLlamaServers respects MIRA_AUTO_START_LOCAL_RUNNER=0', async () => {
    const res = await bootstrapLocalLlamaServers({
      config: makeConfig({ chat: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf' }),
      env: { MIRA_AUTO_START_LOCAL_RUNNER: '0' },
    })
    expect(res.action).toBe('disabled')
  })
})
