import type { Message } from '../api/client'

// ── Types ────────────────────────────────────────────────────────────

export type Turn = {
  id: string
  userMessage: Message | null
  assistantMessages: Message[]
  toolMessages: Message[]
  systemMessages: Message[]
  isStreaming: boolean
  error?: string | null
}

// Group flat messages into turns: each user message starts a new turn,
// subsequent assistant/tool/system messages belong to that turn until next user.
export function groupIntoTurns(messages: Message[], streaming: boolean): Turn[] {
  const turns: Turn[] = []
  let current: Turn | null = null
  let turnIdx = 0

  const flush = () => {
    if (current) turns.push(current)
    current = null
  }

  for (const m of messages) {
    if (m.role === 'user') {
      flush()
      current = {
        id: `turn-${turnIdx++}-${m.clientKey ?? m.id}`,
        userMessage: m,
        assistantMessages: [],
        toolMessages: [],
        systemMessages: [],
        isStreaming: false,
      }
    } else if (m.role === 'assistant') {
      if (!current) {
        current = {
          id: `turn-${turnIdx++}-orphan`,
          userMessage: null,
          assistantMessages: [],
          toolMessages: [],
          systemMessages: [],
          isStreaming: false,
        }
      }
      current.assistantMessages.push(m)
    } else if (m.role === 'tool') {
      if (!current) {
        current = {
          id: `turn-${turnIdx++}-orphan`,
          userMessage: null,
          assistantMessages: [],
          toolMessages: [],
          systemMessages: [],
          isStreaming: false,
        }
      }
      current.toolMessages.push(m)
    } else if (m.role === 'system') {
      if (!current) {
        current = {
          id: `turn-${turnIdx++}-orphan`,
          userMessage: null,
          assistantMessages: [],
          toolMessages: [],
          systemMessages: [],
          isStreaming: false,
        }
      }
      current.systemMessages.push(m)
    }
  }
  if (current) {
    // Mark last turn as streaming if global streaming is true
    if (streaming) current.isStreaming = true
    turns.push(current)
  }
  return turns
}
