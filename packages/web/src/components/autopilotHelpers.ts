import type { AutopilotWorkspaceSummary } from '../api/client'

export function filterWritableAgentWorkspaces(
  list: AutopilotWorkspaceSummary[],
): AutopilotWorkspaceSummary[] {
  return list.filter(
    (w) =>
      w.rolePolicy !== 'readonly' &&
      w.rolePolicy !== 'review-snapshot' &&
      w.autonomyLevel !== 'L0' &&
      !(w.expiresAt && Date.now() > w.expiresAt) &&
      (w.status === 'allocated' || w.status === 'active' || w.status === 'paused'),
  )
}
