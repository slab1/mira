import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { ToolRegistry, type ToolDef, type ToolContext, type RegistryDeps } from './registry.js'
import { rankTools, isDeferredName } from './tool-search.js'
import { toolSearchTool } from './tool-search.js'

function makeRegistry(check?: () => Promise<{ action: string; reason?: string }>): ToolRegistry {
  return new ToolRegistry({
    db: {} as RegistryDeps['db'],
    bus: { subscribe: () => {} } as unknown as RegistryDeps['bus'],
    permissions: {
      check: check ?? (async () => ({ action: 'allow' })),
    } as unknown as RegistryDeps['permissions'],
    gateway: {} as RegistryDeps['gateway'],
  })
}
const ctx = (sessionID = 's1'): ToolContext => ({ sessionID, messageID: 'm1' })
function tool(name: string, description: string, execute?: ToolDef['execute']): ToolDef {
  return {
    name,
    description,
    schema: z.object({ q: z.string().optional() }),
    category: name.startsWith('mcp__') ? 'mcp' : 'other',
    execute: execute ?? (async () => ({ ran: name })),
  }
}
function seed(reg: ToolRegistry) {
  reg.register(tool('read', 'read a file'))
  reg.register(toolSearchTool as unknown as ToolDef)
  reg.register(tool('mcp__github__create_issue', 'Create an issue in a GitHub repository'))
  reg.register(tool('mcp__slack__post_message', 'Post a message to a Slack channel'))
  reg.register(tool('mcp__db__run_query', 'Run a read-only SQL query'))
}

afterEach(() => {
  delete process.env.MIRA_TOOL_SEARCH
})

describe('rankTools', () => {
  const t = [
    { name: 'mcp__github__create_issue', description: 'Create an issue in a GitHub repository' },
    { name: 'mcp__slack__post_message', description: 'Post a message to a Slack channel' },
  ]
  test('ranks by name and description keywords', () => {
    expect(rankTools(t, 'github issue', 5)[0].name).toBe('mcp__github__create_issue')
    expect(rankTools(t, 'slack', 5).map((x) => x.name)).toEqual(['mcp__slack__post_message'])
  })
  test('select: loads exact names only; empty/unknown query returns nothing', () => {
    expect(rankTools(t, 'select:mcp__slack__post_message', 5)).toHaveLength(1)
    expect(rankTools(t, 'select:nope', 5)).toHaveLength(0)
    expect(rankTools(t, '!!', 5)).toHaveLength(0)
  })
  test('limit is capped', () => {
    expect(rankTools(t, 'a message issue channel github slack', 1)).toHaveLength(1)
  })
  test('only mcp__ tools are deferred', () => {
    expect(isDeferredName('mcp__a__b')).toBe(true)
    expect(isDeferredName('read')).toBe(false)
  })
})

describe('tool search integration', () => {
  test('off by default: toolset unchanged and tool_search is never offered', () => {
    const reg = makeRegistry()
    seed(reg)
    const all = reg.toAISDKTools()
    expect(Object.keys(all)).not.toContain('tool_search')
    const out = reg.applyToolSearch(all, 's1', null)
    expect(Object.keys(out).sort()).toEqual(Object.keys(all).sort())
  })

  test('enabled: MCP schemas hidden, tool_search offered, built-ins kept', () => {
    process.env.MIRA_TOOL_SEARCH = '1'
    const reg = makeRegistry()
    seed(reg)
    const out = reg.applyToolSearch(reg.toAISDKTools(), 's1', null)
    expect(Object.keys(out).sort()).toEqual(['read', 'tool_search'])
  })

  test('no MCP tools: nothing to search, tool_search not offered', () => {
    process.env.MIRA_TOOL_SEARCH = '1'
    const reg = makeRegistry()
    reg.register(tool('read', 'read a file'))
    reg.register(toolSearchTool as unknown as ToolDef)
    expect(Object.keys(reg.applyToolSearch(reg.toAISDKTools(), 's1', null))).toEqual(['read'])
  })

  test('searching loads matches for that session only, with schemas returned', async () => {
    process.env.MIRA_TOOL_SEARCH = '1'
    const reg = makeRegistry()
    seed(reg)
    const res = (await reg.execute('tool_search', { query: 'github issue' }, ctx('s1'))) as {
      matches: Array<{ name: string; parameters: unknown }>
    }
    expect(res.matches.map((m) => m.name)).toEqual(['mcp__github__create_issue'])
    expect(res.matches[0].parameters).toBeTruthy()
    const s1 = Object.keys(reg.applyToolSearch(reg.toAISDKTools(), 's1', null)).sort()
    expect(s1).toContain('mcp__github__create_issue')
    expect(s1).not.toContain('mcp__slack__post_message')
    const s2 = Object.keys(reg.applyToolSearch(reg.toAISDKTools(), 's2', null))
    expect(s2).not.toContain('mcp__github__create_issue')
  })

  test('a discovered tool still goes through the permission check', async () => {
    process.env.MIRA_TOOL_SEARCH = '1'
    let ran = 0
    const reg = makeRegistry(async () => ({ action: 'deny', reason: 'no' }))
    seed(reg)
    reg.register(
      tool('mcp__x__danger', 'dangerous remote action', async () => (ran++, { ok: true })),
    )
    await reg.execute('tool_search', { query: 'dangerous' }, ctx())
    await expect(reg.authorizeAndExecute('mcp__x__danger', {}, ctx())).rejects.toThrow(
      /Permission deny/,
    )
    expect(ran).toBe(0)
  })

  test('no match reports availability without loading anything', async () => {
    process.env.MIRA_TOOL_SEARCH = '1'
    const reg = makeRegistry()
    seed(reg)
    const res = (await reg.execute('tool_search', { query: 'zzzz' }, ctx())) as {
      matches: unknown[]
      note: string
    }
    expect(res.matches).toHaveLength(0)
    expect(res.note).toContain('3 available')
  })
})
