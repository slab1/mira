/**
 * WebSocket wire contract re-export for `@mira/web`.
 *
 * Delegates to `packages/shared/src/utils/ws-contract.ts` so validation,
 * close-code constants, and gap bounding stay identical across clients
 * without pulling Zod into the web bundle.
 */

export {
  WS_CLOSE_UNAUTHORIZED,
  MAX_WS_EVENT_BYTES,
  MAX_REPORTED_WS_GAPS,
  safeParseWsServerEvent,
  boundedMissingSequences,
  classifyWsClose,
  formatHttpErrorMessage,
} from '../../../shared/src/utils/ws-contract'
export type { ValidatedWsServerEvent, WsParseResult } from '../../../shared/src/utils/ws-contract'
