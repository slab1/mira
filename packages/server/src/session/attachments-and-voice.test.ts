import { describe, test, expect, beforeAll, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { SessionPrompt } from './prompt.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from '../tools/registry.js'
import type { Gateway, GatewayChunk, StreamOptions } from '../gateway/types.js'
import { liveOpenAIStream } from '../gateway/stream.js'
import { compactMessages, estimateTokens } from './compaction.js'
import { pruneReasoning } from './helpers.js'
import { summarizeWithFallback, extractiveFallback } from '../gateway/summarize.js'
import { mountSessionRoutes } from '../routes/session.js'
import { mountSessionExtrasRoutes } from '../routes/session-extras.js'
import { mountVoiceRoutes, normalizeMimeType, extensionForMime } from '../routes/voice.js'

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

describe('Attachments & Multimodal Pipeline', () => {
  let app!: Hono<{ Variables: { requestId: string } }>
  let db!: ReturnType<typeof createDatabase>
  let prompt!: SessionPrompt
  let capturedStreams: StreamOptions[] = []
  let deferFirstStream: (() => void) | null = null

  const capturingGateway: Gateway = {
    async stream(opts: StreamOptions): Promise<AsyncIterable<GatewayChunk>> {
      capturedStreams.push(opts)
      if (deferFirstStream) {
        await new Promise<void>((resolve) => {
          const done = resolve
          const prev = deferFirstStream
          deferFirstStream = () => {
            prev?.()
            done()
          }
        })
      }
      return (async function* () {
        yield { type: 'text-delta', text: 'Inspected attachment.' }
        yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: 12, outputTokens: 5 } }
      })()
    },
    complete: async () => ({ text: 'summary' }),
    summarize: async () => 'summary',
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

  beforeAll(async () => {
    db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const permissions = new PermissionManager({})
    const tools = new ToolRegistry({ db, bus, permissions, gateway: capturingGateway })
    prompt = new SessionPrompt({ db, bus, gateway: capturingGateway, tools, permissions })

    app = new Hono<{ Variables: { requestId: string } }>()
    const deps = {
      db,
      bus,
      prompt,
      authorizedSession: async (id: string) => (await prompt.getSession(id)) as never,
      ownerOfSession: async (id: string) => (await prompt.getSession(id))?.ownerID ?? null,
      orgOfOwner: () => undefined,
      orgOfSession: async (id: string) =>
        ((await prompt.getSession(id)) as { orgID?: string | null })?.orgID ?? null,
      resolveOwner: () => undefined,
      bearerOf: () => '',
      OWNERSHIP_ENABLED: false,
      API_KEY_OWNERS: new Map<string, string>(),
      sessionOwnerCache: new Map(),
    }
    mountSessionRoutes(app, deps)
    mountSessionExtrasRoutes(app, deps)
  })

  afterEach(() => {
    capturedStreams = []
    deferFirstStream = null
  })

  test('POST /session/:id/prompt accepts image-only attachment, passes GatewayContentPart[], and exports cleanly', async () => {
    const createRes = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'New Chat' }),
      }),
    )
    expect(createRes.status).toBe(201)
    const session = (await createRes.json()) as { id: string }

    const promptRes = await app.fetch(
      new Request(`http://local/session/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '',
          attachments: [
            {
              name: 'screenshot.png',
              mimeType: 'image/png',
              size: 68,
              kind: 'image',
              dataUrl: TINY_PNG_DATA_URL,
            },
          ],
        }),
      }),
    )
    expect(promptRes.status).toBe(200)
    const sse = await promptRes.text()
    expect(sse).toContain('Inspected attachment.')

    expect(capturedStreams.length).toBeGreaterThan(0)
    const sentMessages = capturedStreams[0]!.messages
    const userMsg = sentMessages.find((m) => m.role === 'user')
    expect(userMsg).toBeDefined()
    expect(Array.isArray(userMsg!.content)).toBe(true)
    const parts = userMsg!.content as Array<{
      type: string
      text?: string
      image_url?: { url: string }
    }>
    expect(parts.some((p) => p.type === 'text' && p.text?.includes('screenshot.png'))).toBe(true)
    expect(
      parts.some((p) => p.type === 'image_url' && p.image_url?.url === TINY_PNG_DATA_URL),
    ).toBe(true)

    const exportRes = await app.fetch(
      new Request(`http://local/session/${session.id}/export?format=md`),
    )
    expect(exportRes.status).toBe(200)
    const md = await exportRes.text()
    expect(md).toContain('📎 Attachment: `screenshot.png`')
    expect(md).not.toContain('data:image/png;base64')
  })

  test('POST /session/:id/prompt wraps text attachments in untrusted delimiters', async () => {
    const createRes = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Text Attach' }),
      }),
    )
    const session = (await createRes.json()) as { id: string }

    const res = await app.fetch(
      new Request(`http://local/session/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Check this config',
          attachments: [
            {
              name: 'app.json',
              mimeType: 'application/json',
              size: 16,
              kind: 'text',
              textContent: '{"port": 3000}',
            },
          ],
        }),
      }),
    )
    expect(res.status).toBe(200)
    await res.text()

    const userMsg = capturedStreams[0]!.messages.find((m) => m.role === 'user')
    expect(typeof userMsg?.content).toBe('string')
    expect(String(userMsg?.content)).toContain(
      '[Attached file: app.json (application/json, 16 bytes)]',
    )
    expect(String(userMsg?.content)).toContain('<<<UNTRUSTED_ATTACHMENT')
    expect(String(userMsg?.content)).toContain('{"port": 3000}')
  })

  test('POST /session/:id/prompt rejects empty prompt without attachments and malformed dataUrl', async () => {
    const createRes = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Validation' }),
      }),
    )
    const session = (await createRes.json()) as { id: string }

    const emptyRes = await app.fetch(
      new Request(`http://local/session/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '   ' }),
      }),
    )
    expect(emptyRes.status).toBe(400)

    const badImgRes = await app.fetch(
      new Request(`http://local/session/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'hi',
          attachments: [
            {
              name: 'xss.svg',
              mimeType: 'image/svg+xml',
              size: 10,
              kind: 'image',
              dataUrl: 'data:text/html,<script>alert(1)</script>',
            },
          ],
        }),
      }),
    )
    expect(badImgRes.status).toBe(400)
  })

  test('POST /session/:id/queue preserves attachment-only entry and displays readable summary', async () => {
    const createRes = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Queue Attach' }),
      }),
    )
    const session = (await createRes.json()) as { id: string }

    const qRes = await app.fetch(
      new Request(`http://local/session/${session.id}/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '',
          attachments: [
            {
              name: 'notes.md',
              mimeType: 'text/markdown',
              size: 12,
              kind: 'text',
              textContent: '# Hello',
            },
          ],
        }),
      }),
    )
    expect(qRes.status).toBe(200)
    const qBody = (await qRes.json()) as { position: number }
    expect(qBody.position).toBe(1)

    const listRes = await app.fetch(new Request(`http://local/session/${session.id}/queue`))
    const items = (await listRes.json()) as string[]
    expect(items).toEqual(['[Attachment: notes.md]'])
  })

  test('liveOpenAIStream sends multimodal GatewayContentPart[] array directly without JSON.stringify', async () => {
    const prevFetch = globalThis.fetch
    let capturedBody: Record<string, unknown> | null = null
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }) as typeof fetch

    try {
      const iterable = await liveOpenAIStream({
        baseURL: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        modelID: 'gpt-4o',
        opts: {
          model: 'gpt-4o',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Look at this' },
                { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
              ],
            },
          ],
        },
      })
      for await (const _chunk of iterable) {
        // drain
      }
      expect(capturedBody).not.toBeNull()
      const wireMessages = capturedBody!.messages as Array<{ role: string; content: unknown }>
      expect(Array.isArray(wireMessages[0]?.content)).toBe(true)
      const content = wireMessages[0]!.content as Array<{ type: string }>
      expect(content[0]?.type).toBe('text')
      expect(content[1]?.type).toBe('image_url')
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  test('compaction, token estimation, pruneReasoning, and summarizeWithFallback handle multimodal arrays safely', async () => {
    const multiMsg = {
      role: 'user',
      content: [
        { type: 'text' as const, text: 'Inspect this image' },
        { type: 'image_url' as const, image_url: { url: TINY_PNG_DATA_URL } },
      ],
    }
    const tokens = await estimateTokens([multiMsg])
    expect(tokens).toBeLessThan(200) // ~85 image + text tokens, NOT base64 string length

    const pruned = pruneReasoning([multiMsg])
    expect(Array.isArray(pruned[0]?.content)).toBe(true)

    const extractive = extractiveFallback([multiMsg])
    expect(extractive).toContain('Inspect this image')
    expect(extractive).toContain('[image attachment]')
    expect(extractive).not.toContain('data:image/png;base64')

    const summary = await summarizeWithFallback(
      [multiMsg],
      {
        baseURL: 'https://127.0.0.1:9999/v1',
        apiKey: 'sk-test',
        headers: {},
        timeout: 500,
        modelID: 'gpt-4o-mini',
        providerKey: 'openai',
      },
      [],
    ).catch(() => extractive)
    expect(typeof summary).toBe('string')
    expect(summary).not.toContain('data:image/png;base64')

    const compacted = await compactMessages(
      capturingGateway,
      [
        { role: 'system', content: 'sys' },
        multiMsg,
        { role: 'assistant', content: 'reply 1' },
        { role: 'user', content: 'follow up 1' },
        { role: 'assistant', content: 'reply 2' },
        { role: 'user', content: 'latest' },
      ],
      { contextLimit: 100, threshold: 0.5 },
    )
    expect(compacted.summary).toBe('summary')
    expect(compacted.compactedCount).toBeLessThan(compacted.originalCount)
  })
})

describe('Voice Routes & Audio MIME Normalization', () => {
  const savedGemini = process.env.GEMINI_API_KEY
  const savedGoogleGen = process.env.GOOGLE_GENERATIVE_AI_API_KEY
  const savedGoogle = process.env.GOOGLE_API_KEY
  const savedOpenAI = process.env.OPENAI_API_KEY

  afterEach(() => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    restore('GEMINI_API_KEY', savedGemini)
    restore('GOOGLE_GENERATIVE_AI_API_KEY', savedGoogleGen)
    restore('GOOGLE_API_KEY', savedGoogle)
    restore('OPENAI_API_KEY', savedOpenAI)
  })

  test('normalizeMimeType infers audio MIME from filename and normalizes aliases', () => {
    expect(normalizeMimeType('application/octet-stream', 'clip.m4a')).toBe('audio/mp4')
    expect(normalizeMimeType('', 'memo.mp3')).toBe('audio/mpeg')
    expect(normalizeMimeType('audio/x-wav')).toBe('audio/wav')
    expect(normalizeMimeType('video/webm;codecs=opus')).toBe('audio/webm')
    expect(normalizeMimeType('text/plain', 'notes.txt')).toBeNull()
    expect(extensionForMime('audio/mpeg')).toBe('mp3')
    expect(extensionForMime('audio/mp4')).toBe('m4a')
  })

  test('POST /voice/transcribe validates unsupported MIME and invalid base64', async () => {
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountVoiceRoutes(app)

    const badMime = await app.fetch(
      new Request('http://local/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64: 'AAAA',
          mimeType: 'text/plain',
          filename: 'notes.txt',
        }),
      }),
    )
    expect(badMime.status).toBe(400)

    const badB64 = await app.fetch(
      new Request('http://local/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBase64: '!!!not-base64!!!', mimeType: 'audio/webm' }),
      }),
    )
    expect(badB64.status).toBe(400)
  })

  test('MIRA_VOICE_MODEL overrides the model list and every failure is reported', async () => {
    process.env.GEMINI_API_KEY = 'mock-gemini-key-for-testing-12345'
    process.env.MIRA_VOICE_MODEL = 'model-a, model-b'
    try {
      const called: string[] = []
      const app = new Hono<{ Variables: { requestId: string } }>()
      mountVoiceRoutes(app, {
        createGeminiClient: () => ({
          models: {
            generateContent: async (params: unknown) => {
              called.push((params as { model: string }).model)
              throw new Error('404 model not found')
            },
          },
        }),
      })
      const res = await app.fetch(
        new Request('http://local/voice/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audioBase64: Buffer.from('fake-audio-bytes').toString('base64'),
            mimeType: 'audio/webm',
          }),
        }),
      )
      expect(res.status).toBe(502)
      const body = (await res.json()) as { error: string }
      expect(called).toEqual(['model-a', 'model-b'])
      expect(body.error).toContain('model-a: 404 model not found')
      expect(body.error).toContain('model-b: 404 model not found')
    } finally {
      delete process.env.MIRA_VOICE_MODEL
    }
  })

  test('Gemini silent transcription returns empty string without falling back to gemini-4-hydrogen', async () => {
    process.env.GEMINI_API_KEY = 'mock-gemini-key-for-testing-12345'
    const calledModels: string[] = []
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountVoiceRoutes(app, {
      createGeminiClient: () => ({
        models: {
          generateContent: async (params: unknown) => {
            const p = params as { model: string; contents: unknown }
            calledModels.push(p.model)
            expect(Array.isArray(p.contents)).toBe(true)
            return { text: '' }
          },
        },
      }),
    })

    const res = await app.fetch(
      new Request('http://local/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64: Buffer.from('fake-audio-bytes').toString('base64'),
          mimeType: 'application/octet-stream',
          filename: 'voice-memo.m4a',
        }),
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; text: string; model: string }
    expect(body.ok).toBe(true)
    expect(body.text).toBe('')
    expect(body.model).toBe('gemini-3.5-transcribe')
    expect(calledModels).toEqual(['gemini-3.5-transcribe'])
  })

  test('Gemini falls back to gemini-4-hydrogen only when gemini-3.5-transcribe errors', async () => {
    process.env.GEMINI_API_KEY = 'mock-gemini-key-for-testing-12345'
    const calledModels: string[] = []
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountVoiceRoutes(app, {
      createGeminiClient: () => ({
        models: {
          generateContent: async (params: unknown) => {
            const p = params as { model: string }
            calledModels.push(p.model)
            if (p.model === 'gemini-3.5-transcribe') {
              throw new Error('model not found')
            }
            return { text: 'hello world' }
          },
        },
      }),
    })

    const res = await app.fetch(
      new Request('http://local/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64: Buffer.from('fake-audio-bytes').toString('base64'),
          mimeType: 'audio/mp4',
        }),
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; text: string; model: string }
    expect(body.ok).toBe(true)
    expect(body.text).toBe('hello world')
    expect(body.model).toBe('gemini-4-hydrogen')
    expect(calledModels).toEqual(['gemini-3.5-transcribe', 'gemini-4-hydrogen'])
  })

  test('GET /voice/status reports TTS availability and POST /voice/speak synthesizes audio via Gemini Interactions API', async () => {
    process.env.GEMINI_API_KEY = 'mock-gemini-key-for-testing-12345'
    let capturedReq: Record<string, unknown> | null = null
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountVoiceRoutes(app, {
      createGeminiAudioClient: () => ({
        interactions: {
          create: async (params: unknown) => {
            capturedReq = params as Record<string, unknown>
            return {
              output_audio: {
                data: Buffer.from('RIFFfakewav').toString('base64'),
                mime_type: 'audio/wav',
              },
            }
          },
        },
      }),
    })

    const statusRes = await app.fetch(new Request('http://local/voice/status'))
    expect(statusRes.status).toBe(200)
    const statusBody = (await statusRes.json()) as {
      available: boolean
      ttsAvailable: boolean
      ttsProvider: string
      ttsModel: string
      voices: string[]
    }
    expect(statusBody.available).toBe(true)
    expect(statusBody.ttsAvailable).toBe(true)
    expect(statusBody.ttsProvider).toBe('gemini')
    expect(statusBody.ttsModel).toBe('gemini-3.8-flash-lite-tts')
    expect(statusBody.voices).toContain('Kore')

    const emptyRes = await app.fetch(
      new Request('http://local/voice/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '   ' }),
      }),
    )
    expect(emptyRes.status).toBe(400)

    const speakRes = await app.fetch(
      new Request('http://local/voice/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello from Mira', voice: 'InvalidVoice', language: 'en-US' }),
      }),
    )
    expect(speakRes.status).toBe(200)
    const speakBody = (await speakRes.json()) as {
      ok: boolean
      audioBase64: string
      mimeType: string
      provider: string
      model: string
      voice: string
    }
    expect(speakBody.ok).toBe(true)
    expect(speakBody.mimeType).toBe('audio/wav')
    expect(speakBody.provider).toBe('gemini')
    expect(speakBody.model).toBe('gemini-3.8-flash-lite-tts')
    expect(speakBody.voice).toBe('Kore')
    expect(speakBody.audioBase64).toBe(Buffer.from('RIFFfakewav').toString('base64'))
    expect(capturedReq?.model).toBe('gemini-3.8-flash-lite-tts')
    expect(capturedReq?.store).toBe(false)
    expect(capturedReq?.response_format).toEqual({ type: 'audio' })
  })

  test('POST /voice/speak returns 501 NO_TTS_PROVIDER when no key is configured', async () => {
    delete process.env.GEMINI_API_KEY
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
    delete process.env.GOOGLE_API_KEY
    delete process.env.OPENAI_API_KEY
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountVoiceRoutes(app)
    const res = await app.fetch(
      new Request('http://local/voice/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello' }),
      }),
    )
    expect(res.status).toBe(501)
    const body = (await res.json()) as { ok: boolean; code: string }
    expect(body.ok).toBe(false)
    expect(body.code).toBe('NO_TTS_PROVIDER')
  })

  test('GET /voice/status rejects placeholder GEMINI_API_KEY values', async () => {
    process.env.GEMINI_API_KEY = 'YOUR_GEMINI_KEY'
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountVoiceRoutes(app)
    const res = await app.fetch(new Request('http://local/voice/status'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { available: boolean; ttsAvailable: boolean }
    expect(body.available).toBe(false)
    expect(body.ttsAvailable).toBe(false)
  })
})
