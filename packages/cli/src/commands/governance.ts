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
  '--replay',
  '--force',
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

export async function cmdEvolutionRoi(
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  const days = typeof opts.days === 'string' && opts.days.trim() ? Number(opts.days) : 30
  const windowDays = Number.isFinite(days) && days > 0 ? Math.round(days) : 30
  const res = await deps.apiFetch(`/evolution/roi?windowDays=${windowDays}`)
  if (!res.ok) {
    console.error(`evolution roi failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    ok: boolean
    roi: {
      totalCycles: number
      promoted: number
      rejected: number
      rolledBack: number
      blocked: number
      inProgress: number
      successRate: number | null
      rollbackRate: number | null
      avgTimeToPromoteMs: number | null
      recentWindowDays: number
      recentCycles: number
    }
  }
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  const r = data.roi
  const succ = r.successRate !== null ? `${Math.round(r.successRate * 100)}%` : 'n/a'
  const roll = r.rollbackRate !== null ? `${Math.round(r.rollbackRate * 100)}%` : 'n/a'
  console.log(
    `Evolution ROI (${r.recentWindowDays}d): cycles=${r.totalCycles} (recent=${r.recentCycles}) promoted=${r.promoted} rejected=${r.rejected} rolledBack=${r.rolledBack} blocked=${r.blocked} successRate=${succ} rollbackRate=${roll}`,
  )
}

export async function cmdEvolutionDrift(
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  if (opts.replay || opts.force) {
    const res = await deps.apiFetch('/evolution/drift/replay', {
      method: 'POST',
      body: JSON.stringify({ force: Boolean(opts.force) }),
    })
    if (!res.ok) {
      console.error(`evolution drift replay failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as {
      ok: boolean
      report: {
        currentFingerprint: string
        drifted: number
        clean: number
        regressed: number
      }
    }
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2))
      return
    }
    console.log(
      `Drift replay (${data.report.currentFingerprint}): checked=${data.report.drifted} clean=${data.report.clean} regressed=${data.report.regressed}`,
    )
    return
  }

  const res = await deps.apiFetch('/evolution/drift')
  if (!res.ok) {
    console.error(`evolution drift failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    ok: boolean
    total: number
    regressed: number
    entries: Array<{
      signatureHash: string
      lastStatus: string
      targetFile: string | null
      failure: string
    }>
  }
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  console.log(`Drift registry: ${data.total} tracked (${data.regressed} regressed)`)
  for (const e of data.entries.slice(0, 20)) {
    console.log(`  ${e.signatureHash}  [${e.lastStatus}]  ${e.targetFile ?? '-'}  ${e.failure}`)
  }
}

export async function cmdEvolutionPruning(
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  const days = typeof opts.days === 'string' && opts.days.trim() ? Number(opts.days) : 45
  const staleDays = Number.isFinite(days) && days > 0 ? Math.round(days) : 45
  const res = await deps.apiFetch(`/evolution/pruning?staleDays=${staleDays}`)
  if (!res.ok) {
    console.error(`evolution pruning failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    ok: boolean
    count: number
    staleDays: number
    candidates: Array<{
      id: string
      kind: string
      reason: string
      failureRate: number
      recommendation: string
    }>
  }
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (data.candidates.length === 0) {
    console.log(`No pruning candidates found (staleDays=${data.staleDays})`)
    return
  }
  for (const c of data.candidates) {
    console.log(
      `${c.id}  [${c.kind}]  reason=${c.reason}  failRate=${Math.round(c.failureRate * 100)}%  -> ${c.recommendation}`,
    )
  }
}

export async function cmdEvolutionDpo(
  opts: Record<string, string | boolean>,
  deps: GovernanceCommandDeps,
): Promise<void> {
  const limitRaw = typeof opts.limit === 'string' && opts.limit.trim() ? Number(opts.limit) : 500
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(1000, Math.round(limitRaw)) : 500
  const res = await deps.apiFetch(`/admin/training/dpo?limit=${limit}`)
  if (!res.ok) {
    console.error(`evolution dpo failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const text = await res.text()
  if (text.trim()) {
    console.log(text.trimEnd())
  }
}
