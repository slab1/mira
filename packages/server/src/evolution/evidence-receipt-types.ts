/**
 * Neutral type-only module shared by the signer (governance) and the skill candidate
 * registry (provider-facing). Holds no key material and no behavior (R9 / Rule C).
 */
export interface EvidenceBoundApprovalReceipt {
  candidateId: string
  skillSlug: string
  artifactHash: string
  evaluationEvidenceHash: string
  heldOutSetHash: string
  baselineConfigHash: string
  approvedBy: string
  decidedAt: number
  authoritative: true
}

/**
 * Capability the registry must be GIVEN by governance wiring to issue or verify receipts.
 * The registry never imports a signer; with no authority it refuses (fail-closed).
 */
export interface EvidenceReceiptAuthority {
  sign(receipt: EvidenceBoundApprovalReceipt, signingKey?: string): string | null
  verify(opts: {
    receipt: EvidenceBoundApprovalReceipt
    signature: string | undefined | null
    candidate: { candidateHash: string }
    evidence: { evidenceHash: string; heldOutSetHash: string; baselineConfigHash: string }
    signingKey?: string
  }): boolean
  /** True when a signing key (explicit or configured) exists. */
  configured(signingKey?: string): boolean
}
