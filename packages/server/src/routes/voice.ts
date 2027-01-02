import type { Hono, Context } from 'hono'
import { GoogleGenAI } from '@google/genai'
import { isRejectedAqKey, isValidApiKey, readMiraEnv } from '../providers/auth.js'
import { getConfig } from '../config/index.js'

function isUsableGeminiApiKey(value: string | undefined | null): boolean {
  if (!value || typeof value !== 'string') return false
  const t = value.trim()
  return Boolean(
    t &&
    isValidApiKey(t) &&
    t !== '***' &&
    !t.includes('{env:') &&
    !isRejectedAqKey(t) &&
    !t.startsWith('__') &&
    !t.endsWith('__') &&
    !t.includes('AISTUDIO_SECRET'),
  )
}

function expandConfigEnv(value: string | string[] | undefined): string {
  const pick = Array.isArray(value) ? value.find(Boolean) : value
  if (!pick || typeof pick !== 'string') return ''
  const envMap = readMiraEnv()
  const resolved = pick.replace(/\{env:([^}]+)\}/g, (_, name: string) => {
    return process.env[name] ?? envMap[name] ?? ''
  })
  return isUsableGeminiApiKey(resolved) ? resolved.trim() : ''
}

function resolveGeminiKey(): string {
  const envMap = readMiraEnv()
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    process.env.GOOGLE_API_KEY,
    envMap.GEMINI_API_KEY,
    envMap.GOOGLE_GENERATIVE_AI_API_KEY,
    envMap.GOOGLE_API_KEY,
  ]
  for (const c of candidates) {
    if (isUsableGeminiApiKey(c)) return c!.trim()
  }
  try {
    const cfg = getConfig()
    const gKey = expandConfigEnv(cfg.provider?.google?.options?.apiKey)
    if (isUsableGeminiApiKey(gKey)) return gKey
  } catch {}
  return ''
}

function resolveOpenAIKey(): string {
  const envMap = readMiraEnv()
  const candidates = [process.env.OPENAI_API_KEY, envMap.OPENAI_API_KEY]
  for (const c of candidates) {
    if (c && c.trim()) return c.trim()
  }
  try {
    const cfg = getConfig()
    const oKey = expandConfigEnv(cfg.provider?.openai?.options?.apiKey)
    if (oKey) return oKey
  } catch {}
  return ''
}

const AUDIO_MIME_ALIASES: Record<string, string> = {
  'audio/mp3': 'audio/mpeg',
  'audio/mpeg': 'audio/mpeg',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/mp4': 'audio/mp4',
  'video/mp4': 'audio/mp4',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/wav': 'audio/wav',
  'audio/x-flac': 'audio/flac',
  'audio/flac': 'audio/flac',
  'audio/x-aac': 'audio/aac',
  'audio/aac': 'audio/aac',
  'audio/ogg': 'audio/ogg',
  'application/ogg': 'audio/ogg',
  'audio/opus': 'audio/opus',
  'audio/webm': 'audio/webm',
  'video/webm': 'audio/webm',
}

const AUDIO_EXT_TO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  aac: 'audio/aac',
  webm: 'audio/webm',
}

const MIME_TO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
}

const MAX_AUDIO_BYTES = 15 * 1024 * 1024

/**
 * Gemini models tried (in order) for transcription. Override with
 * MIRA_VOICE_MODEL (comma-separated) when Google renames or retires a model.
 */
export function geminiVoiceModels(): string[] {
  const fromEnv = (process.env.MIRA_VOICE_MODEL ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
  return fromEnv.length
    ? fromEnv
    : ['gemini-3.5-transcribe', 'gemini-4-hydrogen', 'gemini-2.5-flash']
}

export function normalizeMimeType(raw?: string, filename?: string): string | null {
  const base = (raw || '').split(';')[0]?.trim().toLowerCase()
  if (base && AUDIO_MIME_ALIASES[base]) {
    return AUDIO_MIME_ALIASES[base]
  }
  const extMatch = filename
    ?.trim()
    .toLowerCase()
    .match(/\.([a-z0-9]+)$/)
  const ext = extMatch?.[1]
  if (ext && AUDIO_EXT_TO_MIME[ext]) {
    return AUDIO_EXT_TO_MIME[ext]
  }
  if (!base || base === 'application/octet-stream') {
    return 'audio/webm'
  }
  if (base.startsWith('audio/')) {
    return base
  }
  return null
}

export function extensionForMime(mimeType: string): string {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  return MIME_TO_EXT[base] || base.split('/')[1] || 'webm'
}

export const GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts'
export const GEMINI_TTS_VOICES = ['Kore', 'Zephyr', 'Puck', 'Charon', 'Fenrir'] as const
export type GeminiTtsVoice = (typeof GEMINI_TTS_VOICES)[number]
const GEMINI_TTS_VOICE_SET = new Set<string>(GEMINI_TTS_VOICES)
const OPENAI_VOICE_MAP: Record<GeminiTtsVoice, string> = {
  Kore: 'nova',
  Zephyr: 'shimmer',
  Puck: 'alloy',
  Charon: 'onyx',
  Fenrir: 'echo',
}
const MAX_TTS_CHARS = 4000

let cachedAudioAiKey = ''
let cachedAudioAi: GoogleGenAI | null = null

function getGeminiAudioClient(apiKey: string): GoogleGenAI {
  if (cachedAudioAi && cachedAudioAiKey === apiKey) return cachedAudioAi
  cachedAudioAiKey = apiKey
  cachedAudioAi = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  })
  return cachedAudioAi
}

export function sanitizeTtsVoice(raw?: string): GeminiTtsVoice {
  const candidate = (raw ?? '').trim()
  if (GEMINI_TTS_VOICE_SET.has(candidate)) return candidate as GeminiTtsVoice
  return 'Kore'
}

export interface VoiceRouteDeps {
  createGeminiClient?: (apiKey: string) => {
    models: {
      generateContent: (params: unknown) => Promise<{
        text?: string
        candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>
      }>
    }
  }
  createGeminiAudioClient?: (apiKey: string) => {
    interactions: {
      create: (params: unknown) => Promise<{
        output_audio?: { data?: string; mime_type?: string }
      }>
    }
  }
}

export function mountVoiceRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps?: VoiceRouteDeps,
) {
  app.get('/voice/status', (c: Context) => {
    const geminiKey = resolveGeminiKey()
    if (geminiKey) {
      return c.json({
        available: true,
        provider: 'gemini',
        model: geminiVoiceModels()[0],
        ttsAvailable: true,
        ttsProvider: 'gemini',
        ttsModel: GEMINI_TTS_MODEL,
        voices: GEMINI_TTS_VOICES,
      })
    }
    const openaiKey = resolveOpenAIKey()
    if (openaiKey) {
      return c.json({
        available: true,
        provider: 'openai',
        model: 'whisper-1',
        ttsAvailable: true,
        ttsProvider: 'openai',
        ttsModel: 'tts-1',
        voices: GEMINI_TTS_VOICES,
      })
    }
    return c.json({
      available: false,
      provider: null,
      model: null,
      ttsAvailable: false,
      ttsProvider: null,
      ttsModel: null,
      voices: GEMINI_TTS_VOICES,
    })
  })

  app.post('/voice/speak', async (c: Context) => {
    const body = (await c.req.json().catch(() => null)) as {
      text?: unknown
      voice?: unknown
      language?: unknown
    } | null

    const rawText = typeof body?.text === 'string' ? body.text.trim() : ''
    if (!rawText) {
      return c.json({ ok: false, error: 'text is required' }, 400)
    }
    const text = rawText.length > MAX_TTS_CHARS ? rawText.slice(0, MAX_TTS_CHARS) : rawText
    const voice = sanitizeTtsVoice(typeof body?.voice === 'string' ? body.voice : undefined)
    const rawLang = typeof body?.language === 'string' ? body.language.trim() : ''
    const language = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(rawLang) ? rawLang : 'en-US'

    const geminiKey = resolveGeminiKey()
    if (geminiKey) {
      try {
        const audioAi = deps?.createGeminiAudioClient
          ? deps.createGeminiAudioClient(geminiKey)
          : getGeminiAudioClient(geminiKey)
        const interaction = await audioAi.interactions.create({
          model: GEMINI_TTS_MODEL,
          input: [
            {
              type: 'text',
              text,
              annotations: [
                {
                  type: 'speech_metadata',
                  style: 'Clear, warm, natural conversational assistant voice',
                },
              ],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [
              {
                language,
                voice,
              },
            ],
          },
          store: false,
        })
        const audio = interaction.output_audio
        if (!audio?.data) {
          return c.json({ ok: false, error: 'Gemini TTS returned no audio data' }, 502)
        }
        return c.json({
          ok: true,
          audioBase64: audio.data,
          mimeType: audio.mime_type || 'audio/wav',
          provider: 'gemini',
          model: GEMINI_TTS_MODEL,
          voice,
        })
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: `Gemini speech synthesis failed: ${err instanceof Error ? err.message : String(err)}`,
          },
          502,
        )
      }
    }

    const openaiKey = resolveOpenAIKey()
    if (openaiKey) {
      try {
        const res = await fetch('https://api.openai.com/v1/audio/speech', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${openaiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'tts-1',
            voice: OPENAI_VOICE_MAP[voice],
            input: text,
            response_format: 'mp3',
          }),
          signal: AbortSignal.timeout(30_000),
        })
        if (!res.ok) {
          const detail = await res.text().catch(() => res.statusText)
          return c.json(
            { ok: false, error: `OpenAI speech synthesis failed (${res.status}): ${detail}` },
            502,
          )
        }
        const buf = await res.arrayBuffer()
        return c.json({
          ok: true,
          audioBase64: Buffer.from(buf).toString('base64'),
          mimeType: 'audio/mpeg',
          provider: 'openai',
          model: 'tts-1',
          voice,
        })
      } catch (err) {
        return c.json(
          {
            ok: false,
            error: `OpenAI speech synthesis failed: ${err instanceof Error ? err.message : String(err)}`,
          },
          502,
        )
      }
    }

    return c.json(
      {
        ok: false,
        code: 'NO_TTS_PROVIDER',
        error: 'No Gemini or OpenAI API key configured for server-side speech synthesis',
      },
      501,
    )
  })

  app.post('/voice/transcribe', async (c: Context) => {
    let audioBase64 = ''
    let mimeType: string | null = 'audio/webm'
    let language = ''

    const contentType = c.req.header('content-type') ?? ''
    if (contentType.includes('multipart/form-data')) {
      try {
        const form = await c.req.formData()
        const file = form.get('audio')
        if (file && typeof file === 'object' && 'arrayBuffer' in file) {
          const uploaded = file as File
          const buf = await uploaded.arrayBuffer()
          if (buf.byteLength > MAX_AUDIO_BYTES) {
            return c.json({ ok: false, error: 'Audio clip too large (max 15MB)' }, 413)
          }
          audioBase64 = Buffer.from(buf).toString('base64')
          mimeType = normalizeMimeType(uploaded.type, uploaded.name)
        }
        const langField = form.get('language')
        if (typeof langField === 'string') language = langField.trim()
      } catch (e) {
        return c.json({ ok: false, error: `Invalid audio upload: ${String(e)}` }, 400)
      }
    } else {
      const body = (await c.req.json().catch(() => null)) as {
        audioBase64?: string
        mimeType?: string
        language?: string
        filename?: string
      } | null
      if (!body?.audioBase64 || typeof body.audioBase64 !== 'string') {
        return c.json({ ok: false, error: 'audioBase64 is required' }, 400)
      }
      audioBase64 = body.audioBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '')
      mimeType = normalizeMimeType(body.mimeType, body.filename)
      language = typeof body.language === 'string' ? body.language.trim() : ''
    }

    if (!mimeType) {
      return c.json({ ok: false, error: 'Unsupported audio format' }, 400)
    }
    if (!audioBase64) {
      return c.json({ ok: false, error: 'Empty audio payload' }, 400)
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(audioBase64)) {
      return c.json({ ok: false, error: 'Invalid base64 audio payload' }, 400)
    }
    if (audioBase64.length > 20 * 1024 * 1024) {
      return c.json({ ok: false, error: 'Audio clip too large (max ~15MB)' }, 413)
    }
    const decodedBytes = Buffer.from(audioBase64, 'base64')
    if (decodedBytes.length === 0) {
      return c.json({ ok: false, error: 'Empty audio payload' }, 400)
    }
    if (decodedBytes.length > MAX_AUDIO_BYTES) {
      return c.json({ ok: false, error: 'Audio clip too large (max 15MB)' }, 413)
    }

    const geminiKey = resolveGeminiKey()
    if (geminiKey) {
      const ai = deps?.createGeminiClient
        ? deps.createGeminiClient(geminiKey)
        : new GoogleGenAI({
            apiKey: geminiKey,
            httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
          })
      const promptText = language
        ? `Transcribe this audio verbatim in ${language}. Return only the spoken words without timestamps or commentary.`
        : 'Transcribe this audio verbatim. Return only the spoken words without timestamps or commentary.'
      const audioPart = {
        inlineData: {
          mimeType,
          data: audioBase64,
        },
      }
      const modelsToTry = geminiVoiceModels()
      const failures: string[] = []
      for (const model of modelsToTry) {
        try {
          const response = await ai.models.generateContent({
            model,
            contents: [{ role: 'user', parts: [audioPart, { text: promptText }] }],
          })
          const partText =
            response.candidates?.[0]?.content?.parts
              ?.map((p) =>
                typeof (p as { text?: unknown }).text === 'string'
                  ? (p as { text: string }).text
                  : '',
              )
              .join('') ?? ''
          const text = (response.text ?? partText ?? '').trim()
          return c.json({ ok: true, text, provider: 'gemini', model })
        } catch (err) {
          failures.push(`${model}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      return c.json(
        { ok: false, error: `Gemini transcription failed: ${failures.join(' | ')}` },
        502,
      )
    }

    const openaiKey = resolveOpenAIKey()
    if (openaiKey) {
      try {
        const ext = extensionForMime(mimeType)
        const form = new FormData()
        form.append('file', new Blob([decodedBytes], { type: mimeType }), `recording.${ext}`)
        form.append('model', 'whisper-1')
        if (language) form.append('language', language.split('-')[0] || language)

        const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${openaiKey}` },
          body: form,
          signal: AbortSignal.timeout(30_000),
        })
        if (!res.ok) {
          const detail = await res.text().catch(() => res.statusText)
          return c.json(
            { ok: false, error: `OpenAI transcription failed (${res.status}): ${detail}` },
            502,
          )
        }
        const data = (await res.json()) as { text?: string }
        return c.json({
          ok: true,
          text: (data.text ?? '').trim(),
          provider: 'openai',
          model: 'whisper-1',
        })
      } catch (err) {
        return c.json({ ok: false, error: `OpenAI transcription failed: ${String(err)}` }, 502)
      }
    }

    return c.json(
      {
        ok: false,
        code: 'NO_VOICE_PROVIDER',
        error: 'No Gemini or OpenAI API key configured for server-side voice transcription',
      },
      501,
    )
  })
}
