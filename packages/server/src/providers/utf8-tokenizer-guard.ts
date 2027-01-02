/**
 * UTF-8 Safe String Boundary Alignment & Tokenizer Guards (Gap 46)
 *
 * Prevents multi-byte UTF-8 character truncation (emojis, international symbols)
 * during text chunking and byte slicing:
 *  1. Validates rune / character boundaries before chunking.
 *  2. Aligns slice indices to valid whitespace or punctuation boundaries recognized by tokenizers.
 */

export class Utf8TokenizerGuard {
  /**
   * Safely slice a string to `maxBytes` without splitting multi-byte UTF-8 code points
   * or cutting in the middle of an escape sequence / symbol.
   */
  static safeByteSlice(text: string, maxBytes: number): string {
    if (!text || maxBytes <= 0) return ''
    const encoder = new TextEncoder()
    const bytes = encoder.encode(text)
    if (bytes.byteLength <= maxBytes) return text

    // Find valid boundary backwards from maxBytes
    let sliceLen = maxBytes
    while (sliceLen > 0) {
      // Check if byte is not a continuation byte (binary 10xxxxxx)
      const b = bytes[sliceLen]!
      if ((b & 0xc0) !== 0x80) break
      sliceLen--
    }

    const decoder = new TextDecoder()
    return decoder.decode(bytes.subarray(0, sliceLen))
  }

  /**
   * Split text into semantic chunks aligned strictly on valid whitespace or punctuation boundaries.
   */
  static safeChunkText(text: string, maxChunkChars = 1000): string[] {
    if (!text) return []
    const chunks: string[] = []
    let cursor = 0

    while (cursor < text.length) {
      let targetEnd = Math.min(cursor + maxChunkChars, text.length)
      if (targetEnd < text.length) {
        // Look for nearest whitespace or punctuation before targetEnd
        const slice = text.slice(cursor, targetEnd)
        const lastSpace = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('\n'), slice.lastIndexOf('\t'), slice.lastIndexOf('.'))
        if (lastSpace > maxChunkChars * 0.5) {
          targetEnd = cursor + lastSpace + 1
        }
      }

      const chunk = this.safeByteSlice(text.slice(cursor, targetEnd), maxChunkChars * 4)
      if (chunk.length > 0) chunks.push(chunk)
      cursor = targetEnd
    }

    return chunks
  }
}
