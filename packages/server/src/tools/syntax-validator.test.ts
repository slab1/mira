import { describe, test, expect } from 'bun:test'
import { lexicalBalanceCheck, validateFileSyntax } from './syntax-validator.js'

describe('syntax-validator (Gap 19)', () => {
  test('accepts valid TypeScript, TSX, and JSON files', () => {
    expect(validateFileSyntax('a.ts', 'export const x: number = 42;\n').ok).toBe(true)
    expect(validateFileSyntax('b.tsx', 'export const C = () => <div>ok</div>;\n').ok).toBe(true)
    expect(validateFileSyntax('c.json', '{"ok": true, "count": 2}').ok).toBe(true)
  })

  test('catches malformed TypeScript with exact line/column diagnostics', () => {
    const broken = ['export function add(a: number, b: number) {', '  return a + (', '}'].join('\n')
    const res = validateFileSyntax('math.ts', broken)
    expect(res.ok).toBe(false)
    expect(res.validator).toBe('typescript')
    expect(res.errors.length).toBeGreaterThan(0)
    expect(res.errors[0]!.line).toBeGreaterThanOrEqual(2)
    expect(res.errors[0]!.code).toMatch(/^TS\d+$/)
  })

  test('catches invalid JSON with structured location error', () => {
    const res = validateFileSyntax('cfg.json', '{\n  "a": 1,\n}')
    expect(res.ok).toBe(false)
    expect(res.validator).toBe('json')
    expect(res.errors[0]!.code).toBe('JSON_PARSE')
  })

  test('lexical fallback catches unbalanced delimiters and unclosed comments without throwing', () => {
    const py = 'def f():\n    return [1, 2, (3\n'
    const res = lexicalBalanceCheck('app.py', py, 'py')
    expect(res.ok).toBe(false)
    expect(res.validator).toBe('lexical-fallback')
    expect(res.errors.some((e) => e.code === 'UNCLOSED_DELIMITER')).toBe(true)

    const unclosedComment = '/* open forever\nconst x = 1;'
    const cRes = lexicalBalanceCheck('style.css', unclosedComment, 'css')
    expect(cRes.ok).toBe(false)
    expect(cRes.errors.some((e) => e.code === 'UNCLOSED_COMMENT')).toBe(true)
  })

  test('skips non-code prose files cleanly', () => {
    const res = validateFileSyntax('README.md', '# Hello (unclosed paren is fine in prose')
    expect(res.ok).toBe(true)
    expect(res.validator).toBe('skipped')
  })
})
