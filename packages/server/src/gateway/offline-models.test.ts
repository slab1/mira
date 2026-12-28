import { describe, test, expect, afterEach } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MiraConfig } from '../types/index.js'
import {
  detectLocalRuntimes,
  detectOfflineModels,
  scanOfflineModelFiles,
} from './offline-models.js'
import { describeCapabilities } from './capabilities.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mira-offline-detect-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe('detectLocalRuntimes', () => {
  test('detects executable runtime binaries in PATH and ignores non-executable files', () => {
    const binDir = makeTempDir()
    const ollamaPath = join(binDir, 'ollama')
    const llamaPath = join(binDir, 'llama-server')
    writeFileSync(ollamaPath, '#!/bin/sh\necho ok\n')
    chmodSync(ollamaPath, 0o755)
    writeFileSync(llamaPath, '#!/bin/sh\necho ok\n')
    chmodSync(llamaPath, 0o644) // not executable

    const runtimes = detectLocalRuntimes({ PATH: binDir })
    const byId = Object.fromEntries(runtimes.map((r) => [r.id, r.installed]))
    expect(byId.ollama).toBe(true)
    expect(byId['llama-server']).toBe(false)
    expect(byId.vllm).toBe(false)
  })

  test('detects Windows .exe and .cmd runtimes via PATHEXT including quoted PATH entries', () => {
    const binDir1 = makeTempDir()
    const binDir2 = makeTempDir()
    writeFileSync(join(binDir1, 'ollama.exe'), 'MZ')
    writeFileSync(join(binDir2, 'coli.cmd'), '@echo off\n')

    const runtimes = detectLocalRuntimes(
      {
        PATH: `${binDir1};"${binDir2}"`,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      },
      { platform: 'win32' },
    )
    const byId = Object.fromEntries(runtimes.map((r) => [r.id, r.installed]))
    expect(byId.ollama).toBe(true)
    expect(byId.colibri).toBe(true)
    expect(byId['llama-server']).toBe(false)
  })
})

describe('scanOfflineModelFiles', () => {
  test('detects gguf, hf-repo, ollama manifests, and MIRA_MODELS_DIR without leaking host paths', () => {
    const root = makeTempDir()
    const workspace = join(root, 'workspace')
    const home = join(root, 'home')
    const customDir = join(root, 'custom-models')

    // 1. Workspace GGUF + tiny .bin (should ignore tiny .bin by default)
    mkdirSync(join(workspace, 'models'), { recursive: true })
    writeFileSync(join(workspace, 'models', 'qwen2.5-3b-instruct-Q4_K_M.gguf'), 'gguf-bytes')
    writeFileSync(join(workspace, 'models', 'tokenizer.bin'), 'tiny')

    // 2. Custom MIRA_MODELS_DIR embedding model + vision model
    mkdirSync(customDir, { recursive: true })
    writeFileSync(join(customDir, 'nomic-embed-text-v1.5-Q8_0.gguf'), 'embed-bytes')

    // 3. HuggingFace Hub layout
    mkdirSync(join(home, '.cache', 'huggingface', 'hub', 'models--deepseek-ai--DeepSeek-R1-Distill'), {
      recursive: true,
    })

    // 4. Ollama manifest layout
    const ollamaManifest = join(
      home,
      '.ollama',
      'models',
      'manifests',
      'registry.ollama.ai',
      'library',
      'llama3.2',
      '3b',
    )
    mkdirSync(join(ollamaManifest, '..'), { recursive: true })
    writeFileSync(ollamaManifest, '{}')

    // 5. LM Studio layout
    mkdirSync(join(home, '.cache', 'lm-studio', 'models', 'author'), { recursive: true })
    writeFileSync(join(home, '.cache', 'lm-studio', 'models', 'author', 'llava-vision-FP16.gguf'), 'v')

    // 6. Symlink must be skipped
    symlinkSync(
      join(workspace, 'models', 'qwen2.5-3b-instruct-Q4_K_M.gguf'),
      join(workspace, 'models', 'linked-copy.gguf'),
    )

    const models = scanOfflineModelFiles({
      cwd: workspace,
      homeDir: home,
      env: { MIRA_MODELS_DIR: customDir },
    })

    // Never expose raw absolute paths or temp dir prefix
    expect(JSON.stringify(models)).not.toContain(root)

    const byName = Object.fromEntries(models.map((m) => [m.name, m]))

    expect(byName['qwen2.5-3b-instruct-Q4_K_M']).toMatchObject({
      format: 'gguf',
      source: 'workspace',
      family: 'chat',
      quant: 'Q4_K_M',
      status: 'on-disk',
      suggestedRuntime: 'llama-server',
    })
    expect(byName['tokenizer']).toBeUndefined()
    expect(byName['linked-copy']).toBeUndefined()

    expect(byName['nomic-embed-text-v1.5-Q8_0']).toMatchObject({
      format: 'gguf',
      source: 'env',
      family: 'embed',
      quant: 'Q8_0',
      suggestedRuntime: 'llama-server',
    })

    expect(byName['deepseek-ai/DeepSeek-R1-Distill']).toMatchObject({
      format: 'hf-repo',
      source: 'huggingface',
      family: 'reasoning',
      sizeBytes: null,
      suggestedRuntime: 'vllm',
    })

    expect(byName['llama3.2:3b']).toMatchObject({
      format: 'ollama-manifest',
      source: 'ollama',
      family: 'chat',
      suggestedRuntime: 'ollama',
    })

    expect(byName['llava-vision-FP16']).toMatchObject({
      format: 'gguf',
      source: 'lmstudio',
      family: 'vision',
      quant: 'FP16',
      suggestedRuntime: 'lmstudio',
    })
  })
})

describe('detectOfflineModels + describeCapabilities integration', () => {
  test('exposes installedRuntimes, onDiskModels, and builtIn in capability snapshot', async () => {
    const root = makeTempDir()
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const bin = join(binDir, 'ollama')
    writeFileSync(bin, '#!/bin/sh\n')
    chmodSync(bin, 0o755)
    mkdirSync(join(root, 'models'), { recursive: true })
    writeFileSync(join(root, 'models', 'bge-small-en-v1.5.onnx'), 'onnx-bytes')

    const inventory = detectOfflineModels({
      cwd: root,
      homeDir: join(root, 'empty-home'),
      env: { PATH: binDir },
    })

    expect(inventory.builtIn.id).toBe('offline/mira-local')
    expect(inventory.builtIn.status).toBe('ready')
    expect(inventory.installedRuntimes.find((r) => r.id === 'ollama')?.installed).toBe(true)
    expect(inventory.onDiskModels[0]).toMatchObject({
      name: 'bge-small-en-v1.5',
      format: 'onnx',
      family: 'embed',
      suggestedRuntime: 'onnxruntime',
    })

    const snap = await describeCapabilities({
      config: { provider: {} } as MiraConfig,
      env: {},
      localProviders: [],
      offlineInventory: inventory,
    })
    expect(snap.offlineModels.builtIn.id).toBe('offline/mira-local')
    expect(snap.offlineModels.onDiskModels.length).toBe(1)
    expect(snap.slots.chat.tier).toBe('offline')
    expect(snap.slots.chat.model).toBe('offline/mira-local')
  })
})
