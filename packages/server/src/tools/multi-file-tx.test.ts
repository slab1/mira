import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MultiFileTransactionEngine } from './multi-file-tx.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Transactional Multi-File AST Engine (Gap 42)', () => {
  test('commits multi-file edits atomically on success and rolls back on syntax errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-mftx-'))
    tempDirs.push(dir)

    const fileA = join(dir, 'a.ts')
    const fileB = join(dir, 'b.ts')
    writeFileSync(fileA, 'export const a = 1\n', 'utf8')
    writeFileSync(fileB, 'export const b = 2\n', 'utf8')

    const tx = new MultiFileTransactionEngine()
    tx.stageEdit(fileA, 'export const a = 100\n')
    tx.stageEdit(fileB, 'export const b = 200\n')

    const res = tx.commitTransaction()
    expect(res.ok).toBe(true)
    expect(res.committedFiles).toBe(2)
    expect(readFileSync(fileA, 'utf8')).toContain('100')
    expect(readFileSync(fileB, 'utf8')).toContain('200')

    // Test rollback on syntax error
    const txFail = new MultiFileTransactionEngine()
    txFail.stageEdit(fileA, 'export const a = 999\n')
    txFail.stageEdit(fileB, 'export const b = {{{ syntax error\n')

    const failRes = txFail.commitTransaction()
    expect(failRes.ok).toBe(false)
    expect(failRes.errors.length).toBeGreaterThan(0)
    // File A should remain unchanged due to rollback
    expect(readFileSync(fileA, 'utf8')).toContain('100')
  })
})
