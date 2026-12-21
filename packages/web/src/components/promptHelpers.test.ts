import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test'
import { createRoot } from 'solid-js'
import {
  inferAudioMime,
  isAudioFile,
  isImageMimeOrExtension,
  isTextMimeOrExtension,
  formatAttachmentSize,
  computeSpeechTranscriptUpdate,
  extractFilePartMeta,
  extractMessageDisplayText,
  extractMessageTextOnly,
  normalizeMessages,
  deriveScopedPermissionPattern,
} from './promptHelpers'

mock.module('../components/Toast', () => ({
  toast: {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
    withAction: () => {},
  },
}))

import { api, type AttachmentPayload } from '../api/client'
const { createAppStore } = await import('../stores/app')

describe('promptHelpers (attachments & audio)', () => {
  test('normalizes persisted tool-call/tool-result wire aliases and pairs outputs', () => {
    const messages = normalizeMessages([
      {
        id: 'assistant-1',
        sessionId: 'session-1',
        role: 'assistant',
        content: '',
        createdAt: '2026-12-09T00:00:00Z',
        parts: [
          {
            type: 'tool-call' as never,
            tool: 'read',
            toolCallID: 'call-1',
            args: { path: 'a.ts' },
          },
          {
            type: 'tool-result' as never,
            tool: 'read',
            toolCallID: 'call-1',
            result: { ok: true },
            isError: false,
          },
        ] as never,
      },
    ])
    expect(messages[0].parts).toHaveLength(1)
    expect(messages[0].parts?.[0]).toMatchObject({
      type: 'tool_call',
      tool: 'read',
      input: { path: 'a.ts' },
      output: { ok: true },
      isError: false,
    })
  })
  test('inferAudioMime normalizes aliases and falls back to filename extension', () => {
    expect(inferAudioMime('voice.m4a', 'application/octet-stream')).toBe('audio/mp4')
    expect(inferAudioMime('note.mp3', '')).toBe('audio/mpeg')
    expect(inferAudioMime('rec.webm', 'video/webm;codecs=opus')).toBe('audio/webm')
    expect(inferAudioMime('clip.wav', 'audio/x-wav')).toBe('audio/wav')
    expect(isAudioFile('', 'clip.ogg')).toBe(true)
    expect(isAudioFile('image/png', 'shot.png')).toBe(false)
  })

  test('image & text classification and size formatting work cleanly', () => {
    expect(isImageMimeOrExtension('image/png', 'a.png')).toBe(true)
    expect(isImageMimeOrExtension('', 'photo.webp')).toBe(true)
    expect(isTextMimeOrExtension('', 'schema.ts')).toBe(true)
    expect(isTextMimeOrExtension('application/json', 'data.bin')).toBe(true)
    expect(isTextMimeOrExtension('application/octet-stream', 'archive.zip')).toBe(false)
    expect(formatAttachmentSize(512)).toBe('512 B')
    expect(formatAttachmentSize(2048)).toBe('2.0 KB')
    expect(formatAttachmentSize(2 * 1024 * 1024)).toBe('2.0 MB')
  })

  test('computeSpeechTranscriptUpdate prevents duplicating finalized segments', () => {
    const r1 = [
      { isFinal: true, 0: { transcript: 'hello' } },
      { isFinal: false, 0: { transcript: 'wor' } },
    ]
    const s1 = computeSpeechTranscriptUpdate('Draft:', '', 0, r1)
    expect(s1.committedFinal).toBe('hello')
    expect(s1.finalCount).toBe(1)
    expect(s1.nextValue).toBe('Draft: hello wor')

    // Browser fires again keeping index 0 in ev.results while index 1 finalizes
    const r2 = [
      { isFinal: true, 0: { transcript: 'hello' } },
      { isFinal: true, 0: { transcript: 'world' } },
      { isFinal: false, 0: { transcript: 'next' } },
    ]
    const s2 = computeSpeechTranscriptUpdate('Draft:', s1.committedFinal, s1.finalCount, r2)
    expect(s2.committedFinal).toBe('hello world')
    expect(s2.finalCount).toBe(2)
    expect(s2.nextValue).toBe('Draft: hello world next')
  })

  test('extractFilePartMeta & extractMessageDisplayText never leak base64 data URLs as text', () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
    const dbPersistedMsg = {
      id: 'm1',
      sessionId: 's1',
      role: 'user' as const,
      content: '',
      createdAt: '2026-12-01T00:00:00Z',
      parts: [
        {
          type: 'file' as const,
          text: dataUrl,
          args: { name: 'bug.png', mimeType: 'image/png', size: 1234, kind: 'image' },
        },
      ],
    }
    const meta = extractFilePartMeta(dbPersistedMsg.parts[0]!)
    expect(meta.name).toBe('bug.png')
    expect(meta.kind).toBe('image')
    expect(meta.dataUrl).toBe(dataUrl)
    expect(extractMessageTextOnly(dbPersistedMsg)).toBe('')
    expect(extractMessageDisplayText(dbPersistedMsg)).toBe('[Attachment: bug.png]')
  })
})

describe('AppStore attachment sending & queueing', () => {
  const spies: Array<{ mockRestore: () => void }> = []

  beforeEach(() => {
    spies.push(
      spyOn(api, 'devHealth').mockResolvedValue({ ok: true } as never),
      spyOn(api, 'getConfig').mockResolvedValue({} as never),
      spyOn(api, 'getSession').mockResolvedValue(null as never),
      spyOn(api, 'getQueue').mockResolvedValue([]),
      spyOn(api, 'getMessages').mockResolvedValue([]),
      spyOn(api, 'getTodos').mockResolvedValue([]),
      spyOn(api, 'listPendingPermissions').mockResolvedValue({ pending: [] }),
      spyOn(api, 'getStreamStatus').mockResolvedValue({
        sessionId: 's',
        activeStream: null,
        pendingQuestions: [],
      } as never),
    )
  })

  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore()
  })

  test('sendPrompt allows attachment-only message and forwards attachments to streamPrompt', async () => {
    let sentArgs: { prompt: string; attachments?: AttachmentPayload[] } | null = null
    spies.push(
      spyOn(api, 'streamPrompt').mockImplementation(async (_id, prompt, opts) => {
        sentArgs = { prompt, attachments: opts.attachments }
      }),
    )

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await store.selectSession('sess-1')
      const att: AttachmentPayload = {
        name: 'screen.png',
        mimeType: 'image/png',
        size: 100,
        kind: 'image',
        dataUrl: 'data:image/png;base64,AAAA',
      }
      await store.sendPrompt('', undefined, [att])
      expect(sentArgs).not.toBeNull()
      expect(sentArgs!.prompt).toBe('')
      expect(sentArgs!.attachments).toHaveLength(1)
      expect(sentArgs!.attachments![0]!.name).toBe('screen.png')
      const userMsg = store.state.messages.find((m) => m.role === 'user')
      expect(userMsg?.parts?.some((p) => p.type === 'file' && p.name === 'screen.png')).toBe(true)
      dispose()
    })
  })

  test('deriveScopedPermissionPattern scopes bash, file, and URL rules without returning wildcard *', () => {
    expect(deriveScopedPermissionPattern('bash', { command: 'bun test packages/server/src/tools/browser.test.ts' })).toBe('bun test *')
    expect(deriveScopedPermissionPattern('bash', { command: 'git status' })).toBe('git status')
    expect(deriveScopedPermissionPattern('bash', { command: 'ls -la' })).toBe('ls *')
    expect(deriveScopedPermissionPattern('bash', { command: 'ls && rm -rf /tmp/foo' })).toBe('ls && rm -rf /tmp/foo')
    expect(deriveScopedPermissionPattern('edit', { path: 'packages/web/src/App.tsx' })).toBe('packages/web/src/*')
    expect(deriveScopedPermissionPattern('write', { file: 'package.json' })).toBe('package.json')
    expect(deriveScopedPermissionPattern('browser', { url: 'https://example.com/docs/intro?q=1' })).toBe('https://example.com/*')
    expect(deriveScopedPermissionPattern('custom_tool', {})).toBe('custom_tool')
  })

  test('answerPermission persists scoped pattern rather than wildcard *', async () => {
    const patchSpy = spyOn(api, 'patchConfig').mockResolvedValue({} as never)
    const replySpy = spyOn(api, 'replyPermission').mockResolvedValue({ ok: true } as never)
    spies.push(patchSpy, replySpy)

    await createRoot(async (dispose) => {
      const store = createAppStore()
      await store.answerPermission('tc-1', 'nonce-1', 'allow', {
        alwaysAllowTool: 'bash',
        pattern: 'bun test *',
      })
      expect(patchSpy).toHaveBeenCalledWith({
        permission: { bash: { 'bun test *': 'allow' } },
      })
      dispose()
    })
  })
})

