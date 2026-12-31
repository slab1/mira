import { afterEach, describe, expect, test } from 'bun:test'
import { createDatabase, migrate } from './db.js'
import { getUserByOwner } from './users.js'

const saved = process.env.MIRA_USER_EMAIL
afterEach(() => {
  if (saved === undefined) delete process.env.MIRA_USER_EMAIL
  else process.env.MIRA_USER_EMAIL = saved
})

describe('default user identity', () => {
  test('no config: the default owner is "user" with no email (nothing hardcoded)', async () => {
    delete process.env.MIRA_USER_EMAIL
    const db = createDatabase(':memory:')
    await migrate(db)
    const u = await getUserByOwner(db, 'default')
    expect(u.name).toBe('user')
    expect(u.profile).toBeNull()
  })

  test('MIRA_USER_EMAIL seeds the name and email from deployment config', async () => {
    process.env.MIRA_USER_EMAIL = 'ada@example.com'
    const db = createDatabase(':memory:')
    await migrate(db)
    const u = await getUserByOwner(db, 'default')
    expect(u.name).toBe('ada')
    expect(u.profile).toMatchObject({ email: 'ada@example.com' })
  })
})
