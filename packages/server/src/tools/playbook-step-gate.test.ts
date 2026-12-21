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

  test('PB1-08: registry boundary denies step 2 until step 1 output schema passes', async () => {
    const schemaSteps = [
      {
        id: 'inspect',
        requiredTools: ['read'],
        expectedOutputSchema: {
          type: 'object',
          required: ['summary'],
          properties: { summary: { type: 'string', minLength: 3 } },
          additionalProperties: false,
        },
      },
      { id: 'review', requiredTools: ['review_coverage'] },
    ]
    const calls: Call[] = [{ tool: 'read', args: { path: 'src/a.ts' }, result: { totalLines: 40 }, status: 'ok' }]
    const outputs: Record<string, string | undefined> = {}
    const box: PlaybookToolboxEnvelope = {
      ...base,
      stepGate: { steps: schemaSteps, getCalls: () => calls, getStepOutputs: () => outputs, cwd: '/repo' },
    }
    const denied = await decide('review_coverage', box)
    expect(denied.action).toBe('deny')
    expect((denied as { reason?: string }).reason).toContain('output is invalid')

    outputs.inspect = '```json\n{"summary":"checked"}\n```'
    expect((await decide('review_coverage', box)).action).not.toBe('deny')
  })
})

describe('PB-1: mid-step output-schema and evidence gating', () => {
  const summarySchema = {
    type: 'object',
    required: ['summary'],
    properties: { summary: { type: 'string', minLength: 3 } },
    additionalProperties: false,
  }
  const readCall = (path: string, totalLines = 50): Call => ({
    tool: 'read',
    args: { path },
    result: { totalLines },
    status: 'ok',
  })

  test('PB1-01/02: allows step 2 only when step 1 output passes schema and evidence checks', () => {
    const pbSteps = [
      { id: 'inspect', requiredTools: ['read'], expectedOutputSchema: summarySchema, requireCitations: true },
      { id: 'review', requiredTools: ['review_coverage'] },
    ]
    const calls = [readCall('src/auth.ts', 40)]

    // Missing output block
    expect(
      checkStepGate('review_coverage', {
        steps: pbSteps,
        getCalls: () => calls,
        getStepOutputs: () => ({}),
        cwd: '/repo',
      })?.code,
    ).toBe('PLAYBOOK_STEP_OUTPUT_INVALID')

    // Valid output with verified citation
    expect(
      checkStepGate('review_coverage', {
        steps: pbSteps,
        getCalls: () => calls,
        getStepOutputs: () => ({
          inspect: 'Reviewed src/auth.ts:10-20\n```json\n{"summary":"ok!"}\n```',
        }),
        cwd: '/repo',
      }),
    ).toBeNull()
  })

  test('PB1-03: unsupported schema keyword fails closed and blocks step 2', () => {
    const pbSteps = [
      { id: 'inspect', requiredTools: ['read'], expectedOutputSchema: { type: 'object', pattern: '^a' } },
      { id: 'review', requiredTools: ['review_coverage'] },
    ]
    const res = checkStepGate('review_coverage', {
      steps: pbSteps,
      getCalls: () => [readCall('src/a.ts')],
      getStepOutputs: () => ({ inspect: '```json\n{}\n```' }),
      cwd: '/repo',
    })
    expect(res?.code).toBe('PLAYBOOK_STEP_OUTPUT_INVALID')
  })

  test('PB1-04: unverified citation blocks step 2 with PLAYBOOK_STEP_EVIDENCE_MISSING', () => {
    const pbSteps = [
      { id: 'inspect', requiredTools: ['read'], expectedOutputSchema: summarySchema, requireCitations: true },
      { id: 'review', requiredTools: ['review_coverage'] },
    ]
    const res = checkStepGate('review_coverage', {
      steps: pbSteps,
      getCalls: () => [readCall('src/other.ts', 40)],
      getStepOutputs: () => ({
        inspect: 'Found bug in src/auth.ts:10-20\n```json\n{"summary":"found"}\n```',
      }),
      cwd: '/repo',
    })
    expect(res?.code).toBe('PLAYBOOK_STEP_EVIDENCE_MISSING')
    expect(res?.message).toContain('src/auth.ts:10-20')
  })

  test('PB1-05: output-only step with no requiredTools is verifiable and blocks step 2', () => {
    const pbSteps = [
      { id: 'plan', expectedOutputSchema: summarySchema },
      { id: 'review', requiredTools: ['review_coverage'] },
    ]
    expect(
      checkStepGate('review_coverage', {
        steps: pbSteps,
        getCalls: () => [],
        getStepOutputs: () => ({}),
        cwd: '/repo',
      })?.code,
    ).toBe('PLAYBOOK_STEP_OUTPUT_INVALID')

    expect(
      checkStepGate('review_coverage', {
        steps: pbSteps,
        getCalls: () => [],
        getStepOutputs: () => ({ plan: '```json\n{"summary":"plan ready"}\n```' }),
        cwd: '/repo',
      }),
    ).toBeNull()
  })

  test('PB1-06: retry with valid output lifts block', () => {
    const pbSteps = [
      { id: 'inspect', requiredTools: ['read'], expectedOutputSchema: summarySchema },
      { id: 'review', requiredTools: ['review_coverage'] },
    ]
    const outputs: Record<string, string | undefined> = { inspect: '```json\n{"wrong":1}\n```' }
    const gate = { steps: pbSteps, getCalls: () => [readCall('src/a.ts')], getStepOutputs: () => outputs, cwd: '/repo' }
    expect(checkStepGate('review_coverage', gate)?.code).toBe('PLAYBOOK_STEP_OUTPUT_INVALID')
    outputs.inspect = '```json\n{"summary":"fixed"}\n```'
    expect(checkStepGate('review_coverage', gate)).toBeNull()
  })

  test('PB1-09: oversized or deeply nested step output is rejected safely', () => {
    const pbSteps = [
      { id: 'inspect', requiredTools: ['read'], expectedOutputSchema: { type: 'array', items: { type: 'array' } } },
      { id: 'review', requiredTools: ['review_coverage'] },
    ]
    const huge = `\`\`\`json\n${'x'.repeat(270_000)}\n\`\`\``
    expect(
      checkStepGate('review_coverage', {
        steps: pbSteps,
        getCalls: () => [readCall('src/a.ts')],
        getStepOutputs: () => ({ inspect: huge }),
        cwd: '/repo',
      })?.code,
    ).toBe('PLAYBOOK_STEP_OUTPUT_INVALID')

    const deep = `\`\`\`json\n${'['.repeat(40)}1${']'.repeat(40)}\n\`\`\``
    expect(
      checkStepGate('review_coverage', {
        steps: pbSteps,
        getCalls: () => [readCall('src/a.ts')],
        getStepOutputs: () => ({ inspect: deep }),
        cwd: '/repo',
      })?.code,
    ).toBe('PLAYBOOK_STEP_OUTPUT_INVALID')
  })

  test('PB1-07: evaluatePlaybookProof validates distinct per-step outputs separately', async () => {
    const { evaluatePlaybookProof } = await import('../playbooks/proof.js')
    const playbook = {
      id: 'pb-multi',
      version: '1.0.0',
      name: 'Multi',
      description: 'Multi step schema',
      mode: 'review',
      toolbox: { allowedTools: ['read', 'review_coverage'], deniedTools: [], bashAllowlist: [], pathAllowlist: [] },
      steps: [
        { id: 's1', requiredTools: ['read'], expectedOutputSchema: { type: 'object', required: ['a'], additionalProperties: false, properties: { a: { type: 'string' } } } },
        { id: 's2', requiredTools: ['review_coverage'], expectedOutputSchema: { type: 'object', required: ['b'], additionalProperties: false, properties: { b: { type: 'number' } } } },
      ],
      proof: { requiredChecks: ['steps_completed'] },
    } as never
    const res = await evaluatePlaybookProof({
      sessionID: 's-pb1',
      playbook,
      playbookHash: 'h1',
      mutatingToolCallCount: 0,
      toolCalls: [readCall('src/a.ts'), ok('review_coverage')],
      assistantOutput: '```json\n{"b":42}\n```',
      stepOutputs: {
        s1: '```json\n{"a":"ok"}\n```',
        s2: '```json\n{"b":42}\n```',
      },
      gitDiffEmpty: true,
      cwd: '/repo',
    })
    expect(JSON.parse(res.checksJson).steps_completed).toBe(true)

    const mismatch = await evaluatePlaybookProof({
      sessionID: 's-pb1-bad',
      playbook,
      playbookHash: 'h1',
      mutatingToolCallCount: 0,
      toolCalls: [readCall('src/a.ts'), ok('review_coverage')],
      assistantOutput: '```json\n{"b":42}\n```',
      stepOutputs: {
        s1: '```json\n{"b":42}\n```',
        s2: '```json\n{"b":42}\n```',
      },
      gitDiffEmpty: true,
      cwd: '/repo',
    })
    expect(JSON.parse(mismatch.checksJson).steps_completed).toBe(false)
  })

  test('PB1-10: a step with stale valid output stays blocked if its required tool has not completed or failed on retry', () => {
    const pbSteps = [
      { id: 'inspect', requiredTools: ['read'], expectedOutputSchema: summarySchema },
      { id: 'review', requiredTools: ['review_coverage'] },
    ]
    const outputs: Record<string, string | undefined> = {
      inspect: '```json\n{"summary":"old valid output"}\n```',
    }
    // Failed tool call must block step 2 even if a prior valid output string exists
    const res = checkStepGate('review_coverage', {
      steps: pbSteps,
      getCalls: () => [bad('read')],
      getStepOutputs: () => outputs,
      cwd: '/repo',
    })
    expect(res?.code).toBe('PLAYBOOK_STEP_FAILED')

    // Clearing stale output after retry failure keeps step 2 blocked until a fresh valid output arrives
    delete outputs.inspect
    const afterSuccessNoFreshOutput = checkStepGate('review_coverage', {
      steps: pbSteps,
      getCalls: () => [bad('read'), readCall('src/a.ts')],
      getStepOutputs: () => outputs,
      cwd: '/repo',
    })
    expect(afterSuccessNoFreshOutput?.code).toBe('PLAYBOOK_STEP_OUTPUT_INVALID')
  })
})
