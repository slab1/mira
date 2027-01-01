import { describe, expect, test, afterEach } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase, type MiraDB } from '../storage/db.js'
import { parseGgufHeaderBuffer, readGgufHeader } from './gguf-header.js'
import {
  LocalModelRegistry,
  defaultLocalModelRegistry,
  isOpaqueLocalModelId,
} from './local-model-registry.js'
import { resolveLocalGgufPath, resolveAllLocalScanRoots, scanOfflineModelFiles } from './offline-models.js'
import { resolveModelsSearchDirs } from './offline-catalog.js'
import { LocalModelRunner } from './local-runner.js'
import { resolveDesiredLlamaModels } from './runtime-bootstrap.js'
import type { MiraConfig } from '../types/index.js'

const tempDirs: string[] = []
const dbs: MiraDB[] = []

function makeTempDir(prefix = 'mira-lmreg-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** Build a valid minimal GGUF v3 header buffer for testing. */
function buildSyntheticGguf(
  kvs: Array<
    | { key: string; type: 'string'; value: string }
    | { key: string; type: 'u32'; value: number }
    | { key: string; type: 'array_f32'; value: number[] }
  >,
): Buffer {
  const parts: Buffer[] = []
  const magic = Buffer.from('GGUF', 'ascii')
  const header = Buffer.alloc(4 + 8 + 8)
  header.writeUInt32LE(3, 0) // version 3
  header.writeBigUInt64LE(0n, 4) // tensor count
  header.writeBigUInt64LE(BigInt(kvs.length), 12) // kv count
  parts.push(magic, header)

  const writeStr = (s: string) => {
    const b = Buffer.from(s, 'utf8')
    const len = Buffer.alloc(8)
    len.writeBigUInt64LE(BigInt(b.length), 0)
    parts.push(len, b)
  }

  for (const kv of kvs) {
    writeStr(kv.key)
    const t = Buffer.alloc(4)
    if (kv.type === 'string') {
      t.writeUInt32LE(8, 0)
      parts.push(t)
      writeStr(kv.value)
    } else if (kv.type === 'u32') {
      t.writeUInt32LE(4, 0)
      const v = Buffer.alloc(4)
      v.writeUInt32LE(kv.value, 0)
      parts.push(t, v)
    } else {
      t.writeUInt32LE(9, 0)
      const elem = Buffer.alloc(4 + 8)
      elem.writeUInt32LE(6, 0) // float32
      elem.writeBigUInt64LE(BigInt(kv.value.length), 4)
      const data = Buffer.alloc(kv.value.length * 4)
      kv.value.forEach((n, idx) => data.writeFloatLE(n, idx * 4))
      parts.push(t, elem, data)
    }
  }
  return Buffer.concat(parts)
}

afterEach(() => {
  defaultLocalModelRegistry.clearMemory()
  for (const db of dbs.splice(0)) {
    try {
      db.sqlite?.close()
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('GGUF header reader', () => {
  test('extracts architecture, quant, context window, and chat template from valid GGUF v3 chat file', () => {
    const buf = buildSyntheticGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'general.name', type: 'string', value: 'TinyChat-1B' },
      { key: 'general.file_type', type: 'u32', value: 15 }, // Q4_K_M
      { key: 'llama.context_length', type: 'u32', value: 8192 },
      { key: 'llama.embedding_length', type: 'u32', value: 2048 },
      { key: 'tokenizer.chat_template', type: 'string', value: '{% for m in messages %}{% endfor %}' },
    ])
    const meta = parseGgufHeaderBuffer(buf, buf.length, 'opaque-name')
    expect(meta).not.toBeNull()
    expect(meta?.architecture).toBe('llama')
    expect(meta?.quant).toBe('Q4_K_M')
    expect(meta?.contextLength).toBe(8192)
    expect(meta?.embeddingLength).toBe(2048)
    expect(meta?.hasChatTemplate).toBe(true)
    expect(meta?.isEmbedding).toBe(false)
    expect(meta?.family).toBe('chat')
  })

  test('detects embedding model from header even with a neutral filename', () => {
    const dir = makeTempDir()
    const file = join(dir, 'mystery-weights.gguf')
    const buf = buildSyntheticGguf([
      { key: 'general.architecture', type: 'string', value: 'bert' },
      { key: 'general.file_type', type: 'u32', value: 7 }, // Q8_0
      { key: 'bert.context_length', type: 'u32', value: 512 },
      { key: 'bert.embedding_length', type: 'u32', value: 384 },
      { key: 'bert.pooling_type', type: 'u32', value: 2 },
    ])
    writeFileSync(file, buf)

    const meta = readGgufHeader(file, 'mystery-weights')
    expect(meta).not.toBeNull()
    expect(meta?.architecture).toBe('bert')
    expect(meta?.quant).toBe('Q8_0')
    expect(meta?.isEmbedding).toBe(true)
    expect(meta?.family).toBe('embed')
    expect(meta?.contextLength).toBe(512)
  })

  test('rejects symlinks and malformed/huge-length headers safely', () => {
    const dir = makeTempDir()
    const real = join(dir, 'real.gguf')
    const link = join(dir, 'link.gguf')
    const buf = buildSyntheticGguf([{ key: 'general.architecture', type: 'string', value: 'llama' }])
    writeFileSync(real, buf)
    symlinkSync(real, link)
    expect(readGgufHeader(link)).toBeNull()

    const bad = Buffer.alloc(64, 0)
    bad.write('GGUF', 0, 'ascii')
    bad.writeUInt32LE(3, 4)
    bad.writeBigUInt64LE(0n, 8)
    bad.writeBigUInt64LE(1n, 16)
    bad.writeBigUInt64LE(0xffffffffn, 24) // absurd string length
    expect(parseGgufHeaderBuffer(bad)).toEqual({
      version: 3,
      architecture: null,
      name: null,
      fileType: null,
      quant: null,
      contextLength: null,
      embeddingLength: null,
      poolingType: null,
      hasChatTemplate: false,
      isEmbedding: false,
      isVision: false,
      family: 'chat',
    })
  })
})

describe('SQLite LocalModelRegistry deduplication & persistence', () => {
  test('deduplicates identical files across sources, hides resolvedPath, and persists across restarts', () => {
    const dir = makeTempDir()
    const homeDir = join(dir, 'home-models')
    const lmDir = join(dir, 'lmstudio-models')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(lmDir, { recursive: true })

    const payload = buildSyntheticGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'general.file_type', type: 'u32', value: 7 },
      { key: 'llama.context_length', type: 'u32', value: 4096 },
      { key: 'tokenizer.chat_template', type: 'string', value: 'tpl' },
    ])
    const homePath = join(homeDir, 'chat-mini-Q8_0.gguf')
    const lmPath = join(lmDir, 'chat-mini-Q8_0.gguf')
    writeFileSync(homePath, payload)
    writeFileSync(lmPath, payload)

    const db = createDatabase(join(dir, 'reg.db'))
    dbs.push(db)
    const reg1 = new LocalModelRegistry(db)
    const synced = reg1.syncFromScan([
      {
        filename: 'chat-mini-Q8_0.gguf',
        stem: 'chat-mini-Q8_0',
        resolvedPath: lmPath,
        source: 'lmstudio',
        sourceLabel: '~/.lmstudio/models',
        format: 'gguf',
        sizeBytes: payload.length,
        mtimeMs: Date.now(),
        family: 'chat',
      },
      {
        filename: 'chat-mini-Q8_0.gguf',
        stem: 'chat-mini-Q8_0',
        resolvedPath: homePath,
        source: 'home',
        sourceLabel: '~/models',
        format: 'gguf',
        sizeBytes: payload.length,
        mtimeMs: Date.now(),
        family: 'chat',
      },
    ])

    expect(synced).toHaveLength(1)
    expect(synced[0].source).toBe('home') // higher priority wins
    expect(synced[0].dedupedFromCount).toBe(2)
    expect(isOpaqueLocalModelId(synced[0].id)).toBe(true)

    const pub = reg1.listPublic()
    expect(pub).toHaveLength(1)
    expect('resolvedPath' in pub[0]).toBe(false)
    expect(JSON.stringify(pub)).not.toContain(dir)

    reg1.recordVerifiedSha256(homePath, 'a'.repeat(64))
    reg1.setPinned(synced[0].id, true)
    reg1.touch(synced[0].id)

    // Reload fresh registry instance from SQLite
    const reg2 = new LocalModelRegistry(db)
    const reloaded = reg2.find(synced[0].id)
    expect(reloaded).not.toBeNull()
    expect(reloaded?.sha256).toBe('a'.repeat(64))
    expect(reloaded?.pinned).toBe(true)
    expect(reloaded?.lastUsedAt).not.toBeNull()
    expect(reg2.resolveConfinedPath(synced[0].id, [homeDir])).toBe(homePath)
    // Confinement blocks paths outside allowed roots
    expect(reg2.resolveConfinedPath(synced[0].id, [lmDir])).toBeNull()
  })
})

describe('Unified scan roots & nested GGUF reuse', () => {
  test('resolveModelsSearchDirs matches canonical resolveAllLocalScanRoots (excluding ollama)', () => {
    const home = makeTempDir()
    const env = { MIRA_MODELS_DIR: join(home, 'env-models') }
    const canonical = resolveAllLocalScanRoots({
      env,
      homeDir: home,
      includeOllamaManifests: false,
    }).map((r) => r.dir)
    const search = resolveModelsSearchDirs(env, home).map((r) => r.dir)
    expect(search).toEqual(canonical)
  })

  test('resolves and starts a nested GGUF inside ~/.lmstudio/models via filename and opaque ID while rejecting symlinks', async () => {
    const root = makeTempDir()
    const home = join(root, 'home')
    const binDir = join(root, 'bin')
    const nestedDir = join(home, '.lmstudio', 'models', 'org', 'repo')
    mkdirSync(nestedDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })

    const fakeBin = join(binDir, 'llama-server')
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)

    const ggufPath = join(nestedDir, 'nested-chat-Q8_0.gguf')
    const buf = buildSyntheticGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'general.file_type', type: 'u32', value: 7 },
      { key: 'llama.context_length', type: 'u32', value: 4096 },
      { key: 'tokenizer.chat_template', type: 'string', value: 'chat' },
    ])
    writeFileSync(ggufPath, buf)

    // Symlink must never be resolved
    const linkPath = join(nestedDir, 'linked-bad.gguf')
    symlinkSync(ggufPath, linkPath)

    const scanned = scanOfflineModelFiles({
      homeDir: home,
      env: { PATH: binDir },
    })
    expect(JSON.stringify(scanned)).not.toContain(root)
    const found = scanned.find((m) => m.name === 'nested-chat-Q8_0')
    expect(found).toBeDefined()
    expect(found?.id).toBeDefined()
    expect(found?.contextLength).toBe(4096)

    expect(resolveLocalGgufPath('linked-bad.gguf', { homeDir: home, env: {} })).toBeNull()
    expect(resolveLocalGgufPath('../etc/passwd.gguf', { homeDir: home, env: {} })).toBeNull()
    expect(resolveLocalGgufPath('nested-chat-Q8_0.gguf', { homeDir: home, env: {} })?.path).toBe(
      ggufPath,
    )
    expect(resolveLocalGgufPath(found!.id!, { homeDir: home, env: {} })?.path).toBe(ggufPath)

    let spawnedArgs: string[] = []
    const runner = new LocalModelRunner({
      homeDir: home,
      env: { PATH: binDir },
      freeMemFn: () => 8 * 1024 ** 3,
      spawnFn: (_bin, args) => {
        spawnedArgs = args
        return {
          pid: 999,
          exitCode: null,
          killed: false,
          kill: () => true,
          on: function () {
            return this
          },
        }
      },
    })

    const started = await runner.start({
      runtime: 'llama-server',
      model: found!.id!,
    })
    expect(started.model).toBe('nested-chat-Q8_0.gguf')
    expect(spawnedArgs).toContain(ggufPath)
    expect(spawnedArgs).toContain('--alias')
    expect(spawnedArgs).toContain('nested-chat-Q8_0.gguf')
  })
})

describe('Smart automatic slot selection', () => {
  test('never boots header-flagged embedder on slm port and picks best RAM-fitting chat model for local-only chat', () => {
    const cfg: MiraConfig = {
      model: 'auto',
      permission: {},
      mcp: {},
      provider: {},
      routing: {
        aliases: {},
        fallbacks: [],
        slotPolicy: { chat: 'local-only' },
      },
    }
    const inv = {
      installedRuntimes: [{ id: 'llama-server', bin: 'llama-server', installed: true }],
      onDiskModels: [
        {
          name: 'mystery-vector-model',
          format: 'gguf' as const,
          source: 'home' as const,
          family: 'embed' as const,
          isEmbedding: true,
          embeddingLength: 384,
          status: 'on-disk' as const,
          sizeBytes: 25_000_000,
          suggestedRuntime: 'llama-server',
        },
        {
          name: 'tiny-micro-135m',
          format: 'gguf' as const,
          source: 'home' as const,
          family: 'chat' as const,
          hasChatTemplate: true,
          contextLength: 2048,
          status: 'on-disk' as const,
          sizeBytes: 140_000_000,
          suggestedRuntime: 'llama-server',
        },
        {
          name: 'good-chat-3b-instruct',
          format: 'gguf' as const,
          source: 'home' as const,
          family: 'chat' as const,
          hasChatTemplate: true,
          contextLength: 8192,
          status: 'on-disk' as const,
          sizeBytes: 1_900_000_000,
          suggestedRuntime: 'llama-server',
        },
        {
          name: 'huge-chat-32b-instruct',
          format: 'gguf' as const,
          source: 'home' as const,
          family: 'chat' as const,
          hasChatTemplate: true,
          contextLength: 32768,
          status: 'on-disk' as const,
          sizeBytes: 20_000_000_000,
          suggestedRuntime: 'llama-server',
        },
      ],
      builtIn: {
        id: 'offline/mira-local',
        name: 'Mira Built-in Offline Mode',
        status: 'ready' as const,
        capabilities: ['chat', 'compact', 'classify', 'extract', 'reasoning'],
      },
    }

    const picked = resolveDesiredLlamaModels(cfg, inv, {}, { totalRamGb: 8 })
    expect(picked.slmModel).toBe('good-chat-3b-instruct.gguf')
    expect(picked.embedModel).toBe('mystery-vector-model.gguf')
  })
})
