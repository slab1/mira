import { describe, test, expect } from 'bun:test'
import { createCredentialResolver, DEV_LOCAL_TOKEN } from './credential-resolver.js'
import { hashKey } from './auth-helpers.js'
import type { Role } from '../auth/roles.js'

function make(opts: { dev?: boolean; master?: string; env?: Record<string, string> } = {}) {
  const owners = new Map<string, string>()
  const credentialRoles = new Map<string, Role>()
  const expiresAt = new Map<string, number | null>()
  const revokedAt = new Map<string, number | null>()
  const legacyRoles = new Map<string, Role>()
  const r = createCredentialResolver({
    requiredToken: () => opts.master ?? '',
    owners,
    credentialRoles,
    expiresAt,
    revokedAt,
    legacyRoles,
    isDevLike: () => !!opts.dev,
    env: (opts.env ?? {}) as NodeJS.ProcessEnv,
  })
  return { r, owners, credentialRoles, expiresAt, revokedAt, legacyRoles }
}

describe('credential resolver (production auth logic)', () => {
  test('empty token resolves to nothing', () => {
    const { r } = make({ master: 'm' })
    expect(r.resolveOwner('')).toBeUndefined()
    expect(r.resolveRole('')).toBe('operator')
  })

  test('master token is owner "default" with admin role unless overridden', () => {
    const a = make({ master: 'master-secret' })
    expect(a.r.resolveOwner('master-secret')).toBe('default')
    expect(a.r.resolveRole('master-secret')).toBe('admin')
    expect(a.r.resolveOwner('wrong')).toBeUndefined()
    const b = make({ master: 'master-secret', env: { MIRA_MASTER_TOKEN_ROLE: 'Viewer' } })
    expect(b.r.resolveRole('master-secret')).toBe('viewer')
  })

  test('dev token is rejected outside dev-like mode and accepted inside it', () => {
    expect(make({ dev: false }).r.resolveOwner(DEV_LOCAL_TOKEN)).toBeUndefined()
    expect(
      make({ dev: false, env: { VITE_MIRA_TOKEN: 'vite-dev' } }).r.resolveOwner('vite-dev'),
    ).toBeUndefined()
    const dev = make({ dev: true, env: { VITE_MIRA_TOKEN: 'vite-dev' } })
    expect(dev.r.resolveOwner(DEV_LOCAL_TOKEN)).toBe('default')
    expect(dev.r.resolveOwner('vite-dev')).toBe('default')
    expect(dev.r.resolveRole(DEV_LOCAL_TOKEN)).toBe('admin')
  })

  test('issued key resolves via hash; revoked and expired keys do not', () => {
    const s = make()
    const h = hashKey('key-1')
    s.owners.set(h, 'alice')
    s.credentialRoles.set(h, 'viewer')
    expect(s.r.resolveOwner('key-1')).toBe('alice')
    expect(s.r.resolveRole('key-1')).toBe('viewer')

    s.revokedAt.set(h, Date.now() - 1000)
    expect(s.r.resolveOwner('key-1')).toBeUndefined()
    expect(s.r.resolveRole('key-1')).toBe('operator')

    s.revokedAt.delete(h)
    s.expiresAt.set(h, Date.now() - 1000)
    expect(s.r.resolveOwner('key-1')).toBeUndefined()
    s.expiresAt.set(h, Date.now() + 60_000)
    expect(s.r.resolveOwner('key-1')).toBe('alice')
  })

  test('legacy env keys use the per-owner role and are found by raw key', () => {
    const s = make()
    s.owners.set('raw-legacy', 'bob')
    s.legacyRoles.set('bob', 'admin')
    expect(s.r.resolveOwner('raw-legacy')).toBe('bob')
    expect(s.r.resolveRole('raw-legacy')).toBe('admin')
  })

  test('live map updates and master-token changes are visible without rebuilding', () => {
    let master = 'one'
    const owners = new Map<string, string>()
    const r = createCredentialResolver({
      requiredToken: () => master,
      owners,
      credentialRoles: new Map(),
      expiresAt: new Map(),
      revokedAt: new Map(),
      legacyRoles: new Map(),
      isDevLike: () => false,
    })
    expect(r.resolveOwner('two')).toBeUndefined()
    master = 'two'
    expect(r.resolveOwner('two')).toBe('default')
    owners.set(hashKey('late'), 'carol')
    expect(r.resolveOwner('late')).toBe('carol')
  })
})
