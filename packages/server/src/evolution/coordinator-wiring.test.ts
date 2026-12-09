import { describe, test, expect, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { EvolutionCoordinator } from './coordinator.js'
import { mountEvolutionRoutes } from '../routes/evolution.js'
import { createGovernanceGate } from '../patching/governance/index.js'

describe('coordinator wiring into governance', () => {
  const dirs: string[] = []
  const dbs: MiraDB[] = []
  afterEach(() => {
    for (const d of dbs.splice(0)) {
      try {
        d.sqlite.close()
      } catch {}
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  test('mountEvolutionRoutes exposes the coordinator and governance can bind it', async () => {
    process.env.MIRA_NO_AUTOPROVISION = '1'
    const dir = mkdtempSync(join(tmpdir(), 'mira-wiring-'))
    dirs.push(dir)
    const db = createDatabase(join(dir, 'w.db'))
    await migrate(db)
    dbs.push(db)
    const bus = new Bus()
    const app = new Hono<{ Variables: { requestId: string } }>()
    const mounted = mountEvolutionRoutes(app, { db, bus, repoRoot: dir })
    expect(mounted.coordinator).toBeInstanceOf(EvolutionCoordinator)

    const gate = createGovernanceGate({ db, bus, rootDir: dir })
    const calls: string[] = []
    const spy = new Proxy(mounted.coordinator, {
      get(t, p, r) {
        if (p === 'markPromoted') return (id: string) => calls.push(`promoted:${id}`)
        return Reflect.get(t, p, r)
      },
    })
    gate.setCollaborators({ coordinator: spy })
    // Binding is observable through the gate's private field.
    expect((gate as unknown as { coordinator?: unknown }).coordinator).toBe(spy)
    expect(calls).toEqual([])
  })
})
