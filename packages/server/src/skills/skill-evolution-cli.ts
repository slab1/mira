/**
 * Human-run commands for the skill-evolution registry. Offline only: no model calls.
 *   register <slug> <file>          register the current on-disk skill as the baseline
 *   status [slug]                   list versions and their states
 *   binding <slug> <versionPrefix>  print the hash an approval receipt must carry
 *   approve <slug> <versionPrefix> --approver <name> [--allow-unsigned]
 *   activate <slug> <versionPrefix>
 *   rollback <slug>
 * Approval signs with MIRA_APPROVAL_SIGNING_KEY; without it, approval is refused unless
 * --allow-unsigned is passed explicitly (and that is recorded as an unsigned approval).
 */
import { readFileSync } from 'node:fs'
import { signReceipt } from '../evolution/approval-signing.js'
import type { SkillRegistry } from './skill-evolution.js'

export interface CliIO {
  out: (s: string) => void
  err: (s: string) => void
}

function resolveVersion(reg: SkillRegistry, slug: string, prefix: string): string {
  const m = reg.all(slug).filter((v) => v.versionHash.startsWith(prefix))
  if (m.length !== 1)
    throw new Error(
      m.length ? `ambiguous version prefix "${prefix}"` : `no version matching "${prefix}"`,
    )
  return m[0].versionHash
}

export function runSkillEvolutionCli(
  argv: string[],
  makeRegistry: (allowUnsigned: boolean) => SkillRegistry,
  io: CliIO,
): number {
  const [cmd, slug, arg] = argv
  const flag = (n: string) => argv.includes(`--${n}`)
  const val = (n: string) => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  try {
    const reg = makeRegistry(flag('allow-unsigned'))
    switch (cmd) {
      case 'register': {
        if (!slug || !arg) throw new Error('usage: register <slug> <file>')
        io.out(
          `registered baseline ${reg.registerBaseline(slug, readFileSync(arg, 'utf8'), 'cli').slice(0, 12)}`,
        )
        return 0
      }
      case 'status': {
        const vs = reg.all(slug)
        if (!vs.length) io.out('no versions')
        for (const v of vs)
          io.out(
            `${v.slug} ${v.versionHash.slice(0, 12)} ${v.status}${v.parentHash ? ` (from ${v.parentHash.slice(0, 8)})` : ' (baseline)'} ${v.evaluation ? `eval=${v.evaluation.decision}` : ''}`.trimEnd(),
          )
        return 0
      }
      case 'binding': {
        if (!slug || !arg) throw new Error('usage: binding <slug> <versionPrefix>')
        io.out(reg.bindingFor(slug, resolveVersion(reg, slug, arg)))
        return 0
      }
      case 'approve': {
        if (!slug || !arg)
          throw new Error('usage: approve <slug> <versionPrefix> --approver <name>')
        const approver = val('approver')
        if (!approver) throw new Error('--approver is required')
        const h = resolveVersion(reg, slug, arg)
        const receipt = {
          id: `skill:${slug}:${h.slice(0, 12)}`,
          approved: true as const,
          authoritative: true as const,
          approver,
          artifactHash: reg.bindingFor(slug, h),
          decidedAt: Date.now(),
        }
        const sig = signReceipt(receipt) ?? undefined
        reg.approve(slug, h, receipt, sig)
        io.out(
          `approved ${slug}@${h.slice(0, 12)} by ${approver}${sig ? ' (signed)' : ' (UNSIGNED, --allow-unsigned)'}`,
        )
        return 0
      }
      case 'activate': {
        if (!slug || !arg) throw new Error('usage: activate <slug> <versionPrefix>')
        io.out(
          `active ${slug}@${reg.activate(slug, resolveVersion(reg, slug, arg)).versionHash.slice(0, 12)}`,
        )
        return 0
      }
      case 'rollback': {
        if (!slug) throw new Error('usage: rollback <slug>')
        io.out(`rolled back to ${reg.rollback(slug).versionHash.slice(0, 12)}`)
        return 0
      }
      default:
        io.err('commands: register | status | binding | approve | activate | rollback')
        return 2
    }
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e))
    return 1
  }
}
