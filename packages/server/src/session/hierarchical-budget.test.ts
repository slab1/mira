import { describe, expect, test } from 'bun:test'
import { HierarchicalBudgetManager } from './hierarchical-budget.js'

describe('HierarchicalBudgetManager (Gap 32)', () => {
  test('enforces nested session, project, and global cost caps and captures snapshot on breach', async () => {
    const snapshots: string[] = []
    const mgr = new HierarchicalBudgetManager({
      sessionMaxCostUSD: 2.0,
      projectMaxCostUSD: 3.0,
      globalMaxCostUSD: 4.0,
      onSnapshot: async (alert) => {
        const ref = `snap_${alert.scope}_${alert.sessionId}`
        snapshots.push(ref)
        return ref
      },
    })

    // Session 1 spends $1.50 (allowed)
    expect(
      (await mgr.recordUsage({ sessionId: 's1', projectId: 'p1', tokens: 1000, costUSD: 1.5 }))
        .allowed,
    ).toBe(true)

    // Session 2 in same project spends $1.75 -> project total = $3.25 (> $3.00 project cap!)
    const projBreach = await mgr.recordUsage({
      sessionId: 's2',
      projectId: 'p1',
      tokens: 1000,
      costUSD: 1.75,
    })
    expect(projBreach.allowed).toBe(false)
    expect(projBreach.alert?.scope).toBe('project')
    expect(projBreach.alert?.reason).toBe('cost_cap_exceeded')
    expect(projBreach.alert?.snapshotRef).toBe('snap_project_s2')
    expect(snapshots.length).toBe(1)

    // Subsequent step remains blocked until user approval
    expect(mgr.checkCanProceed('s2').allowed).toBe(false)
    mgr.approveIntervention('s2', { grantCostUSD: 5.0 })
    expect(mgr.checkCanProceed('s2').allowed).toBe(true)
  })

  test('halts unbounded recursion depth and stalled identical error retries', async () => {
    const mgr = new HierarchicalBudgetManager({
      maxRecursionDepth: 2,
      maxNoProgressRetries: 3,
    })

    expect((await mgr.enterRecursion('s-rec', 'p1')).allowed).toBe(true)
    expect((await mgr.enterRecursion('s-rec', 'p1')).allowed).toBe(true)
    const depthBreach = await mgr.enterRecursion('s-rec', 'p1')
    expect(depthBreach.allowed).toBe(false)
    expect(depthBreach.alert?.scope).toBe('recursion')
    expect(depthBreach.alert?.reason).toBe('max_recursion_depth')

    mgr.approveIntervention('s-rec', { resetRecursionDepth: true })
    expect(mgr.checkCanProceed('s-rec').allowed).toBe(true)

    // Stalled error loop detection
    expect(
      (await mgr.recordErrorSignature('s-loop', 'p1', 'TS2322: Type string not assignable')).allowed,
    ).toBe(true)
    expect(
      (await mgr.recordErrorSignature('s-loop', 'p1', 'TS2322: Type string not assignable')).allowed,
    ).toBe(true)
    const loopBreach = await mgr.recordErrorSignature(
      's-loop',
      'p1',
      'TS2322: Type string not assignable',
    )
    expect(loopBreach.allowed).toBe(false)
    expect(loopBreach.alert?.reason).toBe('stalled_retry_loop')
    expect(mgr.listPendingInterventions().length).toBe(1)
  })
})
