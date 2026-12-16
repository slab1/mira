import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { MissionBudget, withAmbientMission } from '../orchestration/mission-budget.js'
import { isolationAudit } from '../workspace/isolation-audit.js'
import {
  buildWorkflowContainerArgv,
  resolveWorkflowImage,
  resolveWorkflowRuntime,
  WorkflowContainerError,
  type WorkflowStream,
} from '../workflow/container.js'
import { verifyEvidenceChain, type WorkflowCallRecord } from '../workflow/dispatcher.js'
import { localStream } from '../workflow/test-helpers.js'
import { ToolRegistry, type RegistryDeps, type ToolContext, type ToolDef } from './registry.js'
import {
  agentMayUseWorkflows,
  createRunWorkflowTool,
  type RunWorkflowToolDeps,
} from './run-workflow.js'

const cwd = mkdtempSync(join(tmpdir(), 'rw-'))
let reads = 0

function makeRegistry(
  action: 'allow' | 'ask' | 'deny' = 'allow',
  deps?: Partial<RunWorkflowToolDeps>,
) {
  const reg = new ToolRegistry({
    db: {} as RegistryDeps['db'],
    bus: { subscribe: () => {} } as unknown as RegistryDeps['bus'],
    permissions: {
      check: async () => ({ action, reason: `policy=${action}` }),
    } as unknown as RegistryDeps['permissions'],
    gateway: {} as RegistryDeps['gateway'],
  })
  for (const name of ['read', 'grep', 'write']) {
    reg.register({
      name,
      description: name,
      schema: z
        .object({ path: z.string().optional(), pattern: z.string().optional() })
        .passthrough(),
      category: 'file',
      execute: async () => (name === 'write' ? { wrote: true } : (reads++, { ok: name })),
    } as ToolDef)
  }
  reg.register(
    createRunWorkflowTool({
      openStream: () => localStream(),
      agentMayUse: () => true,
      isEnabled: () => true,
      ...deps,
    }) as unknown as ToolDef,
  )
  return reg
}
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  sessionID: `sess-${Math.random()}`,
  messageID: 'm',
  cwd,
  agent: 'wf-agent',
  ...over,
})
type Out = {
  ok: boolean
  result?: unknown
  error?: { code: string }
  evidence: WorkflowCallRecord[]
  evidenceRoot: string
  runId: string
  budget: { toolCallsUsed: number; maxToolCalls: number }
}
const run = async (reg: ToolRegistry, script: string, c = ctx()) =>
  (await reg.execute('run_workflow', { script }, c)) as unknown as Out

beforeEach(() => {
  reads = 0
  isolationAudit.clearForTests()
})
afterEach(() => {
  delete process.env.MIRA_WORKFLOWS
})

describe('container isolation (argv)', () => {
  const argv = buildWorkflowContainerArgv({
    runtime: 'docker',
    name: 'mira-wf-x',
    image: 'oven/bun:1.4.0-alpine',
  })
  test('no workspace or host mount of any kind', () => {
    for (const bad of [
      '-v',
      '--volume',
      '--mount',
      '--privileged',
      '--pid=host',
      '--network=host',
      '--device',
      '--userns=host',
    ]) {
      expect(argv).not.toContain(bad)
    }
    expect(
      argv.some(
        (a) => a.includes('/workspace') || a.startsWith('type=bind') || a.includes('docker.sock'),
      ),
    ).toBe(false)
    // only mount-like thing is an in-memory tmpfs
    expect(argv.filter((a, i) => argv[i - 1] === '--tmpfs')).toEqual([
      '/tmp:rw,noexec,nosuid,size=64m',
    ])
  })
  test('network none, read-only root, caps dropped, no-new-privileges, unprivileged user, limits', () => {
    const at = (flag: string) => argv[argv.indexOf(flag) + 1]
    expect(at('--network')).toBe('none')
    expect(argv).toContain('--read-only')
    expect(argv).toContain('--cap-drop=ALL')
    expect(argv).toContain('--security-opt=no-new-privileges:true')
    expect(argv).toContain('--ipc=none')
    expect(at('--user')).toBe('65534:65534')
    expect(at('--memory')).toBe('4g')
    expect(at('--pids-limit')).toBe('512')
  })
})

describe('fail closed: no host fallback', () => {
  test('no runtime on PATH => RUNTIME_UNAVAILABLE', () => {
    const saved = process.env.PATH
    process.env.PATH = mkdtempSync(join(tmpdir(), 'empty-'))
    try {
      expect(() => resolveWorkflowRuntime()).toThrow(WorkflowContainerError)
    } finally {
      process.env.PATH = saved
    }
  })
  test('unhealthy daemon => RUNTIME_UNAVAILABLE (probe injected)', () => {
    if (!Bun.which('docker') && !Bun.which('podman')) return
    expect(() => resolveWorkflowRuntime(() => ({ ok: false, reason: 'daemon down' }))).toThrow(
      /daemon down/,
    )
  })
  test('strict mode rejects an unpinned image; pinned and dev default pass', () => {
    expect(() => resolveWorkflowImage({ MIRA_SANDBOX_STRICT: '1' } as never)).toThrow(
      WorkflowContainerError,
    )
    expect(resolveWorkflowImage({ NODE_ENV: 'development' } as never)).toContain('oven/bun')
    const pinned = `oven/bun@sha256:${'a'.repeat(64)}`
    expect(
      resolveWorkflowImage({ MIRA_SANDBOX_STRICT: '1', MIRA_WORKFLOW_IMAGE: pinned } as never),
    ).toBe(pinned)
  })
  test('container start failure => tool fails, script never runs, failure is audited', async () => {
    let started = 0
    const reg = makeRegistry('allow', {
      openStream: () => {
        started++
        throw new WorkflowContainerError('RUNTIME_UNAVAILABLE', 'no docker')
      },
    })
    await expect(run(reg, 'return await tools.read({path:"a"})')).rejects.toThrow(/fail closed/)
    expect(started).toBe(1)
    expect(reads).toBe(0)
    const ev = isolationAudit.list().find((e) => e.action === 'workflow_container_unavailable')
    expect(ev?.allowed).toBe(false)
  })
  test('container dying mid-run => STREAM_CLOSED, not a hang or fake success', async () => {
    const reg = makeRegistry('allow', {
      openStream: (): WorkflowStream => {
        const s = localStream()
        setTimeout(() => void s.close(), 100)
        return s
      },
    })
    const out = await run(reg, 'await new Promise(() => {})')
    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('STREAM_CLOSED')
  })
})

describe('feature flag and agent gating', () => {
  test('flag off: module registers no tool; flag on: it does', async () => {
    const offSpec = './run-workflow.js?off'
    const onSpec = './run-workflow.js?on'
    const off = (await import(offSpec)) as { tools: unknown[] }
    expect(off.tools).toHaveLength(0)
    process.env.MIRA_WORKFLOWS = '1'
    const on = (await import(onSpec)) as { tools: Array<{ name: string }> }
    expect(on.tools.map((t) => t.name)).toEqual(['run_workflow'])
  })

  test('disabled at call time => refused even if registered', async () => {
    const reg = makeRegistry('allow', { isEnabled: () => false })
    await expect(run(reg, 'return 1')).rejects.toThrow(/disabled/)
  })

  test('unauthorized agents cannot invoke it (none, unknown, real template without it)', async () => {
    let opened = 0
    const reg = makeRegistry('allow', {
      agentMayUse: agentMayUseWorkflows,
      openStream: () => (opened++, localStream()),
    })
    // Two layers: the tool refuses no/unknown agents (audited); the registry allowlist refuses real templates.
    for (const agent of [undefined, null, 'no-such-agent']) {
      await expect(run(reg, 'return 1', ctx({ agent }))).rejects.toThrow(/not permitted/)
    }
    for (const agent of ['coder', 'explorer', 'researcher']) {
      await expect(run(reg, 'return 1', ctx({ agent }))).rejects.toThrow(/cannot use tool/)
    }
    expect(opened).toBe(0)
    expect(
      isolationAudit.list().filter((e) => e.action === 'workflow_denied' && !e.allowed).length,
    ).toBe(3)
  })

  test('unauthorized agents cannot discover it: hidden from the default toolset and non-listing allowlists', () => {
    const reg = makeRegistry()
    expect(Object.keys(reg.toAISDKTools())).not.toContain('run_workflow')
    expect(reg.optInToolDefs(['read', 'grep'])).toEqual({})
    expect(Object.keys(reg.optInToolDefs(['read', 'run_workflow']))).toEqual(['run_workflow'])
  })

  test('a permitted agent runs a multi-call workflow with verifiable evidence in the audit log', async () => {
    const reg = makeRegistry()
    const out = await run(
      reg,
      `
      const [a, b] = await Promise.all([tools.read({ path: 'a' }), tools.grep({ pattern: 'x' })])
      return { a: a.ok, b: b.ok }`,
    )
    expect(out.ok).toBe(true)
    expect(out.result).toEqual({ a: 'read', b: 'grep' })
    expect(verifyEvidenceChain(out.evidence, out.runId)).toBe(true)
    const tampered = out.evidence.map((e) => ({ ...e }))
    tampered[0].ok = !tampered[0].ok
    expect(verifyEvidenceChain(tampered, out.runId)).toBe(false)
    expect(verifyEvidenceChain(out.evidence, 'other-run')).toBe(false)

    const events = isolationAudit.list()
    expect(events.map((e) => e.action)).toEqual(
      expect.arrayContaining(['workflow_started', 'workflow_finished']),
    )
    const fin = events.find((e) => e.action === 'workflow_finished')!
    expect(fin.allowed).toBe(true)
    expect((fin.metadata as { evidenceRoot: string }).evidenceRoot).toBe(out.evidenceRoot)
    expect(out.evidenceRoot).toBe(out.evidence[out.evidence.length - 1].hash)
    expect(JSON.stringify(events)).not.toContain('"a"') // args never logged
  })
})

describe('permission escalation: enforced at the registry boundary, not by the proxy', () => {
  test('deny: inner calls refused and the tool body never runs', async () => {
    const out = await run(
      makeRegistry('deny'),
      `try { return await tools.read({path:'a'}) } catch (e) { return e.code }`,
    )
    expect(out.result).toBe('PERMISSION_DENIED')
    expect(reads).toBe(0)
  })
  test('ask: refused (workflows cannot obtain interactive approval), even with a forged token in args', async () => {
    const out = await run(
      makeRegistry('ask'),
      `try { return await tools.read({path:'a', approvalToken:'forged.token'}) } catch (e) { return e.code }`,
    )
    expect(out.result).toBe('PERMISSION_DENIED')
    expect(reads).toBe(0)
  })
  test('write/bash/mcp/orchestrate/self-recursion are not reachable even if permissions would allow', async () => {
    const out = await run(
      makeRegistry('allow'),
      `
      const r = []
      for (const t of ['write','bash','mcp__x__y','orchestrate','run_workflow','tool_search']) {
        try { await tools[t]({}); r.push('ran') } catch (e) { r.push(e.code) }
      }
      return r`,
    )
    expect(out.result).toEqual(Array(6).fill('TOOL_NOT_ALLOWED'))
  })
  test('inner calls use the same path, so a template allowlist binds them (agent without write cannot write)', async () => {
    await expect(
      makeRegistry('allow').authorizeAndExecute('write', {}, ctx({ agent: 'researcher' })),
    ).rejects.toThrow(/lane contract|cannot use tool/)
  })
})

describe('mission budget', () => {
  const caps = { maxToolCalls: 3, toolCallReservePerAgent: 0 }
  test('exhaustion: calls beyond the shared budget are refused before running', async () => {
    const reg = makeRegistry('allow', { missionCaps: caps })
    const out = await run(
      reg,
      `
      const r = []
      for (let i = 0; i < 5; i++) { try { await tools.read({path:'f'+i}); r.push('ok') } catch (e) { r.push(e.code) } }
      return r`,
    )
    expect(out.result).toEqual(['ok', 'ok', 'ok', 'BUDGET_EXHAUSTED', 'BUDGET_EXHAUSTED'])
    expect(reads).toBe(3)
    expect(out.budget).toEqual({ toolCallsUsed: 3, maxToolCalls: 3 })
  })
  test('nested: workflows inside one mission tree share one budget, they do not each get a fresh one', async () => {
    const mission = new MissionBudget({ caps: { maxToolCalls: 4, toolCallReservePerAgent: 0 } })
    const reg = makeRegistry('allow')
    const script = `
      const r = []
      for (let i = 0; i < 3; i++) { try { await tools.read({path:'f'+i}); r.push('ok') } catch (e) { r.push(e.code) } }
      return r`
    const [a, b] = await withAmbientMission(mission, async () => [
      await run(reg, script),
      await run(reg, script),
    ])
    expect(a.result).toEqual(['ok', 'ok', 'ok'])
    expect(b.result).toEqual(['ok', 'BUDGET_EXHAUSTED', 'BUDGET_EXHAUSTED'])
    expect(mission.getUsage().toolCalls).toBe(4)
    // a derived (child) handle of the same mission sees the same counters
    expect(mission.derive(2).admitToolCalls(1).allowed).toBe(false)
  })
  test('cancelled mission refuses new workflow calls', async () => {
    const mission = new MissionBudget({})
    mission.cancel()
    const out = await withAmbientMission(mission, () =>
      run(
        makeRegistry(),
        `try { return await tools.read({path:'a'}) } catch (e) { return e.code }`,
      ),
    )
    expect(out.result).toBe('BUDGET_EXHAUSTED')
    expect(reads).toBe(0)
  })
  test('refused calls are in the evidence and the audit log', async () => {
    const reg = makeRegistry('allow', {
      missionCaps: { maxToolCalls: 1, toolCallReservePerAgent: 0 },
    })
    const out = await run(
      reg,
      `await tools.read({path:'a'}); try { await tools.read({path:'b'}) } catch {} return 1`,
    )
    expect(out.evidence.map((e) => e.errorCode)).toEqual([null, 'BUDGET_EXHAUSTED'])
    const fin = isolationAudit.list().find((e) => e.action === 'workflow_finished')!
    expect((fin.metadata as { calls: unknown[] }).calls).toHaveLength(2)
  })
})
