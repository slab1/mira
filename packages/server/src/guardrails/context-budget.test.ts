import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  condenseContextChunks,
  deduplicateRepetitiveLines,
  detectMinifiedOrStuffedBlob,
  enforceSourceContextBudget,
} from './context-budget.js'
import { readTool } from '../tools/read.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Adversarial Context Budgeting & Compression Pipeline (Gap 28)', () => {
  test('detects and collapses single-line minified JS/CSS payloads within token budget', () => {
    const hugeBundle = 'var x=1;'.repeat(4_000) // ~32KB on a single line (~8k tokens)
    const detection = detectMinifiedOrStuffedBlob(hugeBundle)
    expect(detection.isMinified).toBe(true)

    const res = enforceSourceContextBudget(hugeBundle, {
      source: 'dist/bundle.min.js',
      maxTokens: 1_000,
    })
    expect(res.pruned).toBe(true)
    expect(res.finalTokens).toBeLessThanOrEqual(1_000)
    expect(res.content).toContain('MINIFIED_OR_GENERATED_BLOB_COLLAPSED')
  })

  test('detects and deduplicates repetitive line stuffing loops', () => {
    const loopSpam = Array.from({ length: 120 }, () => 'RETRY ERROR: identical repetitive padding line xyz').join('\n')
    const detection = detectMinifiedOrStuffedBlob(loopSpam)
    expect(detection.isRepetitiveStuffing).toBe(true)

    const dedup = deduplicateRepetitiveLines(loopSpam)
    expect(dedup.collapsedLines).toBeGreaterThan(100)
    expect(dedup.text).toContain('[repeated line(s) collapsed by context budgeter]')

    const res = enforceSourceContextBudget(loopSpam, {
      source: 'logs/spam.log',
      maxTokens: 400,
    })
    expect(res.pruned).toBe(true)
    expect(res.finalTokens).toBeLessThanOrEqual(400)
  })

  test('prunes oversized source with head+tail preservation and marker', () => {
    const lines = Array.from({ length: 600 }, (_, i) => `line-${i}: important trace data padding 1234567890`)
    lines[0] = 'HEAD_ANCHOR_START'
    lines[lines.length - 1] = 'TAIL_ANCHOR_END'
    const text = lines.join('\n')

    const res = enforceSourceContextBudget(text, {
      source: 'big.txt',
      maxTokens: 500,
      headRatio: 0.6,
    })
    expect(res.pruned).toBe(true)
    expect(res.finalTokens).toBeLessThanOrEqual(550)
    expect(res.content).toContain('HEAD_ANCHOR_START')
    expect(res.content).toContain('TAIL_ANCHOR_END')
    expect(res.content).toContain('CONTEXT_BUDGET_PRUNED')
  })

  test('condenseContextChunks enforces priority order, deduplication, and global budget', () => {
    const result = condenseContextChunks(
      [
        { id: 'c1', source: 'low.txt', priority: 1, content: 'low priority detail '.repeat(250) },
        { id: 'c2', source: 'high.ts', priority: 10, content: 'export const critical = true\n' },
        { id: 'c3', source: 'dup.ts', priority: 5, content: 'export const critical = true\n' },
        {
          id: 'c4',
          source: 'med.ts',
          priority: 5,
          content: Array.from(
            { length: 15 },
            (_, i) => `export const entry${i} = "medium source context line ${i} padding";`,
          ).join('\n'),
        },
      ],
      220,
      180,
    )

    expect(result.deduplicatedCount).toBe(1)
    expect(result.totalTokens).toBeLessThanOrEqual(220)
    expect(result.chunks[0]?.id).toBe('c2')
    expect(result.droppedCount).toBeGreaterThanOrEqual(1)
  })

  test('readTool leaves normal files untouched while collapsing minified DoS files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-read-budget-'))
    tempDirs.push(dir)

    const normalFile = join(dir, 'normal.ts')
    writeFileSync(normalFile, 'export const ok = 42\nconsole.log(ok)\n', 'utf8')

    const minFile = join(dir, 'dos.min.js')
    writeFileSync(minFile, 'function a(){return 1}'.repeat(3_000), 'utf8')

    const normalRes = (await readTool.execute({ path: normalFile }, { cwd: dir } as any)) as any
    expect(normalRes.contextPruned).toBeUndefined()
    expect(normalRes.content).toContain('1│ export const ok = 42')

    const minRes = (await readTool.execute({ path: minFile }, { cwd: dir } as any)) as any
    expect(minRes.contextPruned).toBe(true)
    expect(minRes.content).toContain('MINIFIED_OR_GENERATED_BLOB_COLLAPSED')
    expect(minRes.finalTokens).toBeLessThanOrEqual(12_000)
  })
})
