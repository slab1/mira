/**
 * Credential helpers shared by bootstrap/main.ts (production entrypoint) and
 * bootstrap/server.ts (app factory). Kept in one place so the two cannot drift.
 */
import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * SHA-256 hex digest of a credential; used as the lookup key for stored API keys.
 *
 * Deliberately NOT a password hash (PBKDF2/bcrypt): API keys are long random secrets, not
 * human-chosen passwords, so a fast hash is correct for them, and key hashes are persisted
 * by routes/admin.ts as plain SHA-256 — changing the algorithm here would invalidate every
 * issued key. A slow KDF would also add ~100ms of CPU to every authenticated request.
 * CodeQL's js/insufficient-password-hash alert on this function is a false positive.
 */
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
