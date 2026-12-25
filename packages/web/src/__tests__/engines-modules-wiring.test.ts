import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const WEB_ROOT = resolve(import.meta.dir, '../..')
const readWeb = (rel: string) => readFileSync(join(WEB_ROOT, rel), 'utf-8')

describe('Engine diagnostics UI wiring', () => {
  test('shows registry summary, rollback controls, and exposes loading/expanded affordances', () => {
    const panel = readWeb('src/components/EngineHealthPanel.tsx')
    expect(panel).toContain('normalized().registry')
    expect(panel).toContain('engineAvailability(')
    expect(panel).toContain('api.rollbackEngine(id)')
    expect(panel).toContain('runRollback')
    expect(panel).toContain('Rollback')
    expect(panel).toContain('aria-controls={detailId}')
    expect(panel).toContain('setLoading(true)')
    // Compact mode still loads engine metadata so rollback availability is known.
    expect(panel).toMatch(/api\s*\r?\n\s*\.listEngines\(\)/)
  })

  test('API client and info type carry rollback metadata', () => {
    const client = readWeb('src/api/client.ts')
    expect(client).toContain('priorVersion?: string | null')
    expect(client).toContain('canRollback?: boolean')
    expect(client).toContain('rollbackEngine: (id: string)')
    expect(client).toContain('/engines/${encodeURIComponent(id)}/rollback')
  })
})

describe('Community modules UI wiring', () => {
  test('community bundle filter, installed agents, and module actions are wired', () => {
    const panel = readWeb('src/components/CommunityPanel.tsx')
    expect(panel).toContain("id: 'vertical'")
    expect(panel).toContain("label: 'Bundles'")
    expect(panel).toContain("vertical: 'bundle'")
    expect(panel).toContain('listInstalledCommunityAgents')
    expect(panel).toContain('installedAgents')
    expect(panel).toContain('installLabel')
    expect(panel).toContain("if (isInstalled(e)) return 'Reinstall'")
    expect(panel).toContain("e.kind === 'skill' || e.kind === 'agent'")
    expect(panel).toContain('refreshAll')
  })

  test('API client supports vertical bundles and installed agent listing', () => {
    const client = readWeb('src/api/client.ts')
    expect(client).toContain("kind: 'skill' | 'agent' | 'knowledge' | 'vertical'")
    expect(client).toContain("kind?: 'skill' | 'agent' | 'knowledge' | 'vertical'")
    expect(client).toContain('listInstalledCommunityAgents')
    expect(client).toContain('/community/agents${cwd')
  })
})
