import { describe, test, expect, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  atomicWriteFile,
  executeAtomicFileTransaction,
  FileTransaction,
} from './atomic-tx.js'

const tempDirs: string[] = []
function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mira-atomic-tx-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

describe('atomic-tx (Gap 10)', () => {
  test('commits multi-file writes and deletes atomically and leaves no staging dir', async () => {
    const ws = makeWorkspace()
    writeFileSync(join(ws, 'keep.ts'), 'old-keep', 'utf-8')
    writeFileSync(join(ws, 'remove.ts'), 'bye', 'utf-8')

    const res = await new FileTransaction({ workspaceRoot: ws })
      .write('keep.ts', 'new-keep')
      .write('nested/created.ts', 'hello')
      .delete('remove.ts')
      .commit()

    expect(res.ok).toBe(true)
    expect(res.rolledBack).toBe(false)
    expect(readFileSync(join(ws, 'keep.ts'), 'utf-8')).toBe('new-keep')
    expect(readFileSync(join(ws, 'nested/created.ts'), 'utf-8')).toBe('hello')
    expect(existsSync(join(ws, 'remove.ts'))).toBe(false)
    expect(existsSync(join(ws, '.mira-tx'))).toBe(false)
  })

  test('aborts cleanly on guardrail failure without mutating any live file', async () => {
    const ws = makeWorkspace()
    writeFileSync(join(ws, 'a.ts'), 'orig-a', 'utf-8')
    writeFileSync(join(ws, 'b.ts'), 'orig-b', 'utf-8')

    const res = await executeAtomicFileTransaction(
      [
        { kind: 'write', path: 'a.ts', content: 'mutated-a' },
        { kind: 'write', path: 'b.ts', content: 'FORBIDDEN_SECRET' },
        { kind: 'write', path: 'c.ts', content: 'new-c' },
      ],
      {
        workspaceRoot: ws,
        guardrailCheck: (staged) => {
          for (const s of staged) {
            if (s.stagedPath && readFileSync(s.stagedPath, 'utf-8').includes('FORBIDDEN_SECRET')) {
              return { ok: false, reason: `Secret blocked in ${s.relativePath}` }
            }
          }
          return { ok: true }
        },
      },
    )

    expect(res.ok).toBe(false)
    expect(res.phase).toBe('guardrail')
    expect(readFileSync(join(ws, 'a.ts'), 'utf-8')).toBe('orig-a')
    expect(readFileSync(join(ws, 'b.ts'), 'utf-8')).toBe('orig-b')
    expect(existsSync(join(ws, 'c.ts'))).toBe(false)
    expect(existsSync(join(ws, '.mira-tx'))).toBe(false)
  })

  test('aborts cleanly on verification failure without mutating live files', async () => {
    const ws = makeWorkspace()
    writeFileSync(join(ws, 'index.ts'), 'export const v = 1\n', 'utf-8')

    const res = await executeAtomicFileTransaction(
      [{ kind: 'write', path: 'index.ts', content: 'export const v = (' }],
      {
        workspaceRoot: ws,
        verify: () => ({ ok: false, reason: 'syntax check failed' }),
      },
    )

    expect(res.ok).toBe(false)
    expect(res.phase).toBe('verify')
    expect(readFileSync(join(ws, 'index.ts'), 'utf-8')).toBe('export const v = 1\n')
  })

  test('rejects path traversal escaping workspace root', async () => {
    const ws = makeWorkspace()
    const res = await executeAtomicFileTransaction(
      [{ kind: 'write', path: '../escape.ts', content: 'nope' }],
      { workspaceRoot: ws },
    )
    expect(res.ok).toBe(false)
    expect(res.phase).toBe('validate')
  })

  test('rolls back already-swapped files if a later mutation fails during commit', async () => {
    const ws = makeWorkspace()
    writeFileSync(join(ws, 'first.ts'), 'original-first', 'utf-8')
    writeFileSync(join(ws, 'second.ts'), 'original-second', 'utf-8')

    // Simulate a failure mid-commit on the second file by replacing it with a non-empty dir
    // after verification? Simpler: trigger throw on second onBeforeSwap!
    let count = 0
    const res = await executeAtomicFileTransaction(
      [
        { kind: 'write', path: 'first.ts', content: 'new-first' },
        { kind: 'write', path: 'second.ts', content: 'new-second' },
      ],
      {
        workspaceRoot: ws,
        onBeforeSwap: () => {
          count++
          if (count === 2) throw new Error('disk swap failure simulated')
        },
      },
    )

    expect(res.ok).toBe(false)
    expect(res.phase).toBe('commit')
    expect(readFileSync(join(ws, 'first.ts'), 'utf-8')).toBe('original-first')
    expect(readFileSync(join(ws, 'second.ts'), 'utf-8')).toBe('original-second')
  })

  test('serializes concurrent overlapping transactions and atomicWriteFile leaves no temp files', async () => {
    const ws = makeWorkspace()
    const target = join(ws, 'shared.ts')
    await atomicWriteFile(target, 'init')
    expect(readdirSync(ws).filter((f) => f.startsWith('.mira-tmp-'))).toEqual([])

    const [r1, r2] = await Promise.all([
      executeAtomicFileTransaction([{ kind: 'write', path: 'shared.ts', content: 'tx-1' }], {
        workspaceRoot: ws,
      }),
      executeAtomicFileTransaction([{ kind: 'write', path: 'shared.ts', content: 'tx-2' }], {
        workspaceRoot: ws,
      }),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(['tx-1', 'tx-2']).toContain(readFileSync(target, 'utf-8'))
  })
})
