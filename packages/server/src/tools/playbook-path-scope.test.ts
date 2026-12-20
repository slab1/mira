import { describe, test, expect } from 'bun:test'
import { createDatabase, migrate } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry, playbookPathCandidates } from './registry.js'
import type { Gateway } from '../gateway/index.js'
import type { PlaybookToolboxEnvelope } from '../playbooks/types.js'

const stubGateway: Gateway = {
  stream: () => Promise.resolve((async function* () {})()),
  complete: async () => ({ text: '' }),
  summarize: async () => '',
  listModels: async () => [],
  stats: () => ({
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUSD: 0,
    avgLatencyMs: 0,
    byModel: {},
  }),
}

const box: PlaybookToolboxEnvelope = {
  playbookId: 'pb',
  playbookVersion: '1',
  permissionsCap: 'standard',
  leanProfile: false,
  allowedTools: [],
  deniedTools: [],
  bashAllowlist: [],
  pathAllowlist: ['src'],
}

async function decide(tool: string, args: Record<string, string>) {
  const db = createDatabase(':memory:')
  await migrate(db)
  const permissions = new PermissionManager({ '*': 'allow' })
  const reg = new ToolRegistry({ db, bus: new Bus(), permissions, gateway: stubGateway })
  const r = await reg.authorizeToolCall({
    sessionID: 's1',
    tool,
    args,
    playbookBox: box,
    cwd: '/repo',
  })
  db.sqlite.close()
  return r.decision
}

describe('playbook path scope covers every path-like tool argument', () => {
  test('candidate collection reads all known path keys', () => {
    expect(
      playbookPathCandidates({
        path: 'a',
        file: 'b',
        cwd: 'c',
        workdir: 'd',
        filePath: 'e',
        x: 'f',
      }),
    ).toEqual(['e', 'a', 'b', 'c', 'd'])
  })

  test.each([
    ['glob', { pattern: '*.ts', cwd: '/etc' }],
    ['glob', { pattern: '*.ts', cwd: '../outside' }],
    ['lsp', { file: '/etc/passwd', operation: 'hover' }],
    ['grep', { pattern: 'x', path: 'secrets' }],
    ['read', { path: 'src/ok.ts', filePath: '/etc/passwd' }],
    ['bash', { command: 'ls', workdir: '/etc' }],
  ])('%s %j outside the allowlist is denied', async (tool, args) => {
    const d = await decide(tool as string, args as Record<string, string>)
    expect(d.action).toBe('deny')
    expect(d.reason).toContain('pathAllowlist')
  })

  test.each([
    ['glob', { pattern: '*.ts', cwd: 'src' }],
    ['lsp', { file: 'src/a.ts', operation: 'hover' }],
    ['read', { path: 'src/a.ts' }],
  ])('%s %j inside the allowlist is not blocked by the path scope', async (tool, args) => {
    const d = await decide(tool as string, args as Record<string, string>)
    expect(d.reason ?? '').not.toContain('pathAllowlist')
  })

  test.each([
    ['glob', { pattern: '*.ts' }],
    ['grep', { pattern: 'x' }],
    ['diagnose', { checks: 'typecheck' }],
  ])('%s with no path is denied with an actionable message', async (tool, args) => {
    const d = await decide(tool as string, args as Record<string, string>)
    expect(d.action).toBe('deny')
    expect(d.reason).toContain('explicit path')
    expect(d.reason).toContain('src')
  })

  test('required-path rule applies only under a path allowlist', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    const permissions = new PermissionManager({ '*': 'allow' })
    const reg = new ToolRegistry({ db, bus: new Bus(), permissions, gateway: stubGateway })
    const r = await reg.authorizeToolCall({
      sessionID: 's1',
      tool: 'glob',
      args: { pattern: '*.ts' },
      playbookBox: { ...box, pathAllowlist: [] },
      cwd: '/repo',
    })
    db.sqlite.close()
    expect(r.decision.reason ?? '').not.toContain('explicit path')
  })

  test('read-only tools that already require a path are unaffected', async () => {
    const d = await decide('read', { path: 'src/a.ts' })
    expect(d.reason ?? '').not.toContain('explicit path')
  })
})
