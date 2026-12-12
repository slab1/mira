import { existsSync, readFileSync } from 'node:fs'
import type { WorkspaceManager } from '../workspace/manager.js'
import { type WorkspaceActor } from '../workspace/permissions.js'
import { CorruptRegistryError } from '../workspace/registry.js'
import { resolveCanonicalPath } from '../workspace/isolation.js'
import {
  getGitHeadAndBranch,
  inspectProjectManifest,
  isGitRepo,
  isMiraCoreRepository,
  syncConfiguredProjects,
} from '../workspace/index.js'

export type WorkspaceEntry = {
  id: string
  path: string
  name: string
  addedAt: number
}

export function workspacesFilePath(): string {
  const home = process.env.HOME ?? ''
  if (home) return `${home}/.mira/workspaces.json`
  return `${process.cwd()}/.mira/workspaces.json`
}

export function workspaceIdForPath(p: string): string {
  // deterministic id: base64url of path
  try {
    return Buffer.from(p).toString('base64url')
  } catch {
    return p.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-')
  }
}

export function loadWorkspacesFromFile(): WorkspaceEntry[] {
  const fp = workspacesFilePath()
  if (!existsSync(fp)) return []
  const raw = readFileSync(fp, 'utf-8')
  if (!raw.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new CorruptRegistryError(
      `Corrupt workspace registry "${fp}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (Array.isArray(parsed)) return parsed as WorkspaceEntry[]
  if (parsed && Array.isArray((parsed as { workspaces?: WorkspaceEntry[] }).workspaces)) {
    return (parsed as { workspaces: WorkspaceEntry[] }).workspaces
  }
  throw new CorruptRegistryError(`Invalid workspace registry format in "${fp}"`)
}

export async function saveWorkspacesToFile(entries: WorkspaceEntry[]): Promise<void> {
  const fp = workspacesFilePath()
  const dir = fp.slice(0, fp.lastIndexOf('/'))
  try {
    const { mkdir } = await import('node:fs/promises')
    if (dir) await mkdir(dir, { recursive: true })
  } catch {}
  const payload = { workspaces: entries }
  await Bun.write(fp, JSON.stringify(payload, null, 2) + '\n')
}

export function envWorkspaces(): WorkspaceEntry[] {
  const out: WorkspaceEntry[] = []
  const single = process.env.MIRA_WORKSPACE?.trim()
  if (single) {
    const p = single.replace(/\/$/, '') || '/'
    out.push({
      id: workspaceIdForPath(p),
      path: p,
      name: p.split('/').pop() || p,
      addedAt: Date.now(),
    })
  }
  const roots = (process.env.MIRA_WORKSPACE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const r of roots) {
    const p = r.replace(/\/$/, '') || '/'
    if (out.some((w) => w.path === p)) continue
    out.push({
      id: workspaceIdForPath(p),
      path: p,
      name: p.split('/').pop() || p,
      addedAt: Date.now(),
    })
  }
  return out
}

export type EnrichedWorkspaceEntry = WorkspaceEntry & {
  projectId?: string
  branch?: string
  isGitRepo?: boolean
  isMiraCore?: boolean
  manifestKind?: string
  source?: 'user' | 'env' | 'system'
}

export function allWorkspaces(
  manager?: WorkspaceManager,
  actor?: WorkspaceActor,
): EnrichedWorkspaceEntry[] {
  const file = loadWorkspacesFromFile()
  const env = envWorkspaces()
  const map = new Map<string, EnrichedWorkspaceEntry>()
  for (const w of file) map.set(w.path, { ...w, source: 'user' })
  for (const w of env) {
    if (!map.has(w.path)) map.set(w.path, { ...w, source: 'env' })
  }

  if (manager) {
    syncConfiguredProjects(manager, { actor })
    for (const proj of manager.listProjects({ actor })) {
      const existingByPath = map.get(proj.canonicalPath) ?? map.get(proj.repoPath)
      if (existingByPath) {
        existingByPath.projectId = proj.id
        existingByPath.branch = proj.defaultBranch
        existingByPath.source = proj.source === 'system' ? 'system' : existingByPath.source
      } else {
        map.set(proj.canonicalPath, {
          id: proj.id,
          projectId: proj.id,
          path: proj.canonicalPath,
          name: proj.name,
          addedAt: proj.createdAt,
          branch: proj.defaultBranch,
          source: proj.source,
        })
      }
    }
  }

  const out: EnrichedWorkspaceEntry[] = []
  for (const entry of map.values()) {
    const canonical = existsSync(entry.path) ? resolveCanonicalPath(entry.path) : entry.path
    const registered =
      manager?.getProject(entry.projectId ?? canonical) ?? manager?.getProject(canonical)
    const git = existsSync(canonical) ? isGitRepo(canonical) : false
    const branch = entry.branch ?? (git ? getGitHeadAndBranch(canonical).branch : 'main')
    const manifest = existsSync(canonical) ? inspectProjectManifest(canonical) : {}
    out.push({
      ...entry,
      projectId: registered?.id ?? entry.projectId ?? entry.id,
      branch,
      isGitRepo: git,
      isMiraCore: isMiraCoreRepository(canonical),
      ...(manifest.kind ? { manifestKind: manifest.kind } : {}),
    })
  }
  return out.sort((a, b) => b.addedAt - a.addedAt)
}
