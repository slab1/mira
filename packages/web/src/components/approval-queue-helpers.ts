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

export type QueueFilter = {
  risk: 'all' | 'high' | 'medium' | 'low'
  reducedOnly: boolean
  text: string
}
export const PAGE_SIZE = 20

export function filterQueue(list: PendingApproval[], f: QueueFilter): PendingApproval[] {
  const q = f.text.trim().toLowerCase()
  return list.filter((p) => {
    if (f.risk !== 'all' && (p.risk ?? '').toLowerCase() !== f.risk) return false
    if (f.reducedOnly && !modelTierTag(p)) return false
    if (q) {
      const hay = `${p.title ?? ''} ${p.affectedEngine ?? ''} ${p.targetFile ?? ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

/** Returns the page (clamped into range) and the total page count. */
export function paginate<T>(
  list: T[],
  page: number,
  size = PAGE_SIZE,
): { items: T[]; pages: number; page: number } {
  const pages = Math.max(1, Math.ceil(list.length / size))
  const pg = Math.min(Math.max(page, 0), pages - 1)
  return { items: list.slice(pg * size, pg * size + size), pages, page: pg }
}

export type ApprovalDecisionResponse = {
  ok: boolean
  approved: boolean
  pending?: boolean
  approvers?: string[]
  requiredApprovals?: number
  reason?: string
}

export function summarizeDecisionFeedback(
  decision: 'approve' | 'deny',
  res: ApprovalDecisionResponse,
): { toast: string; tone: 'success' | 'warn' | 'error'; announce: string } {
  if (decision === 'deny') {
    return {
      toast: res.reason || 'Denied by operator',
      tone: 'warn',
      announce: 'Proposal denied',
    }
  }
  if (res.approved) {
    return {
      toast: 'Approved by operator',
      tone: 'success',
      announce: 'Proposal approved',
    }
  }
  if (res.pending) {
    const count = res.approvers?.length ?? 1
    const required = res.requiredApprovals ?? 2
    const msg =
      res.reason || `Approval recorded (${count} of ${required}) — awaiting second operator`
    return {
      toast: msg,
      tone: 'warn',
      announce: msg,
    }
  }
  const msg = res.reason || 'Approval rejected'
  return {
    toast: msg,
    tone: 'error',
    announce: msg,
  }
}
