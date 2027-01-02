import { describe, expect, test } from 'bun:test'
import {
  DeadlockCoordinator,
  DeadlockPreemptionError,
  findWaitForCycle,
} from './deadlock-detector.js'
import { CoordinationHub } from './coordination.js'

describe('Wait-For Graph Deadlock Detector & Preemption (Gap 26)', () => {
  test('findWaitForCycle detects 2-node and 3-node cycles accurately', () => {
    const clean = new Map<string, Set<string>>([
      ['agent-a', new Set(['agent-b'])],
      ['agent-b', new Set(['agent-c'])],
    ])
    expect(findWaitForCycle(clean)).toBeNull()

    const cyclic = new Map<string, Set<string>>([
      ['agent-a', new Set(['agent-b'])],
      ['agent-b', new Set(['agent-c'])],
      ['agent-c', new Set(['agent-a'])],
    ])
    const cycle = findWaitForCycle(cyclic)
    expect(cycle).not.toBeNull()
    expect(cycle![0]).toBe(cycle![cycle!.length - 1])
    expect(cycle!.length).toBe(4)
  })

  test('detects A <-> B circular lock wait immediately and preempts lowest-priority victim with rollback', async () => {
    const detector = new DeadlockCoordinator()
    let lowPriorityRolledBack = false

    await detector.acquireLock('agent-high', 'fileA.ts', { priority: 10 })
    await detector.acquireLock('agent-low', 'fileB.ts', {
      priority: 1,
      onPreempt: () => {
        lowPriorityRolledBack = true
      },
    })

    // agent-low requests fileA.ts -> waits on agent-high
    const lowWait = detector.acquireLock('agent-low', 'fileA.ts', {
      priority: 1,
      waitTimeoutMs: 2_000,
    })

    // agent-high requests fileB.ts -> cycle! agent-low (priority 1) is preempted and releases fileB.ts,
    // allowing agent-high to acquire fileB.ts immediately without hanging.
    await detector.acquireLock('agent-high', 'fileB.ts', { priority: 10 })

    let capturedErr: unknown
    try {
      await lowWait
    } catch (err) {
      capturedErr = err
    }

    expect(capturedErr).toBeInstanceOf(DeadlockPreemptionError)
    expect((capturedErr as DeadlockPreemptionError).code).toBe('DEADLOCK_PREEMPTED')
    expect((capturedErr as DeadlockPreemptionError).victimId).toBe('agent-low')
    expect(lowPriorityRolledBack).toBe(true)

    const graph = detector.inspectGraph()
    expect(graph.cycle).toBeNull()
    expect(graph.activeLocks.map((l) => [l.resource, l.holder])).toEqual([
      ['fileA.ts', 'agent-high'],
      ['fileB.ts', 'agent-high'],
    ])
  })

  test('preempts with LOCK_STARVATION_TIMEOUT when holder stalls past deadline', async () => {
    const detector = new DeadlockCoordinator()
    let rolledBack = false

    await detector.acquireLock('holder', 'db.sqlite', { priority: 10 })

    let err: unknown
    try {
      await detector.acquireLock('starved-worker', 'db.sqlite', {
        priority: 1,
        waitTimeoutMs: 25,
        onPreempt: () => {
          rolledBack = true
        },
      })
    } catch (caught) {
      err = caught
    }

    expect(err).toBeInstanceOf(DeadlockPreemptionError)
    expect((err as DeadlockPreemptionError).code).toBe('LOCK_STARVATION_TIMEOUT')
    expect(rolledBack).toBe(true)
  })

  test('CoordinationHub.acquireDeadlockSafeLocks integrates wait-for protection with fencing tokens', async () => {
    const hub = new CoordinationHub()
    const res1 = await hub.acquireDeadlockSafeLocks('worker-1', ['src/a.ts', 'src/b.ts'], {
      priority: 5,
    })
    expect(res1.locked).toEqual(['src/a.ts', 'src/b.ts'])
    expect(res1.tokens['src/a.ts']).toBeGreaterThan(0)

    // Releasing lets worker-2 acquire seamlessly
    hub.releaseDeadlockSafeLocks('worker-1', ['src/a.ts', 'src/b.ts'])
    const res2 = await hub.acquireDeadlockSafeLocks('worker-2', ['src/a.ts'], { priority: 5 })
    expect(res2.locked).toEqual(['src/a.ts'])
    expect(res2.tokens['src/a.ts']).toBeGreaterThan(res1.tokens['src/a.ts']!)
  })
})
