// @ts-nocheck
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  detectAtMention,
  extractSlashTokenQuery,
  filterAtFiles,
  normalizeCwdCacheKey,
} from '../components/promptHelpers'

const COMP_DIR = join(__dirname, '..', 'components')

describe('Keyboard file & project registration', () => {
  describe('promptHelpers keyboard autocomplete & cache behavior', () => {
    test('detectAtMention detects @ mention at cursor across start, mid-string, and ignores emails', () => {
      expect(detectAtMention('@', 1)).toBe('')
      expect(detectAtMention('@src/app', 8)).toBe('src/app')
      expect(detectAtMention('check @package.json please', 19)).toBe('package.json')
      expect(detectAtMention('check @src/ index.ts', 12)).toBeNull()
      expect(detectAtMention('user@example.com', 16)).toBeNull()
      expect(detectAtMention('fix @src/foo.ts and bar', 10)).toBe('src/f')
    })

    test('filterAtFiles filters case-insensitively and caps results at 8', () => {
      const files = Array.from({ length: 12 }, (_, i) => `src/file-${i}.ts`).concat([
        'README.md',
        'packages/web/App.tsx',
      ])
      expect(filterAtFiles('', files)).toHaveLength(8)
      expect(filterAtFiles('APP.TSX', files)).toEqual(['packages/web/App.tsx'])
      expect(filterAtFiles('nonexistent-xyz', files)).toEqual([])
    })

    test('extractSlashTokenQuery closes slash mode once whitespace begins so @file works after a command', () => {
      expect(extractSlashTokenQuery('/')).toBe('/')
      expect(extractSlashTokenQuery('/plan')).toBe('/plan')
      expect(extractSlashTokenQuery('  /fix')).toBe('/fix')
      expect(extractSlashTokenQuery('/fix @src/app.ts')).toBe('')
      expect(extractSlashTokenQuery('hello /fix')).toBe('')
    })

    test('normalizeCwdCacheKey normalizes empty/whitespace cwds to avoid redundant fetch loops', () => {
      expect(normalizeCwdCacheKey(undefined, undefined)).toBe('__default__')
      expect(normalizeCwdCacheKey('   ', '')).toBe('__default__')
      expect(normalizeCwdCacheKey(undefined, '/repo/a')).toBe('/repo/a')
      expect(normalizeCwdCacheKey('/repo/b', '/repo/a')).toBe('/repo/b')
    })
  })

  test('SessionList keeps focus on project registration input, stops Escape propagation, and restores focus', () => {
    const src = readFileSync(join(COMP_DIR, 'SessionList.tsx'), 'utf-8')
    expect(src).toContain('addWorkspaceInputRef')
    expect(src).toContain('registerProjectBtnRef')
    expect(src).toContain('readOnly={registeringWorkspace()}')
    expect(src).toContain("if (e.key === 'Enter')")
    expect(src).toContain("if (e.key === 'Escape')")
    expect(src).toContain('e.stopPropagation()')
    expect(src).toContain('addWorkspaceInputRef?.focus()')
    expect(src).toContain('registerProjectBtnRef?.focus()')
    expect(src).toContain("'min-width': '0'")
    expect(src).toContain('addWorkspaceOpen')
    expect(src).toContain('workspacePathDraft')

    const layoutSrc = readFileSync(join(COMP_DIR, 'MiraGoldLayout.tsx'), 'utf-8')
    expect(layoutSrc).toContain('if (mobile === wasMobile) return')
    expect(layoutSrc).toContain('sessionsBackdropPointerDown')
    expect(layoutSrc).toContain('workspacePathDraft={workspacePathDraft()}')
  })

  test('WorkspaceExplorer supports roving tree tabIndex, n shortcut, Escape containment, and solid buttons', () => {
    const src = readFileSync(join(COMP_DIR, 'WorkspaceExplorer.tsx'), 'utf-8')
    expect(src).toContain('newFileInputRef')
    expect(src).toContain('newFileBtnRef')
    expect(src).toContain('handleTreeKeyDown')
    expect(src).toContain('role="treeitem"')
    expect(src).toContain('rovingTreePath')
    expect(src).toContain("e.key === 'ArrowDown'")
    expect(src).toContain("e.key === 'ArrowUp'")
    expect(src).toContain("e.key === 'ArrowRight'")
    expect(src).toContain("e.key === 'ArrowLeft'")
    expect(src).toContain("e.key.toLowerCase() === 'n'")
    expect(src).toContain("e.key.toLowerCase() === 's'")
    expect(src).toContain('readOnly={creatingFile()}')
    expect(src).toContain('mira:workspace-tree-changed')
    expect(src).not.toContain('btn-primary')
  })

  test('PromptInput reads selectionStart before controlled onInput, allows Enter when @ list is empty, and binds onTextareaRef', () => {
    const src = readFileSync(join(COMP_DIR, 'PromptInput.tsx'), 'utf-8')
    expect(src).toContain('onTextareaRef')
    expect(src).toContain('normalizeCwdCacheKey')
    expect(src).toContain('detectAtMention')
    expect(src).toContain('filterAtFiles')
    expect(src).toContain('atVisible() && atFiltered().length > 0')
    expect(src).toContain('setSelectionRange?.(nextCursor, nextCursor)')
    expect(src).toContain("e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)")
    expect(src).toContain('if (e.isComposing || e.keyCode === 229) return')
  })

  test('ChatView binds PromptInput textarea ref, ends slash capture on whitespace, and HeaderModelSelector has single title', () => {
    const chatSrc = readFileSync(join(COMP_DIR, 'ChatView.tsx'), 'utf-8')
    expect(chatSrc).toContain('onTextareaRef={(el) => {')
    expect(chatSrc).toContain('extractSlashTokenQuery')
    expect(chatSrc).toContain("addEventListener('keydown', handleComposerKeyDownCapture, true)")
    expect(chatSrc).toContain('handleSlashSelect(pick.name)')

    const headerSrc = readFileSync(join(COMP_DIR, 'HeaderSelectors.tsx'), 'utf-8')
    expect(headerSrc).not.toContain('cycleAgent')
    const modelSection = headerSrc.slice(headerSrc.indexOf('export function HeaderModelSelector'))
    const modelBtnMatch = modelSection.match(
      /<button[\s\S]*?aria-label="Select model"[\s\S]*?class="btn btn-ghost"/,
    )
    expect(modelBtnMatch).not.toBeNull()
    const titleAttrs = modelBtnMatch?.[0].match(/\btitle=/g) ?? []
    expect(titleAttrs).toHaveLength(1)
  })

  test('PromptInput submits on Cmd/Ctrl+Enter, keeps bare Enter as newline, supports promptHistory recall and Think selector', () => {
    const promptSrc = readFileSync(join(COMP_DIR, 'PromptInput.tsx'), 'utf-8')
    expect(promptSrc).toContain("(e.metaKey || e.ctrlKey) && e.key === 'Enter'")
    expect(promptSrc).toContain('data-slot="prompt-thinking"')
    expect(promptSrc).toContain('data-slot="prompt-last"')
    expect(promptSrc).toContain('props.promptHistory')
    expect(promptSrc).toContain('onReasoningEffortChange')
    expect(promptSrc).toContain('Send ⌘↵')

    const chatSrc = readFileSync(join(COMP_DIR, 'ChatView.tsx'), 'utf-8')
    expect(chatSrc).toContain("mira.reasoningEffort")
    expect(chatSrc).toContain('promptHistory={promptHistory()}')
    expect(chatSrc).toContain('reasoningEffort: reasoningEffort()')
  })
})
