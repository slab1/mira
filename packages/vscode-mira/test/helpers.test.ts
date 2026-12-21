import { describe, expect, test } from 'bun:test'
import {
  buildApprovalQuickPickDescription,
  buildApproveRequestBody,
  buildL5LeaseQuickPickDescription,
  buildSessionCreateBody,
  classifyWsClose,
  formatHttpErrorMessage,
  resolveWebPanelUrl,
} from '../src/helpers'

describe('vscode-mira helpers', () => {
  test('buildSessionCreateBody omits blank model so server default routing applies', () => {
    expect(buildSessionCreateBody({ title: 'Debug bug', model: '' })).toEqual({
      title: 'Debug bug',
    })
    expect(buildSessionCreateBody({ title: '  ', model: '   ' })).toEqual({
      title: 'VS Code Session',
    })
    expect(buildSessionCreateBody({ title: 'Custom', model: 'ollama/qwen3-coder' })).toEqual({
      title: 'Custom',
      model: 'ollama/qwen3-coder',
    })
  })

  test('resolveWebPanelUrl honors explicit webUrl and maps localhost :4096 safely', () => {
    expect(resolveWebPanelUrl('http://127.0.0.1:4096')).toBe('http://127.0.0.1:5173')
    expect(resolveWebPanelUrl('http://localhost:4096/')).toBe('http://localhost:5173')
    expect(resolveWebPanelUrl('https://mira.example.com:8443')).toBe('https://mira.example.com:8443')
    expect(
      resolveWebPanelUrl('http://127.0.0.1:4096', 'https://app.mira.example.com/'),
    ).toBe('https://app.mira.example.com')
    expect(() => resolveWebPanelUrl('http://127.0.0.1:4096', 'ftp://bad.host')).toThrow()
  })

  test('formatHttpErrorMessage surfaces 401 and 403 details cleanly', () => {
    expect(formatHttpErrorMessage(401, 'Unauthorized', '{"error":"invalid token"}')).toBe(
      '401 Unauthorized — run "Mira: Set API Token": invalid token',
    )
    expect(formatHttpErrorMessage(403, 'Forbidden', '{"reason":"L5 branch mismatch"}')).toBe(
      '403 Forbidden — check RBAC role, CORS/origin policy, or active L5 lease: L5 branch mismatch',
    )
  })

  test('classifyWsClose treats code 1008 as unauthorized', () => {
    const unauth = classifyWsClose(1008, 'token revoked')
    expect(unauth.unauthorized).toBe(true)
    expect(unauth.message).toContain('1008')
    expect(unauth.message).toContain('Mira: Set API Token')

    const normal = classifyWsClose(1000, '')
    expect(normal.unauthorized).toBe(false)
    expect(normal.message).toBe('[closed]')
  })

  test('approval helpers bind expectedHash and format metadata', () => {
    expect(buildApproveRequestBody('abc123def')).toEqual({ expectedHash: 'abc123def' })
    expect(buildApproveRequestBody('  ')).toEqual({})
    expect(
      buildApprovalQuickPickDescription({
        id: 'prop-1',
        targetFile: 'packages/server/src/tools/git.ts',
        artifactHash: '0123456789abcdef',
        risk: 'medium',
        approvers: ['alice'],
        requiredApprovals: 2,
      }),
    ).toBe('packages/server/src/tools/git.ts · hash:0123456789ab · risk:medium · 1/2 approvals')
  })

  test('buildL5LeaseQuickPickDescription formats active, expired, and revoked leases', () => {
    const expiresAt = Date.UTC(2027, 0, 1, 0, 0, 0)
    expect(
      buildL5LeaseQuickPickDescription({
        leaseId: 'l-1',
        workspaceId: 'ws-1',
        branch: 'mira/evolve-1',
        actorId: 'alice',
        issuedAt: expiresAt - 1000,
        expiresAt,
        revokedAt: null,
        expired: false,
      }),
    ).toBe('[active] actor:alice · expires:2027-01-01T00:00:00.000Z')

    expect(
      buildL5LeaseQuickPickDescription({
        leaseId: 'l-2',
        workspaceId: 'ws-2',
        branch: 'mira/evolve-2',
        actorId: 'bob',
        issuedAt: expiresAt - 1000,
        expiresAt,
        revokedAt: expiresAt - 500,
        expired: true,
      }),
    ).toBe('[revoked] actor:bob · expires:2027-01-01T00:00:00.000Z')
  })
})
