const OPEN = '<think>'
const CLOSE = '</think>'

/**
 * Clean raw model output. Qwen3-family models may emit <think>...</think>
 * reasoning that must never reach callers or be treated as the answer.
 *
 * Linear scan, no regular expressions: model output is untrusted and a
 * lazy-quantifier regex goes quadratic on many unclosed tags. Tags are
 * matched case-sensitively, as the model emits them.
 */
export function stripThinking(text: string): string {
  let out = ''
  let i = 0
  for (;;) {
    const open = text.indexOf(OPEN, i)
    if (open === -1) {
      out += text.slice(i)
      break
    }
    out += text.slice(i, open)
    const close = text.indexOf(CLOSE, open + OPEN.length)
    // Never closed (generation was cut off): drop the block and what follows.
    if (close === -1) break
    i = close + CLOSE.length
  }
  // A stray closing tag means its opening was consumed upstream: keep what follows it.
  const stray = out.lastIndexOf(CLOSE)
  if (stray !== -1) out = out.slice(stray + CLOSE.length)
  return out.trim()
}
