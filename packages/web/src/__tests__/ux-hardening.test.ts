import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isFirstRunUxMode, markUxModeChosen, setUxMode, uxMode, UX_MODES } from '../stores/uxMode'
import { WORKSPACE_ITEMS } from '../components/workspaceHelpers'
import { ICON_NAMES } from '../components/iconNames'

const WEB_ROOT = resolve(import.meta.dir, '../..')
const readWeb = (rel: string) => readFileSync(join(WEB_ROOT, rel), 'utf-8')

function makeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    setItem: (key: string, value: string) => void data.set(key, String(value)),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    get length() {
      return data.size
    },
  } as Storage
}

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

function useStorage(storage: Storage) {
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  })
}

afterEach(() => {
  if (originalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalStorage)
  } else {
    delete (globalThis as { localStorage?: Storage }).localStorage
  }
  useStorage(makeStorage())
  setUxMode('beginner')
})

describe('first-run UX mode onboarding', () => {
  test('is first-run only when no mode has ever been stored or chosen', () => {
    useStorage(makeStorage())
    expect(isFirstRunUxMode()).toBe(true)

    markUxModeChosen()
    expect(isFirstRunUxMode()).toBe(false)

    useStorage(makeStorage({ mira_ux_mode: 'expert' }))
    expect(isFirstRunUxMode()).toBe(false)
  })

  test('picking a mode persists the choice and ends first-run state', () => {
    useStorage(makeStorage())
    setUxMode('professional')
    expect(uxMode()).toBe('professional')
    expect(isFirstRunUxMode()).toBe(false)
    expect(localStorage.getItem('mira_ux_mode_chosen')).toBe('1')
  })
})

describe('shared icon set coverage', () => {
  test('all workspace and mode icons are registered in the shared Icon set', () => {
    for (const item of WORKSPACE_ITEMS) {
      expect(ICON_NAMES).toContain(item.icon as never)
    }
    for (const mode of UX_MODES) {
      expect(ICON_NAMES).toContain(mode.icon as never)
    }
  })

  test('navigation surfaces stop shipping a private NavIcon or emoji workspace glyphs', () => {
    const layout = readWeb('src/components/MiraGoldLayout.tsx')
    expect(layout).not.toContain('function NavIcon(')
    expect(layout).toContain("import { Icon } from './Icon'")
    expect(WORKSPACE_ITEMS.every((w) => /^[a-z]+$/.test(w.icon))).toBe(true)
  })
})

describe('self-hosted typography', () => {
  test('variable fonts are bundled locally and referenced from index.css', () => {
    const css = readWeb('src/index.css')
    for (const file of ['PlusJakartaSans-latin.woff2', 'JetBrainsMono-latin.woff2']) {
      const full = join(WEB_ROOT, 'src/assets/fonts', file)
      expect(existsSync(full)).toBe(true)
      expect(readFileSync(full).subarray(0, 4).toString('ascii')).toBe('wOF2')
    }
    expect(css).toContain('@font-face')
    expect(css).toContain("src: url('./assets/fonts/PlusJakartaSans-latin.woff2')")
    expect(css).toContain("src: url('./assets/fonts/JetBrainsMono-latin.woff2')")
    expect(css).not.toContain('fonts.googleapis.com')
    expect(css).not.toContain('fonts.gstatic.com')
    expect(existsSync(join(WEB_ROOT, 'public/fonts'))).toBe(false)
  })
})

describe('UX improvement wiring', () => {
  test('layout mounts the Needs-You inbox and first-run onboarding', () => {
    const layout = readWeb('src/components/MiraGoldLayout.tsx')
    expect(layout).toContain('<NeedsYouInbox')
    expect(layout).toContain('<ModeOnboarding')
    expect(readWeb('src/components/NeedsYouInbox.tsx')).toContain("'/evolution/approvals'")
  })

  test('assistant turns expose a trace affordance wired to the trace viewer event', () => {
    const turn = readWeb('src/components/SessionTurn.tsx')
    expect(turn).toContain('mira:open-trace')
    expect(turn).toContain('data-slot="turn-trace-chip"')
  })

  test('command palette exposes interface mode switching', () => {
    const helpers = readWeb('src/components/commandHelpers.ts')
    expect(helpers).toContain('Interface mode:')
    expect(helpers).toContain('setUxMode(m.id)')
  })

  test('Dashboard is a tabbed Operations Cockpit with a data-state badge', () => {
    const dashboard = readWeb('src/pages/Dashboard.tsx')
    expect(dashboard).toContain('DASHBOARD_TABS')
    expect(dashboard).toContain('role="tablist"')
    expect(dashboard).toContain('aria-controls={`dash-panel-${t.id}`}')
    expect(dashboard).toContain('<DataStateBadge state={dataState()} />')
    for (const id of ['overview', 'initiatives', 'agents', 'capabilities', 'memory']) {
      expect(dashboard).toContain(`id="dash-panel-${id}"`)
    }
  })
})
