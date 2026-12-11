/**
 * Bearer-credential resolution (owner + RBAC role), extracted from bootstrap/main.ts so the
 * production logic can be unit-tested directly. main.ts passes its live credential maps; because
 * the same Map objects are shared, runtime key reloads stay visible here.
 */
import { roleForOwner, type Role } from '../auth/roles.js'
import { isDevLike } from '../auth/dev-mode.js'
import { hashKey, tokenEquals } from './auth-helpers.js'

export const DEV_LOCAL_TOKEN = 'dev-local-token-not-secret'

export interface CredentialState {
  /** Master token (re-read on every call; main.ts may blank a placeholder at boot). */
  requiredToken: () => string
  /** credential hash (or legacy raw key) → owner */
  owners: Map<string, string>
  /** credential hash → role (DB-issued keys) */
  credentialRoles: Map<string, Role>
  /** credential hash → expiry epoch ms */
  expiresAt: Map<string, number | null>
  /** credential hash → revocation epoch ms */
  revokedAt: Map<string, number | null>
  /** owner → role for legacy MIRA_API_KEYS */
  legacyRoles: Map<string, Role>
  /** Defaults to the real dev-mode check; injectable for tests. */
  isDevLike?: () => boolean
  env?: NodeJS.ProcessEnv
}

export function createCredentialResolver(state: CredentialState) {
  const dev = () => (state.isDevLike ? state.isDevLike() : isDevLike())
  const env = () => state.env ?? process.env

  function isMasterToken(token: string): boolean {
    const required = state.requiredToken()
    return !!required && tokenEquals(token, required)
  }

  function isDevMasterToken(token: string): boolean {
    if (!dev()) return false
    if (tokenEquals(token, DEV_LOCAL_TOKEN)) return true
    const devToken = env().VITE_MIRA_TOKEN?.trim()
    return !!devToken && tokenEquals(token, devToken)
  }

  function inactive(h: string): boolean {
    const revoked = state.revokedAt.get(h)
    if (revoked !== undefined && revoked !== null) return true
    const exp = state.expiresAt.get(h)
    return exp !== undefined && exp !== null && Date.now() > exp
  }

  function resolveOwner(token: string): string | undefined {
    if (!token) return undefined
    if (isMasterToken(token) || isDevMasterToken(token)) return 'default'
    const h = hashKey(token)
    if (inactive(h)) return undefined
    return state.owners.get(h) ?? state.owners.get(token)
  }

  /** Master token role is MIRA_MASTER_TOKEN_ROLE (default admin). Revoked/expired → 'operator'. */
  function resolveRole(token: string): Role {
    if (!token) return 'operator'
    if (isMasterToken(token) || isDevMasterToken(token)) {
      const r = env().MIRA_MASTER_TOKEN_ROLE?.toLowerCase()
      if (r === 'viewer' || r === 'operator' || r === 'admin') return r as Role
      return 'admin'
    }
    const h = hashKey(token)
    if (inactive(h)) return 'operator'
    const credRole = state.credentialRoles.get(h)
    if (credRole) return credRole
    const owner = state.owners.get(h) ?? state.owners.get(token)
    if (owner) {
      const legacy = state.legacyRoles.get(owner)
      if (legacy) return legacy
    }
    return roleForOwner(owner, new Map())
  }

  return { resolveOwner, resolveRole }
}
