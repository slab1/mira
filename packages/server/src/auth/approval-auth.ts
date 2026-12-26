/**
 * Shared authorization helper for WebSocket approval/question replies.
 *
 * Ensures an authenticated socket may only reply to a pending `permission.reply`
 * or `question.reply` belonging to a session visible under Mira's single access
 * predicate (`sessionVisibleTo`), and always stamps the authoritative server-side
 * `sessionID` onto the published event instead of trusting client input.
 */
import type { BusEvent } from '../types/index.js'

export interface AuthorizeClientReplyDeps {
  getPendingPermission: (toolCallID: string) => { sessionID?: string } | undefined
  getPendingQuestion: (questionID: string) => { sessionID?: string } | undefined
  canAccessSession: (sessionID: string) => Promise<boolean>
}

export type AuthorizeClientReplyResult =
  | { ok: true; event: BusEvent }
  | { ok: false; code: 'invalid_payload' | 'not_found' | 'forbidden'; message: string }

function payloadRecord(event: BusEvent): Record<string, unknown> | null {
  return event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
    ? (event.payload as Record<string, unknown>)
    : null
}

export async function authorizeClientReply(
  event: BusEvent,
  deps: AuthorizeClientReplyDeps,
): Promise<AuthorizeClientReplyResult> {
  const payload = payloadRecord(event)
  if (!payload) {
    return { ok: false, code: 'invalid_payload', message: 'Reply payload must be an object' }
  }

  if (event.type === 'permission.reply') {
    const toolCallID =
      typeof payload.toolCallID === 'string' && payload.toolCallID.trim()
        ? payload.toolCallID.trim()
        : typeof payload.id === 'string' && payload.id.trim()
          ? payload.id.trim()
          : ''
    if (!toolCallID) {
      return { ok: false, code: 'invalid_payload', message: 'toolCallID is required' }
    }
    const pending = deps.getPendingPermission(toolCallID)
    if (!pending?.sessionID) {
      return {
        ok: false,
        code: 'not_found',
        message: 'Permission request not found or already resolved',
      }
    }
    if (!(await deps.canAccessSession(pending.sessionID))) {
      return {
        ok: false,
        code: 'forbidden',
        message: 'Forbidden: cannot reply to another owner permission request',
      }
    }
    return {
      ok: true,
      event: {
        ...event,
        sessionID: pending.sessionID,
      },
    }
  }

  if (event.type === 'question.reply') {
    const questionID = typeof payload.questionID === 'string' ? payload.questionID.trim() : ''
    if (!questionID) {
      return { ok: false, code: 'invalid_payload', message: 'questionID is required' }
    }
    const pending = deps.getPendingQuestion(questionID)
    if (!pending?.sessionID) {
      return {
        ok: false,
        code: 'not_found',
        message: 'Question not found or already answered',
      }
    }
    if (!(await deps.canAccessSession(pending.sessionID))) {
      return {
        ok: false,
        code: 'forbidden',
        message: 'Forbidden: cannot answer another owner question',
      }
    }
    return {
      ok: true,
      event: {
        ...event,
        sessionID: pending.sessionID,
      },
    }
  }

  return { ok: false, code: 'invalid_payload', message: 'Unsupported reply event type' }
}
