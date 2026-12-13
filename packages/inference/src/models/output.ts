/**
 * Clean raw model output. Qwen3-family models may emit <think>...</think>
 * reasoning that must never reach callers or be treated as the answer.
 */
export function stripThinking(text: string): string {
  // Closed blocks anywhere in the text.
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, '')
  // A block that never closed (generation was cut off): drop it and what follows.
  const open = out.search(/<think>/i)
  if (open !== -1) out = out.slice(0, open)
  // A stray closing tag means the opening was consumed upstream: keep what follows it.
  const close = out.search(/<\/think>/i)
  if (close !== -1) out = out.slice(close + '</think>'.length)
  return out.trim()
}
