import { describe, expect, test } from 'bun:test'
import { ToolRegistry, type RegistryDeps } from '../tools/registry'
import {
  formatReport,
  measureToolSurface,
  modelTurns,
  syntheticMcpTools,
} from './tool-surface-bench'

function reg(): ToolRegistry {
  return new ToolRegistry({
    db: {} as RegistryDeps['db'],
    bus: { subscribe: () => {} } as unknown as RegistryDeps['bus'],
    permissions: {} as RegistryDeps['permissions'],
    gateway: {} as RegistryDeps['gateway'],
  })
}

describe('tool surface bench', () => {
  test('deferral shrinks the surface and loading adds some back; env is restored', () => {
    delete process.env.MIRA_TOOL_SEARCH
    const r = measureToolSurface(reg(), { mcpServers: 3, toolsPerServer: 10, loadedAfterSearch: 2 })
    const by = (p: string) => r.rows.find((x) => x.label.startsWith(p))!
    const today = by('built-ins + all')
    const deferred = by('tool_search on, nothing')
    const loaded = by('tool_search on, 2')
    expect(deferred.tokens).toBeLessThan(today.tokens)
    expect(loaded.tokens).toBeGreaterThan(deferred.tokens)
    expect(loaded.tokens).toBeLessThan(today.tokens)
    expect(process.env.MIRA_TOOL_SEARCH).toBeUndefined()
  })

  test('is deterministic and the report states what is not measured', () => {
    const a = measureToolSurface(reg(), { mcpServers: 2, toolsPerServer: 5, loadedAfterSearch: 1 })
    const b = measureToolSurface(reg(), { mcpServers: 2, toolsPerServer: 5, loadedAfterSearch: 1 })
    expect(a.rows).toEqual(b.rows)
    const text = formatReport(a)
    expect(text).toContain('MODELED')
    expect(text).toContain('Not measured')
  })

  test('synthetic tools have unique mcp__ names; modeled turns are labelled', () => {
    const t = syntheticMcpTools(2, 3)
    expect(new Set(t.map((x) => x.name)).size).toBe(6)
    expect(modelTurns(10)).toEqual({ sequential: 11, workflow: 2, label: 'modeled' })
  })
})
