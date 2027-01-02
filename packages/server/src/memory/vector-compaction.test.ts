import { describe, expect, test } from 'bun:test'
import { VectorIndexCompactor } from './vector-compaction.js'

describe('Automated Vector Index Compaction & Hybrid Search (Gap 43)', () => {
  test('detects fragmentation, purges soft-deleted records on compaction, and ranks via hybrid search', () => {
    const compactor = new VectorIndexCompactor({ compactionThreshold: 0.3 })

    compactor.insert({
      id: 'v1',
      sourcePath: 'src/a.ts',
      vector: new Float32Array([1.0, 0.0, 0.0]),
      text: 'authentication jwt verification middleware',
    })
    compactor.insert({
      id: 'v2',
      sourcePath: 'src/b.ts',
      vector: new Float32Array([0.0, 1.0, 0.0]),
      text: 'database sqlite migration runner',
    })
    compactor.insert({
      id: 'v3',
      sourcePath: 'src/c.ts',
      vector: new Float32Array([0.0, 0.0, 1.0]),
      text: 'obsolete old deprecated module',
    })

    // Soft delete v3 to trigger fragmentation
    compactor.markDeleted('v3')
    expect(compactor.shouldCompact()).toBe(true)

    const searchRes = compactor.hybridSearch('sqlite database migration', new Float32Array([0.0, 1.0, 0.0]), 2)
    expect(searchRes.length).toBe(2)
    expect(searchRes[0]?.record.id).toBe('v2')
    // v3 should have been purged during compaction
    expect(compactor.hybridSearch('deprecated', new Float32Array([0.0, 0.0, 1.0]), 5).some((r) => r.record.id === 'v3')).toBe(false)
  })
})
