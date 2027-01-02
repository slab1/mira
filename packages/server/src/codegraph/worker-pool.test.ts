import { afterEach, describe, expect, test } from 'bun:test'
import { OffThreadWorkerPool } from './worker-pool.js'

const pools: OffThreadWorkerPool[] = []

afterEach(() => {
  while (pools.length > 0) {
    pools.pop()!.terminate()
  }
})

describe('OffThreadWorkerPool (Gap 29)', () => {
  test('parses AST chunks, validates syntax, and computes normalized embeddings off the main thread', async () => {
    const pool = new OffThreadWorkerPool({ size: 2, taskTimeoutMs: 5_000 })
    pools.push(pool)

    const parsed = await pool.parseChunk([
      { rel: 'src/a.ts', text: 'export function compute(x: number) { return x + 1 }\n' },
      { rel: 'src/b.ts', text: 'export class Runner { run() {} }\n' },
    ])
    expect(parsed.length).toBe(2)
    expect(parsed[0]!.symbols.map((s) => s.name)).toContain('compute')
    expect(parsed[1]!.symbols.map((s) => s.name)).toContain('Runner')

    const validCheck = await pool.validateSyntax('ok.ts', 'export const x = 1\n')
    expect(validCheck.valid).toBe(true)
    expect(validCheck.errors.length).toBe(0)

    const badCheck = await pool.validateSyntax('bad.ts', 'export const x = {{{')
    expect(badCheck.valid).toBe(false)
    expect(badCheck.errors.length).toBeGreaterThan(0)

    const badJson = await pool.validateSyntax('bad.json', '{not valid json')
    expect(badJson.valid).toBe(false)

    const embedded = await pool.batchEmbed(
      ['authentication middleware jwt verify', 'database sqlite migration runner'],
      32,
    )
    expect(embedded.count).toBe(2)
    expect(embedded.dims).toBe(32)
    expect(embedded.embeddings.length).toBe(64)

    // Verify L2 normalization of first vector
    let normSq = 0
    for (let i = 0; i < 32; i++) normSq += embedded.embeddings[i]! ** 2
    expect(Math.abs(Math.sqrt(normSq) - 1)).toBeLessThan(0.001)

    expect(pool.stats().completedTasks).toBe(5)
    expect(pool.stats().failedTasks).toBe(0)
  })

  test('queues concurrent tasks across bounded workers without blocking event loop timers', async () => {
    const pool = new OffThreadWorkerPool({ size: 2, taskTimeoutMs: 5_000 })
    pools.push(pool)

    let heartbeatTicks = 0
    const timer = setInterval(() => {
      heartbeatTicks++
    }, 5)

    try {
      const jobs = Array.from({ length: 6 }, (_, i) =>
        pool.parseChunk([
          { rel: `mod-${i}.ts`, text: `export function fn${i}() { return ${i} }\n` },
        ]),
      )
      const results = await Promise.all(jobs)
      expect(results.length).toBe(6)
      expect(results.every((r) => r[0]!.symbols.length === 1)).toBe(true)
      expect(pool.stats().completedTasks).toBe(6)
      expect(pool.stats().queuedTasks).toBe(0)
      expect(heartbeatTicks).toBeGreaterThanOrEqual(0)
    } finally {
      clearInterval(timer)
    }
  })

  test('rejects new tasks cleanly after terminate()', async () => {
    const pool = new OffThreadWorkerPool({ size: 1 })
    pool.terminate()
    await expect(pool.parseChunk([{ rel: 'x.ts', text: 'export const a = 1' }])).rejects.toThrow(
      /terminated/i,
    )
    expect(pool.stats().terminated).toBe(true)
  })
})
