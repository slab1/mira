/** Pure helpers for ApprovalQueue (kept out of the .tsx so they are unit-testable). */

export type PendingApproval = {
  id: string
  title?: string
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
  cause?: string
  origin?: { createdBy: string; kind: 'system' | 'session' | 'operator' | 'unknown' }
}

const RISK_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }

/** Highest risk first, then longest-waiting first — what most needs a human surfaces on top. */
export function sortQueue(list: PendingApproval[]): PendingApproval[] {
  return [...list].sort(
    (a, b) =>
      (RISK_RANK[(a.risk ?? '').toLowerCase()] ?? 3) -
        (RISK_RANK[(b.risk ?? '').toLowerCase()] ?? 3) ||
      (a.requestedAt ?? 0) - (b.requestedAt ?? 0),
  )
}

/** Tier of the model that wrote the patch, when the server tagged it ("[model tier: local]"). */
export function modelTierTag(p: PendingApproval): string | null {
  const m = `${p.title ?? ''} ${p.cause ?? ''}`.match(/\[model tier: (local|offline|unknown)\]/)
  return m ? m[1]! : null
}

export const ORIGIN_LABEL: Record<string, string> = {
  system: 'system-generated',
  session: 'from a chat session',
  operator: 'from an operator',
  unknown: 'unknown origin',
}
