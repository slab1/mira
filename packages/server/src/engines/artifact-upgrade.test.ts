import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { EngineRegistry } from './registry.js'
import { AgentEngine } from './agent.js'
import { ToolEngine } from './tool.js'
import { SecurityEngine } from './security.js'
import { EvolutionEngine } from './evolution.js'
import { VerifiedArtifactUpgrader, type CandidateArtifact } from './artifact-upgrade.js'
import { createGovernanceArtifactVerifier } from './governance-verifier.js'
import { mountEngineRoutes } from '../routes/engines.js'

const SRC = 'packages/server/src/'
const art = (over: Partial<CandidateArtifact> = {}): CandidateArtifact => ({
  proposalId: 'prop_1',
  patchHash: 'abcdef0123456789',
  verification: { verified: true, provenance: 'measured' },
  targetFiles: [`${SRC}agents/templates.ts`],
  ...over,
})

describe('VerifiedArtifactUpgrader', () => {
  const mk = () => new VerifiedArtifactUpgrader({ engineId: 'agent', scope: [`${SRC}agents/`] })

  test('refuses bare bumps, unverified, heuristic, and missing hashes', async () => {
    const u = mk()
    expect((await u.upgrade('1.0.0')).upgraded).toBe(false)
    expect((await u.upgrade('1.0.0', art({ verification: { verified: false } }))).upgraded).toBe(
      false,
    )
    expect(
      (await u.upgrade('1.0.0', art({ verification: { verified: true, provenance: 'heuristic' } })))
        .upgraded,
    ).toBe(false)
    expect((await u.upgrade('1.0.0', art({ patchHash: '' }))).upgraded).toBe(false)
  })

  test('requires targetFiles that prove scope', async () => {
    const u = mk()
    const none = await u.upgrade('1.0.0', art({ targetFiles: [] }))
    expect(none.reason).toContain('targetFiles required')
    const outside = await u.upgrade('1.0.0', art({ targetFiles: [`${SRC}tools/bash.ts`] }))
    expect(outside.upgraded).toBe(false)
    expect(outside.reason).toContain('outside engine agent scope')
    const mixed = await u.upgrade(
      '1.0.0',
      art({ targetFiles: [`${SRC}agents/a.ts`, `${SRC}tools/x.ts`] }),
    )
    expect(mixed.upgraded).toBe(false)
  })

  test('control-plane files are refused even when inside the scope prefix', async () => {
    const u = new VerifiedArtifactUpgrader({ engineId: 'evo', scope: [`${SRC}evolution/`] })
    const r = await u.upgrade('1.0.0', art({ targetFiles: [`${SRC}evolution/approval.ts`] }))
    expect(r.upgraded).toBe(false)
    expect(r.reason).toContain('control-plane')
  })

  test('applies a scoped verified artifact, bumps version, and rolls back', async () => {
    const u = mk()
    const r = await u.upgrade('1.0.0', art())
    expect(r).toMatchObject({ upgraded: true, fromVersion: '1.0.0', toVersion: '1.0.1' })
    expect(u.activeArtifact()?.proposalId).toBe('prop_1')
    expect(u.rollback()).toBe('1.0.0')
    expect(u.activeArtifact()).toBeNull()
    expect(u.rollback()).toBeNull()
  })

  test('an external verifier can veto, and a throwing verifier fails closed', async () => {
    const veto = new VerifiedArtifactUpgrader({
      engineId: 'agent',
      scope: [`${SRC}agents/`],
      verifier: async () => ({ ok: false, reason: 'not promoted' }),
    })
    const r = await veto.upgrade('1.0.0', art())
    expect(r.upgraded).toBe(false)
    expect(r.reason).toContain('not promoted')
    const boom = new VerifiedArtifactUpgrader({
      engineId: 'agent',
      scope: [`${SRC}agents/`],
      verifier: () => {
        throw new Error('db down')
      },
    })
    expect((await boom.upgrade('1.0.0', art())).upgraded).toBe(false)
  })
})

describe('engines adopt verified artifacts', () => {
  test('an engine is upgradable only with an in-scope verified artifact, and rolls back', async () => {
    const eng = new AgentEngine()
    expect((await eng.upgrade()).upgraded).toBe(false)
    expect(eng.stageCandidate(art({ targetFiles: [`${SRC}tools/x.ts`] })).staged).toBe(false)
    expect(eng.stageCandidate(art()).staged).toBe(true)
    const up = await eng.upgrade()
    expect(up.upgraded).toBe(true)
    expect(eng.version).toBe('0.1.1')
    await eng.rollback()
    expect(eng.version).toBe('0.1.0')
  })

  test('scopes are per engine: a tools artifact upgrades tool but not security', async () => {
    const tool = new ToolEngine({ count: () => 1 })
    const sec = new SecurityEngine()
    const a = art({ targetFiles: [`${SRC}tools/glob.ts`] })
    expect((await tool.upgrade(a)).upgraded).toBe(true)
    expect((await sec.upgrade(a)).upgraded).toBe(false)
  })

  test('registry-wide verifier gates every engine, including evolution', async () => {
    const registry = new EngineRegistry()
    const agent = new AgentEngine()
    const evo = new EvolutionEngine()
    registry.register(agent)
    registry.setArtifactVerifier(async () => ({ ok: false, reason: 'governance says no' }))
    registry.register(evo) // registered after: still receives the verifier
    expect((await agent.upgrade(art())).reason).toContain('governance says no')
    expect(
      (await evo.upgrade(art({ targetFiles: [`${SRC}evolution/candidate.ts`] }))).reason,
    ).toContain('governance says no')
    expect((await evo.upgrade(art({ targetFiles: undefined }))).reason).toContain(
      'targetFiles required',
    )
    expect(
      (await evo.upgrade(art({ targetFiles: [`${SRC}evolution/approval.ts`] }))).reason,
    ).toContain('control-plane')
    registry.setArtifactVerifier(undefined)
    expect((await agent.upgrade(art())).upgraded).toBe(true)
  })
})

describe('createGovernanceArtifactVerifier', () => {
  const gov = (p: { state: string; artifactHash?: string } | null) =>
    createGovernanceArtifactVerifier({
      get: async () => (p ? { state: p.state, metadata: { artifactHash: p.artifactHash } } : null),
    })
  test('accepts only a PROMOTED proposal whose recorded hash matches', async () => {
    const a = art()
    expect((await gov(null)(a)).ok).toBe(false)
    expect((await gov({ state: 'CANARY_PASSED', artifactHash: a.patchHash })(a)).ok).toBe(false)
    expect((await gov({ state: 'PROMOTED' })(a)).ok).toBe(false)
    expect((await gov({ state: 'PROMOTED', artifactHash: 'other' })(a)).ok).toBe(false)
    expect((await gov({ state: 'PROMOTED', artifactHash: a.patchHash })(a)).ok).toBe(true)
  })
})

describe('POST /engines/:id/upgrade with a candidate', () => {
  function app(verifierOk: boolean) {
    const registry = new EngineRegistry()
    registry.register(new AgentEngine())
    registry.setArtifactVerifier(async () => ({ ok: verifierOk, reason: 'nope' }))
    const a = new Hono<{ Variables: { requestId: string } }>()
    mountEngineRoutes(a, { registry })
    return a
  }
  const post = (a: ReturnType<typeof app>, candidate: unknown) =>
    a.request('/engines/agent/upgrade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate }),
    })

  test('promoted, in-scope candidate upgrades a non-evolution engine', async () => {
    const res = await post(app(true), art())
    expect(res.status).toBe(200)
  })
  test('governance veto, out-of-scope, and no-candidate requests are 409', async () => {
    expect((await post(app(false), art())).status).toBe(409)
    expect((await post(app(true), art({ targetFiles: [`${SRC}tools/x.ts`] }))).status).toBe(409)
    const bare = await app(true).request('/engines/agent/upgrade', { method: 'POST' })
    expect(bare.status).toBe(409)
  })
})
