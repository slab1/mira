/**
 * Credential helpers shared by bootstrap/main.ts (production entrypoint) and
 * bootstrap/server.ts (app factory). Kept in one place so the two cannot drift.
 */
import { createHash, timingSafeEqual, pbkdf2Sync } from 'node:crypto'

const HASH_KEY_ALGO = 'sha512'
const HASH_KEY_ITERATIONS = 210_000
const HASH_KEY_KEYLEN = 32
const HASH_KEY_PEPPER = process.env.MIRA_AUTH_HASH_PEPPER ?? 'mira-auth-lookup-v1'

/** PBKDF2 digest of a credential; used as the lookup key for stored API keys. */
export function hashKey(s: string): string {
  const dk = pbkdf2Sync(s, HASH_KEY_PEPPER, HASH_KEY_ITERATIONS, HASH_KEY_KEYLEN, HASH_KEY_ALGO)
  return `pbkdf2$${HASH_KEY_ALGO}$${HASH_KEY_ITERATIONS}$${dk.toString('hex')}`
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
