import type { AttachmentPayload, Message, Part } from '../api/client'

export type NormalizedFilePart = {
  name: string
  mimeType: string
  size?: number
  kind: 'image' | 'text' | 'file'
  dataUrl?: string
  textContent?: string
}

export function extractFilePartMeta(p: Part): NormalizedFilePart {
  const meta = (
    p.args && typeof p.args === 'object' && !Array.isArray(p.args) ? p.args : {}
  ) as Record<string, unknown>
  const name =
    (typeof p.name === 'string' && p.name) ||
    (typeof meta.name === 'string' && meta.name) ||
    'attachment'
  const mimeType =
    (typeof p.mimeType === 'string' && p.mimeType) ||
    (typeof meta.mimeType === 'string' && meta.mimeType) ||
    'application/octet-stream'
  const size =
    typeof p.size === 'number'
      ? p.size
      : typeof meta.size === 'number'
        ? meta.size
        : undefined
  const rawDataUrl =
    typeof p.dataUrl === 'string' && p.dataUrl.startsWith('data:image/')
      ? p.dataUrl
      : typeof p.text === 'string' && p.text.startsWith('data:image/')
        ? p.text
        : undefined
  const rawKind =
    typeof p.kind === 'string'
      ? p.kind
      : typeof meta.kind === 'string'
        ? meta.kind
        : undefined
  const kind: 'image' | 'text' | 'file' =
    rawKind === 'image' || rawDataUrl
      ? 'image'
      : rawKind === 'text' || (typeof p.text === 'string' && !rawDataUrl)
        ? 'text'
        : 'file'
  const textContent = kind === 'text' && typeof p.text === 'string' ? p.text : undefined
  return { name, mimeType, size, kind, dataUrl: rawDataUrl, textContent }
}

export function extractMessageTextOnly(m: Message): string {
  if (m.content) return m.content
  return (m.parts ?? [])
    .filter((p) => p.type !== 'file')
    .map((p) => p.text || '')
    .filter(Boolean)
    .join('\n')
}

export function extractMessageDisplayText(m: Message): string {
  const text = extractMessageTextOnly(m)
  if (text) return text
  const files = (m.parts ?? [])
    .filter((p) => p.type === 'file')
    .map((p) => extractFilePartMeta(p).name)
  return files.length > 0 ? `[Attachment: ${files.join(', ')}]` : ''
}

type WirePart = Part & {
  args?: Part['input']
  result?: Part['output']
  isError?: boolean
  toolCallID?: string
}

function isWireToolCallType(type: unknown): boolean {
  return type === 'tool' || type === 'tool_call' || type === 'tool-call'
}

function isWireToolResultType(type: unknown): boolean {
  return type === 'tool_result' || type === 'tool-result'
}

/** Normalize persisted/SSE tool aliases into canonical client Part types. */
export function normalizeMessageParts(message: Message): Message {
  if (!message.parts || message.parts.length === 0) return message
  const raw = message.parts as WirePart[]
  const results = new Map<string, WirePart>()
  const callIds = new Set<string>()

  for (const part of raw) {
    if (part.toolCallID && isWireToolResultType(part.type)) {
      results.set(part.toolCallID, part)
    }
  }
  for (const part of raw) {
    if (part.toolCallID && isWireToolCallType(part.type)) {
      callIds.add(part.toolCallID)
    }
  }

  const parts: Part[] = []
  for (const part of raw) {
    if (isWireToolCallType(part.type)) {
      const result = part.toolCallID ? results.get(part.toolCallID) : undefined
      parts.push({
        ...part,
        type: 'tool_call',
        input: part.input ?? part.args,
        output: part.output ?? result?.result ?? result?.output,
        isError: part.isError ?? result?.isError,
      })
    } else if (isWireToolResultType(part.type)) {
      if (!part.toolCallID || !callIds.has(part.toolCallID)) {
        parts.push({
          ...part,
          type: 'tool_result',
          input: part.input ?? part.args,
          output: part.output ?? part.result,
          isError: part.isError,
        })
      }
    } else if (part.type === 'text' || part.type === 'reasoning' || part.type === 'file') {
      parts.push(part)
    }
  }

  return { ...message, parts }
}

export function normalizeMessages(messages: Message[]): Message[] {
  return messages.map(normalizeMessageParts)
}

export const MAX_ATTACHMENTS = 10
export const MAX_IMAGE_FILE_BYTES = 2_500_000
export const MAX_TEXT_FILE_BYTES = 256_000
export const MAX_TOTAL_ATTACHMENT_CHARS = 3_500_000
export const MAX_AUDIO_BYTES = 3_500_000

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

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])

const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonc', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'conf', 'env',
  'xml', 'html', 'htm', 'css', 'scss', 'less', 'svg', 'csv', 'tsv', 'log', 'sql', 'sh', 'bash',
  'zsh', 'fish', 'ps1', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java',
  'kt', 'kts', 'swift', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'php', 'lua', 'r', 'dockerfile',
  'makefile', 'gitignore', 'diff', 'patch', 'proto', 'graphql', 'gql', 'prisma',
])

const TEXT_MIMES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-sh',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/csv',
  'image/svg+xml',
])

function extOf(filename: string): string {
  const clean = filename.trim().toLowerCase()
  const base = clean.split(/[/\\]/).pop() ?? clean
  const dot = base.lastIndexOf('.')
  if (dot >= 0 && dot < base.length - 1) return base.slice(dot + 1)
  return base
}

export function inferAudioMime(filename?: string, rawType?: string): string {
  const base = (rawType || '').split(';')[0]?.trim().toLowerCase()
  if (base && AUDIO_MIME_ALIASES[base]) return AUDIO_MIME_ALIASES[base]
  const ext = filename ? extOf(filename) : ''
  if (ext && AUDIO_EXT_TO_MIME[ext]) return AUDIO_EXT_TO_MIME[ext]
  if (base && base.startsWith('audio/')) return base
  return 'audio/webm'
}

export function isAudioFile(mime: string, filename: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (base.startsWith('audio/')) return true
  const ext = extOf(filename)
  return ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'flac', 'aac'].includes(ext)
}

export function isImageMimeOrExtension(mime: string, filename: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (/^image\/(?:png|jpeg|jpg|webp|gif)$/i.test(base)) return true
  return IMAGE_EXTS.has(extOf(filename))
}

export function isTextMimeOrExtension(mime: string, filename: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (base.startsWith('text/')) return true
  if (TEXT_MIMES.has(base)) return true
  return TEXT_EXTS.has(extOf(filename))
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.floor(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function attachmentEncodedSize(att: Pick<AttachmentPayload, 'dataUrl' | 'textContent'>): number {
  return (att.dataUrl?.length ?? 0) + (att.textContent?.length ?? 0)
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error(`Failed to read ${file.name}`))
    reader.readAsDataURL(file)
  })
}

export function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text()
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error(`Failed to read ${file.name}`))
    reader.readAsText(file)
  })
}

export function computeSpeechTranscriptUpdate(
  baseText: string,
  committedFinal: string,
  prevFinalCount: number,
  results: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }>,
): { committedFinal: string; finalCount: number; nextValue: string } {
  const startIdx = results.length < prevFinalCount ? 0 : prevFinalCount
  let nextFinal = startIdx === 0 ? '' : committedFinal
  let nextFinalCount = startIdx
  let interimSeg = ''

  for (let i = startIdx; i < results.length; i++) {
    const res = results[i]
    const piece = String(res?.[0]?.transcript ?? '').trim()
    if (res?.isFinal) {
      if (piece) {
        nextFinal = nextFinal ? `${nextFinal} ${piece}` : piece
      }
      nextFinalCount = i + 1
    } else if (piece) {
      interimSeg = interimSeg ? `${interimSeg} ${piece}` : piece
    }
  }

  const combined = [nextFinal.trim(), interimSeg.trim()].filter(Boolean).join(' ')
  const cleanBase = baseText.trimEnd()
  const nextValue = cleanBase ? (combined ? `${cleanBase} ${combined}` : cleanBase) : combined
  return {
    committedFinal: nextFinal,
    finalCount: nextFinalCount,
    nextValue,
  }
}
