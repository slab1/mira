declare const Bun: {
  argv: string[]
}
declare const process: {
  exit(code: number): never
}

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue | undefined }

export interface GovernanceCommandDeps {
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>
}

const BOOLEAN_FLAGS = new Set([
  '--json',
  '--all',
  '--offline',
  '--help',
  '-h',
  '--version',
  '-v',
  '--yes',
  '-y',
  '--quiet',
  '-q',
  '--verbose',
])

export function getSubcommandPositional(argv: string[], subcommand: string | string[]): string {
  const args = argv.slice(3)
  const positionals: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (a.startsWith('--') || (a.startsWith('-') && a.length === 2)) {
      if (!BOOLEAN_FLAGS.has(a)) {
        const next = args[i + 1]
        if (next && !next.startsWith('-')) i++
      }
      continue
    }
    positionals.push(a)
  }
  const names = Array.isArray(subcommand) ? subcommand : [subcommand]
  const rest = positionals[0] && names.includes(positionals[0]) ? positionals.slice(1) : positionals
  return (rest[0] ?? '').trim()
}

export async function cmdEvolutionApprovals(deps: GovernanceCommandDeps): Promise<void> {
  const res = await deps.apiFetch('/evolution/approvals')
  if (!res.ok) {
    console.error(`evolution approvals failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    count?: number
    pending?: Array<{
      id: string
      title?: string
      targetFile?: string | null
      artifactHash?: string | null
      risk?: string
      level?: number
      approvers?: string[]
      requiredApprovals?: number
    }>
  }
  const pending = data.pending ?? []
  if (pending.length === 0) {
    console.log('No pending evolution approvals')
    return
  }
  for (const p of pending) {
    const hash = p.artifactHash ? `hash:${p.artifactHash.slice(0, 12)}` : 'hash:none'
    const twoPerson =
      (p.requiredApprovals ?? 1) > 1
        ? ` approvals:${p.approvers?.length ?? 0}/${p.requiredApprovals}`
        : ''
    console.log(
      `${p.id}  [${p.risk ?? 'unknown'} L${p.level ?? '?'}]  ${hash}${twoPerson}  ${p.targetFile ?? ''}  ${p.title ?? ''}`,
    )
  }
}

export async function cmdEvolutionDecide(
  decision: 'approve' | 'deny',
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  const id = String(opts.id ?? getSubcommandPositional(Bun.argv, decision)).trim()
  if (!id) {
    console.error(`evolution ${decision} requires <id> — e.g. mira evolution ${decision} <id>`)
    process.exit(1)
  }
  let expectedHash = typeof opts.hash === 'string' ? opts.hash.trim() : ''
  if (decision === 'approve' && !expectedHash) {
    // Auto-fetch artifactHash from /evolution/approvals so CLI approvals are TOCTOU-bound.
    try {
      const qRes = await deps.apiFetch('/evolution/approvals')
      if (qRes.ok) {
        const q = (await qRes.json()) as {
          pending?: Array<{ id: string; artifactHash?: string | null }>
        }
        const match = q.pending?.find((p) => p.id === id)
        if (match?.artifactHash) expectedHash = match.artifactHash
      }
    } catch {}
  }
  const body: Record<string, JsonValue> = {}
  if (decision === 'approve' && expectedHash) body.expectedHash = expectedHash
  if (decision === 'deny' && typeof opts.reason === 'string' && opts.reason.trim()) {
    body.reason = opts.reason.trim()
  }
  const res = await deps.apiFetch(`/evolution/${decision}/${encodeURIComponent(id)}`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    console.error(`evolution ${decision} failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

export async function cmdEvolutionExport(
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  const id = String(opts.id ?? getSubcommandPositional(Bun.argv, ['export', 'pr', 'github'])).trim()
  if (!id) {
    console.error('evolution export requires <id> — e.g. mira evolution export <id> [--json]')
    process.exit(1)
  }
  const fetchProposalRecord = async () => {
    const pRes = await deps.apiFetch('/evolution/proposals')
    if (!pRes.ok) return { ok: false as const, status: pRes.status, text: await pRes.text() }
    const data = (await pRes.json()) as {
      proposals?: Array<{
        id: string
        state?: string
        targetFile?: string | null
        change?: string
        [k: string]: unknown
      }>
    }
    const match = data.proposals?.find((p) => p.id === id)
    if (!match) return { ok: false as const, status: 404, text: `proposal ${id} not found` }
    return { ok: true as const, match }
  }

  if (opts.json) {
    const found = await fetchProposalRecord()
    if (!found.ok) {
      console.error(`evolution export failed: ${found.status} ${found.text}`)
      process.exit(1)
    }
    console.log(JSON.stringify(found.match, null, 2))
    return
  }

  const res = await deps.apiFetch(
    `/evolution/proposals/${encodeURIComponent(id)}/github-markdown`,
  )
  if (!res.ok) {
    const found = await fetchProposalRecord()
    if (found.ok) {
      const changeText = found.match.change ?? ''
      const runs = changeText.match(/`+/g) ?? []
      const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)))
      console.log(
        `# Mira Evolution Proposal: ${found.match.id}\n\nState: ${found.match.state}\nTarget: ${found.match.targetFile ?? 'none'}\n\n${fence}diff\n${changeText}\n${fence}`,
      )
      return
    }
    console.error(`evolution export failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const text = await res.text()
  console.log(text)
}

export async function cmdEvolutionRollback(
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  const id = String(opts.id ?? getSubcommandPositional(Bun.argv, 'rollback')).trim()
  if (!id) {
    console.error(
      'evolution rollback requires <id> — e.g. mira evolution rollback <id> [--idempotency-key <key>]',
    )
    process.exit(1)
  }
  const idempotencyKey =
    typeof opts['idempotency-key'] === 'string' && opts['idempotency-key'].trim()
      ? opts['idempotency-key'].trim()
      : typeof opts.key === 'string' && opts.key.trim()
        ? opts.key.trim()
        : undefined
  const body: Record<string, JsonValue> = {}
  if (idempotencyKey) body.idempotencyKey = idempotencyKey
  if (typeof opts.reason === 'string' && opts.reason.trim()) body.reason = opts.reason.trim()
  const res = await deps.apiFetch(`/evolution/rollback/${encodeURIComponent(id)}`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    console.error(`evolution rollback failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

export async function cmdL5List(
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  const includeRevoked = Boolean(opts.all || opts['include-revoked'] || opts.includeRevoked)
  const qs = includeRevoked ? '?all=1' : ''
  const res = await deps.apiFetch(`/workspaces/mira-dev${qs}`)
  if (!res.ok) {
    console.error(`l5 list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    ok?: boolean
    count?: number
    leases?: Array<{
      leaseId: string
      workspaceId: string | null
      branch: string
      actorId: string
      issuedAt: number
      expiresAt: number
      revokedAt: number | null
      expired?: boolean
    }>
  }
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  const leases = data.leases ?? []
  if (leases.length === 0) {
    console.log('No L5 maintainer leases')
    return
  }
  for (const l of leases) {
    const status = l.revokedAt ? 'revoked' : l.expired ? 'expired' : 'active'
    const ws = l.workspaceId ?? l.leaseId
    console.log(
      `${ws}  [${status}]  branch:${l.branch}  actor:${l.actorId}  expires:${new Date(l.expiresAt).toISOString()}`,
    )
  }
}

export async function cmdL5Revoke(
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  const workspaceId = String(
    opts.id ?? opts.workspace ?? getSubcommandPositional(Bun.argv, 'revoke'),
  ).trim()
  if (!workspaceId) {
    console.error('l5 revoke requires <workspaceId> — e.g. mira l5 revoke <workspaceId>')
    process.exit(1)
  }
  const reason =
    typeof opts.reason === 'string' && opts.reason.trim()
      ? opts.reason.trim()
      : 'revoked via mira cli'
  const res = await deps.apiFetch(`/workspaces/mira-dev/${encodeURIComponent(workspaceId)}/revoke`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
  if (!res.ok) {
    console.error(`l5 revoke failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}
