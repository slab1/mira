import { describe, expect, test } from 'bun:test'
import { Utf8TokenizerGuard } from './utf8-tokenizer-guard.js'

describe('UTF-8 Safe String Boundary Alignment & Tokenizer Guards (Gap 46)', () => {
  test('safely slices multi-byte UTF-8 emojis and symbols without corruption', () => {
    const text = 'Hello 🚀 World! 🌍 Multilingual café ñ ü 👨‍👩‍👧‍👦'
    // Force a tight byte slice that would normally cut right through multi-byte code points
    const sliced = Utf8TokenizerGuard.safeByteSlice(text, 12)
    expect(typeof sliced).toBe('string')
    expect(sliced).not.toContain('\uFFFD') // No replacement character injection

    const chunks = Utf8TokenizerGuard.safeChunkText('Line one. Line two. Line three.', 15)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toBe('Line one. Line two. Line three.')
  })
})
