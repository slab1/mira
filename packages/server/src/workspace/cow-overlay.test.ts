import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CopyOnWriteOverlayFS } from './cow-overlay.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Copy-on-Write Virtual File System Overlays (Gap 36)', () => {
  test('isolates parallel session fork edits in memory overlay and merges atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-cow-'))
    tempDirs.push(dir)

    writeFileSync(join(dir, 'shared.ts'), 'export const version = 1\n', 'utf8')

    const overlay = new CopyOnWriteOverlayFS(dir)

    // Read base file through overlay
    expect(overlay.readText('shared.ts')).toContain('version = 1')

    // Mutate file inside overlay (CoW write)
    overlay.writeText('shared.ts', 'export const version = 2 — updated in fork\n')
    overlay.writeText('new-feature.ts', 'export const feature = true\n')

    // Base file on disk remains completely untouched!
    expect(readFileSync(join(dir, 'shared.ts'), 'utf8')).toContain('version = 1')
    expect(existsSync(join(dir, 'new-feature.ts'))).toBe(false)

    // Overlay reads return updated fork state
    expect(overlay.readText('shared.ts')).toContain('version = 2')
    expect(overlay.readText('new-feature.ts')).toContain('feature = true')

    // Commit merge writes overlay delta atomically to base workspace
    const res = overlay.commitMerge()
    expect(res.committedFiles).toBe(2)

    expect(readFileSync(join(dir, 'shared.ts'), 'utf8')).toContain('version = 2')
    expect(readFileSync(join(dir, 'new-feature.ts'), 'utf8')).toContain('feature = true')
  })
})
