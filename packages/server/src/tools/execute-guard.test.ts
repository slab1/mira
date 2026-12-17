import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Guard for the MPEE authorization invariant: `ToolRegistry.execute` does not run the
 * permission check itself. Only the session loop (which authorizes first) and
 * `authorizeAndExecute` may call it. Any new caller, e.g. a workflow bridge, must go
 * through `authorizeAndExecute`, otherwise it bypasses PermissionManager.
 *
 * Heuristic: flags calls on receivers conventionally holding a ToolRegistry. It cannot
 * see aliases, so reviewers must still treat new `.execute(` on a registry as suspect.
 */
const SRC = join(import.meta.dir, '..')
const ALLOWED = new Set(['session/prompt.ts', 'tools/registry.ts'])
const REGISTRY_EXECUTE =
  /\b(?:tools|toolRegistry|registry|toolsRegistry|deps\.tools|this\.tools|this\.registry)\s*\.\s*execute\s*\(/

describe('ToolRegistry.execute callers', () => {
  const files = [...new Bun.Glob('**/*.ts').scanSync({ cwd: SRC })].filter(
    (f) => !f.endsWith('.test.ts') && !f.includes('node_modules'),
  )

  test('scans a meaningful number of source files', () => {
    expect(files.length).toBeGreaterThan(100)
  })

  test('only the session loop and authorizeAndExecute call registry.execute', () => {
    const offenders: string[] = []
    for (const f of files) {
      if (ALLOWED.has(f)) continue
      const lines = readFileSync(join(SRC, f), 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return
        if (REGISTRY_EXECUTE.test(line)) offenders.push(`${relative(SRC, join(SRC, f))}:${i + 1}`)
      })
    }
    expect(offenders).toEqual([])
  })

  test('the guard pattern still matches the session loop call site', () => {
    const prompt = readFileSync(join(SRC, 'session/prompt.ts'), 'utf8')
    expect(REGISTRY_EXECUTE.test(prompt)).toBe(true)
  })

  test('authorizeAndExecute authorizes before it executes', () => {
    const src = readFileSync(join(SRC, 'tools/registry.ts'), 'utf8')
    const start = src.indexOf('async authorizeAndExecute(')
    const body = src.slice(start, src.indexOf('async execute(', start))
    expect(body.indexOf('authorizeToolCall')).toBeGreaterThan(-1)
    expect(body.indexOf('authorizeToolCall')).toBeLessThan(body.indexOf('this.execute('))
  })
})

describe('direct tool-object execute callers', () => {
  const DIRECT =
    /\b(?:todoTool|todowriteTool|websearchTool|webfetchTool|brioTool)\s*\.\s*execute\s*\(/
  // deep_research composes websearch/webfetch inside an already-authorized call.
  const ALLOWED_DIRECT = new Set(['tools/websearch.ts', 'tools/internal-call.ts'])
  test('system-origin callers go through runInternalTool', () => {
    const offenders: string[] = []
    const files = [...new Bun.Glob('**/*.ts').scanSync({ cwd: SRC })].filter(
      (f) => !f.endsWith('.test.ts') && !f.includes('node_modules'),
    )
    for (const f of files) {
      if (ALLOWED_DIRECT.has(f)) continue
      readFileSync(join(SRC, f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*(\/\/|\*)/.test(line)) return
          if (DIRECT.test(line)) offenders.push(`${f}:${i + 1}`)
        })
    }
    expect(offenders).toEqual([])
  })
})
