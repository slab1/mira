import { isProduction } from '../auth/dev-mode.js'
import { resolveRolePolicyForAgent } from './context.js'
import { WorkspaceLifecycleError } from './permissions.js'

/**
 * Delegation without a workspace manager falls back to the parent's cwd, i.e. no isolation.
 * That is only acceptable for read-only helpers or in dev/test. Fail closed when:
 *  - the caller named a target project/workspace (it cannot be honoured, and was silently ignored), or
 *  - the child may write and the server is not dev-like.
 */
export function assertDelegationIsolation(opts: {
  hasWorkspaceManager: boolean
  agent?: string | null
  explicitTarget: boolean
  label: string
  env?: NodeJS.ProcessEnv
}): void {
  if (opts.hasWorkspaceManager) return
  if (opts.explicitTarget) {
    throw new WorkspaceLifecycleError(
      `${opts.label}: a target project/workspace was requested but workspace isolation is unavailable in this context`,
      409,
    )
  }
  const policy = resolveRolePolicyForAgent(opts.agent)
  if (policy === 'writable' && isProduction(opts.env)) {
    throw new WorkspaceLifecycleError(
      `${opts.label}: refusing to run a writable agent without workspace isolation (no workspace manager)`,
      409,
    )
  }
}
