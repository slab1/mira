import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Hono } from 'hono'
import type { MiraDB } from '../storage/db.js'
import type { Bus } from '../bus/index.js'
import type { Role } from '../auth/roles.js'
import { isProduction } from '../auth/dev-mode.js'
import type { JsonValue } from '../types/index.js'
import {
  PLAYBOOKS_DIR,
  loadPlaybooks,
  loadPlaybookById,
  validatePlaybookYaml,
} from '../playbooks/loader.js'
import {
  getMissionPreflightRecord,
  getMissionProofBundle,
  listPlaybookAuditTrail,
  listPlaybookExecutionHistory,
  listPlaybookRevisions,
  proposePlaybookRevision,
  transitionPlaybookRevision,
  type PlaybookApprovalAction,
} from '../playbooks/store.js'
import { synthesizePlaybookProposalFromProofFailures } from '../playbooks/evolution-adapter.js'
import type { EvolutionCoordinator } from '../evolution/coordinator.js'
import { sessionVisibleTo } from '../auth/session-access.js'

export interface PlaybookRouteDeps {
  db: MiraDB
  bus?: Bus
  coordinator?: Pick<
    EvolutionCoordinator,
    | 'proposePlaybookFromFailedProofs'
    | 'getCycle'
    | 'recordApproval'
    | 'markPromoted'
    | 'markRolledBack'
  >
  resolveOwner?: (token: string) => string | undefined
  resolveRole?: (token: string) => Role
  ownerOfSession?: (id: string) => Promise<string | null>
  orgOfSession?: (id: string) => Promise<string | null>
  orgOfOwner?: (owner: string | null | undefined) => string | undefined
  requireAuth?: boolean
  playbooksDir?: string
}

const VALID_ACTIONS = new Set<PlaybookApprovalAction>([
  'approve',
  'request_changes',
  'reject',
  'suspend',
  'restore',
])

export function mountPlaybookRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: PlaybookRouteDeps,
) {
  const strictAuth = Boolean(deps.requireAuth || isProduction())

  const enforcePlaybookAuth = (
    c: {
      req: { header: (name: string) => string | undefined }
      json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response
    },
    mutating: boolean,
    reason: string,
  ): { owner: string; role: string } | Response => {
    const authHeader = c.req.header('authorization') ?? ''
    const bearerTok = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    if (strictAuth) {
      const owner = bearerTok && deps.resolveOwner ? deps.resolveOwner(bearerTok) : undefined
      if (!owner) {
        return c.json({ ok: false, error: `${reason} requires an authenticated caller` }, 401)
      }
      const role = deps.resolveRole?.(bearerTok) ?? 'operator'
      if (mutating && role === 'viewer') {
        return c.json({ ok: false, error: `forbidden: viewer role cannot ${reason}` }, 403)
      }
      return { owner, role }
    }
    if (bearerTok && deps.resolveOwner) {
      const owner = deps.resolveOwner(bearerTok)
      if (!owner) {
        return c.json({ ok: false, error: 'invalid or expired authentication token' }, 401)
      }
      const role = deps.resolveRole?.(bearerTok) ?? 'operator'
      if (mutating && role === 'viewer') {
        return c.json({ ok: false, error: `forbidden: viewer role cannot ${reason}` }, 403)
      }
      return { owner, role }
    }
    return { owner: 'operator', role: 'operator' }
  }

  /** Strict-auth session visibility, read from the sessions table (fail closed). */
  const sessionVisible = (sessionID: string, owner: string): boolean => {
    const row = deps.db.sqlite
      .prepare('SELECT owner_id, org_id FROM sessions WHERE id = ?')
      .get(sessionID) as { owner_id?: string | null; org_id?: string | null } | undefined
    if (!row?.owner_id) return false
    return sessionVisibleTo(
      { ownerID: row.owner_id, orgID: row.org_id ?? null },
      owner,
      deps.orgOfOwner ?? (() => undefined),
    )
  }

  const playbookDir = deps.playbooksDir ?? PLAYBOOKS_DIR

  app.get('/playbooks', async (c) => {
    const auth = enforcePlaybookAuth(c, false, 'list playbooks')
    if (auth instanceof Response) return auth
    try {
      const map = await loadPlaybooks(playbookDir, deps.db)
      const allRevs = listPlaybookRevisions(deps.db)
      const list = Array.from(map.values()).map((p) => {
        const revs = allRevs.filter((r) => r.playbookId === p.def.id)
        const pendingCount = revs.filter(
          (r) => r.state === 'draft' || r.state === 'under_review',
        ).length
        return {
          id: p.def.id,
          version: p.def.version,
          title: p.def.title,
          category: p.def.category,
          state: p.def.state,
          permissionsCap: p.def.toolbox.permissionsCap,
          riskTier: p.def.preflight.riskTier,
          artifactHash: p.hash,
          triggers: p.def.metadata.triggers ?? [],
          pendingRevisions: pendingCount,
          requiredChecks: p.def.proof.requiredChecks,
        }
      })
      return c.json({
        ok: true,
        playbooks: list,
        count: list.length,
        callerRole: auth.role,
        callerOwner: auth.owner,
      })
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 500)
    }
  })

  app.get('/playbooks/approvals/pending', async (c) => {
    const auth = enforcePlaybookAuth(c, false, 'list pending playbook approvals')
    if (auth instanceof Response) return auth
    try {
      await loadPlaybooks(playbookDir, deps.db)
      const allRevs = listPlaybookRevisions(deps.db)
      const pending = allRevs.filter((r) => r.state === 'draft' || r.state === 'under_review')
      const items = pending.map((rev) => {
        const baseline = allRevs.find(
          (b) => b.playbookId === rev.playbookId && b.state === 'approved',
        )
        return {
          ...rev,
          baselineVersion: baseline?.version ?? null,
          baselineYamlContent: baseline?.yamlContent ?? null,
        }
      })
      return c.json({ ok: true, pending: items, count: items.length })
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 500)
    }
  })

  app.get('/playbooks/history/executions', async (c) => {
    const auth = enforcePlaybookAuth(c, false, 'list playbook execution history')
    if (auth instanceof Response) return auth
    try {
      const limitRaw = Number(c.req.query('limit') ?? 50)
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50
      const history = strictAuth
        ? listPlaybookExecutionHistory(deps.db, 200)
            .filter((h) => sessionVisible(h.sessionID, auth.owner))
            .slice(0, limit)
        : listPlaybookExecutionHistory(deps.db, limit)
      return c.json({ ok: true, history, count: history.length })
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 500)
    }
  })

  app.get('/playbooks/proposals/list', async (c) => {
    const auth = enforcePlaybookAuth(c, false, 'list playbook evolution proposals')
    if (auth instanceof Response) return auth
    try {
      await loadPlaybooks(playbookDir, deps.db)
      const allRevs = listPlaybookRevisions(deps.db)
      const proposals = allRevs.filter(
        (r) =>
          r.state === 'draft' ||
          r.state === 'under_review' ||
          r.state === 'rejected' ||
          Boolean(r.parentVersion),
      )
      return c.json({ ok: true, proposals, count: proposals.length })
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 500)
    }
  })

  app.get('/playbooks/:id', async (c) => {
    const auth = enforcePlaybookAuth(c, false, 'inspect playbook')
    if (auth instanceof Response) return auth
    try {
      const id = c.req.param('id')
      const item = await loadPlaybookById(id, playbookDir, deps.db)
      const revisions = listPlaybookRevisions(deps.db, id)
      const auditTrail = listPlaybookAuditTrail(deps.db, id)
      if (!item && revisions.length === 0) {
        return c.json({ ok: false, error: 'Playbook not found' }, 404)
      }
      return c.json({
        ok: true,
        playbook: item?.def ?? null,
        yamlContent: item?.content ?? revisions[0]?.yamlContent ?? '',
        artifactHash: item?.hash ?? revisions[0]?.artifactHash ?? '',
        revisions,
        auditTrail,
      })
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 500)
    }
  })

  app.post('/playbooks/:id/proposals', async (c) => {
    const auth = enforcePlaybookAuth(c, true, 'propose playbook revision')
    if (auth instanceof Response) return auth
    try {
      const id = c.req.param('id')
      const body = (await c.req.json().catch(() => ({}))) as {
        yamlContent?: string
        parentVersion?: string
        evidence?: Record<string, unknown>
        submitForReview?: boolean
      }
      if (!body.yamlContent || typeof body.yamlContent !== 'string') {
        return c.json({ ok: false, error: 'yamlContent is required' }, 400)
      }
      const validation = validatePlaybookYaml(body.yamlContent, id)
      if (!validation.ok) {
        return c.json({ ok: false, error: validation.error }, 400)
      }
      if (validation.def.id !== id) {
        return c.json(
          { ok: false, error: `YAML id "${validation.def.id}" does not match route id "${id}"` },
          400,
        )
      }
      await loadPlaybooks(playbookDir, deps.db)
      const rev = proposePlaybookRevision(deps.db, {
        playbookId: id,
        version: validation.def.version,
        yamlContent: body.yamlContent,
        parentVersion: body.parentVersion,
        createdBy: auth.owner,
        actorRole: auth.role,
        evidence: body.evidence,
        submitForReview: body.submitForReview ?? true,
      })
      deps.bus?.publish({
        type: 'playbook.governance',
        payload: {
          event: 'proposal_created',
          playbookId: id,
          version: rev.version,
          state: rev.state,
          actor: auth.owner,
        } as JsonValue,
        timestamp: Date.now(),
      })
      return c.json({ ok: true, revision: rev }, 201)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes('forbidden') ? 403 : msg.includes('immutable') ? 409 : 400
      return c.json({ ok: false, error: msg }, status)
    }
  })

  app.post('/playbooks/:id/proposals/synthesize', async (c) => {
    const auth = enforcePlaybookAuth(c, true, 'synthesize playbook proposal')
    if (auth instanceof Response) return auth
    try {
      const id = c.req.param('id')
      const body = (await c.req.json().catch(() => ({}))) as {
        sessionID?: string
        submitForReview?: boolean
        limit?: number
      }
      const requestedSession =
        typeof body.sessionID === 'string' && body.sessionID.trim()
          ? body.sessionID.trim()
          : undefined
      if (strictAuth) {
        // Evidence is read from proof bundles: one session must be visible to the caller, and
        // aggregating across every session is an admin-only action.
        if (
          requestedSession ? !sessionVisible(requestedSession, auth.owner) : auth.role !== 'admin'
        ) {
          return c.json({ ok: false, error: 'Session not found or forbidden' }, 404)
        }
      }
      const synthesizeInput = {
        playbookId: id,
        sessionID:
          typeof body.sessionID === 'string' && body.sessionID.trim()
            ? body.sessionID.trim()
            : undefined,
        createdBy: auth.owner,
        actorRole: auth.role,
        playbooksDir: playbookDir,
        submitForReview: body.submitForReview ?? true,
        limit: typeof body.limit === 'number' ? body.limit : undefined,
      }
      const synthesized = deps.coordinator
        ? await deps.coordinator.proposePlaybookFromFailedProofs(synthesizeInput)
        : await synthesizePlaybookProposalFromProofFailures(deps.db, synthesizeInput)
      deps.bus?.publish({
        type: 'playbook.governance',
        payload: {
          event: 'proposal_synthesized',
          playbookId: id,
          version: synthesized.revision.version,
          parentVersion: synthesized.parentVersion,
          state: synthesized.revision.state,
          actor: auth.owner,
          proofBundleCount: synthesized.evidence.proofBundleIds.length,
        } as JsonValue,
        timestamp: Date.now(),
      })
      return c.json({ ok: true, ...synthesized }, 201)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes('forbidden')
        ? 403
        : msg.includes('not found') || msg.includes('No failed proof bundles')
          ? 404
          : msg.includes('immutable')
            ? 409
            : 400
      return c.json({ ok: false, error: msg }, status)
    }
  })

  app.post('/playbooks/:id/revisions/:version/decision', async (c) => {
    const auth = enforcePlaybookAuth(c, true, 'decide playbook revision')
    if (auth instanceof Response) return auth
    try {
      const id = c.req.param('id')
      const version = c.req.param('version')
      const body = (await c.req.json().catch(() => ({}))) as {
        action?: PlaybookApprovalAction
        rationale?: string
        evidenceRefs?: string[]
      }
      if (!body.action || !VALID_ACTIONS.has(body.action)) {
        return c.json(
          {
            ok: false,
            error: `Invalid action "${String(body.action ?? '')}". Expected one of: approve, request_changes, reject, suspend, restore`,
          },
          400,
        )
      }
      const rationale = typeof body.rationale === 'string' ? body.rationale.trim() : ''
      if (!rationale) {
        return c.json(
          { ok: false, error: 'A non-empty rationale is required for governance actions' },
          400,
        )
      }

      await loadPlaybooks(playbookDir, deps.db)
      const previouslyApproved =
        body.action === 'restore' && deps.coordinator
          ? listPlaybookRevisions(deps.db, id).find((r) => r.state === 'approved')
          : undefined
      const result = transitionPlaybookRevision(deps.db, {
        playbookId: id,
        version,
        action: body.action,
        actorId: auth.owner,
        actorRole: auth.role,
        rationale,
        evidenceRefs: body.evidenceRefs,
      })

      // Keep EvolutionCoordinator cycle state synchronized with human governance decisions
      if (deps.coordinator) {
        if (result.pendingSecondApproval) {
          if (deps.coordinator.getCycle(result.revision.id)) {
            deps.coordinator.recordApproval(result.revision.id, {
              approved: false,
              pending: true,
              approver: auth.owner,
            })
          }
        } else if (body.action === 'approve') {
          if (deps.coordinator.getCycle(result.revision.id)) {
            deps.coordinator.markPromoted(result.revision.id, { approver: auth.owner })
          }
        } else if (body.action === 'reject') {
          if (deps.coordinator.getCycle(result.revision.id)) {
            deps.coordinator.recordApproval(result.revision.id, {
              approved: false,
              approver: auth.owner,
            })
          }
        } else if (body.action === 'suspend') {
          if (deps.coordinator.getCycle(result.revision.id)?.state === 'PROMOTED') {
            deps.coordinator.markRolledBack(result.revision.id, rationale)
          }
        } else if (
          body.action === 'restore' &&
          previouslyApproved &&
          previouslyApproved.id !== result.revision.id &&
          deps.coordinator.getCycle(previouslyApproved.id)?.state === 'PROMOTED'
        ) {
          deps.coordinator.markRolledBack(previouslyApproved.id, rationale)
        }
      }

      // Sync canonical YAML file on disk when promoting or restoring an approved revision
      if (result.revision.state === 'approved' && !result.pendingSecondApproval) {
        const validation = validatePlaybookYaml(result.revision.yamlContent, id)
        if (validation.ok) {
          try {
            writeFileSync(join(playbookDir, `${id}.yaml`), result.revision.yamlContent, 'utf-8')
          } catch (fsErr) {
            console.warn(`[playbooks] Could not sync canonical YAML file for ${id}:`, fsErr)
          }
        }
      }

      deps.bus?.publish({
        type: 'playbook.governance',
        payload: {
          event: 'revision_transition',
          playbookId: id,
          version,
          action: body.action,
          fromState: result.audit.fromState,
          toState: result.audit.toState,
          actor: auth.owner,
          pendingSecondApproval: Boolean(result.pendingSecondApproval),
        } as JsonValue,
        timestamp: Date.now(),
      })

      return c.json({ ok: true, ...result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes('not found')
        ? 404
        : msg.includes('Self-approval') || msg.includes('forbidden')
          ? 403
          : msg.includes('two-person rule')
            ? 409
            : 400
      return c.json({ ok: false, error: msg }, status)
    }
  })

  app.get('/missions/:id/proof', async (c) => {
    const auth = enforcePlaybookAuth(c, false, 'inspect mission proof bundle')
    if (auth instanceof Response) return auth
    try {
      const sessionID = c.req.param('id')
      // Fail closed under strict auth: ownership is read from the sessions table itself, so it
      // no longer depends on optional deps that the mounts never passed.
      if (strictAuth && !sessionVisible(sessionID, auth.owner)) {
        return c.json({ ok: false, error: 'Session not found or forbidden' }, 404)
      }
      const proof = getMissionProofBundle(deps.db, sessionID)
      const preflight = getMissionPreflightRecord(deps.db, sessionID)
      return c.json({ ok: true, proof: proof ?? null, preflight: preflight ?? null })
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 500)
    }
  })
}
