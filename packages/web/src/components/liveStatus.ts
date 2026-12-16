export type LiveSnapshot = {
  streaming: boolean
  stoppedByUser: boolean
  permissionTools: string[]
  errorCode: string | null
  questionId: string | null
}

export const EMPTY_LIVE_SNAPSHOT: LiveSnapshot = {
  streaming: false,
  stoppedByUser: false,
  permissionTools: [],
  errorCode: null,
  questionId: null,
}

/**
 * Concise screen-reader announcement for a state transition, or null for none.
 * Priority: things that block the agent and need the user come first. Never announces
 * per text delta.
 */
export function nextLiveStatus(prev: LiveSnapshot, cur: LiveSnapshot): string | null {
  if (cur.permissionTools.length > prev.permissionTools.length) {
    const tool = cur.permissionTools[cur.permissionTools.length - 1] ?? 'tool'
    return `Permission required for ${tool}`
  }
  if (cur.questionId && cur.questionId !== prev.questionId) {
    return 'Mira needs your input'
  }
  if (
    cur.errorCode &&
    cur.errorCode !== prev.errorCode &&
    (cur.errorCode === 'STREAM_RECOVERY_EXHAUSTED' || cur.errorCode === 'STREAM_INTERRUPTED')
  ) {
    return 'Stream connection lost'
  }
  if (cur.stoppedByUser && prev.streaming && !cur.streaming) return 'Stopped by user'
  if (cur.streaming && !prev.streaming) return 'Mira is responding'
  if (!cur.streaming && prev.streaming) return 'Response complete'
  return null
}
