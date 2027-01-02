import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../storage/db.js'
import { createCodeGraph, parseGitNameStatus } from './index.js'
import type { SemanticVectorStoreAdapter } from './git-sync.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Git-Aware Incremental Indexing & Semantic GC (Gap 31)', () => {
  test('parseGitNameStatus parses modified, added, deleted, and renamed entries accurately', () => {
    const sample = [
      'M\tsrc/index.ts',
      'A\tsrc/new-feature.ts',
      'D\tsrc/legacy.ts',
      'R100\tsrc/old-name.ts\tsrc/new-name.ts',
    ].join('\n')

    expect(parseGitNameStatus(sample)).toEqual({
      modified: ['src/index.ts'],
      added: ['src/new-feature.ts'],
      deleted: ['src/legacy.ts'],
      renamed: [{ from: 'src/old-name.ts', to: 'src/new-name.ts' }],
    })
  })

  test('incrementally updates modified files, removes renamed/deleted symbols, and prunes orphaned vectors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-gitsync-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src'), { recursive: true })

    writeFileSync(join(dir, 'src/keep.ts'), 'export function stay() { return 1 }\n')
    writeFileSync(join(dir, 'src/old.ts'), 'export function obsoleteFn() { return 2 }\n')
    writeFileSync(join(dir, 'src/remove.ts'), 'export function deletedFn() { return 3 }\n')

    const db = createDatabase(':memory:')
    const graph = createCodeGraph({ db, rootDir: dir })
    await graph.buildGraph(dir)

    expect(graph.findSymbolDeclarations('obsoleteFn').length).toBe(1)
    expect(graph.findSymbolDeclarations('deletedFn').length).toBe(1)

    // Mock semantic vector store tracking source paths
    const vectors = new Set(['src/keep.ts', 'src/old.ts', 'src/remove.ts', 'src/ghost.ts'])
    const vectorAdapter: SemanticVectorStoreAdapter = {
      deleteBySourcePaths(paths) {
        let removed = 0
        for (const p of paths) {
          if (vectors.delete(p)) removed++
        }
        return removed
      },
      listSourcePaths: () => [...vectors],
    }

    // Mutate disk: modify keep.ts, rename old.ts -> renamed.ts, delete remove.ts
    writeFileSync(join(dir, 'src/keep.ts'), 'export function stayUpdated() { return 10 }\n')
    unlinkSync(join(dir, 'src/old.ts'))
    writeFileSync(join(dir, 'src/renamed.ts'), 'export function freshFn() { return 20 }\n')
    unlinkSync(join(dir, 'src/remove.ts'))

    const syncRes = await graph.syncIncremental({
      cwd: dir,
      vectorStore: vectorAdapter,
      changes: {
        modified: ['src/keep.ts'],
        added: [],
        deleted: ['src/remove.ts'],
        renamed: [{ from: 'src/old.ts', to: 'src/renamed.ts' }],
      },
    })

    expect(syncRes.reindexed.sort()).toEqual(['src/keep.ts', 'src/renamed.ts'])
    expect(syncRes.deleted.sort()).toEqual(['src/old.ts', 'src/remove.ts'])
    expect(syncRes.vectorsPruned).toBe(2)

    // Verify stale symbols vanished and new symbols exist
    expect(graph.findSymbolDeclarations('stay').length).toBe(0)
    expect(graph.findSymbolDeclarations('stayUpdated').length).toBe(1)
    expect(graph.findSymbolDeclarations('obsoleteFn').length).toBe(0)
    expect(graph.findSymbolDeclarations('deletedFn').length).toBe(0)
    expect(graph.findSymbolDeclarations('freshFn').length).toBe(1)

    // Orphan GC sweep catches vector entry for non-existent src/ghost.ts
    const gcRes = await graph.gcOrphanedNodes({ cwd: dir, vectorStore: vectorAdapter })
    expect(gcRes.orphanedFilesRemoved).toEqual(['src/ghost.ts'])
    expect(gcRes.vectorsPruned).toBe(1)
    expect(vectors.has('src/ghost.ts')).toBe(false)
    expect(vectors.has('src/keep.ts')).toBe(true)
  })
})
