import { describe, test, expect } from 'bun:test'
import { createDatabase, migrate } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { PermissionManager } from '../permission/index.js'
import { ToolRegistry } from './registry.js'
import type { Gateway } from '../gateway/index.js'
import type { PlaybookToolboxEnvelope } from '../playbooks/types.js'
import { checkStepGate } from '../playbooks/step-state.js'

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

type Call = { tool: string; args?: unknown; result?: unknown; status: string }
const ok = (tool: string): Call => ({ tool, args: {}, result: 'ok', status: 'ok' })
const bad = (tool: string): Call => ({ tool, args: {}, result: 'x', status: 'error' })
const steps = [
  { id: 'inspect', requiredTools: ['read', 'grep'], stopOnFailure: true },
  { id: 'review', requiredTools: ['review_coverage'], stopOnFailure: true },
]
const gateFor = (calls: Call[]) => ({ steps, getCalls: () => calls })

describe('checkStepGate', () => {
  test('a later-step tool is denied until earlier steps complete, then allowed', () => {
    expect(checkStepGate('review_coverage', gateFor([ok('read')]))?.code).toBe(
      'PLAYBOOK_STEP_ORDER',
    )
    expect(checkStepGate('review_coverage', gateFor([ok('read'), ok('grep')]))).toBeNull()
  })

  test('tools of the active or earlier steps, and unlisted tools, are never gated', () => {
    expect(checkStepGate('read', gateFor([]))).toBeNull()
    expect(checkStepGate('grep', gateFor([ok('read')]))).toBeNull()
    expect(checkStepGate('glob', gateFor([]))).toBeNull()
    expect(checkStepGate('read', gateFor([ok('read'), ok('grep')]))).toBeNull()
  })

  test('a failed stopOnFailure step allows only its own tools (retry)', () => {
    const calls = [bad('read')]
    expect(checkStepGate('read', gateFor(calls))).toBeNull()
    expect(checkStepGate('grep', gateFor(calls))).toBeNull()
    expect(checkStepGate('task', gateFor(calls))?.code).toBe('PLAYBOOK_STEP_FAILED')
    expect(checkStepGate('review_coverage', gateFor(calls))?.code).toBe('PLAYBOOK_STEP_FAILED')
  })

  test('stopOnFailure false falls back to ordering only', () => {
    const g = {
      steps: steps.map((s) => ({ ...s, stopOnFailure: false })),
      getCalls: () => [bad('read')],
    }
    expect(checkStepGate('task', g)).toBeNull()
    expect(checkStepGate('review_coverage', g)?.code).toBe('PLAYBOOK_STEP_ORDER')
  })

  test('a retry that succeeds lifts the stop', () => {
    expect(checkStepGate('task', gateFor([bad('read'), ok('read'), ok('grep')]))).toBeNull()
  })
})

describe('step gate at the registry boundary', () => {
  const base: PlaybookToolboxEnvelope = {
    playbookId: 'pb',
    playbookVersion: '1',
    permissionsCap: 'standard',
    leanProfile: false,
    allowedTools: [],
    deniedTools: [],
    bashAllowlist: [],
    pathAllowlist: [],
  }
  async function decide(tool: string, box: PlaybookToolboxEnvelope) {
    const db = createDatabase(':memory:')
    await migrate(db)
    const reg = new ToolRegistry({
      db,
      bus: new Bus(),
      permissions: new PermissionManager({ '*': 'allow' }),
      gateway: stubGateway,
    })
    const r = await reg.authorizeToolCall({
      sessionID: 's1',
      tool,
      args: {},
      playbookBox: box,
      cwd: '/repo',
    })
    db.sqlite.close()
    return r.decision
  }

  test('denies out-of-order calls only when a gate is attached', async () => {
    const gated = await decide('review_coverage', { ...base, stepGate: gateFor([]) })
    expect(gated.action).toBe('deny')
    expect((gated as { reason?: string }).reason).toContain('inspect')
    expect((await decide('review_coverage', base)).action).not.toBe('deny')
  })

  test('the gate reads the live call list', async () => {
    const calls: Call[] = []
    const box = { ...base, stepGate: gateFor(calls) }
    expect((await decide('review_coverage', box)).action).toBe('deny')
    calls.push(ok('read'), ok('grep'))
    expect((await decide('review_coverage', box)).action).not.toBe('deny')
  })
})
