import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { createDatabase, migrate } from '../storage/db.js'
import { Bus } from '../bus/index.js'
import { mountMemoryEvolutionRoutes } from './memory-evolution.js'
import { EvolutionMemory } from '../memory-evolution/evolution-memory.js'
import type { Role } from '../auth/roles.js'

async function setup(withAuth: boolean) {
  const db = createDatabase(':memory:')
  await migrate(db)
  const bus = new Bus()
  const memory = new EvolutionMemory(db, bus)
  const entry = memory.rememberFailed({ id: 'p1', title: 'x' }, 'broke')
  const app = new Hono<{ Variables: { requestId: string } }>()
  mountMemoryEvolutionRoutes(app, {
    db,
    bus,
    memory,
    ...(withAuth
      ? {
          resolveOwner: (t: string) => ({ adm: 'root', op: 'dev' })[t],
          resolveRole: (t: string): Role => (t === 'adm' ? 'admin' : 'operator'),
          bearerOf: (h?: string) => (h ?? '').replace(/^Bearer /, ''),
        }
      : {}),
  })
  const post = (path: string, tok?: string, body: object = {}) =>
    app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(tok ? { authorization: `Bearer ${tok}` } : {}),
      },
      body: JSON.stringify(body),
    })
  return { post, id: String((entry as { id: string }).id) }
}

describe('evolution memory writes require admin when credentials are in play', () => {
  test('operator cannot forget, promote or record positive evidence', async () => {
    const { post, id } = await setup(true)
    expect((await post(`/memory/evolution/${id}/forget`, 'op')).status).toBe(403)
    expect((await post(`/memory/evolution/${id}/promote`, 'op')).status).toBe(403)
    expect(
      (
        await post('/memory/evolution/remember', 'op', {
          type: 'successful',
          proposal: 'p',
          result: 'ok',
        })
      ).status,
    ).toBe(403)
  })
  test('operator may still record failures; admin may do all', async () => {
    const { post, id } = await setup(true)
    expect(
      (
        await post('/memory/evolution/remember', 'op', {
          type: 'failed',
          proposal: 'p',
          result: 'no',
        })
      ).status,
    ).toBe(200)
    expect((await post(`/memory/evolution/${id}/promote`, 'adm')).status).toBe(200)
    expect((await post(`/memory/evolution/${id}/forget`, 'adm')).status).toBe(200)
    expect(
      (
        await post('/memory/evolution/remember', 'adm', {
          type: 'successful',
          proposal: 'p',
          result: 'ok',
        })
      ).status,
    ).toBe(200)
  })
  test('without credential resolution (local dev) behaviour is unchanged', async () => {
    const { post, id } = await setup(false)
    expect((await post(`/memory/evolution/${id}/promote`)).status).toBe(200)
  })
})
