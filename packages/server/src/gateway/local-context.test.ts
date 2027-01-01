import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
  compactLocalSystemPrompt,
  estimateConservativeTokens,
  fitLocalStreamOptions,
  getModelContextWindow,
  isBoundedLocalModel,
  parseContextOverflowError,
  resolveModelContextLimit,
} from './local-context.js'
import { stripAssistantErrorNotice } from './thinking.js'
import type { GatewayMessage, StreamOptions } from './types.js'
import { createRoutingGateway, GatewayRouter } from './router.js'
import { SubgatewayRegistry } from './registry.js'
import { ProviderRegistry } from '../providers/registry.js'
import { ProviderError } from './errors.js'
import { LocalModelRunner } from './local-runner.js'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function buildMassiveMiraSystemPrompt(): string {
  return [
    'You are Mira — a senior AI agent. Be concise, pragmatic, and thorough.',
    'When the task involves code:\n' + 'Verify types and tests carefully.\n'.repeat(40),
    'You are assisting Ada.',
    '# Project Instructions (AGENTS.md)\n' + 'Follow strict operating guidelines.\n'.repeat(220),
    '[Available Projects for Delegation]\n' + '- proj-a (projectId=1)\n'.repeat(30),
    '[Workspace Context]\nCurrent working directory (cwd): /app/applet.',
  ].join('\n\n')
}

function buildMassiveTools(): NonNullable<StreamOptions['tools']> {
  const tools: NonNullable<StreamOptions['tools']> = {}
  const names = [
    'read', 'write', 'edit', 'patch', 'glob', 'grep', 'bash', 'websearch', 'webfetch',
    'deep_research', 'task', 'orchestrate', 'todowrite', 'memory_search', 'memory_write',
    'checkpoints_list', 'checkpoint_restore', 'findings_add', 'goals_list', 'verify',
  ]
  for (const name of names) {
    tools[name] = {
      description: `Tool ${name}: ` + 'Detailed usage documentation and schema rules. '.repeat(8),
      parameters: z.object({
        path: z.string().describe('Target file path'),
        query: z.string().describe('Search query'),
        limit: z.number().describe('Max results'),
      }),
    }
  }
  return tools
}

describe('local-context budget fitter', () => {
  test('identifies bounded local models and parses llama-server overflow errors', () => {
    expect(isBoundedLocalModel('llama-server/SmolLM2-135M-Instruct-Q8_0.gguf')).toBe(true)
    expect(isBoundedLocalModel('mlx-lm/Llama-3.2-1B')).toBe(true)
    expect(isBoundedLocalModel('ollama/qwen3:0.6b')).toBe(true)
    expect(isBoundedLocalModel('openrouter/google/gemini-2.5-flash')).toBe(false)

    const realErr =
      'Gateway 400: {"error":{"code":400,"message":"request (6472 tokens) exceeds the available context size (4096 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":6472,"n_ctx":4096}}'
    expect(parseContextOverflowError(new Error(realErr))).toEqual({
      nCtx: 4096,
      promptTokens: 6472,
    })
    expect(parseContextOverflowError(new Error('HTTP 500 Internal Server Error'))).toBeNull()
  })

  test('shrinks 6500+ token Mira prompt + tools comfortably under 4096 n_ctx when tools unsupported', () => {
    const system = buildMassiveMiraSystemPrompt()
    const tools = buildMassiveTools()
    const messages: GatewayMessage[] = [
      { role: 'user', content: 'Old message 1: ' + 'context '.repeat(200) },
      { role: 'assistant', content: 'Old reply 1: ' + 'details '.repeat(200) },
      { role: 'user', content: 'Explain what offline mode does in one sentence.' },
    ]

    const rawTokens =
      estimateConservativeTokens(system) +
      estimateConservativeTokens(JSON.stringify(tools)) +
      messages.reduce((n, m) => n + estimateConservativeTokens(String(m.content)), 0)
    expect(rawTokens).toBeGreaterThan(5_000)

    const fitted = fitLocalStreamOptions(
      { model: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf', system, tools, messages },
      { modelId: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf', nCtx: 4096, supportsTools: false },
    )

    expect(fitted.tools).toBeUndefined()
    expect(fitted.maxTokens).toBe(768)
    expect(fitted.system).toContain('You are assisting Ada.')
    expect(fitted.system).toContain('without emitting tool-call JSON')
    expect(fitted.messages[fitted.messages.length - 1]?.content).toBe(
      'Explain what offline mode does in one sentence.',
    )

    const fittedTokens =
      estimateConservativeTokens(fitted.system ?? '') +
      fitted.messages.reduce((n, m) => n + estimateConservativeTokens(String(m.content)), 0)
    expect(fittedTokens).toBeLessThan(2900)
  })

  test('keeps a compact relevant tool subset when supportsTools=true and drops orphaned tool results', () => {
    const system = compactLocalSystemPrompt(buildMassiveMiraSystemPrompt(), 500)
    expect(system.length).toBeLessThan(1500)

    const tools = buildMassiveTools()
    const messages: GatewayMessage[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a.ts' } }],
      },
      { role: 'tool', toolCallID: 'c1', content: 'huge output '.repeat(500) },
      { role: 'user', content: 'Please read package.json' },
    ]

    const fitted = fitLocalStreamOptions(
      { model: 'llama-server/Qwen3-0.6B-Q8_0.gguf', system: buildMassiveMiraSystemPrompt(), tools, messages },
      { modelId: 'llama-server/Qwen3-0.6B-Q8_0.gguf', nCtx: 4096, supportsTools: true },
    )

    expect(fitted.tools).toBeDefined()
    expect(Object.keys(fitted.tools ?? {}).length).toBeLessThanOrEqual(6)
    expect(fitted.tools?.read).toBeDefined()
    expect(fitted.messages[0]?.role).toBe('user')
    expect(fitted.messages[0]?.content).toBe('Please read package.json')
  })
})

describe('router exceed_context_size recovery and LocalModelRunner -np 1', () => {
  test('auto-retries once with tighter prompt budget when a local provider returns exceed_context_size_error', async () => {
    const prevAuto = process.env.MIRA_AUTO_START_LOCAL_RUNNER
    process.env.MIRA_AUTO_START_LOCAL_RUNNER = '0'
    try {
      const cfg = { model: 'auto', permission: {}, mcp: {}, provider: {} }
      const providerReg = new ProviderRegistry({})
      const subReg = new SubgatewayRegistry(cfg, providerReg)
      const router = new GatewayRouter(subReg, cfg)

      const attempts: Array<{ totalPayloadLen: number; hasTools: boolean }> = []
      const fakeGw = {
        async stream(opts: StreamOptions) {
          attempts.push({
            totalPayloadLen:
              (opts.system ?? '').length +
              JSON.stringify(opts.tools ?? {}).length +
              JSON.stringify(opts.messages ?? []).length,
            hasTools: Boolean(opts.tools && Object.keys(opts.tools).length > 0),
          })
          if (attempts.length === 1) {
            throw new ProviderError({
              message:
                'Gateway 400: {"error":{"code":400,"message":"request (4500 tokens) exceeds the available context size (4096 tokens)","type":"exceed_context_size_error","n_ctx":4096}}',
              code: 'PROVIDER_ERROR',
              status: 400,
            })
          }
          return (async function* () {
            yield { type: 'text-delta' as const, text: 'Recovered local answer.' }
            yield { type: 'finish' as const, finishReason: 'stop' as const }
          })()
        },
        async complete() {
          return { text: 'ok' }
        },
        async summarize() {
          return 'ok'
        },
        async listModels() {
          return []
        },
        stats() {
          return { requests: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, avgLatencyMs: 0, byModel: {} }
        },
      }
      ;(subReg as unknown as { getOrDefault: () => unknown }).getOrDefault = () => fakeGw

      const gw = createRoutingGateway(subReg, router)
      const iter = await gw.stream({
        model: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf',
        system: buildMassiveMiraSystemPrompt(),
        tools: buildMassiveTools(),
        messages: [{ role: 'user', content: 'Hello! '.repeat(400) }],
      })

      let out = ''
      for await (const chunk of iter) {
        if (chunk.type === 'text-delta') out += chunk.text
      }
      expect(out).toBe('Recovered local answer.')
      expect(attempts.length).toBe(2)
      expect(attempts[1].hasTools).toBe(false)
      expect(attempts[1].totalPayloadLen).toBeLessThan(attempts[0].totalPayloadLen)
    } finally {
      if (prevAuto === undefined) delete process.env.MIRA_AUTO_START_LOCAL_RUNNER
      else process.env.MIRA_AUTO_START_LOCAL_RUNNER = prevAuto
    }
  })

  test('LocalModelRunner passes -np 1 and populates nCtx and supportsTools from /props', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-runner-props-'))
    try {
      const modelFile = 'SmolLM2-135M-Instruct-Q8_0.gguf'
      writeFileSync(join(dir, modelFile), 'GGUF')
      let capturedArgs: string[] = []
      const runner = new LocalModelRunner({
        env: { MIRA_MODELS_DIR: dir, PATH: '' },
        detectBinaryFn: () => true,
        freeMemFn: () => 2 * 1024 * 1024 * 1024,
        idleTimeoutMs: 0,
        fetchFn: (async (url: string | URL | Request) => {
          const u = String(url)
          if (u.endsWith('/props')) {
            return new Response(
              JSON.stringify({
                default_generation_settings: { n_ctx: 4096 },
                chat_template_caps: { supports_tools: false },
              }),
              { status: 200 },
            )
          }
          return new Response('ok', { status: 200 })
        }) as unknown as typeof fetch,
        spawnFn: (_bin, args) => {
          capturedArgs = args
          const ee = new EventEmitter() as EventEmitter & {
            pid?: number
            exitCode: number | null
            killed: boolean
            kill: () => boolean
          }
          ee.pid = 8100
          ee.exitCode = null
          ee.killed = false
          ee.kill = () => {
            ee.killed = true
            ee.exitCode = 0
            ee.emit('exit', 0, 'SIGTERM')
            return true
          }
          return ee
        },
      })

      const st = await runner.ensureRunning({
        runtime: 'llama-server',
        model: modelFile,
        ctxSize: 4096,
        port: 11470,
      })
      expect(capturedArgs).toContain('-np')
      expect(capturedArgs).toContain('1')
      expect(st.nCtx).toBe(4096)
      expect(st.supportsTools).toBe(false)
      await runner.stop()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('LocalModelRunner adds --reasoning-format deepseek and --no-reasoning-preserve when supported', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-runner-reason-flags-'))
    try {
      const modelFile = 'Qwen3-0.6B-Q8_0.gguf'
      writeFileSync(join(dir, modelFile), 'GGUF')
      let capturedArgs: string[] = []
      const runner = new LocalModelRunner({
        env: { MIRA_MODELS_DIR: dir, PATH: '' },
        detectBinaryFn: () => true,
        detectReasoningFlagsFn: () => ({ hasReasoningFormat: true, hasReasoningPreserve: true }),
        freeMemFn: () => 2 * 1024 * 1024 * 1024,
        idleTimeoutMs: 0,
        fetchFn: (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
        spawnFn: (_bin, args) => {
          capturedArgs = args
          const ee = new EventEmitter() as EventEmitter & {
            pid?: number
            exitCode: number | null
            killed: boolean
            kill: () => boolean
          }
          ee.pid = 8101
          ee.exitCode = null
          ee.killed = false
          ee.kill = () => {
            ee.killed = true
            ee.exitCode = 0
            ee.emit('exit', 0, 'SIGTERM')
            return true
          }
          return ee
        },
      })

      await runner.start({ runtime: 'llama-server', model: modelFile, port: 11471 })
      expect(capturedArgs).toContain('--reasoning-format')
      expect(capturedArgs[capturedArgs.indexOf('--reasoning-format') + 1]).toBe('deepseek')
      expect(capturedArgs).toContain('--no-reasoning-preserve')
      await runner.stop()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('GatewayRouter disables thinking for non-reasoning slots and preserves it for reasoning slot', async () => {
    const cfg = { model: 'auto', permission: {}, mcp: {}, provider: {} }
    const providerReg = new ProviderRegistry({})
    const subReg = new SubgatewayRegistry(cfg, providerReg)
    const router = new GatewayRouter(subReg, cfg)

    const seenDisableThinking: Array<{ slot?: string; disableThinking?: boolean }> = []
    const fakeGw = {
      async stream(opts: StreamOptions) {
        seenDisableThinking.push({ slot: opts.slot, disableThinking: opts.disableThinking })
        return (async function* () {
          yield { type: 'text-delta' as const, text: 'ok' }
          yield { type: 'finish' as const, finishReason: 'stop' as const }
        })()
      },
      async complete() {
        return { text: 'ok' }
      },
      async summarize() {
        return 'ok'
      },
      async listModels() {
        return []
      },
      stats() {
        return { requests: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, avgLatencyMs: 0, byModel: {} }
      },
    }
    ;(subReg as unknown as { getOrDefault: () => unknown }).getOrDefault = () => fakeGw
    const gw = createRoutingGateway(subReg, router)

    await gw.stream({
      model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      slot: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
    })
    await gw.stream({
      model: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
      slot: 'reasoning',
      messages: [{ role: 'user', content: 'architect plan' }],
    })

    expect(seenDisableThinking[0]).toEqual({ slot: 'chat', disableThinking: true })
    expect(seenDisableThinking[1]).toEqual({ slot: 'reasoning', disableThinking: false })
  })

  test('stripAssistantErrorNotice strips error banners, budget warnings, and raw JSON errors', () => {
    expect(stripAssistantErrorNotice('⚠️ Gateway 400: {"error":{"code":400}}')).toBe('')
    expect(
      stripAssistantErrorNotice(
        '⚠️ The upstream model request timed out. Please try your request again or send "continue".',
      ),
    ).toBe('')
    expect(stripAssistantErrorNotice('[System: Loop budget exceeded]')).toBe('')
    expect(
      stripAssistantErrorNotice(
        '{"error":{"code":400,"message":"request (6472 tokens) exceeds the available context size","type":"exceed_context_size_error"}}',
      ),
    ).toBe('')
    expect(
      stripAssistantErrorNotice(
        'Here is the partial solution\n\n⚠️ The upstream model request timed out.',
      ),
    ).toBe('Here is the partial solution')
    expect(
      stripAssistantErrorNotice('Normal helpful assistant response without errors.'),
    ).toBe('Normal helpful assistant response without errors.')
  })

  test('fitLocalStreamOptions strips assistant error banners and deduplicates consecutive user turns', () => {
    const messages: GatewayMessage[] = [
      { role: 'user', content: 'Hi' },
      {
        role: 'assistant',
        content:
          '⚠️ Gateway 400: {"error":{"code":400,"message":"request exceeds available context size"}}',
      },
      { role: 'user', content: 'Hi' },
      {
        role: 'assistant',
        content: '⚠️ The upstream model request timed out. Please try your request again.',
      },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello! How can I help you today?' },
      { role: 'user', content: 'Fix the errors in the app' },
    ]

    const fitted = fitLocalStreamOptions(
      { model: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf', messages },
      { modelId: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf', nCtx: 4096, supportsTools: false },
    )

    // The pure-error assistant turns should be dropped, consecutive identical "Hi"s collapsed
    expect(fitted.messages).toEqual([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello! How can I help you today?' },
      { role: 'user', content: 'Fix the errors in the app' },
    ])
  })

  test('isBoundedLocalModel matches local/ and .gguf models and fitLocalStreamOptions clamps oversized maxTokens', () => {
    expect(isBoundedLocalModel('local/tiny-model')).toBe(true)
    expect(isBoundedLocalModel('custom-model.gguf')).toBe(true)

    const fitted = fitLocalStreamOptions(
      {
        model: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf',
        maxTokens: 8192,
        messages: [{ role: 'user', content: 'Hello' }],
      },
      { modelId: 'llama-server/SmolLM2-135M-Instruct-Q8_0.gguf', nCtx: 4096, supportsTools: false },
    )
    expect(fitted.maxTokens).toBeLessThanOrEqual(1433)
    expect(fitted.messages.length).toBe(1)
  })

  test('extractiveFallback ignores assistant error notices when computing Last state', async () => {
    const { extractiveFallback } = await import('./summarize.js')
    const out = extractiveFallback([
      { role: 'user', content: 'Build the router' },
      { role: 'assistant', content: 'Implemented core route rules.' },
      { role: 'user', content: 'Verify it' },
      { role: 'assistant', content: '⚠️ Gateway 400: exceed_context_size_error' },
    ])
    expect(out).toContain('Last state: Implemented core route rules.')
    expect(out).not.toContain('⚠️')
    expect(out).not.toContain('exceed_context_size_error')
  })

  test('getModelContextWindow returns accurate context windows for cloud, local, and offline models', () => {
    // Cloud models
    expect(getModelContextWindow('google/gemini-2.5-pro')).toBe(2_000_000)
    expect(getModelContextWindow('google/gemini-2.5-flash')).toBe(1_048_576)
    expect(getModelContextWindow('anthropic/claude-3-7-sonnet')).toBe(200_000)
    expect(getModelContextWindow('openai/o3-mini')).toBe(200_000)
    expect(getModelContextWindow('openai/gpt-4o')).toBe(128_000)
    expect(getModelContextWindow('deepseek/deepseek-chat')).toBe(64_000)
    expect(getModelContextWindow('mistral/codestral-latest')).toBe(256_000)
    expect(getModelContextWindow('nvidia/nvidia/nemotron-3-ultra-550b-a55b')).toBe(128_000)

    // Local / offline models
    expect(getModelContextWindow('ollama/qwen2.5-coder:7b')).toBe(32_768)
    expect(getModelContextWindow('ollama/llama3.2:1b')).toBe(131_072)
    expect(getModelContextWindow('llama-server/SmolLM2-135M-Instruct-Q8_0.gguf')).toBe(8_192)
    expect(getModelContextWindow('offline/mira-local')).toBe(4_096)
    expect(getModelContextWindow('bge-micro-v2')).toBe(512)
    expect(getModelContextWindow('embeddinggemma-300m')).toBe(2_048)
    expect(getModelContextWindow('nomic-embed-text')).toBe(8_192)

    // Bypasses generic 128k fallback reported for micro/local models, respects llama3.2 128k
    expect(getModelContextWindow('ollama/qwen2.5:3b', 128_000)).toBe(32_768)
    expect(getModelContextWindow('ollama/llama3.2:1b', 128_000)).toBe(128_000)
    // Respects explicit valid reported context
    expect(getModelContextWindow('ollama/qwen2.5:3b', 16_384)).toBe(16_384)
  })

  test('isBoundedLocalModel recognizes offline/ prefix and bare catalog names', () => {
    expect(isBoundedLocalModel('offline/mira-local')).toBe(true)
    expect(isBoundedLocalModel('offline/smollm2-135m')).toBe(true)
    expect(isBoundedLocalModel('smollm2-135m')).toBe(true)
    expect(isBoundedLocalModel('granite-4.0-h-350m')).toBe(true)
    expect(isBoundedLocalModel('lfm2-350m')).toBe(true)
    expect(isBoundedLocalModel('bge-micro-v2')).toBe(true)
    expect(isBoundedLocalModel('anthropic/claude-3-5-sonnet')).toBe(false)
  })

  test('resolveModelContextLimit uses model window and respects MIRA_CONTEXT_LIMIT cap', () => {
    const prev = process.env.MIRA_CONTEXT_LIMIT
    delete process.env.MIRA_CONTEXT_LIMIT
    try {
      expect(resolveModelContextLimit(undefined, 64_000)).toBe(64_000)
      expect(resolveModelContextLimit('offline/mira-local', 128_000)).toBe(4_096)
      expect(resolveModelContextLimit('google/gemini-2.5-pro', 128_000)).toBe(2_000_000)
      process.env.MIRA_CONTEXT_LIMIT = '16384'
      expect(resolveModelContextLimit('google/gemini-2.5-pro', 128_000)).toBe(16_384)
      expect(resolveModelContextLimit('offline/mira-local', 128_000)).toBe(4_096)
    } finally {
      if (prev === undefined) delete process.env.MIRA_CONTEXT_LIMIT
      else process.env.MIRA_CONTEXT_LIMIT = prev
    }
  })

  test('all OFFLINE_MODEL_CATALOG entries declare positive contextWindow', async () => {
    const { OFFLINE_MODEL_CATALOG } = await import('./offline-catalog.js')
    expect(OFFLINE_MODEL_CATALOG.length).toBeGreaterThan(0)
    for (const entry of OFFLINE_MODEL_CATALOG) {
      expect(entry.contextWindow).toBeGreaterThanOrEqual(512)
    }
  })
})
