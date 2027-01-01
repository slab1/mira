// @ts-nocheck
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const COMP_DIR = join(__dirname, '..', 'components')

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v))
    },
    removeItem: (k: string) => {
      map.delete(k)
    },
    clear: () => {
      map.clear()
    },
  }
}

const mockStorage = createMemoryStorage()
;(globalThis as Record<string, unknown>).localStorage = mockStorage

const {
  classifyModelThinking,
  clearComposerDraft,
  clearPromptHistory,
  crossSessionPromptHistory,
  formatThinkingDuration,
  fuzzyMatchHistory,
  mergePromptHistory,
  pushPromptHistory,
  readComposerDraft,
  removePromptHistory,
  saveComposerDraft,
  sendKeyMode,
  setSendKeyMode,
} = await import('../stores/chatPrefs')

beforeEach(() => {
  mockStorage.clear()
  clearPromptHistory()
  setSendKeyMode('newline')
})

describe('chatPrefs store & helpers', () => {
  test('sendKeyMode defaults to newline and persists toggles', () => {
    expect(sendKeyMode()).toBe('newline')
    setSendKeyMode('send')
    expect(sendKeyMode()).toBe('send')
    expect(mockStorage.getItem('mira.sendKeyMode')).toBe('send')
    setSendKeyMode('newline')
    expect(mockStorage.getItem('mira.sendKeyMode')).toBe('newline')
  })

  test('cross-session prompt history deduplicates, orders newest-first, and supports removal', () => {
    pushPromptHistory('first prompt')
    pushPromptHistory('second prompt')
    pushPromptHistory('first prompt')
    expect(crossSessionPromptHistory()).toEqual(['first prompt', 'second prompt'])

    removePromptHistory('first prompt')
    expect(crossSessionPromptHistory()).toEqual(['second prompt'])

    expect(mergePromptHistory(['session latest', 'second prompt'], crossSessionPromptHistory())).toEqual([
      'session latest',
      'second prompt',
    ])
  })

  test('fuzzyMatchHistory ranks exact substring, multi-token, and subsequence matches', () => {
    const history = [
      'explain how webpack bundles assets',
      'fix auth token refresh race condition',
      'refactor PromptInput keyboard handler',
      'summarize today changes',
    ]
    expect(fuzzyMatchHistory('', history)).toEqual(history)
    expect(fuzzyMatchHistory('auth race', history)[0]).toBe('fix auth token refresh race condition')
    expect(fuzzyMatchHistory('pikh', history)[0]).toBe('refactor PromptInput keyboard handler')
    expect(fuzzyMatchHistory('nonexistentzzz', history)).toEqual([])
  })

  test('per-session composer drafts save, restore, isolate, and clear cleanly', () => {
    saveComposerDraft('sess-a', 'draft for A')
    saveComposerDraft('sess-b', 'draft for B')
    saveComposerDraft(null, 'new chat draft')

    expect(readComposerDraft('sess-a')).toBe('draft for A')
    expect(readComposerDraft('sess-b')).toBe('draft for B')
    expect(readComposerDraft(undefined)).toBe('new chat draft')

    clearComposerDraft('sess-a')
    expect(readComposerDraft('sess-a')).toBe('')
    expect(readComposerDraft('sess-b')).toBe('draft for B')
  })

  test('classifyModelThinking distinguishes native, fallback, and auto models', () => {
    expect(classifyModelThinking('openai/o3-mini', [])).toBe('native')
    expect(classifyModelThinking('google/gemini-2.5-pro', [])).toBe('native')
    expect(classifyModelThinking('deepseek/deepseek-r1', [])).toBe('native')
    expect(classifyModelThinking('custom/my-chat-model', [])).toBe('auto')
    expect(classifyModelThinking('openai/o3-mini', ['o3-mini'])).toBe('fallback')
    expect(classifyModelThinking('provider/custom-cloud-model', ['https://api.test::custom-cloud-model'])).toBe(
      'fallback',
    )
  })

  test('formatThinkingDuration formats sub-10s, seconds, and minutes cleanly', () => {
    expect(formatThinkingDuration(1400)).toBe('1.4s')
    expect(formatThinkingDuration(18400)).toBe('18s')
    expect(formatThinkingDuration(75000)).toBe('1m 15s')
  })

  test('UI wiring includes send-key toggle, Ctrl+R history popover, thinking badge, draft persistence, and live timer', () => {
    const settingsSrc = readFileSync(join(COMP_DIR, 'SettingsPanel.tsx'), 'utf-8')
    expect(settingsSrc).toContain('data-slot="settings-send-key"')
    expect(settingsSrc).toContain('setSendKeyMode')

    const promptSrc = readFileSync(join(COMP_DIR, 'PromptInput.tsx'), 'utf-8')
    expect(promptSrc).toContain('data-slot="history-search-popover"')
    expect(promptSrc).toContain('data-slot="thinking-capability-badge"')
    expect(promptSrc).toContain("e.key.toLowerCase() === 'r'")
    expect(promptSrc).toContain("effectiveSendKeyMode() === 'send'")

    const chatSrc = readFileSync(join(COMP_DIR, 'ChatView.tsx'), 'utf-8')
    expect(chatSrc).toContain('saveComposerDraft(')
    expect(chatSrc).toContain('readComposerDraft(')
    expect(chatSrc).toContain('clearComposerDraft(')
    expect(chatSrc).toContain('pushPromptHistory(')
    expect(chatSrc).toContain('api\n      .getThinkingStatus()')

    const turnSrc = readFileSync(join(COMP_DIR, 'SessionTurn.tsx'), 'utf-8')
    expect(turnSrc).toContain('data-thinking-active=')
    expect(turnSrc).toContain('formatThinkingDuration(')
    expect(turnSrc).toContain('if (!userToggled) setOpen(false)')
  })
})
