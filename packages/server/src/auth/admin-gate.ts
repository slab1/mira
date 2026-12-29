/**
 * Admin gate for writes that change the server's security posture.
 *
 * Mirrors the engines routes: when a credential resolves to an owner, the caller must hold the
 * admin role. When no credential resolution is wired, or the request carries no resolvable
 * credential (local dev without keys; the global auth middleware already rejects unauthenticated
 * callers when keys are configured), the gate stays out of the way.
 */
import type { Context } from 'hono'
import { roleAtLeast, type Role } from './roles.js'

export interface AdminGateDeps {
  resolveOwner?: (token: string) => string | undefined
  resolveRole?: (token: string) => Role
  bearerOf?: (header?: string) => string
}

/** Top-level config keys that change permissions, execution, credentials or routing. */
export const SECURITY_CONFIG_KEYS = [
  'permission',
  'guardrails',
  'compliance',
  'mcp',
  'provider',
  'routing',
  'subgateways',
  'tools',
] as const

/** Which security-relevant top-level keys a config patch touches (own keys only). */
export function securityKeysTouched(patch: unknown): string[] {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return []
  return SECURITY_CONFIG_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(patch, k))
}

/** A 403 Response when an authenticated, non-admin caller attempts `what`; otherwise null. */
export function adminGate(
  c: Context,
  deps: AdminGateDeps | undefined,
  what: string,
): Response | null {
  if (!deps?.resolveOwner || !deps.resolveRole || !deps.bearerOf) return null
  const token = deps.bearerOf(c.req.header('Authorization'))
  if (!token || !deps.resolveOwner(token)) return null
  if (roleAtLeast(deps.resolveRole(token), 'admin')) return null
  return c.json({ error: `forbidden: ${what} requires the admin role` }, 403)
}
