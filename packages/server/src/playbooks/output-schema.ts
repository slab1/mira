/**
 * Validation of a playbook step's `expectedOutputSchema` against the final answer.
 *
 * The schema is a small JSON-Schema subset; an unsupported keyword is an error (fail closed), so a
 * schema can never silently validate nothing. The answer is model-controlled input: the JSON block
 * is size-capped and located with plain string operations (no regexes on model text).
 */

const MAX_JSON_BYTES = 262_144
const MAX_DEPTH = 32
const FENCE = '```'

const SUPPORTED = new Set([
  'type',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'enum',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'description',
  'title',
])

export interface OutputValidation {
  valid: boolean
  errors: string[]
}

/** Body of the last fenced ```json block in the answer, or null. */
export function extractJsonBlock(output: string): string | null {
  let found: string | null = null
  let from = 0
  while (from < output.length) {
    const open = output.indexOf(`${FENCE}json`, from)
    if (open < 0) break
    const bodyStart = output.indexOf('\n', open)
    if (bodyStart < 0) break
    const close = output.indexOf(FENCE, bodyStart)
    if (close < 0) break
    found = output.slice(bodyStart + 1, close)
    from = close + FENCE.length
  }
  return found !== null && found.length <= MAX_JSON_BYTES ? found : null
}

function typeOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

function matchesType(v: unknown, t: string): boolean {
  const actual = typeOf(v)
  return actual === t || (t === 'number' && actual === 'integer')
}

function validateNode(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  errors: string[],
): void {
  if (depth > MAX_DEPTH) {
    errors.push(`${path}: nesting too deep`)
    return
  }
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED.has(key)) errors.push(`${path}: unsupported schema keyword "${key}"`)
  }
  const type = schema.type
  if (typeof type === 'string' && !matchesType(value, type)) {
    errors.push(`${path}: expected ${type}, got ${typeOf(value)}`)
    return
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))
  ) {
    errors.push(`${path}: value not in enum`)
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: shorter than ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: longer than ${schema.maxLength}`)
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: fewer than ${schema.minItems} items`)
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: more than ${schema.maxItems} items`)
    }
    const items = schema.items
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      value.forEach((v, i) =>
        validateNode(v, items as Record<string, unknown>, `${path}[${i}]`, depth + 1, errors),
      )
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const props =
      schema.properties && typeof schema.properties === 'object'
        ? (schema.properties as Record<string, unknown>)
        : {}
    if (Array.isArray(schema.required)) {
      for (const r of schema.required) {
        if (typeof r === 'string' && !(r in obj)) errors.push(`${path}.${r}: required`)
      }
    }
    for (const [k, sub] of Object.entries(props)) {
      if (k in obj && sub && typeof sub === 'object' && !Array.isArray(sub)) {
        validateNode(obj[k], sub as Record<string, unknown>, `${path}.${k}`, depth + 1, errors)
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) if (!(k in props)) errors.push(`${path}.${k}: not allowed`)
    }
  }
}

function exceedsJsonDepth(root: unknown, maxDepth: number): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur.depth > maxDepth) return true
    if (Array.isArray(cur.value)) {
      for (const item of cur.value) {
        if (item && typeof item === 'object') stack.push({ value: item, depth: cur.depth + 1 })
      }
    } else if (cur.value && typeof cur.value === 'object') {
      for (const v of Object.values(cur.value as Record<string, unknown>)) {
        if (v && typeof v === 'object') stack.push({ value: v, depth: cur.depth + 1 })
      }
    }
  }
  return false
}

export function validateStepOutput(
  output: string | undefined,
  schema: Record<string, unknown>,
): OutputValidation {
  if (!output || !output.trim()) return { valid: false, errors: ['no answer to validate'] }
  const block = extractJsonBlock(output)
  if (block === null) {
    return { valid: false, errors: ['answer has no fenced ```json block (or it is too large)'] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(block)
  } catch {
    return { valid: false, errors: ['the ```json block is not valid JSON'] }
  }
  if (exceedsJsonDepth(parsed, MAX_DEPTH)) {
    return { valid: false, errors: [`$: JSON nesting exceeds ${MAX_DEPTH} levels`] }
  }
  const errors: string[] = []
  validateNode(parsed, schema, '$', 0, errors)
  return { valid: errors.length === 0, errors: errors.slice(0, 20) }
}
