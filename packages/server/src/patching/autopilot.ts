/**
 * Mira Autopilot — turn verified self-patches into GitHub PRs
 *
 * Opt-in via MIRA_AUTOPILOT=1. For a verified patch this makes a throwaway
 * shallow clone, applies the change there, commits on a dedicated branch,
 * pushes, and opens a PR. The live checkout is never touched, so it works the
 * same in a container with no .git directory. Never force-pushes.
 *
 * Remote:  MIRA_PR_REPO=owner/repo (or a git URL); else the live checkout's origin.
 * Base:    MIRA_PR_BASE (default "main").
 * Auth:    GITHUB_PAT — used for clone/push via a per-command header and for the
 *          GitHub REST API (no `gh` binary needed). Without it, falls back to
 *          ambient git auth plus `gh` when installed.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { applyChange, isUnifiedDiff } from './apply-change.js'
import { protectedWriteReason } from '../evolution/apply-guard.js'

export interface AutopilotResult {
  created: boolean
  prUrl?: string
  reason?: string
}

export function provenanceLine(p?: 'governance' | 'direct-apply'): string {
  const note =
    p === 'governance'
      ? 'Passed the Mira governance gate.'
      : p === 'direct-apply'
        ? 'Applied directly by the patching pipeline; NO governance approval is recorded for this change.'
        : 'Governance approval status was not recorded.'
  return `_${note} Human review and CI required before merge._`
}

async function sh(
  cmd: string[],
  opts: { cwd?: string } = {},
): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, out: `${out}${err}`.trim() }
}

function repoUrl(spec: string): string {
  return /^(https?:|git@|ssh:|\/|\.)/.test(spec) ? spec : `https://github.com/${spec}.git`
}

function slugFromUrl(url: string): string | null {
  const m = url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)
  return m ? m[1] : null
}

export async function createPullRequestForPatch(opts: {
  repoRoot: string
  files: string[] // repo-relative paths changed by the patch
  painPointId: string
  reason: string
  change: string
  patchId: string
  /**
   * How the change reached this point. The PR text states ONLY what is true:
   * 'governance' = it passed the governance gate; 'direct-apply' = applied without a recorded
   * governance approval; omitted = unknown.
   */
  provenance?: 'governance' | 'direct-apply'
}): Promise<AutopilotResult> {
  if (process.env.MIRA_AUTOPILOT !== '1') {
    return { created: false, reason: 'MIRA_AUTOPILOT not enabled' }
  }
  if (!Bun.which('git')) return { created: false, reason: 'git not available' }
  if (opts.files.length !== 1) {
    return { created: false, reason: 'autopilot supports exactly one target file per patch' }
  }
  const target = opts.files[0]
  const norm = target.split('\\').join('/')
  if (!norm || norm.startsWith('/') || norm.split('/').includes('..')) {
    return { created: false, reason: `unsafe target path: ${target}` }
  }

  const pat = process.env.GITHUB_PAT ?? ''
  const base = process.env.MIRA_PR_BASE?.trim() || 'main'
  let remote = process.env.MIRA_PR_REPO?.trim()
  if (!remote) {
    const o = await sh(['git', 'remote', 'get-url', 'origin'], { cwd: opts.repoRoot })
    if (o.code !== 0) {
      return { created: false, reason: 'no MIRA_PR_REPO set and the checkout has no origin remote' }
    }
    remote = o.out
  }
  const url = repoUrl(remote)
  const slug = slugFromUrl(url)
  const auth = pat
    ? [
        '-c',
        `http.extraHeader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${pat}`).toString('base64')}`,
      ]
    : []

  const dir = await mkdtemp(join(tmpdir(), 'mira-autopilot-'))
  try {
    const clone = await sh(['git', ...auth, 'clone', '--depth', '1', '--branch', base, url, dir])
    if (clone.code !== 0) {
      return { created: false, reason: `clone failed: ${clone.out.slice(0, 200)}` }
    }
    const abs = resolve(dir, norm)
    if (!abs.startsWith(resolve(dir) + sep)) {
      return { created: false, reason: `target escapes the clone: ${target}` }
    }
    const protectedReason = protectedWriteReason(abs, dir)
    if (protectedReason) return { created: false, reason: protectedReason }
    const file = Bun.file(abs)
    if (!(await file.exists()))
      return { created: false, reason: `target missing in ${base}: ${norm}` }
    const original = await file.text()
    const patched = applyChange(original, opts.change, norm)
    if (patched === original) {
      return {
        created: false,
        reason: isUnifiedDiff(opts.change)
          ? `diff does not apply to ${base} (context drift)`
          : 'change produced no difference',
      }
    }
    await Bun.write(abs, patched)

    let branch = `mira/autopilot/${opts.painPointId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    branch = branch.replace(/[^A-Za-z0-9/_.-]/g, '-')
    const steps: string[][] = [
      ['git', 'checkout', '-b', branch],
      ['git', 'add', '--', norm],
      [
        'git',
        '-c',
        'user.name=Mira Autopilot',
        '-c',
        'user.email=mira-autopilot@users.noreply.github.com',
        'commit',
        '-m',
        `mira(autopilot): fix ${opts.painPointId}\n\n${opts.reason.slice(0, 300)}`,
      ],
      ['git', ...auth, 'push', '-u', 'origin', branch],
    ]
    for (const step of steps) {
      const r = await sh(step, { cwd: dir })
      if (r.code !== 0) {
        return {
          created: false,
          reason: `${step.slice(0, 4).join(' ')} failed: ${r.out.slice(0, 200)}`,
        }
      }
    }

    const title = `mira(autopilot): ${opts.painPointId}`
    const body = [
      '## Mira self-improvement patch',
      '',
      `**Pain point:** ${opts.painPointId}`,
      `**Reason:** ${opts.reason}`,
      `**Patch id:** ${opts.patchId}`,
      '',
      '**Proposed change:**',
      '```',
      opts.change.slice(0, 1500),
      '```',
      '',
      provenanceLine(opts.provenance),
    ].join('\n')

    if (pat && slug) {
      const res = await fetch(`https://api.github.com/repos/${slug}/pulls`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${pat}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title, head: branch, base, body }),
      })
      if (!res.ok) {
        return {
          created: false,
          reason: `PR API ${res.status}: ${(await res.text()).slice(0, 160)}`,
        }
      }
      const j = (await res.json()) as { html_url?: string }
      return { created: true, prUrl: j.html_url }
    }
    if (!Bun.which('gh')) {
      return {
        created: false,
        reason: 'branch pushed but no GITHUB_PAT and no gh CLI to open the PR',
      }
    }
    const pr = await sh(
      ['gh', 'pr', 'create', '--title', title, '--body', body, '--base', base, '--head', branch],
      { cwd: dir },
    )
    if (pr.code !== 0)
      return { created: false, reason: `pr create failed: ${pr.out.slice(0, 200)}` }
    return { created: true, prUrl: pr.out.split('\n').find((l) => l.startsWith('http')) }
  } catch (e) {
    return { created: false, reason: String(e).slice(0, 200) }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
