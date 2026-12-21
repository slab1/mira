import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { createDatabase } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import {
  SessionAutonomyStore,
  applyAutonomyPolicy,
  buildSessionGovernanceSnapshot,
} from './autonomy.js'
import { mountSessionRoutes } from '../routes/session.js'
import type { MiraDB } from '../storage/db.js'
import type { SessionPrompt } from './prompt.js'
import type { Role } from '../auth/roles.js'

describe('SessionAutonomyStore & applyAutonomyPolicy', () => {
  it('defaults to assist (implicit) and persists explicit changes across instances', () => {
    const db = createDatabase(':memory:')
    try {
      const store1 = new SessionAutonomyStore(db as unknown as MiraDB)
      const initial = store1.getRecord('sess_1')
      expect(initial.mode).toBe('assist')
      expect(initial.updatedAt).toBeNull()

      store1.set('sess_1', 'watch', 'alice')
      const store2 = new SessionAutonomyStore(db as unknown as MiraDB)
      const persisted = store2.getRecord('sess_1')
      expect(persisted.mode).toBe('watch')
      expect(persisted.updatedBy).toBe('alice')
      expect(typeof persisted.updatedAt).toBe('number')
    } finally {
      db.sqlite.close()
    }
  })

  it('never widens deny and enforces watch/assist/autonomous strictly on mutating tools', () => {
    const deny = { action: 'deny' as const, reason: 'explicit deny' }
    const allow = { action: 'allow' as const, reason: 'allowed by default rule' }

    // Never widens deny
    expect(applyAutonomyPolicy('autonomous', 'write', true, deny).action).toBe('deny')
    expect(applyAutonomyPolicy('assist', 'write', true, deny).action).toBe('deny')
    expect(applyAutonomyPolicy('watch', 'write', true, deny).action).toBe('deny')

    // Non-mutating reads remain allowed in all modes
    expect(applyAutonomyPolicy('watch', 'read', false, allow).action).toBe('allow')
    expect(applyAutonomyPolicy('assist', 'read', false, allow).action).toBe('allow')

    // Mutating tools narrowed by mode
    expect(applyAutonomyPolicy('watch', 'write', true, allow).action).toBe('deny')
    expect(applyAutonomyPolicy('assist', 'edit', true, allow).action).toBe('ask')
    expect(applyAutonomyPolicy('autonomous', 'edit', true, allow).action).toBe('allow')

    // Autonomous mode NEVER converts an existing ask into allow (e.g. L2/L3 bash, write escalation)
    const ask = { action: 'ask' as const, reason: 'L2 git op requires confirmation' }
    expect(applyAutonomyPolicy('autonomous', 'bash', true, ask).action).toBe('ask')

    // Autonomous mode NEVER bypasses human/control-plane boundary tools even if base rule was allow
    expect(applyAutonomyPolicy('autonomous', 'question', false, allow).action).toBe('ask')
    expect(applyAutonomyPolicy('autonomous', 'l5_lease', false, allow).action).toBe('ask')
    expect(applyAutonomyPolicy('autonomous', 'approval_gate', false, allow).action).toBe('ask')
    expect(applyAutonomyPolicy('autonomous', 'question', false, deny).action).toBe('deny')
  })

  it('builds live governance snapshots reflecting role, mode, and guardrails', () => {
    const viewerSnap = buildSessionGovernanceSnapshot({
      sessionID: 's1',
      autonomyMode: 'autonomous',
      role: 'viewer',
      guardrailsEnforced: true,
      updatedAt: Date.now(),
      updatedBy: 'admin',
    })
    expect(viewerSnap.canMutate).toBe(false)
    expect(viewerSnap.cannot[0]).toContain('viewer role')

    const watchSnap = buildSessionGovernanceSnapshot({
      sessionID: 's1',
      autonomyMode: 'watch',
      role: 'operator',
      guardrailsEnforced: true,
      updatedAt: Date.now(),
      updatedBy: 'op',
    })
    expect(watchSnap.canMutate).toBe(false)
    expect(watchSnap.cannot[0]).toContain('Watch mode')
  })
})

describe('GET/POST /session/:id/autonomy and GET /session/:id/governance', () => {
  function setupApp() {
    const db = createDatabase(':memory:')
    const bus = new Bus()
    const events: string[] = []
    bus.subscribeAll((e) => events.push(e.type))

    const tokens: Record<string, { owner: string; role: Role }> = {
      'tok-viewer': { owner: 'v1', role: 'viewer' },
      'tok-op': { owner: 'o1', role: 'operator' },
    }
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountSessionRoutes(app, {
      db: db as unknown as MiraDB,
      bus,
      prompt: {} as unknown as SessionPrompt,
      authorizedSession: async (id) =>
        id === 's1'
          ? {
              id: 's1',
              title: 'Test',
              model: 'm',
              provider: 'openrouter',
              createdAt: 1,
              updatedAt: 1,
              parentID: null,
              agent: null,
              ownerID: 'o1',
              orgID: null,
              tokensIn: null,
              tokensOut: null,
              costUsd: null,
              cwd: null,
              projectId: null,
            }
          : null,
      ownerOfSession: async () => 'o1',
      orgOfOwner: () => undefined,
      orgOfSession: async () => null,
      resolveOwner: (t) => tokens[t]?.owner,
      resolveRole: (t) => tokens[t]?.role ?? 'viewer',
      bearerOf: (h) => (h?.startsWith('Bearer ') ? h.slice(7).trim() : ''),
      OWNERSHIP_ENABLED: true,
      sessionOwnerCache: new Map(),
    })
    return { app, db, events }
  }

  it('validates mode, enforces viewer 403, persists changes, and emits session.updated', async () => {
    const { app, db, events } = setupApp()
    try {
      // Missing session
      expect((await app.request('/session/missing/autonomy')).status).toBe(404)

      // Viewer denied mutation
      const viewerRes = await app.request('/session/s1/autonomy', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-viewer', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'autonomous' }),
      })
      expect(viewerRes.status).toBe(403)

      // Invalid mode rejected
      const badRes = await app.request('/session/s1/autonomy', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-op', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'yolo' }),
      })
      expect(badRes.status).toBe(400)

      // Operator persists watch mode
      const okRes = await app.request('/session/s1/autonomy', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-op', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'watch' }),
      })
      expect(okRes.status).toBe(200)
      const okJson = (await okRes.json()) as {
        mode: string
        explicit: boolean
        governance: { canMutate: boolean }
      }
      expect(okJson.mode).toBe('watch')
      expect(okJson.explicit).toBe(true)
      expect(okJson.governance.canMutate).toBe(false)
      expect(events).toContain('session.updated')

      // Governance snapshot reads persisted mode back
      const govRes = await app.request('/session/s1/governance', {
        headers: { Authorization: 'Bearer tok-op' },
      })
      expect(govRes.status).toBe(200)
      const govJson = (await govRes.json()) as {
        explicit: boolean
        governance: { autonomyMode: string; role: string }
      }
      expect(govJson.explicit).toBe(true)
      expect(govJson.governance.autonomyMode).toBe('watch')
      expect(govJson.governance.role).toBe('operator')
    } finally {
      db.sqlite.close()
    }
  })
})
