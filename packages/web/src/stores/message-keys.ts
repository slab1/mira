import type { Message } from '../api/client'

const isOptimistic = (id: string) => id.startsWith('tmp-') || id.startsWith('asst-')

function text(m: Message): string {
  const fromParts = (m.parts ?? [])
    .filter((p) => p.type === 'text')
    .map((p) => p.text || '')
    .join('')
  return (m.content || fromParts).trim()
}

/**
 * Give every incoming (server) message a stable `clientKey`.
 *
 * Optimistic messages are created with temporary ids (`tmp-…`, `asst-…`). When the server
 * snapshot arrives with real ids, the render key must not change, otherwise the turn and
 * its children unmount and remount (visible as a flash when the agent starts working).
 * Matching is conservative: an optimistic user message is claimed by the first unclaimed
 * server user message with identical text, and the optimistic assistant that followed it
 * is claimed by the assistant that follows in the snapshot. Anything unmatched keeps its
 * own id as key.
 */
export function assignClientKeys(prev: readonly Message[], next: Message[]): Message[] {
  const keyById = new Map<string, string>()
  for (const m of prev) keyById.set(m.id, m.clientKey ?? m.id)
  const prevIds = new Set(prev.map((m) => m.id))
  const claimed = new Set<string>()

  const out = next.map((m) => ({ ...m }))
  // 1) same id as before keeps its key
  for (const m of out) {
    const k = keyById.get(m.id)
    if (k) {
      m.clientKey = k
      claimed.add(k)
    }
  }
  // 2) adopt optimistic keys for new server messages
  for (let i = 0; i < out.length; i++) {
    const m = out[i]
    if (m.clientKey || prevIds.has(m.id)) continue
    if (m.role === 'user') {
      const j = prev.findIndex(
        (p) =>
          p.role === 'user' &&
          isOptimistic(p.id) &&
          !claimed.has(p.clientKey ?? p.id) &&
          text(p) === text(m),
      )
      if (j >= 0) {
        const key = prev[j].clientKey ?? prev[j].id
        m.clientKey = key
        claimed.add(key)
        const follower = prev[j + 1]
        const nextMsg = out[i + 1]
        if (
          follower &&
          follower.role === 'assistant' &&
          isOptimistic(follower.id) &&
          nextMsg &&
          nextMsg.role === 'assistant' &&
          !nextMsg.clientKey &&
          !prevIds.has(nextMsg.id)
        ) {
          const fk = follower.clientKey ?? follower.id
          if (!claimed.has(fk)) {
            nextMsg.clientKey = fk
            claimed.add(fk)
          }
        }
      }
    }
  }
  for (const m of out) if (!m.clientKey) m.clientKey = m.id
  return out
}

/** Optimistic/local messages start with clientKey === id. */
export const keyed = (id: string): { id: string; clientKey: string } => ({ id, clientKey: id })
