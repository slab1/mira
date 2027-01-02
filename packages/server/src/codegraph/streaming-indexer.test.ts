import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AstNodeCache, streamChunkedAstIndex } from './streaming-indexer.js'
import type { ParsedFile } from './parser.js'

const tempDirs: string[] = []
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'mira-stream-ast-'))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('streaming-indexer (Gap 24)', () => {
  test('AstNodeCache enforces maxEntries and maxBytes LRU eviction plus SHA-256 invalidation', () => {
    const cache = new AstNodeCache(2, 10_000)
    const mk = (path: string): ParsedFile => ({
      path,
      symbols: [{ name: 'fn', kind: 'function', line: 1, isExported: true, signature: 'function fn()' }],
      imports: [],
      calls: [],
    })

    cache.set('a.ts', 'sha-a1', mk('a.ts'))
    cache.set('b.ts', 'sha-b1', mk('b.ts'))
    expect(cache.get('a.ts', 'sha-a1')).toBeDefined() // promotes a.ts
    cache.set('c.ts', 'sha-c1', mk('c.ts')) // evicts b.ts

    expect(cache.get('b.ts', 'sha-b1')).toBeUndefined()
    expect(cache.get('a.ts', 'sha-a1')).toBeDefined()
    expect(cache.get('a.ts', 'sha-a2')).toBeUndefined() // invalidates on hash mismatch
    expect(cache.stats().evictions).toBeGreaterThanOrEqual(1)
  })

  test('streams files in bounded chunks, skips oversized files, and trims cache under heap watermark pressure', async () => {
    const dir = makeTmp()
    mkdirSync(join(dir, 'src'), { recursive: true })
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(dir, `src/mod${i}.ts`), `export function fn${i}() { return ${i} }\n`)
    }
    writeFileSync(join(dir, 'src/huge.ts'), 'export const big = "' + 'x'.repeat(5_000) + '";\n')

    const cache = new AstNodeCache(50, 1024 * 1024)
    const chunkSizes: number[] = []
    let simulatedHeap = 100 * 1024 * 1024

    const stats1 = await streamChunkedAstIndex({
      rootDir: dir,
      chunkSize: 2,
      maxFileBytes: 2_000,
      maxHeapUsedBytes: 200 * 1024 * 1024,
      cache,
      getHeapUsedBytes: () => simulatedHeap,
      onChunk(parsed) {
        chunkSizes.push(parsed.length)
      },
    })

    expect(stats1.filesIndexed).toBe(5)
    expect(stats1.filesSkippedLarge).toBe(1)
    expect(chunkSizes).toEqual([2, 2, 1])
    expect(stats1.cacheHits).toBe(0)

    // Second pass hits warm LRU cache, then heap watermark pressure triggers trimming
    simulatedHeap = 250 * 1024 * 1024
    const stats2 = await streamChunkedAstIndex({
      rootDir: dir,
      chunkSize: 3,
      maxFileBytes: 2_000,
      maxHeapUsedBytes: 200 * 1024 * 1024,
      cache,
      getHeapUsedBytes: () => simulatedHeap,
    })

    expect(stats2.filesIndexed).toBe(5)
    expect(stats2.heapPressureEvictions).toBeGreaterThan(0)
  })
})
