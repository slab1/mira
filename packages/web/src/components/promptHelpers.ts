import type { AttachmentPayload, Message, Part, ProviderEntry } from '../api/client'
import { providerModelId } from '../api/client'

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
    typeof p.size === 'number' ? p.size : typeof meta.size === 'number' ? meta.size : undefined
  const rawDataUrl =
    typeof p.dataUrl === 'string' && p.dataUrl.startsWith('data:image/')
      ? p.dataUrl
      : typeof p.text === 'string' && p.text.startsWith('data:image/')
        ? p.text
        : undefined
  const rawKind =
    typeof p.kind === 'string' ? p.kind : typeof meta.kind === 'string' ? meta.kind : undefined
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
  'txt',
  'md',
  'markdown',
  'json',
  'jsonc',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'ini',
  'conf',
  'env',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'svg',
  'csv',
  'tsv',
  'log',
  'sql',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'c',
  'h',
  'cpp',
  'hpp',
  'cc',
  'cs',
  'php',
  'lua',
  'r',
  'dockerfile',
  'makefile',
  'gitignore',
  'diff',
  'patch',
  'proto',
  'graphql',
  'gql',
  'prisma',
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

export function attachmentEncodedSize(
  att: Pick<AttachmentPayload, 'dataUrl' | 'textContent'>,
): number {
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

export function isProviderConfigured(p: ProviderEntry): boolean {
  if (p.hasKey !== undefined) return p.hasKey
  return p.status !== 'missing-key'
}

export function resolveModelProvider(
  modelId: string,
  providers: ProviderEntry[],
  sessionProvider?: string,
): ProviderEntry | null {
  const clean = modelId.trim()
  if (!clean || clean === 'auto' || providers.length === 0) return null
  const lower = clean.toLowerCase()

  // Longest provider prefix match (`openrouter/anthropic/claude` matches `openrouter` over `anthropic`)
  const sorted = [...providers].sort((a, b) => b.id.length - a.id.length)
  for (const p of sorted) {
    const pid = p.id.toLowerCase()
    if (lower === pid || lower.startsWith(`${pid}/`)) {
      return p
    }
  }

  // Exact model catalog match for unprefixed IDs
  for (const p of providers) {
    const models = p.models ?? []
    if (models.some((m) => providerModelId(m).toLowerCase() === lower)) {
      return p
    }
  }

  // Fallback to explicit sessionProvider if known
  if (sessionProvider) {
    const sp = providers.find((p) => p.id.toLowerCase() === sessionProvider.toLowerCase())
    if (sp) return sp
  }

  return null
}

export const OFFLINE_LOCAL_MODEL = 'offline/mira-local'

export function findMissingKeyProvider(
  modelId: string,
  providers: ProviderEntry[],
  sessionProvider?: string,
): ProviderEntry | null {
  const clean = modelId.trim()
  if (!clean || clean === 'auto' || clean.startsWith('offline/') || providers.length === 0)
    return null

  const matched = resolveModelProvider(clean, providers, sessionProvider)
  if (matched) {
    return isProviderConfigured(matched) ? null : matched
  }

  // Synced session from another device using a custom provider not registered on this device
  if (sessionProvider) {
    const exists = providers.some((p) => p.id.toLowerCase() === sessionProvider.toLowerCase())
    if (!exists) {
      return { id: sessionProvider, name: sessionProvider, hasKey: false, status: 'missing-key' }
    }
  }
  return null
}

/** Tooltip for a selected model whose provider is unusable. Local providers are not "missing a key". */
export function missingProviderHint(p: ProviderEntry): string {
  const name = p.name || p.id
  return p.isLocal
    ? `Local provider "${name}" is not running or the model is not installed on this device`
    : `No API key configured for provider "${name}"`
}

/** Short badge text for the same condition. */
export function missingProviderBadge(p: ProviderEntry): string {
  return p.isLocal ? 'not running' : 'no key'
}

export function pickFirstConfiguredModel(providers: ProviderEntry[], configModel?: string): string {
  const cfg = (configModel ?? '').trim()
  if (cfg && cfg !== 'auto' && !findMissingKeyProvider(cfg, providers)) {
    return cfg
  }
  const eligible = providers.filter(
    (p) => isProviderConfigured(p) && p.id !== 'colibri' && p.id !== 'instinct',
  )
  const ordered = [...eligible.filter((p) => !p.isLocal), ...eligible.filter((p) => p.isLocal)]
  for (const p of ordered) {
    const first = (p.models ?? []).map(providerModelId).find(Boolean)
    if (first) return first
  }
  return 'auto'
}

export function detectAtMention(text: string, cursorPos: number): string | null {
  const before = text.slice(0, cursorPos)
  const atIdx = before.lastIndexOf('@')
  if (atIdx === -1) return null
  if (atIdx > 0 && !/\s/.test(before[atIdx - 1])) return null
  const after = before.slice(atIdx + 1)
  if (after.includes(' ') || after.includes('\n')) return null
  return after
}

export function filterAtFiles(query: string, files: string[]): string[] {
  const q = query.toLowerCase().trim()
  if (!q) return files.slice(0, 8)
  return files.filter((f) => f.toLowerCase().includes(q)).slice(0, 8)
}

export function extractSlashTokenQuery(input: string): string {
  const trimmed = input.trimStart()
  if (!trimmed.startsWith('/')) return ''
  return /\s/.test(trimmed) ? '' : trimmed
}

export function normalizeCwdCacheKey(propCwd?: string | null, storedCwd?: string | null): string {
  const explicit = propCwd?.trim()
  if (explicit) return explicit
  const stored = storedCwd?.trim()
  if (stored) return stored
  return '__default__'
}

export type LiveStreamEvent = {
  type: string
  payload: Record<string, unknown>
  timestamp: number
}

/**
 * Reconcile persisted message parts with live SSE tool lifecycle events keyed by
 * `toolCallID` so overlapping resync/reload frames update existing tool calls
 * in-place rather than rendering duplicate rows (`REG-11`).
 */
export function reconcileLiveToolParts(parts: Part[], liveEvents?: LiveStreamEvent[]): Part[] {
  const out: Part[] = parts.map((p) => ({ ...p }))
  const callIndexById = new Map<string, number>()
  const resultIndexById = new Map<string, number>()
  const reasoningIndexById = new Map<string, number>()
  const persistedReasoningIds = new Set<string>()

  out.forEach((p, idx) => {
    const t = String(p.type)
    const callId = typeof p.toolCallID === 'string' && p.toolCallID ? p.toolCallID : ''
    if (!callId) return
    if (t === 'tool_call' || t === 'tool-call') {
      if (!callIndexById.has(callId)) callIndexById.set(callId, idx)
    } else if (t === 'tool_result' || t === 'tool-result') {
      if (!resultIndexById.has(callId)) resultIndexById.set(callId, idx)
    } else if (t === 'reasoning') {
      if (!reasoningIndexById.has(callId)) reasoningIndexById.set(callId, idx)
      persistedReasoningIds.add(callId)
    }
  })

  for (const ev of liveEvents ?? []) {
    const p = ev.payload ?? {}
    if (ev.type === 'reasoning_delta') {
      const stepKey = String(p.step ?? '0')
      const reasoningId = `reasoning-step-${stepKey}`
      const delta = typeof p.delta === 'string' ? p.delta : typeof p.text === 'string' ? p.text : ''
      if (!delta) continue
      if (persistedReasoningIds.has(reasoningId)) continue
      const existingIdx = reasoningIndexById.get(reasoningId)
      if (existingIdx !== undefined) {
        const prev = out[existingIdx]!
        out[existingIdx] = {
          ...prev,
          text: `${prev.text ?? ''}${delta}`,
        }
      } else {
        reasoningIndexById.set(reasoningId, out.length)
        out.push({
          type: 'reasoning',
          tool: 'reasoning',
          toolCallID: reasoningId,
          text: delta,
        })
      }
      continue
    }

    const rawId = p.toolCallID ?? p.id
    const callId = typeof rawId === 'string' && rawId ? rawId : ''
    const tool = typeof p.tool === 'string' ? p.tool : typeof p.name === 'string' ? p.name : 'tool'

    if (ev.type === 'tool_call' || ev.type === 'tool_execute' || ev.type === 'permission_ask') {
      const input = (p.input ?? p.args) as Part['input']
      if (callId && callIndexById.has(callId)) {
        const idx = callIndexById.get(callId)!
        const prev = out[idx]!
        out[idx] = {
          ...prev,
          tool: prev.tool || tool,
          input: prev.input !== undefined ? prev.input : input,
          ...(ev.type === 'permission_ask' && typeof p.reason === 'string'
            ? { reason: p.reason }
            : {}),
        }
      } else {
        const next: Part = {
          type: 'tool_call',
          tool,
          ...(callId ? { toolCallID: callId } : {}),
          ...(input !== undefined ? { input } : {}),
          ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
        }
        if (callId) callIndexById.set(callId, out.length)
        out.push(next)
      }
    } else if (ev.type === 'tool_result') {
      const output = (p.output ?? p.result) as Part['output']
      const isError = Boolean(p.isError ?? p.error)
      if (callId && resultIndexById.has(callId)) {
        const idx = resultIndexById.get(callId)!
        const prev = out[idx]!
        out[idx] = {
          ...prev,
          tool: prev.tool || tool,
          output: output !== undefined ? output : prev.output,
          ...(isError ? { isError: true } : {}),
        }
      } else {
        const next: Part = {
          type: 'tool_result',
          tool,
          ...(callId ? { toolCallID: callId } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(isError ? { isError: true } : {}),
        }
        if (callId) resultIndexById.set(callId, out.length)
        out.push(next)
      }
    }
  }

  return out
}

const MULTI_SUBCOMMAND_BINARIES = new Set([
  'git',
  'bun',
  'npm',
  'pnpm',
  'yarn',
  'cargo',
  'docker',
  'kubectl',
  'npx',
  'uv',
  'pip',
  'pytest',
  'python',
  'python3',
])

/**
 * Derive a narrow permission pattern from a tool call's arguments so "Always allow"
 * scopes future approvals to a command prefix, parent directory, or URL origin
 * instead of persisting a global `'*'` wildcard.
 */
export function deriveScopedPermissionPattern(tool: string, args: unknown): string {
  const toolName = tool.trim() || 'tool'
  if (!args || typeof args !== 'object') return toolName
  const rec = args as Record<string, unknown>

  if (toolName === 'bash' || toolName === 'shell' || toolName === 'exec') {
    const rawCmd = typeof rec.command === 'string' ? rec.command.trim() : ''
    if (!rawCmd) return toolName
    // Never widen compound commands, pipes, subshells, or newlines into prefix globs.
    if (/(&&|\|\||[;|`\n]|\$\()/.test(rawCmd)) {
      return rawCmd
    }
    const tokens = rawCmd.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return toolName
    const bin = tokens[0]!
    if (tokens.length === 1) return bin
    const second = tokens[1]!
    if (MULTI_SUBCOMMAND_BINARIES.has(bin) && !second.startsWith('-') && !/[*?$`]/.test(second)) {
      return tokens.length === 2 ? `${bin} ${second}` : `${bin} ${second} *`
    }
    return `${bin} *`
  }

  if (
    toolName === 'read' ||
    toolName === 'write' ||
    toolName === 'edit' ||
    toolName === 'patch' ||
    toolName === 'revert' ||
    toolName === 'glob' ||
    toolName === 'grep' ||
    toolName === 'list'
  ) {
    const rawPath =
      typeof rec.path === 'string'
        ? rec.path
        : typeof rec.file === 'string'
          ? rec.file
          : typeof rec.cwd === 'string'
            ? rec.cwd
            : ''
    const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!cleaned) return toolName
    const normalized = cleaned.length > 1 ? cleaned.replace(/\/+$/, '') : cleaned
    const idx = normalized.lastIndexOf('/')
    if (idx > 0) {
      return `${normalized.slice(0, idx)}/*`
    }
    if (idx === 0) {
      return '/*'
    }
    return normalized
  }

  if (toolName === 'browser' || toolName === 'webfetch' || toolName === 'fetch') {
    const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : ''
    if (!rawUrl) return toolName
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return `${parsed.origin}/*`
      }
    } catch {
      // ignore invalid URL
    }
    return rawUrl
  }

  return toolName
}
