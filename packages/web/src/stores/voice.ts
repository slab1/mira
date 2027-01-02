/**
 * Mira Voice Output Store & Playback Controller.
 *
 * Manages:
 * - Persisted user preferences (`mira.voiceAutoSpeak`, `mira.voiceName`).
 * - Unified single-active-speaker playback preferring server-side neural TTS
 *   (`POST /voice/speak`) with seamless fallback to browser `speechSynthesis`.
 */

import { createSignal } from 'solid-js'
import { api } from '../api/client'
import {
  speakText,
  speechSynthesisAvailable,
  stopSpeaking,
  textForSpeech,
} from '../components/markdownHelpers'

export const DEFAULT_MIRA_VOICES = ['Kore', 'Zephyr', 'Puck', 'Charon', 'Fenrir'] as const
export type MiraVoiceName = (typeof DEFAULT_MIRA_VOICES)[number]

const AUTO_SPEAK_KEY = 'mira.voiceAutoSpeak'
const VOICE_NAME_KEY = 'mira.voiceName'

function safeGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function safeSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {}
}

function readInitialVoiceName(): string {
  const stored = safeGet(VOICE_NAME_KEY)?.trim()
  if (stored && (DEFAULT_MIRA_VOICES as readonly string[]).includes(stored)) {
    return stored
  }
  return 'Kore'
}

const [autoSpeakSig, setAutoSpeakSig] = createSignal<boolean>(safeGet(AUTO_SPEAK_KEY) === '1')
const [voiceNameSig, setVoiceNameSig] = createSignal<string>(readInitialVoiceName())
const [serverTtsSig, setServerTtsSig] = createSignal<boolean>(false)
const [availableVoicesSig, setAvailableVoicesSig] = createSignal<string[]>([
  ...DEFAULT_MIRA_VOICES,
])
const [speakingIdSig, setSpeakingIdSig] = createSignal<string | null>(null)
const [synthesizingIdSig, setSynthesizingIdSig] = createSignal<string | null>(null)

export function voiceAutoSpeak(): boolean {
  return autoSpeakSig()
}

export function setVoiceAutoSpeak(next: boolean): void {
  setAutoSpeakSig(next)
  safeSet(AUTO_SPEAK_KEY, next ? '1' : '0')
  if (!next) stopMiraSpeech()
}

export function voiceName(): string {
  return voiceNameSig()
}

export function setVoiceName(next: string): void {
  const trimmed = next.trim()
  if (!trimmed) return
  setVoiceNameSig(trimmed)
  safeSet(VOICE_NAME_KEY, trimmed)
}

export function serverTtsAvailable(): boolean {
  return serverTtsSig()
}

export function setServerTtsAvailable(next: boolean): void {
  setServerTtsSig(next)
}

export function availableMiraVoices(): string[] {
  return availableVoicesSig()
}

export function setAvailableMiraVoices(voices: readonly string[] | undefined): void {
  if (voices && voices.length > 0) {
    setAvailableVoicesSig([...voices])
  }
}

export function activeSpeechId(): string | null {
  return speakingIdSig()
}

export function activeSynthesizingId(): string | null {
  return synthesizingIdSig()
}

export function isMiraSpeaking(): boolean {
  return speakingIdSig() !== null
}

export function isMiraSynthesizing(): boolean {
  return synthesizingIdSig() !== null
}

export function canSpeakMira(): boolean {
  return serverTtsSig() || speechSynthesisAvailable()
}

let activeAudio: HTMLAudioElement | null = null
let activeObjectUrl: string | null = null
let activeAbort: AbortController | null = null
let activeRunToken = 0
let serverTtsTemporarilyFailed = false

function cleanupAudio(): void {
  if (activeAudio) {
    try {
      activeAudio.onended = null
      activeAudio.onerror = null
      activeAudio.pause()
      activeAudio.src = ''
    } catch {}
    activeAudio = null
  }
  if (activeObjectUrl) {
    try {
      URL.revokeObjectURL(activeObjectUrl)
    } catch {}
    activeObjectUrl = null
  }
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64)
  const len = binary.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new Blob([bytes], { type: mimeType })
}

export function stopMiraSpeech(targetId?: string): void {
  if (targetId && speakingIdSig() !== targetId && synthesizingIdSig() !== targetId) {
    return
  }
  activeRunToken++
  if (activeAbort) {
    try {
      activeAbort.abort()
    } catch {}
    activeAbort = null
  }
  cleanupAudio()
  stopSpeaking(() => {})
  setSynthesizingIdSig(null)
  setSpeakingIdSig(null)
}

function playBrowserFallback(id: string, cleanText: string, token: number): void {
  if (token !== activeRunToken) return
  if (!speechSynthesisAvailable()) {
    setSynthesizingIdSig(null)
    setSpeakingIdSig(null)
    return
  }
  setSynthesizingIdSig(null)
  setSpeakingIdSig(id)
  speakText(cleanText, (speaking) => {
    if (token !== activeRunToken) return
    if (!speaking) setSpeakingIdSig(null)
  })
}

export async function speakMiraText(
  id: string,
  markdownOrText: string,
  opts?: { voice?: string; language?: string; isMarkdown?: boolean },
): Promise<void> {
  const cleanText =
    opts?.isMarkdown === false ? markdownOrText.trim() : textForSpeech(markdownOrText)
  if (!cleanText) return

  stopMiraSpeech()
  const token = ++activeRunToken
  const chosenVoice = opts?.voice ?? voiceNameSig()
  const lang =
    opts?.language ?? (typeof navigator !== 'undefined' ? navigator.language || 'en-US' : 'en-US')

  // Try server neural TTS first when available
  if (serverTtsSig() && !serverTtsTemporarilyFailed) {
    const controller = new AbortController()
    activeAbort = controller
    setSynthesizingIdSig(id)
    try {
      const res = await api.speakVoice({
        text: cleanText,
        voice: chosenVoice,
        language: lang,
        signal: controller.signal,
      })
      if (token !== activeRunToken) return
      activeAbort = null
      if (!res?.ok || !res.audioBase64) {
        playBrowserFallback(id, cleanText, token)
        return
      }
      const blob = base64ToBlob(res.audioBase64, res.mimeType || 'audio/wav')
      const url = URL.createObjectURL(blob)
      const audio = new Audio(url)
      activeAudio = audio
      activeObjectUrl = url
      audio.onended = () => {
        if (token !== activeRunToken) return
        cleanupAudio()
        setSpeakingIdSig(null)
      }
      audio.onerror = () => {
        if (token !== activeRunToken) return
        cleanupAudio()
        playBrowserFallback(id, cleanText, token)
      }
      setSynthesizingIdSig(null)
      setSpeakingIdSig(id)
      try {
        await audio.play()
      } catch {
        // Autoplay blocked or codec unsupported: fall back quietly to browser synthesis if user-initiated
        if (token !== activeRunToken) return
        cleanupAudio()
        setSpeakingIdSig(null)
      }
      return
    } catch (err) {
      if (token !== activeRunToken || (err as Error)?.name === 'AbortError') return
      activeAbort = null
      // Mark temporarily unavailable on 501 (no TTS provider) to avoid repeated failing calls
      const msg = err instanceof Error ? err.message : String(err)
      if (/501|NO_TTS_PROVIDER/i.test(msg)) {
        serverTtsTemporarilyFailed = true
      }
      playBrowserFallback(id, cleanText, token)
      return
    }
  }

  playBrowserFallback(id, cleanText, token)
}

export function resetServerTtsFailure(): void {
  serverTtsTemporarilyFailed = false
}
