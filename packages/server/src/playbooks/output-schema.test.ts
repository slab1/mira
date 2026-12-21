import { describe, test, expect } from 'bun:test'
import { extractJsonBlock, validateStepOutput } from './output-schema.js'
import { proofFormatNotice } from './evidence.js'

const schema = {
  type: 'object',
  required: ['verdict', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    findings: {
      type: 'array',
      minItems: 1,
      items: { type: 'object', required: ['file'], properties: { file: { type: 'string' } } },
    },
  },
  additionalProperties: false,
}
const fence = (j: string) => 'Done.\n```json\n' + j + '\n```\n'

describe('validateStepOutput', () => {
  test('accepts a conforming block (the last block wins)', () => {
    const out = fence('{"x":1}') + fence('{"verdict":"pass","findings":[{"file":"a.ts"}]}')
    expect(validateStepOutput(out, schema)).toEqual({ valid: true, errors: [] })
  })

  test('reports exact paths for each mismatch', () => {
    const r = validateStepOutput(
      fence('{"verdict":"maybe","findings":[{"line":1}],"extra":true}'),
      schema,
    )
    expect(r.valid).toBe(false)
    expect(r.errors).toContain('$.verdict: value not in enum')
    expect(r.errors).toContain('$.findings[0].file: required')
    expect(r.errors).toContain('$.extra: not allowed')
  })

  test('missing block, invalid JSON, empty answer and wrong type all fail', () => {
    expect(validateStepOutput('no block here', schema).valid).toBe(false)
    expect(validateStepOutput(fence('{oops'), schema).errors[0]).toContain('not valid JSON')
    expect(validateStepOutput(undefined, schema).valid).toBe(false)
    expect(validateStepOutput(fence('[1]'), schema).errors[0]).toBe('$: expected object, got array')
  })

  test('an unsupported schema keyword fails closed', () => {
    const r = validateStepOutput(fence('{}'), { type: 'object', pattern: '^a' })
    expect(r.valid).toBe(false)
    expect(r.errors.join()).toContain('unsupported schema keyword "pattern"')
  })

  test('oversized or unterminated blocks are ignored', () => {
    expect(extractJsonBlock('```json\n{"a":1}')).toBeNull()
    expect(extractJsonBlock('```json\n' + 'x'.repeat(300_000) + '\n```')).toBeNull()
  })

  test('pathological nesting and fences stay bounded', () => {
    const t0 = Date.now()
    const deep = '['.repeat(5000) + ']'.repeat(5000)
    validateStepOutput(fence(deep), { type: 'array', items: { type: 'array' } })
    extractJsonBlock('```json\n'.repeat(20_000))
    expect(Date.now() - t0).toBeLessThan(2000)
  })
})

describe('format notice', () => {
  test('tells the model the schema only for steps_completed playbooks', () => {
    const steps = [{ id: 'report', expectedOutputSchema: { type: 'object' } }]
    expect(proofFormatNotice(['zero_mutations'], steps)).toBe('')
    expect(proofFormatNotice(['steps_completed'], steps)).toContain('"report"')
  })
})
