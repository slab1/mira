import { describe, expect, test, afterEach } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createFileWriteSagaStep,
  findIncompleteSagas,
  InMemorySagaLogStore,
  JsonlSagaLogStore,
  SagaCoordinator,
} from './saga-coordinator.js'

const tempDirs: string[] = []
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'mira-saga-'))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

describe('SagaCoordinator (Gap 15)', () => {
  test('commits all steps in order and logs WAL commit without compensating', async () => {
    const store = new InMemorySagaLogStore()
    const coordinator = new SagaCoordinator({ logStore: store })
    const trace: string[] = []

    const res = await coordinator.execute([
      {
        id: 'step-1',
        name: 'create-row',
        async execute(ctx) {
          trace.push('exec-1')
          ctx.state.rowId = 42
          return 42
        },
        async compensate() {
          trace.push('comp-1')
        },
      },
      {
        id: 'step-2',
        name: 'call-api',
        async execute(ctx) {
          trace.push(`exec-2:${ctx.state.rowId}`)
          return 'ok'
        },
        async compensate() {
          trace.push('comp-2')
        },
      },
    ])

    expect(res.ok).toBe(true)
    expect(res.status).toBe('committed')
    expect(res.completedSteps).toEqual(['step-1', 'step-2'])
    expect(res.compensatedSteps).toEqual([])
    expect(trace).toEqual(['exec-1', 'exec-2:42'])
    expect(findIncompleteSagas(store)).toEqual([])
  })

  test('rolls back completed steps in strict LIFO order on mid-chain failure', async () => {
    const store = new InMemorySagaLogStore()
    const coordinator = new SagaCoordinator({ logStore: store, compensationRetryBaseMs: 0 })
    const trace: string[] = []

    const res = await coordinator.execute([
      {
        id: 's1',
        name: 'first',
        async execute() {
          trace.push('exec-1')
          return 'r1'
        },
        async compensate(r) {
          trace.push(`comp-1:${r}`)
        },
      },
      {
        id: 's2',
        name: 'second',
        async execute() {
          trace.push('exec-2')
          return 'r2'
        },
        async compensate(r) {
          trace.push(`comp-2:${r}`)
        },
      },
      {
        id: 's3',
        name: 'boom',
        async execute() {
          trace.push('exec-3')
          throw new Error('upstream timeout')
        },
      },
    ])

    expect(res.ok).toBe(false)
    expect(res.status).toBe('rolled_back')
    expect(res.failedStepId).toBe('s3')
    expect(res.compensatedSteps).toEqual(['s2', 's1'])
    expect(res.compensationFailures).toEqual([])
    expect(trace).toEqual(['exec-1', 'exec-2', 'exec-3', 'comp-2:r2', 'comp-1:r1'])
    expect(findIncompleteSagas(store)).toEqual([])
  })

  test('retries transient compensation errors and continues remaining rollbacks on permanent failure', async () => {
    const coordinator = new SagaCoordinator({ compensationRetryBaseMs: 0 })
    let s1Attempts = 0
    let s2Attempts = 0

    const res = await coordinator.execute([
      {
        id: 's1',
        name: 'flaky-comp',
        maxCompensationRetries: 2,
        async execute() {
          return true
        },
        async compensate() {
          s1Attempts++
          if (s1Attempts < 2) throw new Error('transient')
        },
      },
      {
        id: 's2',
        name: 'broken-comp',
        maxCompensationRetries: 1,
        async execute() {
          return true
        },
        async compensate() {
          s2Attempts++
          throw new Error('permanent')
        },
      },
      {
        id: 's3',
        name: 'fail',
        async execute() {
          throw new Error('step 3 failed')
        },
      },
    ])

    expect(res.ok).toBe(false)
    expect(res.status).toBe('rollback_partial')
    expect(s2Attempts).toBe(2)
    expect(s1Attempts).toBe(2)
    expect(res.compensatedSteps).toEqual(['s1'])
    expect(res.compensationFailures.length).toBe(1)
    expect(res.compensationFailures[0]!.stepId).toBe('s2')
  })

  test('restores overwritten files and deletes newly created files on rollback', async () => {
    const ws = makeTmp()
    const existingFile = join(ws, 'existing.txt')
    const newFile = join(ws, 'created.txt')
    writeFileSync(existingFile, 'ORIGINAL', 'utf8')

    const coordinator = new SagaCoordinator({ compensationRetryBaseMs: 0 })
    const res = await coordinator.execute([
      createFileWriteSagaStep({
        id: 'mod-existing',
        workspaceRoot: ws,
        path: existingFile,
        content: 'MUTATED',
      }),
      createFileWriteSagaStep({
        id: 'create-new',
        workspaceRoot: ws,
        path: newFile,
        content: 'TEMP',
      }),
      {
        id: 'remote-fail',
        name: 'external-api',
        async execute() {
          throw new Error('HTTP 503')
        },
      },
    ])

    expect(res.ok).toBe(false)
    expect(res.status).toBe('rolled_back')
    expect(readFileSync(existingFile, 'utf8')).toBe('ORIGINAL')
    expect(existsSync(newFile)).toBe(false)
  })

  test('detects incomplete sagas from durable JSONL WAL after a simulated crash', () => {
    const dir = makeTmp()
    const wal = new JsonlSagaLogStore(join(dir, 'saga.wal.jsonl'))
    wal.append({ sagaId: 'crash-1', type: 'saga_started', timestamp: 1 })
    wal.append({ sagaId: 'crash-1', type: 'step_completed', stepId: 'a', timestamp: 2 })
    wal.append({ sagaId: 'done-1', type: 'saga_started', timestamp: 3 })
    wal.append({ sagaId: 'done-1', type: 'saga_committed', timestamp: 4 })

    const incomplete = findIncompleteSagas(wal)
    expect(incomplete.length).toBe(1)
    expect(incomplete[0]!.sagaId).toBe('crash-1')
    expect(incomplete[0]!.completedSteps).toEqual(['a'])
  })
})
