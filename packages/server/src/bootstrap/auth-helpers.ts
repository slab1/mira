/**
 * Credential helpers shared by bootstrap/main.ts (production entrypoint) and
 * bootstrap/server.ts (app factory). Kept in one place so the two cannot drift.
 */
import { createHash, timingSafeEqual } from 'node:crypto'

/** SHA-256 hex digest of a credential; used as the lookup key for stored API keys. */
export function hashKey(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/**
 * Constant-time credential comparison. Both sides are hashed first, so the
 * compared buffers are always 32 bytes and length does not leak through timing.
 */
export function tokenEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}
