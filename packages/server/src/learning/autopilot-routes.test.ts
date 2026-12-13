import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { Bus } from '../bus/index.js'
import { createDatabase, migrate } from '../storage/db.js'
import { createLearningSystem, mountLearningRoutes } from './index.js'
import { mountEvolutionRoutes } from '../routes/evolution.js'
import { propose } from '../evolution/proposal.js'
import { diagnose } from '../evolution/diagnosis.js'
import { AutonomyLevels } from '../evolution/autonomy.js'
import { artifactHash } from '../evolution/artifact-hash.js'

describe('Autopilot & Eval real server routes', () => {
  test('GET /learning/score computes real delta across sessions and GET /eval/model/:model summarizes runs', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const system = createLearningSystem({ db, bus })
    await system.knowledge.load()
    const app = new Hono<{ Variables: { requestId: string } }>()
    mountLearningRoutes(app, system)

    await system.usage.recordSession({
      sessionID: 'sess_prev',
      model: 'claude-test',
      steps: 4,
      totalTokensIn: 1000,
      totalTokensOut: 400,
      latencyMs: 900,
      toolCalls: 2,
      toolErrors: 2,
      doomLoops: 1,
      success: false,
      compactionCount: 0,
      createdAt: Date.now() - 10_000,
    })

    await system.usage.recordSession({
      sessionID: 'sess_curr',
      model: 'claude-test',
      steps: 3,
      totalTokensIn: 800,
      totalTokensOut: 300,
      latencyMs: 500,
      toolCalls: 2,
      toolErrors: 0,
      doomLoops: 0,
      success: true,
      compactionCount: 0,
      createdAt: Date.now(),
    })

    const scoreRes = await app.request('/learning/score')
    expect(scoreRes.status).toBe(200)
    const scoreJson = (await scoreRes.json()) as {
      sessionID: string
      score: number
      previousScore: number
      delta: number
    }
    expect(scoreJson.sessionID).toBe('sess_curr')
    expect(scoreJson.score).toBeGreaterThan(scoreJson.previousScore)
    expect(scoreJson.delta).toBe(Number((scoreJson.score - scoreJson.previousScore).toFixed(2)))

    const modelRes = await app.request('/eval/model/claude-test')
    expect(modelRes.status).toBe(200)
    const modelJson = (await modelRes.json()) as {
      model: string
      successRate: number
      sessions: number
      lastEvalAt: string
    }
    expect(modelJson.model).toBe('claude-test')
    expect(modelJson.sessions).toBe(2)
    expect(modelJson.successRate).toBe(0.5)
    expect(modelJson.lastEvalAt).toBeTruthy()
  })

  test('GET /evolution/approvals exposes change diff, targetFile, painPointId, and artifactHash for Autopilot UI', async () => {
    const db = createDatabase(':memory:')
    await migrate(db)
    const bus = new Bus()
    const app = new Hono<{ Variables: { requestId: string } }>()

    const { ApprovalGate } = await import('../evolution/approval.js')
    const approvalGate = new ApprovalGate({ allowMockApproval: false })
    mountEvolutionRoutes(app, {
      db,
      bus,
      approvalGate,
      resolveOwner: (tok) => (tok === 'op-tok' ? 'alice' : undefined),
      resolveRole: (tok) => (tok === 'op-tok' ? 'operator' : 'viewer'),
    })

    const prop = propose(
      diagnose({
        failure: 'memory pressure in compaction loop',
        evidence: {},
        timestamp: Date.now(),
      }),
    )
    const diff = '--- a/packages/server/src/memory/memory_controller.ts\n+++ b/packages/server/src/memory/memory_controller.ts\n@@ -1 +1 @@\n-export const CAP = 10\n+export const CAP = 20\n'
    const artifact = {
      targetFile: 'packages/server/src/memory/memory_controller.ts',
      change: diff,
    }
    approvalGate.requestApproval(
      prop,
      AutonomyLevels.Suggest,
      { level: 'high', score: 0.85, reasons: ['high-risk test'] },
      artifact,
    )

    const res = await app.request('/evolution/approvals', {
      headers: { Authorization: 'Bearer op-tok' },
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      ok: boolean
      pending: Array<{
        id: string
        painPointId: string
        change: string
        targetFile: string | null
        artifactHash: string | null
      }>
    }
    expect(json.ok).toBe(true)
    expect(json.pending.length).toBe(1)
    expect(json.pending[0]!.id).toBe(prop.id)
    expect(json.pending[0]!.painPointId).toBe(prop.affectedEngine)
    expect(json.pending[0]!.targetFile).toBe(artifact.targetFile)
    expect(json.pending[0]!.change).toBe(diff)
    expect(json.pending[0]!.artifactHash).toBe(artifactHash(artifact))
  })
})
