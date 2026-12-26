import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const WEB_ROOT = resolve(import.meta.dir, '../..')
const readWeb = (rel: string) => readFileSync(join(WEB_ROOT, rel), 'utf-8')

describe('Dashboard knowledge provenance', () => {
  test('memory tab renders the learning.byProvenance distribution', () => {
    const page = readWeb('src/pages/Dashboard.tsx')
    expect(page).toContain('Knowledge Provenance')
    expect(page).toContain('byProvenance')
    // Renders the tier/count pairs rather than leaving the field unused.
    expect(page).toMatch(/Object\.entries\(dash\(\)\.learning\?\.byProvenance/)
  })
})

describe('Playbooks resilience + liveness', () => {
  test('loads each section tolerantly and refreshes on playbook.governance events', () => {
    const page = readWeb('src/pages/Playbooks.tsx')
    // allSettled so one failing endpoint cannot blank the whole page.
    expect(page).toContain('Promise.allSettled')
    expect(page).toContain('PromiseRejectedResult')
    // Live governance refresh instead of manual-only reload.
    expect(page).toContain('createSocket')
    expect(page).toContain("ev.type === 'playbook.governance'")
    expect(page).toContain('sock.connect()')
    expect(page).toContain('sock.disconnect()')
  })
})

describe('Intelligence truncation honesty', () => {
  test('announces hidden graph/memory rows instead of silently slicing', () => {
    const page = readWeb('src/pages/Intelligence.tsx')
    expect(page).toContain('LIST_PAGE_SIZE')
    expect(page).toContain('Showing {LIST_PAGE_SIZE} of')
    expect(page).toContain('refine the search')
    // Both lists are capped by the shared page size, not a magic 30.
    expect(page).toContain('filteredNodes().slice(0, LIST_PAGE_SIZE)')
    expect(page).toContain('filteredMemories().slice(0, LIST_PAGE_SIZE)')
  })
})

describe('Evolution reject surfaces failures', () => {
  test('rollback failure is no longer swallowed and memory-recording failure is visible', () => {
    const page = readWeb('src/pages/Evolution.tsx')
    expect(page).toContain('const remembered = await req')
    expect(page).toContain('failed to record in memory')
    // The old over-claiming success message (fired even when both calls failed) is gone.
    expect(page).not.toContain('recorded in memory and rolled back')
  })
})

describe('Recursive lineage panel refresh', () => {
  test('exposes a manual refresh control for lineage telemetry', () => {
    const panel = readWeb('src/components/RecursiveLineagePanel.tsx')
    expect(panel).toContain('↻ Refresh')
    expect(panel).toContain('aria-label="Refresh lineage telemetry"')
    expect(panel).toMatch(/onClick=\{\(\) => void loadLineage\(\)\}/)
  })
})
