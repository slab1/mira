export const WS_CLOSE_UNAUTHORIZED = 1008

export interface EvolutionApprovalSummary {
  id: string
  title?: string
  cause?: string
  affectedEngine?: string
  targetFile?: string | null
  change?: string
  artifactHash?: string | null
  risk?: string
  riskScore?: number
  riskReasons?: string[]
  level?: number
  requestedAt?: number
  approvers?: string[]
  requiredApprovals?: number
}

export interface L5LeaseSummary {
  leaseId: string
  workspaceId: string | null
  branch: string
  actorId: string
  issuedAt: number
  expiresAt: number
  revokedAt: number | null
  revokeReason?: string | null
  workspaceStatus?: string | null
  expired?: boolean
}

export function buildSessionCreateBody(opts: { title?: string; model?: string | null }): {
  title: string
  model?: string
} {
  const title = opts.title?.trim() || 'VS Code Session'
  const model = opts.model?.trim()
  return model ? { title, model } : { title }
}

export function resolveWebPanelUrl(apiUrl: string, configuredWebUrl?: string): string {
  const explicit = configuredWebUrl?.trim()
  if (explicit) {
    let parsed: URL
    try {
      parsed = new URL(explicit)
    } catch {
      throw new Error('Mira Web URL must be a valid HTTP(S) URL')
    }
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error('Mira Web URL must be an HTTP(S) URL without credentials, query, or fragment')
    }
    return parsed.href.replace(/\/$/, '')
  }

  try {
    const u = new URL(apiUrl)
    if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && u.port === '4096') {
      u.port = '5173'
      return u.href.replace(/\/$/, '')
    }
    return u.href.replace(/\/$/, '')
  } catch {
    return apiUrl.replace(':4096', ':5173').replace(/\/$/, '')
  }
}

export function formatHttpErrorMessage(
  status: number,
  statusText: string,
  bodyText: string,
): string {
  let detail = ''
  if (bodyText.trim()) {
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>
      const msg = parsed.error ?? parsed.reason ?? parsed.message
      if (typeof msg === 'string' && msg.trim()) detail = msg.trim()
    } catch {
      detail = bodyText.trim().slice(0, 240)
    }
  }
  const suffix = detail ? `: ${detail}` : ''
  if (status === 401) {
    return `401 Unauthorized — run "Mira: Set API Token"${suffix}`
  }
  if (status === 403) {
    return `403 Forbidden — check RBAC role, CORS/origin policy, or active L5 lease${suffix}`
  }
  return `${status} ${statusText}${suffix}`.trim()
}

export function classifyWsClose(
  code?: number,
  reason?: string,
): { code: number; reason: string; unauthorized: boolean; message: string } {
  const normalizedCode = typeof code === 'number' && Number.isFinite(code) ? code : 1000
  const normalizedReason = typeof reason === 'string' ? reason.trim() : ''
  if (normalizedCode === WS_CLOSE_UNAUTHORIZED) {
    return {
      code: normalizedCode,
      reason: normalizedReason || 'unauthorized',
      unauthorized: true,
      message: `Authentication rejected (1008${normalizedReason ? `: ${normalizedReason}` : ''}) — run "Mira: Set API Token"`,
    }
  }
  return {
    code: normalizedCode,
    reason: normalizedReason,
    unauthorized: false,
    message: normalizedReason ? `[closed ${normalizedCode}: ${normalizedReason}]` : '[closed]',
  }
}

export function buildApproveRequestBody(
  expectedHash?: string | null,
): { expectedHash?: string } {
  const hash = expectedHash?.trim()
  return hash ? { expectedHash: hash } : {}
}

export function buildApprovalQuickPickDescription(item: EvolutionApprovalSummary): string {
  const parts: string[] = []
  if (item.targetFile) parts.push(item.targetFile)
  if (item.artifactHash) parts.push(`hash:${item.artifactHash.slice(0, 12)}`)
  if (item.risk) parts.push(`risk:${item.risk}`)
  if (typeof item.requiredApprovals === 'number' && item.requiredApprovals > 0) {
    const count = Array.isArray(item.approvers) ? item.approvers.length : 0
    parts.push(`${count}/${item.requiredApprovals} approvals`)
  }
  return parts.join(' · ') || item.affectedEngine || item.id
}

export function buildL5LeaseQuickPickDescription(lease: L5LeaseSummary): string {
  const status = lease.revokedAt ? 'revoked' : lease.expired ? 'expired' : 'active'
  const expiresIso = Number.isFinite(lease.expiresAt)
    ? new Date(lease.expiresAt).toISOString()
    : 'unknown'
  return `[${status}] actor:${lease.actorId} · expires:${expiresIso}`
}
