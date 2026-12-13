import type { ArtifactVerifier } from './artifact-upgrade.js'

interface GovernanceLookup {
  get(id: string): Promise<{
    state: string
    metadata: { artifactHash?: string }
  } | null>
}

/**
 * Confirms an engine artifact against the governance gate instead of trusting the caller:
 * the proposal must exist, be PROMOTED (i.e. passed every stage and human approval), and its
 * recorded artifact hash must equal the artifact's patchHash.
 */
export function createGovernanceArtifactVerifier(governance: GovernanceLookup): ArtifactVerifier {
  return async (artifact) => {
    const proposal = await governance.get(artifact.proposalId)
    if (!proposal) return { ok: false, reason: `proposal ${artifact.proposalId} not found` }
    if (proposal.state !== 'PROMOTED') {
      return {
        ok: false,
        reason: `proposal ${artifact.proposalId} is ${proposal.state}, not PROMOTED`,
      }
    }
    const recorded = proposal.metadata?.artifactHash
    if (!recorded)
      return { ok: false, reason: `proposal ${artifact.proposalId} has no recorded artifact hash` }
    if (recorded !== artifact.patchHash) {
      return { ok: false, reason: 'patchHash does not match the promoted proposal artifact' }
    }
    return { ok: true }
  }
}
