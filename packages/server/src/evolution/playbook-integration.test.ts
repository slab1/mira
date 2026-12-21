import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as yaml from 'js-yaml'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { EvolutionObserver } from './observer.js'
import { ImprovementLedger } from './ledger.js'
import { SystemRollbackManager } from './system-rollback.js'
import { Hono } from 'hono'
import { EvolutionCoordinator } from './coordinator.js'
import { mountPlaybookRoutes } from '../routes/playbooks-routes.js'
import { PLAYBOOKS_DIR, loadPlaybookById } from '../playbooks/loader.js'
import {
  listPlaybookAuditTrail,
  listPlaybookRevisions,
  proposePlaybookRevision,
  saveMissionProofBundle,
  seedPlaybookRevisionIfMissing,
  transitionPlaybookRevision,
  verifyPlaybookAuditSignature,
} from '../playbooks/store.js'
import type { PlaybookDef } from '../playbooks/types.js'

describe('EvolutionCoordinator playbook proposal end-to-end lifecycle', () => {
  let db: MiraDB
  let bus: Bus
  let ledger: ImprovementLedger
  let coordinator: EvolutionCoordinator
  let tempDir: string
  let playbooksDir: string
  let baselinePath: string
  let baselineDiskContent: string

  beforeEach(async () => {
    process.env.MIRA_APPROVAL_SECRET = 'test-playbook-evolution-secret-0123456789'
    process.env.MIRA_NO_AUTOPROVISION = '1'
    delete process.env.MIRA_OPERATORS

    tempDir = mkdtempSync(join(tmpdir(), 'mira-evo-playbook-'))
    playbooksDir = join(tempDir, 'playbooks')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(playbooksDir, { recursive: true })
    baselinePath = join(playbooksDir, 'repository-audit.yaml')
    copyFileSync(join(PLAYBOOKS_DIR, 'repository-audit.yaml'), baselinePath)
    baselineDiskContent = readFileSync(baselinePath, 'utf8')

    db = createDatabase(join(tempDir, 'evo.db'))
    await migrate(db)
    bus = new Bus()
    ledger = new ImprovementLedger(db, bus)
    coordinator = new EvolutionCoordinator({
      db,
      bus,
      observer: new EvolutionObserver({ bus }),
      ledger,
      systemRollback: new SystemRollbackManager(),
      repoRoot: tempDir,
    })

    const baseline = await loadPlaybookById('repository-audit', playbooksDir, db)
    expect(baseline).not.toBeNull()
    seedPlaybookRevisionIfMissing(db, {
      playbookId: 'repository-audit',
      version: baseline!.def.version,
      yamlContent: baselineDiskContent,
      artifactHash: baseline!.hash,
      state: 'approved',
      createdBy: 'system:seed',
    })
  })

  afterEach(() => {
    delete process.env.MIRA_APPROVAL_SECRET
    delete process.env.MIRA_OPERATORS
    try {
      db.sqlite.close()
    } catch {}
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {}
  })

  test('propose -> evaluate -> reject self-approval -> human approve -> promote -> rollback', async () => {
    const baseline = (await loadPlaybookById('repository-audit', playbooksDir, db))!
    const baseVersion = baseline.def.version

    // Persist a failed proof bundle triggering deterministic hardening
    saveMissionProofBundle(db, {
      id: 'proof-fail-1',
      sessionID: 'sess-evo-pb-1',
      playbookId: 'repository-audit',
      playbookVersion: baseVersion,
      playbookHash: baseline.hash,
      toolComplianceJson: JSON.stringify({ attemptedMutations: 0, violations: [] }),
      checksJson: JSON.stringify({
        zero_mutations: true,
        citations_verified: false,
        confirmed_vs_hypothesis: false,
      }),
      verdict: 'FAILED_VERIFICATION',
      unresolvedRisksJson: JSON.stringify(['Unverified file citation in audit summary']),
      telemetryJson: JSON.stringify({ toolCalls: 4 }),
      createdAt: Date.now(),
    })

    const publishedEvents: Array<{ type: string; payload: Record<string, unknown> }> = []
    bus.subscribeAll((ev) => {
      publishedEvents.push({
        type: String(ev.type),
        payload: (ev.payload ?? {}) as Record<string, unknown>,
      })
    })

    // 1. Propose via EvolutionCoordinator
    const proposed = await coordinator.proposePlaybookFromFailedProofs({
      playbookId: 'repository-audit',
      sessionID: 'sess-evo-pb-1',
      createdBy: 'operator-author',
      actorRole: 'operator',
      playbooksDir,
    })

    expect(proposed.parentVersion).toBe(baseVersion)
    expect(proposed.revision.state).toBe('under_review')
    expect(proposed.revision.version).not.toBe(baseVersion)
    expect(proposed.evidence.source).toBe('evolution-adapter')
    expect(proposed.evidence.proofBundleIds).toContain('proof-fail-1')
    expect(proposed.evidence.failedChecks).toContain('citations_verified')
    expect(proposed.evidence.failedChecks).toContain('confirmed_vs_hypothesis')

    // 2. Evaluate invariants: narrow-only toolbox, failMissionOnUnverified=true, disk untouched
    const candDef = yaml.load(proposed.revision.yamlContent) as PlaybookDef
    expect(candDef.toolbox.allowedTools).toEqual(baseline.def.toolbox.allowedTools)
    expect(candDef.toolbox.deniedTools).toEqual(baseline.def.toolbox.deniedTools)
    expect(candDef.toolbox.bashAllowlist).toEqual(baseline.def.toolbox.bashAllowlist)
    expect(candDef.toolbox.pathAllowlist).toEqual(baseline.def.toolbox.pathAllowlist)
    expect(candDef.proof.failMissionOnUnverified).toBe(true)
    expect(readFileSync(baselinePath, 'utf8')).toBe(baselineDiskContent)

    // Durable cycle, ledger, and bus event recorded
    const cycle = coordinator.getCycle(proposed.revision.id)
    expect(cycle).not.toBeNull()
    expect(cycle!.state).toBe('APPROVAL_PENDING')
    expect(cycle!.candidateId).toBe('playbook')
    expect(cycle!.artifactHash).toBe(proposed.revision.artifactHash)
    expect(cycle!.rollbackPointId).toBe(baseVersion)

    const ledgerRows = ledger.history(proposed.revision.id)
    expect(ledgerRows.length).toBeGreaterThanOrEqual(1)
    expect((ledgerRows[0]!.evidence as Record<string, unknown>)?.source).toBe('evolution-adapter')

    const busEv = publishedEvents.find((e) => e.type === 'evolution.playbook_proposal_created')
    expect(busEv).toBeDefined()
    expect(busEv!.payload.version).toBe(proposed.revision.version)

    // 3. Reject self-approval and insufficient role
    expect(() =>
      transitionPlaybookRevision(db, {
        playbookId: 'repository-audit',
        version: proposed.revision.version,
        action: 'approve',
        actorId: 'operator-author',
        actorRole: 'operator',
        rationale: 'Trying to self-approve',
        twoPersonRule: false,
      }),
    ).toThrow(/Self-approval forbidden/i)

    expect(() =>
      transitionPlaybookRevision(db, {
        playbookId: 'repository-audit',
        version: proposed.revision.version,
        action: 'approve',
        actorId: 'viewer-user',
        actorRole: 'viewer',
        rationale: 'Viewer cannot approve',
        twoPersonRule: false,
      }),
    ).toThrow(/forbidden/i)

    // 4. Approve and promote by a distinct human operator
    const approved = transitionPlaybookRevision(db, {
      playbookId: 'repository-audit',
      version: proposed.revision.version,
      action: 'approve',
      actorId: 'operator-reviewer',
      actorRole: 'operator',
      rationale: 'Verified citation and hypothesis guardrails against proof-fail-1',
      evidenceRefs: ['proof-fail-1'],
      twoPersonRule: false,
    })

    expect(approved.revision.state).toBe('approved')
    expect(verifyPlaybookAuditSignature(approved.audit)).toBe(true)

    coordinator.markPromoted(proposed.revision.id, {
      rollbackPointId: baseVersion,
      approver: 'operator-reviewer',
    })
    expect(coordinator.getCycle(proposed.revision.id)?.state).toBe('PROMOTED')

    // Previous approved version is deprecated and immutable
    const revsAfterPromote = listPlaybookRevisions(db, 'repository-audit')
    const oldRev = revsAfterPromote.find((r) => r.version === baseVersion)!
    const newRev = revsAfterPromote.find((r) => r.version === proposed.revision.version)!
    expect(oldRev.state).toBe('deprecated')
    expect(newRev.state).toBe('approved')
    expect(oldRev.artifactHash).toBe(baseline.hash)

    expect(() =>
      proposePlaybookRevision(db, {
        playbookId: 'repository-audit',
        version: newRev.version,
        yamlContent: newRev.yamlContent,
        createdBy: 'operator-author',
        actorRole: 'operator',
      }),
    ).toThrow(/immutable/i)

    // 5. Rollback to baseline version and verify signed audit trail
    const rolledBack = transitionPlaybookRevision(db, {
      playbookId: 'repository-audit',
      version: baseVersion,
      action: 'restore',
      actorId: 'admin-rollback',
      actorRole: 'admin',
      rationale: 'Rollback after canary regression review',
      twoPersonRule: false,
    })
    expect(rolledBack.revision.state).toBe('approved')
    expect(verifyPlaybookAuditSignature(rolledBack.audit)).toBe(true)

    coordinator.markRolledBack(proposed.revision.id, 'canary regression review')
    expect(coordinator.getCycle(proposed.revision.id)?.state).toBe('ROLLED_BACK')

    const revsAfterRollback = listPlaybookRevisions(db, 'repository-audit')
    expect(revsAfterRollback.find((r) => r.version === baseVersion)?.state).toBe('approved')
    expect(revsAfterRollback.find((r) => r.version === proposed.revision.version)?.state).toBe(
      'deprecated',
    )

    const audit = listPlaybookAuditTrail(db, 'repository-audit')
    expect(audit.some((a) => a.action === 'approve' && a.toState === 'approved')).toBe(true)
    expect(audit.some((a) => a.action === 'restore' && a.toState === 'approved')).toBe(true)
  })

  test('fails closed when no failed proof bundles exist', async () => {
    await expect(
      coordinator.proposePlaybookFromFailedProofs({
        playbookId: 'repository-audit',
        createdBy: 'operator-author',
        actorRole: 'operator',
        playbooksDir,
      }),
    ).rejects.toThrow(/No failed proof bundles/i)

    expect(coordinator.listCycles(10)).toEqual([])
  })

  test('HTTP routes sync synthesize, approve, restore, and reject with EvolutionCoordinator', async () => {
    const baseline = (await loadPlaybookById('repository-audit', playbooksDir, db))!
    const baseVersion = baseline.def.version

    db.sqlite
      .prepare(
        'INSERT INTO sessions (id, title, model, provider, created_at, updated_at, owner_id) VALUES (?,?,?,?,?,?,?)',
      )
      .run('sess-evo-http-1', 't', 'm', 'p', Date.now(), Date.now(), 'operator-author')

    saveMissionProofBundle(db, {
      id: 'proof-fail-http-1',
      sessionID: 'sess-evo-http-1',
      playbookId: 'repository-audit',
      playbookVersion: baseVersion,
      playbookHash: baseline.hash,
      toolComplianceJson: JSON.stringify({ attemptedMutations: 0, violations: [] }),
      checksJson: JSON.stringify({
        zero_mutations: true,
        citations_verified: false,
      }),
      verdict: 'FAILED_VERIFICATION',
      unresolvedRisksJson: JSON.stringify(['Missing citation evidence']),
      telemetryJson: JSON.stringify({ toolCalls: 2 }),
      createdAt: Date.now(),
    })

    const publishedEvents: Array<{ type: string; payload: Record<string, unknown> }> = []
    bus.subscribeAll((ev) => {
      publishedEvents.push({
        type: String(ev.type),
        payload: (ev.payload ?? {}) as Record<string, unknown>,
      })
    })

    const owners: Record<string, string> = {
      'tok-author': 'operator-author',
      'tok-reviewer': 'operator-reviewer',
      'tok-admin': 'admin-rollback',
    }
    const roles: Record<string, 'operator' | 'admin'> = {
      'tok-author': 'operator',
      'tok-reviewer': 'operator',
      'tok-admin': 'admin',
    }

    const app = new Hono<{ Variables: { requestId: string } }>()
    mountPlaybookRoutes(app, {
      db,
      bus,
      coordinator,
      playbooksDir,
      requireAuth: true,
      resolveOwner: (tok) => owners[tok],
      resolveRole: (tok) => roles[tok] ?? 'operator',
    })

    // 1. Synthesize via HTTP route creates revision + coordinator cycle + ledger + bus event
    const synthRes = await app.request('/playbooks/repository-audit/proposals/synthesize', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-author', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionID: 'sess-evo-http-1', submitForReview: true }),
    })
    expect(synthRes.status).toBe(201)
    const synthJson = (await synthRes.json()) as {
      ok: boolean
      revision: { id: string; version: string; state: string; artifactHash: string }
    }
    expect(synthJson.ok).toBe(true)
    expect(synthJson.revision.state).toBe('under_review')
    expect(readFileSync(baselinePath, 'utf8')).toBe(baselineDiskContent)

    const synthCycle = coordinator.getCycle(synthJson.revision.id)
    expect(synthCycle).not.toBeNull()
    expect(synthCycle!.state).toBe('APPROVAL_PENDING')
    expect(synthCycle!.artifactHash).toBe(synthJson.revision.artifactHash)
    expect(ledger.history(synthJson.revision.id).length).toBeGreaterThanOrEqual(1)
    expect(publishedEvents.some((e) => e.type === 'evolution.playbook_proposal_created')).toBe(true)

    // 2. Self-approval rejected and cycle stays APPROVAL_PENDING
    const selfRes = await app.request(
      `/playbooks/repository-audit/revisions/${synthJson.revision.version}/decision`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-author', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve', rationale: 'Self-approval attempt' }),
      },
    )
    expect(selfRes.status).toBe(403)
    expect(coordinator.getCycle(synthJson.revision.id)?.state).toBe('APPROVAL_PENDING')

    // 3. Distinct operator approval promotes revision and coordinator cycle
    const approveRes = await app.request(
      `/playbooks/repository-audit/revisions/${synthJson.revision.version}/decision`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-reviewer', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'approve',
          rationale: 'Verified hardened checks against proof-fail-http-1',
          evidenceRefs: ['proof-fail-http-1'],
        }),
      },
    )
    expect(approveRes.status).toBe(200)
    expect(coordinator.getCycle(synthJson.revision.id)?.state).toBe('PROMOTED')
    expect(coordinator.getCycle(synthJson.revision.id)?.approvedBy).toBe('operator-reviewer')

    // 4. Restoring baseline marks superseded promoted cycle as ROLLED_BACK
    const restoreRes = await app.request(
      `/playbooks/repository-audit/revisions/${baseVersion}/decision`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'restore',
          rationale: 'Rollback via HTTP governance route',
        }),
      },
    )
    expect(restoreRes.status).toBe(200)
    expect(coordinator.getCycle(synthJson.revision.id)?.state).toBe('ROLLED_BACK')
    expect(readFileSync(baselinePath, 'utf8')).toContain(`version: ${baseVersion}`)

    // 5. Rejecting a synthesized proposal transitions coordinator cycle to REJECTED
    const synth2Res = await app.request('/playbooks/repository-audit/proposals/synthesize', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-author', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionID: 'sess-evo-http-1', submitForReview: true }),
    })
    expect(synth2Res.status).toBe(201)
    const synth2Json = (await synth2Res.json()) as {
      revision: { id: string; version: string }
    }
    expect(coordinator.getCycle(synth2Json.revision.id)?.state).toBe('APPROVAL_PENDING')

    const rejectRes = await app.request(
      `/playbooks/repository-audit/revisions/${synth2Json.revision.version}/decision`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-reviewer', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reject', rationale: 'Superseded by rollback review' }),
      },
    )
    expect(rejectRes.status).toBe(200)
    expect(coordinator.getCycle(synth2Json.revision.id)?.state).toBe('REJECTED')
  })
})
