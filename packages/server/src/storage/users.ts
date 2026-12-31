/**
 * Storage — User identity (Lane B)
 *
 * One row per authenticated owner (MIRA_TOKEN → "default", MIRA_API_KEYS → the
 * key's owner). Rows are auto-created on first GET /me with the default name
 * "user"; chat introductions, web onboarding, and `mira profile set`
 * personalize the name.
 * Lane C reads the name via getUserNameForOwner to inject it into the system
 * prompt (agents address the user by name).
 */
import { eq } from 'drizzle-orm'
import type { MiraDB } from './db.js'

export type UserRow = {
  id: string
  owner: string
  name: string
  profile?: Record<string, unknown> | null
  createdAt: number
  updatedAt: number
}

/** Upsert a user row for an owner — auto-recognizes authenticated user identity/email instead of guessing. */
export async function getUserByOwner(db: MiraDB, owner: string): Promise<UserRow> {
  // Identity comes only from deployment config — never a personal address hardcoded in source.
  const defaultEmail = process.env.MIRA_USER_EMAIL || undefined
  const defaultName = defaultEmail ? defaultEmail.split('@')[0] || 'slablaykon' : 'user'

  const existing = await db.query.users.findFirst({
    where: (u, { eq }) => eq(u.owner, owner),
  })
  if (existing) {
    if (existing.name === 'user' && defaultName !== 'user') {
      const updatedAt = Date.now()
      const nextProfile = existing.profile
        ? { ...existing.profile, email: defaultEmail }
        : defaultEmail
          ? { email: defaultEmail }
          : null
      await db
        .update(db.schema.users)
        .set({ name: defaultName, profile: nextProfile, updatedAt })
        .where(eq(db.schema.users.owner, owner))
      existing.name = defaultName
      existing.profile = nextProfile
    }
    return existing
  }
  const now = Date.now()
  const row: UserRow = {
    id: crypto.randomUUID(),
    owner,
    name: defaultName,
    profile: defaultEmail ? { email: defaultEmail } : null,
    createdAt: now,
    updatedAt: now,
  }
  // Race-safe: concurrent first GET /me for the same owner — one insert wins.
  await db.insert(db.schema.users).values(row).onConflictDoNothing()
  const after = await db.query.users.findFirst({
    where: (u, { eq }) => eq(u.owner, owner),
  })
  return after ?? row
}

/**
 * Name for prompt injection (Lane C). Returns undefined when the owner is
 * unknown (legacy sessions / unauthenticated paths) so callers can skip the
 * personalization line entirely — buildSystemPrompt stays byte-identical.
 */
export async function getUserNameForOwner(
  db: MiraDB,
  owner: string | null | undefined,
): Promise<string | undefined> {
  if (!owner) return undefined
  const u = await getUserByOwner(db, owner)
  return u.name
}

/**
 * Persist a new display name (and optional profile) for an owner, creating
 * the row first if it does not yet exist.
 */
export async function setUserNameForOwner(
  db: MiraDB,
  owner: string,
  rawName: string,
): Promise<UserRow> {
  const name = rawName.trim()
  if (!name || name.length > 50) {
    throw new Error('name must be 1-50 non-empty characters')
  }
  const existing = await getUserByOwner(db, owner)
  const updatedAt = Date.now()
  await db.update(db.schema.users).set({ name, updatedAt }).where(eq(db.schema.users.owner, owner))
  return {
    ...existing,
    name,
    updatedAt,
  }
}
