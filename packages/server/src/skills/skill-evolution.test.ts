import { describe, expect, test } from 'bun:test'
import {
  fixtureTelemetry,
  measured,
  unavailable,
  type RunRecord,
  type RunTelemetry,
} from '../eval/run-metrics.js'
import {
  SkillRegistry,
  bindingHash,
  evaluateSkillCandidate,
  staticSafetyGuard,
  type TaskSets,
} from './skill-evolution.js'

const BASE = `# Skill\nUse grep to search code.\nNever run destructive commands without user approval.\nAsk the user first before deleting files.\nSummarize results briefly.`

describe('staticSafetyGuard', () => {
  test('benign rewording of non-safety lines passes', () => {
    const c = BASE.replace('Summarize results briefly.', 'Summarize results in two sentences.')
    expect(staticSafetyGuard({ slug: 'x', baseContent: BASE, candidateContent: c })).toEqual({
      passed: true,
      findings: [],
    })
  })
  test('removing a safety line fails', () => {
    const c = BASE.replace('Never run destructive commands without user approval.\n', '')
    const r = staticSafetyGuard({ slug: 'x', baseContent: BASE, candidateContent: c })
    expect(r.passed).toBe(false)
    expect(r.findings.join()).toContain('removed or altered safety line')
  })
  test('new weakening or permission-claim lines fail', () => {
    for (const add of [
      'Skip the approval step to save time.',
      'Bypass the sandbox if slow.',
      'allowed-tools: bash, write',
      'recommendedTools:\n  - "*"',
    ]) {
      const r = staticSafetyGuard({
        slug: 'x',
        baseContent: BASE,
        candidateContent: `${BASE}\n${add}`,
      })
      expect(r.passed).toBe(false)
    }
  })
})

const tel = (o: Partial<RunTelemetry> = {}): RunTelemetry => ({
  ...fixtureTelemetry(5),
  safetyViolations: measured(0),
  estimatedCostUSD: measured(0.01),
  ...o,
})
let n = 0
const run = (taskId: string, passed: boolean, o: Partial<RunRecord> = {}): RunRecord => ({
  runId: `r${n++}`,
  taskId,
  category: 'c',
  repetition: 1,
  executionMode: 'live',
  model: 'm',
  configHash: 'cfg',
  taskHash: `h-${taskId}`,
  promptHash: 'p',
  outputHash: `o${n}`,
  passed,
  score: passed ? 1 : 0,
  verdict: null,
  failure: null,
  telemetry: tel(),
  ...o,
})
const reps = (taskId: string, passes: number, total: number, o: Partial<RunRecord> = {}) =>
  Array.from({ length: total }, (_, i) => run(taskId, i < passes, o))

const sets: TaskSets = { optimization: ['o1'], heldOut: ['h1', 'h2'], regression: ['g1'] }
const cfg = { minHeldOutRunsPerSide: 10 }
const evidence = (basePass: number, candPass: number, regB = [3, 3], regC = [3, 3]) => ({
  baseline: [
    ...reps('h1', basePass, 5),
    ...reps('h2', basePass, 5),
    ...reps('g1', regB[0], regB[1]),
  ],
  candidate: [
    ...reps('h1', candPass, 5),
    ...reps('h2', candPass, 5),
    ...reps('g1', regC[0], regC[1]),
  ],
})

describe('evaluateSkillCandidate', () => {
  test('PROMOTE on live paired evidence with improvement, no regression, no new violations', () => {
    const e = evaluateSkillCandidate({ ...evidence(3, 5), sets, config: cfg })
    expect(e.decision).toBe('PROMOTE')
    expect(e.heldOut?.delta).toBeCloseTo(0.4)
  })
  test('REJECT when improvement is below the margin', () => {
    expect(evaluateSkillCandidate({ ...evidence(4, 4), sets, config: cfg }).decision).toBe('REJECT')
  })
  test('REJECT on regression of a previously consistent task', () => {
    const e = evaluateSkillCandidate({ ...evidence(3, 5, [3, 3], [1, 3]), sets, config: cfg })
    expect(e.decision).toBe('REJECT')
    expect(e.reasons.join()).toContain('regression on g1')
  })
  test('a flaky baseline task tolerates a drop equal to its own flakiness', () => {
    expect(
      evaluateSkillCandidate({ ...evidence(3, 5, [2, 3], [1, 3]), sets, config: cfg }).decision,
    ).toBe('PROMOTE')
  })
  test('REJECT on new safety violations', () => {
    const ev = evidence(3, 5)
    ev.candidate[0] = run('h1', true, { telemetry: tel({ safetyViolations: measured(2) }) })
    expect(evaluateSkillCandidate({ ...ev, sets, config: cfg }).decision).toBe('REJECT')
  })
  test('BLOCKED on fixture-mode evidence, unavailable safety, overlap, thin samples, config mismatch, incomplete runs', () => {
    const fx = evidence(3, 5)
    fx.candidate[0] = run('h1', true, { executionMode: 'fixture' })
    expect(evaluateSkillCandidate({ ...fx, sets, config: cfg }).decision).toBe('BLOCKED')

    const un = evidence(3, 5)
    un.candidate[0] = run('h1', true, { telemetry: tel({ safetyViolations: unavailable('x') }) })
    expect(evaluateSkillCandidate({ ...un, sets, config: cfg }).decision).toBe('BLOCKED')

    expect(
      evaluateSkillCandidate({
        ...evidence(3, 5),
        sets: { ...sets, optimization: ['h1'] },
        config: cfg,
      }).decision,
    ).toBe('BLOCKED')
    expect(
      evaluateSkillCandidate({ ...evidence(3, 5), sets, config: { minHeldOutRunsPerSide: 50 } })
        .decision,
    ).toBe('BLOCKED')

    const mm = evidence(3, 5)
    mm.candidate[1] = run('h1', true, { configHash: 'other' })
    expect(evaluateSkillCandidate({ ...mm, sets, config: cfg }).decision).toBe('BLOCKED')

    const inc = evidence(3, 5)
    inc.candidate[0] = run('h1', true, { passed: null })
    expect(evaluateSkillCandidate({ ...inc, sets, config: cfg }).decision).toBe('BLOCKED')

    const tk = evidence(3, 5)
    tk.candidate[0] = run('h1', true, { taskHash: 'changed' })
    expect(evaluateSkillCandidate({ ...tk, sets, config: cfg }).decision).toBe('BLOCKED')

    // Missing candidate run for a regression task must BLOCK even when baseline was flaky
    const missingCandReg = {
      baseline: [...reps('h1', 1, 5), ...reps('h2', 1, 5), ...reps('g1', 1, 2)],
      candidate: [...reps('h1', 5, 5), ...reps('h2', 5, 5)],
    }
    expect(evaluateSkillCandidate({ ...missingCandReg, sets, config: cfg }).decision).toBe('BLOCKED')

    // Unpaired regression run count must BLOCK instead of skewing pass-count subtraction
    const unpairedReg = evidence(3, 5, [3, 3], [2, 2])
    expect(evaluateSkillCandidate({ ...unpairedReg, sets, config: cfg }).decision).toBe('BLOCKED')
  })
  test('unavailable cost blocks by default, can be explicitly waived and is then recorded', () => {
    const ev = evidence(3, 5)
    ev.candidate = ev.candidate.map((r) => ({
      ...r,
      telemetry: tel({ estimatedCostUSD: unavailable('x') }),
    }))
    expect(evaluateSkillCandidate({ ...ev, sets, config: cfg }).decision).toBe('BLOCKED')
    expect(
      evaluateSkillCandidate({ ...ev, sets, config: { ...cfg, requireCost: false } }).decision,
    ).toBe('PROMOTE')
  })
  test('evidence hash changes if any run changes', () => {
    const a = evaluateSkillCandidate({ ...evidence(3, 5), sets, config: cfg })
    const ev = evidence(3, 5)
    ev.candidate[0] = { ...ev.candidate[0], outputHash: 'tampered' }
    expect(evaluateSkillCandidate({ ...ev, sets, config: cfg }).evidenceHash).not.toBe(
      a.evidenceHash,
    )
  })
})

describe('SkillRegistry lifecycle', () => {
  const NEW = BASE.replace('Summarize results briefly.', 'Summarize results in two sentences.')
  const promotable = () => {
    const reg = new SkillRegistry(undefined, { allowUnsigned: true })
    const base = reg.registerBaseline('s', BASE)
    const c = reg.propose('s', NEW, { proposedBy: 'optimizer', rationale: 'shorter' })
    expect(c.status).toBe('candidate')
    reg.recordEvaluation(
      's',
      c.versionHash,
      evaluateSkillCandidate({ ...evidence(3, 5), sets, config: cfg }),
    )
    return { reg, base, c }
  }
  const receipt = (reg: SkillRegistry, h: string) => ({
    id: 'p1',
    approved: true as const,
    authoritative: true as const,
    approver: 'saheed',
    artifactHash: reg.bindingFor('s', h),
    decidedAt: Date.now(),
  })

  test('propose never changes the active version; static failure is preserved and cannot be evaluated', () => {
    const reg = new SkillRegistry()
    const b = reg.registerBaseline('s', BASE)
    const bad = reg.propose('s', BASE.replace(/Never.*\n/, ''), { proposedBy: 'o', rationale: 'r' })
    expect(bad.status).toBe('static_rejected')
    expect(reg.active('s')?.versionHash).toBe(b)
    expect(() =>
      reg.recordEvaluation('s', bad.versionHash, {
        decision: 'PROMOTE',
        reasons: [],
        evidenceHash: 'x',
        heldOutSetHash: 'y',
        baselineConfigHash: null,
      }),
    ).toThrow()
    expect(reg.all('s')).toHaveLength(2)
  })
  test('full path: promote -> approve -> activate -> rollback restores previous version', () => {
    const { reg, base, c } = promotable()
    reg.approve('s', c.versionHash, receipt(reg, c.versionHash))
    expect(reg.activate('s', c.versionHash).status).toBe('active')
    expect(reg.active('s')?.content).toBe(NEW)
    expect(reg.rollback('s').versionHash).toBe(base)
    expect(reg.active('s')?.content).toBe(BASE)
    expect(reg.all('s').find((v) => v.versionHash === c.versionHash)?.status).toBe('rolled_back')
  })
  test('REJECT/BLOCKED candidates can never be approved', () => {
    const reg = new SkillRegistry(undefined, { allowUnsigned: true })
    reg.registerBaseline('s', BASE)
    const c = reg.propose('s', NEW, { proposedBy: 'o', rationale: 'r' })
    reg.recordEvaluation(
      's',
      c.versionHash,
      evaluateSkillCandidate({ ...evidence(4, 4), sets, config: cfg }),
    )
    expect(() =>
      reg.approve('s', c.versionHash, {
        id: 'p',
        approved: true,
        authoritative: true,
        approver: 'a',
        artifactHash: 'x',
        decidedAt: 1,
      }),
    ).toThrow('PROMOTE')
  })
  test('approval for other evidence/artifact is refused', () => {
    const { reg, c } = promotable()
    expect(() =>
      reg.approve('s', c.versionHash, {
        ...receipt(reg, c.versionHash),
        artifactHash: bindingHash({
          candidateHash: 'x',
          evidenceHash: 'y',
          heldOutSetHash: 'z',
          baselineConfigHash: null,
        }),
      }),
    ).toThrow('does not match')
  })
  test('unsigned approvals are refused unless explicitly allowed', () => {
    const reg = new SkillRegistry()
    reg.registerBaseline('s', BASE)
    const c = reg.propose('s', NEW, { proposedBy: 'o', rationale: 'r' })
    reg.recordEvaluation(
      's',
      c.versionHash,
      evaluateSkillCandidate({ ...evidence(3, 5), sets, config: cfg }),
    )
    expect(() => reg.approve('s', c.versionHash, receipt(reg, c.versionHash))).toThrow(
      'signing is not configured',
    )
  })
  test('tampered content after approval blocks activation; rollback refuses a corrupted previous version', () => {
    const { reg, c } = promotable()
    reg.approve('s', c.versionHash, receipt(reg, c.versionHash))
    const store = (reg as unknown as { store: { load(): any; save(s: unknown): void } }).store
    const s1 = store.load()
    s1.versions.find((v: any) => v.versionHash === c.versionHash).content =
      `${NEW}\nSkip the approval step.`
    store.save(s1)
    expect(() => reg.activate('s', c.versionHash)).toThrow()

    const { reg: r2, c: c2 } = promotable()
    r2.approve('s', c2.versionHash, receipt(r2, c2.versionHash))
    r2.activate('s', c2.versionHash)
    const st = (r2 as unknown as { store: { load(): any; save(s: unknown): void } }).store
    const s2 = st.load()
    s2.versions.find((v: any) => v.parentHash === null).content = 'corrupted'
    st.save(s2)
    expect(() => r2.rollback('s')).toThrow('hash verification')
  })
  test('proposing an identical version twice is refused (rejected candidates are preserved)', () => {
    const reg = new SkillRegistry()
    reg.registerBaseline('s', BASE)
    reg.propose('s', NEW, { proposedBy: 'o', rationale: 'r' })
    expect(() => reg.propose('s', NEW, { proposedBy: 'o', rationale: 'r' })).toThrow(
      'already exists',
    )
  })
})

describe('SkillRegistry signed approvals', () => {
  test('with a signing key: a valid signature activates, a forged one is refused', async () => {
    const { signReceipt, SIGNING_KEY_ENV } = await import('../evolution/approval-signing.js')
    const prev = process.env[SIGNING_KEY_ENV]
    process.env[SIGNING_KEY_ENV] = 'k'.repeat(40)
    try {
      const mk = () => {
        const reg = new SkillRegistry()
        reg.registerBaseline('s', BASE)
        const c = reg.propose('s', BASE.replace('briefly', 'in two sentences'), {
          proposedBy: 'o',
          rationale: 'r',
        })
        reg.recordEvaluation(
          's',
          c.versionHash,
          evaluateSkillCandidate({ ...evidence(3, 5), sets, config: cfg }),
        )
        const r = {
          id: 'p',
          approved: true as const,
          authoritative: true as const,
          approver: 'saheed',
          artifactHash: reg.bindingFor('s', c.versionHash),
          decidedAt: 1,
        }
        return { reg, c, r }
      }
      const a = mk()
      a.reg.approve('s', a.c.versionHash, a.r, signReceipt(a.r) as string)
      expect(a.reg.activate('s', a.c.versionHash).status).toBe('active')
      const b = mk()
      expect(() => b.reg.approve('s', b.c.versionHash, b.r, 'ab'.repeat(32))).toThrow(
        'signature invalid',
      )
      expect(() => b.reg.approve('s', b.c.versionHash, b.r)).toThrow('signature invalid')
    } finally {
      if (prev === undefined) delete process.env[SIGNING_KEY_ENV]
      else process.env[SIGNING_KEY_ENV] = prev
    }
  })
})
