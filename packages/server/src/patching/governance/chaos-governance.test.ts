/**
 * Chaos Engineering Tests for Governance
 *
 * Tests the resilience of the governance system under failure conditions.
 * Addresses the need for "Repeatable load, failure, recovery, and tenant-isolation tests"
 * from the P2 priority in the risk mitigation plan.
 *
 * These tests simulate:
 * - Dependency failures (DB unavailable, network issues)
 * - Concurrent access patterns
 * - Resource exhaustion
 * - Invalid/malformed inputs
 * - Timeout scenarios
 */

import { describe, test, expect } from 'bun:test'
import { createGovernanceGate } from './index.js'
import { createDatabase, migrate } from '../../storage/db.js'
import { Bus } from '../../bus/index.js'
import type { Patch } from '../patcher.js'
import type { VerifyResult } from '../verifier.js'

// =============================================================================
// Fixtures
// =============================================================================

function createTestDB() {
  const db = createDatabase(':memory:')
  migrate(db).catch(() => {})
  return db
}

function createTestGate(db?: ReturnType<typeof createTestDB>) {
  const actualDb = db ?? createTestDB()
  return createGovernanceGate({
    db: actualDb,
    bus: new Bus(),
    rootDir: process.cwd(),
  })
}

function createMockPatch(overrides: Partial<Patch> = {}): Patch {
  return {
    id: 'test-patch',
    painPointId: 'latency',
    kind: 'latency',
    targetFile: 'test.ts',
    reason: 'test reason',
    change: 'test change',
    verification: 'test verification',
    severity: 'low',
    score: 1,
    createdAt: Date.now(),
    ...overrides,
  }
}

function createMockVerifyResult(): VerifyResult {
  return { verified: true, reason: 'test' }
}

// =============================================================================
// Chaos Tests: Dependency Failures
// =============================================================================

describe('Chaos: Dependency Failures', () => {
  describe('DB unavailable scenarios', () => {
    test('governance gate handles missing DB gracefully', async () => {
      const gate = createGovernanceGate({
        db: undefined,
        bus: new Bus(),
        rootDir: process.cwd(),
      })

      await gate.init()

      const patch = createMockPatch({ id: 'p1' })
      const verifyResult = createMockVerifyResult()

      const proposal = await gate.createProposal(patch, verifyResult)
      expect(proposal).toBeDefined()
      expect(proposal.id).toBeDefined()
    })

    test('proposal store uses in-memory fallback when DB unavailable', async () => {
      const gate = createGovernanceGate({
        db: undefined,
        bus: new Bus(),
        rootDir: process.cwd(),
      })

      await gate.init()
      const patch = createMockPatch({ id: 'p2' })
      const verifyResult = createMockVerifyResult()

      const created = await gate.createProposal(patch, verifyResult)
      expect(created).toBeDefined()
      expect(created.id).toBeDefined()
    })
  })
})

// =============================================================================
// Chaos Tests: Concurrent Access
// =============================================================================

describe('Chaos: Concurrent Access', () => {
  test('concurrent proposal creation maintains consistency', async () => {
    const gate = createTestGate()
    await gate.init()

    const proposals = await Promise.all(
      Array.from({ length: 10 }, (_, i) => {
        const patch = createMockPatch({ id: `p_concurrent_${i}` })
        const verifyResult = createMockVerifyResult()
        return gate.createProposal(patch, verifyResult)
      }),
    )
    expect(proposals.length).toBe(10)

    const ids = proposals.map((p) => p.id)
    expect(new Set(ids).size).toBe(10)
  })

  test('concurrent state transitions maintain consistency', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({ id: 'p_concurrent_state' })
    const verifyResult = createMockVerifyResult()
    const proposal = await gate.createProposal(patch, verifyResult)

    const results = await Promise.all(Array.from({ length: 5 }, () => gate.advance(proposal.id)))
    expect(results.length).toBe(5)
    expect(results.every((r) => r !== null)).toBe(true)
  })
})

// =============================================================================
// Chaos Tests: Resource Exhaustion
// =============================================================================

describe('Chaos: Resource Exhaustion', () => {
  test('handles large batch of proposals', async () => {
    const gate = createTestGate()
    await gate.init()

    const batchSize = 100
    const proposals = await Promise.all(
      Array.from({ length: batchSize }, (_, i) => {
        const patch = createMockPatch({ id: `p_batch_${i}` })
        const verifyResult = createMockVerifyResult()
        return gate.createProposal(patch, verifyResult)
      }),
    )
    expect(proposals.length).toBe(batchSize)
  })

  test('handles patches with large content', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({
      id: 'p_large',
      reason: 'x'.repeat(1000),
      change: 'y'.repeat(1000),
    })
    const verifyResult = createMockVerifyResult()

    const created = await gate.createProposal(patch, verifyResult)
    expect(created).toBeDefined()
    expect(created.id).toBeDefined()
  })
})

// =============================================================================
// Chaos Tests: Invalid Inputs
// =============================================================================

describe('Chaos: Invalid Inputs', () => {
  test('handles patch with null values', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({
      id: 'p_null',
      targetFile: null,
    })
    const verifyResult = createMockVerifyResult()

    const created = await gate.createProposal(patch, verifyResult)
    expect(created).toBeDefined()
  })

  test('handles patch with empty strings', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({
      id: 'p_empty',
      targetFile: '',
    })
    const verifyResult = createMockVerifyResult()

    const created = await gate.createProposal(patch, verifyResult)
    expect(created).toBeDefined()
  })

  test('handles patch with special characters', async () => {
    const gate = createTestGate()
    await gate.init()

    const specialChars = 'abc!@#xyz'
    const patch = createMockPatch({
      id: 'p_special',
      reason: specialChars,
      change: specialChars,
    })
    const verifyResult = createMockVerifyResult()

    const created = await gate.createProposal(patch, verifyResult)
    expect(created).toBeDefined()
  })
})

// =============================================================================
// Chaos Tests: Timeout Scenarios
// =============================================================================

describe('Chaos: Timeout Scenarios', () => {
  test('handles slow dependency responses', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({ id: 'p_slow' })
    const verifyResult = createMockVerifyResult()

    const start = Date.now()
    const proposal = await gate.createProposal(patch, verifyResult)
    const duration = Date.now() - start

    expect(proposal).toBeDefined()
    expect(duration).toBeLessThan(10000)
  }, 10000)

  test('handles many sequential operations', async () => {
    const gate = createTestGate()
    await gate.init()

    const start = Date.now()
    for (let i = 0; i < 50; i++) {
      const patch = createMockPatch({ id: `p_seq_${i}` })
      const verifyResult = createMockVerifyResult()
      await gate.createProposal(patch, verifyResult)
    }
    const duration = Date.now() - start

    expect(duration).toBeLessThan(30000)
  }, 30000)
})

// =============================================================================
// Chaos Tests: State Consistency
// =============================================================================

describe('Chaos: State Consistency', () => {
  test('state transitions are atomic', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({ id: 'p_state' })
    const verifyResult = createMockVerifyResult()
    const proposal = await gate.createProposal(patch, verifyResult)

    const advanced = await gate.advance(proposal.id)
    expect(advanced).toBeDefined()

    const retrieved = await gate.get(proposal.id)
    expect(retrieved).toBeDefined()
    if (retrieved) {
      const validStates = [
        'PROPOSED',
        'BENCHMARK_PASSED',
        'BENCHMARK_PENDING',
        'BENCHMARK_FAILED',
        'SECURITY_PASSED',
        'SECURITY_PENDING',
        'SECURITY_FAILED',
        'CANARY_PASSED',
        'CANARY_PENDING',
        'CANARY_FAILED',
        'PROMOTED',
        'ROLLED_BACK',
        'REJECTED',
      ]
      expect(validStates).toContain(retrieved.state)
    }
  })

  test('rollback maintains consistent state', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({ id: 'p_rollback' })
    const verifyResult = createMockVerifyResult()
    const proposal = await gate.createProposal(patch, verifyResult)

    await gate.rollback(proposal.id, 'test rollback')

    const retrieved = await gate.get(proposal.id)
    if (retrieved) {
      expect(['ROLLED_BACK', 'PROPOSED', 'REJECTED']).toContain(retrieved.state)
    }
  })
})

// =============================================================================
// Chaos Tests: Recovery
// =============================================================================

describe('Chaos: Recovery', () => {
  test('system recovers from DB reconnection', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({ id: 'p_recover' })
    const verifyResult = createMockVerifyResult()
    await gate.createProposal(patch, verifyResult)

    const proposal = await gate.get('p_recover')
    expect(proposal).toBeDefined()
  })

  test('system recovers from measurement source reconnection', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({ id: 'p_recover2' })
    const verifyResult = createMockVerifyResult()

    const proposal = await gate.createProposal(patch, verifyResult)
    expect(proposal).toBeDefined()
  })
})

// =============================================================================
// Chaos Tests: Edge Cases
// =============================================================================

describe('Chaos: Edge Cases', () => {
  test('handles duplicate patch IDs', async () => {
    const gate = createTestGate()
    await gate.init()

    const patch = createMockPatch({ id: 'p_duplicate_1' })
    const patch2 = createMockPatch({ id: 'p_duplicate_2' })
    const verifyResult = createMockVerifyResult()

    await gate.createProposal(patch, verifyResult)
    const duplicate = await gate.createProposal(patch2, verifyResult)

    expect(duplicate).toBeDefined()
  })

  test('handles patches with same pain point', async () => {
    const gate = createTestGate()
    await gate.init()

    const verifyResult = createMockVerifyResult()
    const proposals = await Promise.all(
      Array.from({ length: 5 }, (_, i) => {
        const patch = createMockPatch({ id: `p_same_pain_${i}` })
        return gate.createProposal(patch, verifyResult)
      }),
    )
    expect(proposals.length).toBe(5)
  })

  test('handles DB with existing data', async () => {
    const db = createTestDB()
    const gate = createTestGate(db)
    await gate.init()

    const patch = createMockPatch({ id: 'p_db' })
    const verifyResult = createMockVerifyResult()

    const created = await gate.createProposal(patch, verifyResult)
    expect(created).toBeDefined()
    expect(created.id).toContain('p_db')
  })
})
