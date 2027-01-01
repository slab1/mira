import type { PatchProposal } from '../../api/client'
import { canAdvance } from './helpers'
import type { LedgerEntry } from './types'

/** The improvement candidate shown in the hero card: the active governance proposal, else the latest ledger entry. */
export function deriveCandidate(proposals: PatchProposal[], ledger: LedgerEntry[]) {
  // 1. Check proposals from the governance pipeline
  const activeProposal =
    proposals.find(
      (p) => canAdvance(p.state) || p.state === 'PROPOSED' || p.state.endsWith('_PENDING'),
    ) || (proposals.length > 0 ? proposals[0] : null)
  if (activeProposal) {
    const bench = activeProposal.metadata?.benchmark as
      { summary?: string; deltaPct?: number; passed?: boolean } | undefined
    const sec = activeProposal.metadata?.security as { passed?: boolean } | undefined
    const statusStr = String(activeProposal.state ?? 'PROPOSED')
    const settled =
      statusStr === 'PROMOTED' || statusStr === 'ROLLED_BACK' || statusStr === 'REJECTED'
    return {
      sourceKind: 'proposal' as const,
      rawId: String(activeProposal.id),
      id: String(activeProposal.id).replace(/^#?/, '#'),
      title: activeProposal.reason || `Proposal ${activeProposal.id}`,
      type: activeProposal.kind || 'Quality',
      evidence: activeProposal.reason || 'Proposal submitted for evaluation',
      affectedEngine: activeProposal.kind
        ? `${activeProposal.kind.charAt(0).toUpperCase() + activeProposal.kind.slice(1)} Engine`
        : 'Core Engine',
      targetFile: activeProposal.targetFile ?? null,
      risk: activeProposal.severity || 'Medium',
      expectedImpact: activeProposal.targetFile
        ? `Target: ${activeProposal.targetFile}`
        : activeProposal.reason || 'Evaluation in progress',
      status: statusStr,
      settled,
      benchmark: bench?.summary
        ? bench.summary
        : typeof bench?.deltaPct === 'number'
          ? `${bench.deltaPct >= 0 ? '+' : ''}${bench.deltaPct.toFixed(1)}%`
          : '—',
      regression: 0,
      security: sec?.passed === false ? 'Failed' : 'Passed',
      diff: activeProposal.change || null,
      isMock: false,
    }
  }

  // 2. Check real ledger entries
  if (ledger.length > 0) {
    const top = ledger[0]
    const evObj =
      top.evidence && typeof top.evidence === 'object' && !Array.isArray(top.evidence)
        ? (top.evidence as Record<string, unknown>)
        : null
    const extractedDiff =
      typeof evObj?.patch === 'string'
        ? evObj.patch
        : typeof (evObj?.candidate as { patch?: unknown } | undefined)?.patch === 'string'
          ? String((evObj?.candidate as { patch: string }).patch)
          : null
    const extractedFile =
      typeof evObj?.targetFile === 'string'
        ? evObj.targetFile
        : typeof (evObj?.candidate as { targetFile?: unknown } | undefined)?.targetFile === 'string'
          ? String((evObj?.candidate as { targetFile: string }).targetFile)
          : null
    const statusStr = String(top.verdict ?? 'Verified')
    const lower = statusStr.toLowerCase()
    const settled =
      lower.includes('promot') || lower.includes('rollback') || lower.includes('reject')
    return {
      sourceKind: 'ledger' as const,
      rawId: String(top.id),
      id: String(top.id).replace(/^#?/, '#'),
      title: String(top.title ?? `Candidate ${top.id}`),
      type: String(top.type ?? 'Quality'),
      evidence:
        typeof top.evidence === 'string'
          ? top.evidence
          : top.evidence
            ? JSON.stringify(top.evidence)
            : 'Ledger record',
      affectedEngine: String(top.affectedEngine ?? 'Planning Engine'),
      targetFile: extractedFile,
      risk: String(top.risk ?? 'Low'),
      expectedImpact: 'Ledger verified change',
      status: statusStr,
      settled,
      benchmark: '—',
      regression: 0,
      security: 'Passed',
      diff: extractedDiff,
      isMock: false,
    }
  }

  return null
}

export type Candidate = NonNullable<ReturnType<typeof deriveCandidate>>
