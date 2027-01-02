import { describe, expect, test } from 'bun:test'
import { chunkFileSemantically } from './semantic-chunker.js'

describe('AST-Aware Semantic Code Chunking (Gap 35)', () => {
  test('respects function and class symbol boundaries and injects context headers', () => {
    const code = [
      `import { z } from 'zod'`,
      ``,
      `export function firstHelper(a: number): number {`,
      `  const x = a * 10`,
      `  const y = x + 5`,
      `  return y`,
      `}`,
      ``,
      `export class DataManager {`,
      `  process() {`,
      `    console.log('processing...')`,
      `    return true`,
      `  }`,
      `}`,
      ``,
      `export const VERSION = '1.0.0'`,
      `export const AUTHOR = 'Mira'`,
      `export const BUILD = 42`,
      `export const DEBUG = false`,
      `export const TIMEOUT = 30000`,
      ``,
    ].join('\n')

    const chunks = chunkFileSemantically('src/service.ts', code)
    expect(chunks.length).toBeGreaterThanOrEqual(2)

    // Verify header metadata and boundary integrity
    const helperChunk = chunks.find((c) => c.symbolName === 'firstHelper')!
    expect(helperChunk).toBeDefined()
    expect(helperChunk.content).toContain('[File: src/service.ts | Symbol: firstHelper (function')
    expect(helperChunk.content).toContain('const x = a * 10')

    const classChunk = chunks.find((c) => c.symbolName === 'DataManager')!
    expect(classChunk).toBeDefined()
    expect(classChunk.content).toContain('[File: src/service.ts | Symbol: DataManager (class')
    expect(classChunk.content).toContain('process()')
  })
})
