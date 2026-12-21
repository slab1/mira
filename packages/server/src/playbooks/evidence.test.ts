import { describe, test, expect } from 'bun:test'
import {
  buildEvidenceLedger,
  parseCitation,
  verifyCitation,
  verifyCitations,
  type EvidenceToolCall,
} from './evidence.js'

const CWD = '/repo'
const read = (
  path: string,
  extra: Record<string, unknown> = {},
  result: unknown = 'ok',
): EvidenceToolCall => ({
  tool: 'read',
  args: { path, ...extra },
  result,
  status: 'ok',
})

describe('buildEvidenceLedger', () => {
  test('records the lines a read actually returned', () => {
    const l = buildEvidenceLedger(
      [
        read(
          'src/a.ts',
          { offset: 10, limit: 5 },
          { path: 'src/a.ts', content: '', totalLines: 12 },
        ),
      ],
      CWD,
    )
    expect(l).toEqual([{ kind: 'read', path: 'src/a.ts', start: 10, end: 12 }])
  })

  test('ignores failed calls, glob patterns, dir args and paths mentioned in output', () => {
    const l = buildEvidenceLedger(
      [
        { tool: 'read', args: { path: 'src/err.ts' }, result: 'x', status: 'error' },
        { tool: 'read', args: { path: 'src/refused.ts' }, result: { ok: false }, status: 'ok' },
        {
          tool: 'glob',
          args: { pattern: 'src/**/*.ts', dir: 'src' },
          result: ['src/listed.ts'],
          status: 'ok',
        },
        {
          tool: 'bash',
          args: { command: 'echo src/said.ts' },
          result: 'src/said.ts',
          status: 'ok',
        },
      ],
      CWD,
    )
    expect(l).toEqual([])
  })

  test('parses grep hits and normalizes absolute paths', () => {
    const l = buildEvidenceLedger(
      [
        {
          tool: 'grep',
          args: { pattern: 'x' },
          result: { matches: ['/repo/src/b.ts:42:const x = 1', 'not a hit', 'src/c.ts:7:y'] },
          status: 'ok',
        },
      ],
      CWD,
    )
    expect(l.map((r) => [r.path, r.start])).toEqual([
      ['src/b.ts', 42],
      ['src/c.ts', 7],
    ])
  })
})

describe('citation verification', () => {
  const ledger = buildEvidenceLedger(
    [
      read('src/a.ts', { offset: 1, limit: 50 }, { totalLines: 30 }),
      read('src/b.ts', { offset: 1, limit: 3 }),
    ],
    CWD,
  )

  test('parses path, line and range', () => {
    expect(parseCitation('src/a.ts', CWD)).toEqual({ path: 'src/a.ts' })
    expect(parseCitation('src/a.ts:9', CWD)).toEqual({ path: 'src/a.ts', start: 9, end: 9 })
    expect(parseCitation('./src/a.ts:9-12', CWD)).toEqual({ path: 'src/a.ts', start: 9, end: 12 })
  })

  test('exact path only: suffix and look-alike directories do not verify', () => {
    expect(verifyCitation(parseCitation('src/a.ts', CWD), ledger)).toBe(true)
    expect(verifyCitation(parseCitation('evil/src/a.ts', CWD), ledger)).toBe(false)
    expect(verifyCitation(parseCitation('a.ts', CWD), ledger)).toBe(false)
  })

  test('a cited line must be inside a range that was read', () => {
    expect(verifyCitation(parseCitation('src/a.ts:30', CWD), ledger)).toBe(true)
    expect(verifyCitation(parseCitation('src/a.ts:9999', CWD), ledger)).toBe(false)
    expect(verifyCitation(parseCitation('src/b.ts:2-3', CWD), ledger)).toBe(true)
    expect(verifyCitation(parseCitation('src/b.ts:2-9', CWD), ledger)).toBe(false)
  })

  test('a grep hit verifies its own line only', () => {
    const l = buildEvidenceLedger(
      [{ tool: 'grep', args: {}, result: { matches: ['src/g.ts:5:x'] }, status: 'ok' }],
      CWD,
    )
    expect(verifyCitation(parseCitation('src/g.ts:5', CWD), l)).toBe(true)
    expect(verifyCitation(parseCitation('src/g.ts:6', CWD), l)).toBe(false)
    expect(verifyCitation(parseCitation('src/g.ts:5-9', CWD), l)).toBe(false)
  })

  test('verifyCitations reports each verdict', () => {
    const v = verifyCitations(
      [parseCitation('src/a.ts', CWD), parseCitation('nope.ts', CWD)],
      ledger,
    )
    expect(v.map((x) => x.verified)).toEqual([true, false])
  })

  test('pathological input is bounded', () => {
    const t0 = Date.now()
    const big = Array.from({ length: 50_000 }, () => ':'.repeat(200))
    buildEvidenceLedger([{ tool: 'grep', args: {}, result: { matches: big }, status: 'ok' }], CWD)
    expect(Date.now() - t0).toBeLessThan(2000)
  })
})
