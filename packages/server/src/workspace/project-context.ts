/**
 * Project Resolution Engine & Authoritative AgentProjectContext
 *
 * Separates project identity, repository root, user-selected subfolder,
 * and isolated agent workspace checkout so agents never assume server
 * process.cwd() or silently execute in the wrong repository.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { isPathAllowed, parseWorkspaceRoots, sanitizePath } from '../guardrails/index.js'
import type { AutonomyLevel } from './agent-capabilities.js'
import type { ProjectRecord, WorkspaceContext, WorkspaceRolePolicy } from './context.js'
import {
  isBlockedWorkspaceRoot,
  WorkspaceAuthorizationError,
  WorkspaceConfinementError,
  WorkspaceLifecycleError,
} from './errors.js'
import {
  getGitHeadAndBranch,
  getGitRemote,
  isGitRepo,
  isWithinDirectory,
  resolveCanonicalPath,
} from './isolation.js'
import {
  assertWorkspaceAccess,
  canAccessWorkspace,
  resolveEffectiveAllowedRoots,
  type WorkspaceActor,
} from './permissions.js'
import { isMiraCoreRepository } from './project-identity.js'
import { CorruptRegistryError } from './registry.js'

export interface AgentProjectContext {
  readonly projectId: string
  readonly projectName: string

  readonly repositoryRoot: string
  readonly selectedWorkingDirectory: string
  readonly selectedSubpath?: string

  readonly workspaceId: string
  readonly isolatedWorkingDirectory: string

  readonly branch: string
  readonly baseCommit: string

  readonly rolePolicy: WorkspaceRolePolicy
  readonly autonomyLevel: AutonomyLevel
}

export interface ProjectManagerLike {
  registerProject(input: {
    id?: string
    name?: string
    repoPath: string
    gitRemote?: string | null
    ownerId?: string | null
    orgId?: string | null
    source?: 'user' | 'env' | 'system'
    trustedOrigin?: boolean
    metadata?: Record<string, unknown> | null
  }): ProjectRecord
  getProject(idOrPath: string): ProjectRecord | undefined
  listProjects(filter?: { includeArchived?: boolean; actor?: WorkspaceActor }): ProjectRecord[]
  getWorkspace(workspaceId: string, actor?: WorkspaceActor): WorkspaceContext | undefined
}

export interface ConfiguredWorkspaceEntry {
  id: string
  path: string
  name: string
  addedAt: number
  source: 'user' | 'env'
}

export interface DiscoveredProject {
  projectId?: string
  name: string
  repositoryRoot: string
  canonicalPath: string
  gitRemote: string | null
  branch: string
  isGitRepo: boolean
  manifestKind?: string
  isMiraCore: boolean
  registered: boolean
  source: 'user' | 'env' | 'system' | 'discovered'
}

export interface ProjectSelectionInput {
  projectId?: string
  projectName?: string
  workspaceId?: string
  cwd?: string
  targetFolder?: string
  repositoryPath?: string
  allowMiraCore?: boolean
  actor?: WorkspaceActor
  workspacesFile?: string
}

export interface ResolvedProjectSelection {
  project: ProjectRecord
  repositoryRoot: string
  selectedWorkingDirectory: string
  selectedSubpath?: string
  workspace?: WorkspaceContext
  matchedBy:
    | 'workspaceId'
    | 'projectId'
    | 'projectName'
    | 'registeredPath'
    | 'subpath'
    | 'gitRoot'
    | 'explicitCwd'
}

const IGNORE_DISCOVERY_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.turbo',
  '.mira',
  '.next',
  'coverage',
  'target',
])

const MANIFEST_FILES: Array<{ file: string; kind: string }> = [
  { file: 'package.json', kind: 'node' },
  { file: 'Cargo.toml', kind: 'rust' },
  { file: 'pyproject.toml', kind: 'python' },
  { file: 'go.mod', kind: 'go' },
  { file: 'pom.xml', kind: 'java' },
  { file: 'build.gradle', kind: 'java' },
  { file: 'Gemfile', kind: 'ruby' },
]

export function defaultWorkspacesFilePath(): string {
  const home = process.env.HOME ?? ''
  if (home) return path.join(home, '.mira', 'workspaces.json')
  return path.join(process.cwd(), '.mira', 'workspaces.json')
}

export function workspaceEntryIdForPath(p: string): string {
  try {
    return Buffer.from(p).toString('base64url')
  } catch {
    return p.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-')
  }
}

export function normalizeSubpath(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!normalized || normalized === '.') return undefined
  return normalized
}

/**
 * Walk upward from `startPath` to locate the enclosing git repository root.
 * Returns null if `startPath` is not inside a git repository.
 */
export function findGitRepositoryRoot(startPath: string): string | null {
  let current: string
  try {
    current = resolveCanonicalPath(startPath)
    if (fs.existsSync(current) && fs.statSync(current).isFile()) {
      current = path.dirname(current)
    }
  } catch {
    return null
  }

  let cursor = current
  for (let depth = 0; depth < 64; depth++) {
    if (fs.existsSync(path.join(cursor, '.git'))) {
      return cursor
    }
    const parent = path.dirname(cursor)
    if (!parent || parent === cursor) break
    cursor = parent
  }

  try {
    const res = Bun.spawnSync(['git', '-C', current, 'rev-parse', '--show-toplevel'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (res.exitCode === 0 && res.stdout) {
      const top = new TextDecoder().decode(res.stdout).trim()
      if (top) return resolveCanonicalPath(top)
    }
  } catch {
    // ignore git lookup errors
  }
  return null
}

export function inspectProjectManifest(rootDir: string): { kind?: string; name?: string } {
  for (const m of MANIFEST_FILES) {
    const fp = path.join(rootDir, m.file)
    if (!fs.existsSync(fp)) continue
    if (m.file === 'package.json') {
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as { name?: unknown }
        if (typeof parsed.name === 'string' && parsed.name.trim()) {
          return { kind: m.kind, name: parsed.name.trim() }
        }
      } catch {
        // ignore invalid package.json
      }
    }
    return { kind: m.kind }
  }
  return {}
}

/**
 * Load configured workspace entries from `~/.mira/workspaces.json` and env
 * (`MIRA_WORKSPACE`, `MIRA_WORKSPACE_ROOTS`).
 * Preserves strict `CorruptRegistryError` when `strict` is true.
 */
export function readConfiguredWorkspaceEntries(opts?: {
  workspacesFile?: string
  strict?: boolean
}): ConfiguredWorkspaceEntry[] {
  const out = new Map<string, ConfiguredWorkspaceEntry>()
  const fp = opts?.workspacesFile ?? defaultWorkspacesFilePath()

  if (fs.existsSync(fp)) {
    const raw = fs.readFileSync(fp, 'utf-8')
    if (raw.trim()) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        if (opts?.strict) {
          throw new CorruptRegistryError(
            `Corrupt workspace registry "${fp}": ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        parsed = null
      }
      if (parsed !== null) {
        const items: unknown[] | null = Array.isArray(parsed)
          ? parsed
          : parsed &&
              typeof parsed === 'object' &&
              Array.isArray((parsed as { workspaces?: unknown }).workspaces)
            ? (parsed as { workspaces: unknown[] }).workspaces
            : null
        if (!items) {
          if (opts?.strict) {
            throw new CorruptRegistryError(`Invalid workspace registry format in "${fp}"`)
          }
        } else {
          for (const item of items) {
            if (typeof item === 'string' && item.trim()) {
              const clean = item.trim().replace(/\/$/, '') || '/'
              out.set(clean, {
                id: workspaceEntryIdForPath(clean),
                path: clean,
                name: path.basename(clean) || clean,
                addedAt: Date.now(),
                source: 'user',
              })
            } else if (
              item &&
              typeof item === 'object' &&
              typeof (item as { path?: unknown }).path === 'string'
            ) {
              const obj = item as { id?: string; path: string; name?: string; addedAt?: number }
              const clean = obj.path.trim().replace(/\/$/, '') || '/'
              out.set(clean, {
                id: obj.id?.trim() || workspaceEntryIdForPath(clean),
                path: clean,
                name: obj.name?.trim() || path.basename(clean) || clean,
                addedAt: typeof obj.addedAt === 'number' ? obj.addedAt : Date.now(),
                source: 'user',
              })
            }
          }
        }
      }
    }
  }

  const single = process.env.MIRA_WORKSPACE?.trim()
  if (single) {
    const clean = single.replace(/\/$/, '') || '/'
    if (!out.has(clean)) {
      out.set(clean, {
        id: workspaceEntryIdForPath(clean),
        path: clean,
        name: path.basename(clean) || clean,
        addedAt: Date.now(),
        source: 'env',
      })
    }
  }

  const roots = (process.env.MIRA_WORKSPACE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const r of roots) {
    const clean = r.replace(/\/$/, '') || '/'
    if (!out.has(clean)) {
      out.set(clean, {
        id: workspaceEntryIdForPath(clean),
        path: clean,
        name: path.basename(clean) || clean,
        addedAt: Date.now(),
        source: 'env',
      })
    }
  }

  return Array.from(out.values())
}

/**
 * Synchronize `~/.mira/workspaces.json` & environment workspace entries into the
 * SQLite-backed `WorkspaceManager` project registry so projects registered through
 * either surface share a unified identity and projectId lookup works seamlessly.
 */
export function syncConfiguredProjects(
  manager: ProjectManagerLike,
  opts?: { workspacesFile?: string; strict?: boolean; actor?: WorkspaceActor },
): ProjectRecord[] {
  const entries = readConfiguredWorkspaceEntries({
    workspacesFile: opts?.workspacesFile,
    strict: opts?.strict ?? false,
  })
  const synced: ProjectRecord[] = []
  for (const entry of entries) {
    if (!fs.existsSync(entry.path)) continue
    try {
      if (!fs.statSync(entry.path).isDirectory()) continue
    } catch {
      continue
    }
    const canonical = resolveCanonicalPath(entry.path)
    if (isBlockedWorkspaceRoot(canonical)) continue
    const existing = manager.getProject(entry.id) ?? manager.getProject(canonical)
    if (existing) {
      synced.push(existing)
      continue
    }
    try {
      const proj = manager.registerProject({
        id: entry.id,
        name: entry.name,
        repoPath: canonical,
        ownerId: opts?.actor?.ownerId ?? null,
        orgId: opts?.actor?.orgId ?? null,
        source: entry.source,
      })
      synced.push(proj)
    } catch {
      // Ignore individual registration failures during best-effort sync
    }
  }
  return synced
}

/**
 * Discover registered and scan-detected project repositories without defaulting
 * to Mira's own server cwd.
 */
export function discoverProjects(opts?: {
  roots?: string[]
  manager?: ProjectManagerLike
  actor?: WorkspaceActor
  workspacesFile?: string
}): DiscoveredProject[] {
  if (opts?.manager) {
    syncConfiguredProjects(opts.manager, {
      workspacesFile: opts.workspacesFile,
      actor: opts.actor,
    })
  }

  const byCanonical = new Map<string, DiscoveredProject>()

  const addCandidate = (candidate: DiscoveredProject) => {
    const existing = byCanonical.get(candidate.canonicalPath)
    if (!existing || (!existing.registered && candidate.registered)) {
      byCanonical.set(candidate.canonicalPath, candidate)
    }
  }

  if (opts?.manager) {
    for (const proj of opts.manager.listProjects({ actor: opts.actor })) {
      const canonical = resolveCanonicalPath(proj.canonicalPath)
      const { branch } = getGitHeadAndBranch(canonical)
      const manifest = inspectProjectManifest(canonical)
      addCandidate({
        projectId: proj.id,
        name: proj.name,
        repositoryRoot: canonical,
        canonicalPath: canonical,
        gitRemote: proj.gitRemote ?? getGitRemote(canonical),
        branch: branch || proj.defaultBranch,
        isGitRepo: isGitRepo(canonical),
        manifestKind: manifest.kind,
        isMiraCore: isMiraCoreRepository(canonical),
        registered: true,
        source: proj.source,
      })
    }
  }

  for (const entry of readConfiguredWorkspaceEntries({ workspacesFile: opts?.workspacesFile })) {
    if (!fs.existsSync(entry.path)) continue
    try {
      if (!fs.statSync(entry.path).isDirectory()) continue
    } catch {
      continue
    }
    const canonical = resolveCanonicalPath(entry.path)
    if (isBlockedWorkspaceRoot(canonical)) continue
    const { branch } = getGitHeadAndBranch(canonical)
    const manifest = inspectProjectManifest(canonical)
    addCandidate({
      projectId: entry.id,
      name: entry.name || manifest.name || path.basename(canonical) || canonical,
      repositoryRoot: canonical,
      canonicalPath: canonical,
      gitRemote: getGitRemote(canonical),
      branch,
      isGitRepo: isGitRepo(canonical),
      manifestKind: manifest.kind,
      isMiraCore: isMiraCoreRepository(canonical),
      registered: false,
      source: entry.source,
    })
  }

  const scanRoots = [...(opts?.roots ?? []), ...(parseWorkspaceRoots() ?? [])]
  for (const rawRoot of scanRoots) {
    if (!rawRoot || !fs.existsSync(rawRoot)) continue
    let rootCanonical: string
    try {
      rootCanonical = resolveCanonicalPath(rawRoot)
      if (!fs.statSync(rootCanonical).isDirectory()) continue
    } catch {
      continue
    }
    if (isBlockedWorkspaceRoot(rootCanonical)) continue

    // Scan root itself if it's a repo/manifest, plus immediate child directories
    const candidates = [rootCanonical]
    try {
      for (const d of fs.readdirSync(rootCanonical, { withFileTypes: true })) {
        if (!d.isDirectory() || IGNORE_DISCOVERY_DIRS.has(d.name) || d.name.startsWith('.'))
          continue
        candidates.push(path.join(rootCanonical, d.name))
      }
    } catch {
      // ignore unreadable dirs
    }

    for (const dir of candidates) {
      const canonical = resolveCanonicalPath(dir)
      if (isBlockedWorkspaceRoot(canonical)) continue
      const git = isGitRepo(canonical)
      const manifest = inspectProjectManifest(canonical)
      if (!git && !manifest.kind) continue
      const { branch } = getGitHeadAndBranch(canonical)
      addCandidate({
        name: manifest.name || path.basename(canonical) || canonical,
        repositoryRoot: canonical,
        canonicalPath: canonical,
        gitRemote: getGitRemote(canonical),
        branch,
        isGitRepo: git,
        manifestKind: manifest.kind,
        isMiraCore: isMiraCoreRepository(canonical),
        registered: false,
        source: 'discovered',
      })
    }
  }

  return Array.from(byCanonical.values()).filter((p) => {
    if (!opts?.manager) return true
    const rec = opts.manager.getProject(p.projectId ?? p.canonicalPath)
    return rec ? canAccessWorkspace(rec, opts.actor) : true
  })
}

function validateDirectoryPath(rawPath: string, label: string): string {
  const sanitized = sanitizePath(rawPath)
  if (!sanitized.ok) {
    const reason = sanitized.reason ?? 'invalid path'
    if (
      reason.includes('traversal') ||
      reason.includes('null byte') ||
      reason.includes('encoded')
    ) {
      throw new WorkspaceConfinementError(`Invalid ${label}: ${reason}`)
    }
  }
  const resolved = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(process.cwd(), rawPath)
  if (!fs.existsSync(resolved)) {
    throw new WorkspaceLifecycleError(`${label} directory not found: ${rawPath}`, 404)
  }
  if (!fs.statSync(resolved).isDirectory()) {
    throw new WorkspaceLifecycleError(`${label} is not a directory: ${rawPath}`, 400)
  }
  const canonical = resolveCanonicalPath(resolved)
  if (isBlockedWorkspaceRoot(resolved) || isBlockedWorkspaceRoot(canonical)) {
    throw new WorkspaceAuthorizationError(`${label} is a blocked system root: ${rawPath}`)
  }
  const allowedRoots = resolveEffectiveAllowedRoots(canonical)
  if (allowedRoots.length > 0 && !isPathAllowed(canonical, allowedRoots, canonical)) {
    throw new WorkspaceAuthorizationError(`${label} is outside allowed workspace roots: ${rawPath}`)
  }
  return canonical
}

function resolveTargetFolderWithinRoot(
  rootDir: string,
  targetFolder?: string | null,
  baseDir?: string,
): { selectedWorkingDirectory: string; selectedSubpath?: string } {
  const canonicalRoot = resolveCanonicalPath(rootDir)
  if (!targetFolder || !targetFolder.trim()) {
    if (baseDir) {
      const canonicalBase = resolveCanonicalPath(baseDir)
      if (!isWithinDirectory(canonicalBase, canonicalRoot)) {
        throw new WorkspaceConfinementError(
          `Selected working directory "${baseDir}" escapes repository root "${canonicalRoot}"`,
        )
      }
      const rel = normalizeSubpath(path.relative(canonicalRoot, canonicalBase))
      return {
        selectedWorkingDirectory: rel ? path.join(canonicalRoot, rel) : canonicalRoot,
        ...(rel ? { selectedSubpath: rel } : {}),
      }
    }
    return { selectedWorkingDirectory: canonicalRoot }
  }

  const sanitized = sanitizePath(targetFolder)
  if (!sanitized.ok) {
    throw new WorkspaceConfinementError(
      `Invalid targetFolder "${targetFolder}": ${sanitized.reason}`,
    )
  }
  const cleanArg = targetFolder.trim()
  if (cleanArg.includes('\0')) {
    throw new WorkspaceConfinementError('Null byte in targetFolder is forbidden')
  }

  const anchor = baseDir ? resolveCanonicalPath(baseDir) : canonicalRoot
  const candidate = path.isAbsolute(cleanArg)
    ? path.resolve(cleanArg)
    : path.resolve(anchor, cleanArg)
  if (!isWithinDirectory(candidate, canonicalRoot)) {
    throw new WorkspaceConfinementError(
      `targetFolder "${targetFolder}" escapes repository root "${canonicalRoot}"`,
    )
  }
  if (!fs.existsSync(candidate)) {
    throw new WorkspaceLifecycleError(
      `targetFolder "${targetFolder}" does not exist inside "${canonicalRoot}"`,
      404,
    )
  }
  if (!fs.statSync(candidate).isDirectory()) {
    throw new WorkspaceLifecycleError(`targetFolder "${targetFolder}" is not a directory`, 400)
  }
  const canonicalTarget = resolveCanonicalPath(candidate)
  if (!isWithinDirectory(canonicalTarget, canonicalRoot)) {
    throw new WorkspaceConfinementError(
      `Symlink targetFolder "${targetFolder}" escapes repository root "${canonicalRoot}"`,
    )
  }
  const rel = normalizeSubpath(path.relative(canonicalRoot, canonicalTarget))
  return {
    selectedWorkingDirectory: canonicalTarget,
    ...(rel ? { selectedSubpath: rel } : {}),
  }
}

/**
 * Authoritative Project Resolution Engine.
 * Resolves explicit `workspaceId`, `projectId`, `projectName`, `cwd`, `repositoryPath`,
 * and `targetFolder` into a canonical `ProjectRecord`, `repositoryRoot`, and `selectedWorkingDirectory`.
 * Fails closed on unknown project/workspace IDs, path traversal, cross-project mismatch,
 * or unauthorized Mira Core access.
 */
export function resolveProjectSelection(
  manager: ProjectManagerLike,
  input: ProjectSelectionInput,
): ResolvedProjectSelection {
  syncConfiguredProjects(manager, {
    workspacesFile: input.workspacesFile,
    actor: input.actor,
  })

  // 1. Explicit workspaceId takes precedence and binds strictly to its project.
  if (input.workspaceId?.trim()) {
    const ws = manager.getWorkspace(input.workspaceId.trim(), input.actor)
    if (!ws) {
      throw new WorkspaceLifecycleError(`Workspace not found: ${input.workspaceId}`, 404)
    }
    const repoRoot = resolveCanonicalPath(ws.repositoryPath)
    if (isMiraCoreRepository(repoRoot) && !input.allowMiraCore && !ws.isMiraCoreDev) {
      throw new WorkspaceAuthorizationError(
        'Cannot bind user session to Mira Core repository without L5 maintainer authorization',
      )
    }
    if (input.projectId?.trim() && input.projectId.trim() !== ws.projectId) {
      throw new WorkspaceAuthorizationError(
        `Workspace ${ws.workspaceId} belongs to project "${ws.projectId}", not requested project "${input.projectId}"`,
      )
    }
    const project =
      manager.getProject(ws.projectId) ??
      manager.registerProject({
        id: ws.projectId,
        name: ws.projectName,
        repoPath: repoRoot,
        ownerId: ws.ownerId ?? input.actor?.ownerId ?? null,
        orgId: ws.orgId ?? input.actor?.orgId ?? null,
        source: ws.isMiraCoreDev ? 'system' : 'user',
      })
    assertWorkspaceAccess(project, input.actor, 'project')

    const existingSubpath =
      typeof ws.metadata?.selectedSubpath === 'string'
        ? normalizeSubpath(ws.metadata.selectedSubpath)
        : undefined
    let folderResolved: { selectedWorkingDirectory: string; selectedSubpath?: string }
    if (input.targetFolder?.trim()) {
      folderResolved = resolveTargetFolderWithinRoot(repoRoot, input.targetFolder)
    } else if (input.cwd?.trim()) {
      const cand = resolveCanonicalPath(input.cwd)
      if (isWithinDirectory(cand, ws.workingDirectory)) {
        const rel = normalizeSubpath(path.relative(resolveCanonicalPath(ws.workingDirectory), cand))
        folderResolved = {
          selectedWorkingDirectory: rel ? path.join(repoRoot, rel) : repoRoot,
          ...(rel ? { selectedSubpath: rel } : {}),
        }
      } else if (isWithinDirectory(cand, repoRoot)) {
        folderResolved = resolveTargetFolderWithinRoot(repoRoot, undefined, cand)
      } else {
        throw new WorkspaceConfinementError(
          `Requested cwd "${input.cwd}" escapes workspace "${ws.workspaceId}"`,
        )
      }
    } else {
      folderResolved = {
        selectedWorkingDirectory: existingSubpath ? path.join(repoRoot, existingSubpath) : repoRoot,
        ...(existingSubpath ? { selectedSubpath: existingSubpath } : {}),
      }
    }

    return {
      project,
      repositoryRoot: repoRoot,
      selectedWorkingDirectory: folderResolved.selectedWorkingDirectory,
      ...(folderResolved.selectedSubpath
        ? { selectedSubpath: folderResolved.selectedSubpath }
        : {}),
      workspace: ws,
      matchedBy: 'workspaceId',
    }
  }

  // 2. Explicit projectId -> resolve canonical repositoryRoot from registry (never treat ID as path).
  if (input.projectId?.trim()) {
    const pid = input.projectId.trim()
    const project = manager.getProject(pid)
    if (!project) {
      throw new WorkspaceLifecycleError(`Registered project not found: ${pid}`, 404)
    }
    assertWorkspaceAccess(project, input.actor, 'project')
    const repoRoot = resolveCanonicalPath(project.canonicalPath)
    if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
      throw new WorkspaceLifecycleError(
        `Registered repository directory for project "${project.name}" no longer exists: ${repoRoot}`,
        404,
      )
    }
    if (isMiraCoreRepository(repoRoot) && !input.allowMiraCore) {
      throw new WorkspaceAuthorizationError(
        'Cannot bind user session to Mira Core repository without L5 maintainer authorization',
      )
    }

    let baseCwd: string | undefined
    const rawCwd = input.cwd?.trim() ?? input.repositoryPath?.trim()
    if (rawCwd) {
      const validated = validateDirectoryPath(rawCwd, 'cwd')
      if (!isWithinDirectory(validated, repoRoot)) {
        throw new WorkspaceAuthorizationError(
          `Selected cwd "${rawCwd}" does not belong to project "${project.name}" (${repoRoot})`,
        )
      }
      baseCwd = validated
    }

    const folderResolved = resolveTargetFolderWithinRoot(repoRoot, input.targetFolder, baseCwd)
    return {
      project,
      repositoryRoot: repoRoot,
      selectedWorkingDirectory: folderResolved.selectedWorkingDirectory,
      ...(folderResolved.selectedSubpath
        ? { selectedSubpath: folderResolved.selectedSubpath }
        : {}),
      matchedBy: 'projectId',
    }
  }

  // 3. Explicit projectName (e.g. from user prompt / UI lookup)
  if (input.projectName?.trim() && !input.cwd?.trim() && !input.repositoryPath?.trim()) {
    const query = input.projectName.trim().toLowerCase()
    const candidates = manager
      .listProjects({ actor: input.actor })
      .filter((p) => p.name.trim().toLowerCase() === query)
    if (candidates.length === 0) {
      throw new WorkspaceLifecycleError(
        `Registered project not found by name: ${input.projectName}`,
        404,
      )
    }
    if (candidates.length > 1) {
      throw new WorkspaceLifecycleError(
        `Ambiguous project name "${input.projectName}"; multiple registered projects match. Specify projectId.`,
        409,
      )
    }
    const project = candidates[0]
    const repoRoot = resolveCanonicalPath(project.canonicalPath)
    if (isMiraCoreRepository(repoRoot) && !input.allowMiraCore) {
      throw new WorkspaceAuthorizationError(
        'Cannot bind user session to Mira Core repository without L5 maintainer authorization',
      )
    }
    const folderResolved = resolveTargetFolderWithinRoot(repoRoot, input.targetFolder)
    return {
      project,
      repositoryRoot: repoRoot,
      selectedWorkingDirectory: folderResolved.selectedWorkingDirectory,
      ...(folderResolved.selectedSubpath
        ? { selectedSubpath: folderResolved.selectedSubpath }
        : {}),
      matchedBy: 'projectName',
    }
  }

  // 4. Explicit cwd / repositoryPath -> match registered project or enclosing git root.
  const rawPath = input.cwd?.trim() || input.repositoryPath?.trim()
  if (!rawPath) {
    throw new WorkspaceLifecycleError(
      'Project resolution requires projectId, workspaceId, projectName, or cwd',
      400,
    )
  }

  const canonicalTarget = validateDirectoryPath(rawPath, 'cwd')

  // Find the deepest registered project containing canonicalTarget
  const allProjects = manager.listProjects()
  let bestRegistered: ProjectRecord | undefined
  for (const proj of allProjects) {
    const projRoot = resolveCanonicalPath(proj.canonicalPath)
    if (isWithinDirectory(canonicalTarget, projRoot)) {
      if (
        !bestRegistered ||
        projRoot.length > resolveCanonicalPath(bestRegistered.canonicalPath).length
      ) {
        bestRegistered = proj
      }
    }
  }

  if (bestRegistered) {
    assertWorkspaceAccess(bestRegistered, input.actor, 'project')
    const repoRoot = resolveCanonicalPath(bestRegistered.canonicalPath)
    if (isMiraCoreRepository(repoRoot) && !input.allowMiraCore) {
      throw new WorkspaceAuthorizationError(
        'Cannot bind user session to Mira Core repository without L5 maintainer authorization',
      )
    }
    const folderResolved = resolveTargetFolderWithinRoot(
      repoRoot,
      input.targetFolder,
      canonicalTarget,
    )
    return {
      project: bestRegistered,
      repositoryRoot: repoRoot,
      selectedWorkingDirectory: folderResolved.selectedWorkingDirectory,
      ...(folderResolved.selectedSubpath
        ? { selectedSubpath: folderResolved.selectedSubpath }
        : {}),
      matchedBy: canonicalTarget === repoRoot ? 'registeredPath' : 'subpath',
    }
  }

  // Check enclosing git repository root
  const gitRoot = findGitRepositoryRoot(canonicalTarget)
  const effectiveRoot =
    gitRoot &&
    !isBlockedWorkspaceRoot(gitRoot) &&
    (!isMiraCoreRepository(gitRoot) || input.allowMiraCore)
      ? gitRoot
      : canonicalTarget

  if (isMiraCoreRepository(effectiveRoot) && !input.allowMiraCore) {
    throw new WorkspaceAuthorizationError(
      'Cannot bind user session to Mira Core repository without L5 maintainer authorization',
    )
  }

  const project = manager.registerProject({
    name: input.projectName?.trim() || path.basename(effectiveRoot) || 'workspace',
    repoPath: effectiveRoot,
    ownerId: input.actor?.ownerId ?? null,
    orgId: input.actor?.orgId ?? null,
    source: 'user',
  })

  const folderResolved = resolveTargetFolderWithinRoot(
    effectiveRoot,
    input.targetFolder,
    canonicalTarget,
  )
  return {
    project,
    repositoryRoot: effectiveRoot,
    selectedWorkingDirectory: folderResolved.selectedWorkingDirectory,
    ...(folderResolved.selectedSubpath ? { selectedSubpath: folderResolved.selectedSubpath } : {}),
    matchedBy: gitRoot && effectiveRoot === gitRoot ? 'gitRoot' : 'explicitCwd',
  }
}

export function buildAgentProjectContext(
  ws: WorkspaceContext,
  opts?: {
    project?: ProjectRecord
    selectedWorkingDirectory?: string
    selectedSubpath?: string
  },
): AgentProjectContext {
  const repositoryRoot = resolveCanonicalPath(opts?.project?.canonicalPath ?? ws.repositoryPath)
  const isolatedWorkingDirectory = resolveCanonicalPath(ws.workingDirectory)

  const rawSubpath =
    opts?.selectedSubpath ??
    (typeof ws.metadata?.selectedSubpath === 'string' ? ws.metadata.selectedSubpath : undefined)
  let selectedSubpath = normalizeSubpath(rawSubpath)
  if (!selectedSubpath && opts?.selectedWorkingDirectory) {
    const cand = resolveCanonicalPath(opts.selectedWorkingDirectory)
    if (isWithinDirectory(cand, repositoryRoot)) {
      selectedSubpath = normalizeSubpath(path.relative(repositoryRoot, cand))
    }
  }

  const selectedWorkingDirectory = selectedSubpath
    ? path.join(repositoryRoot, selectedSubpath)
    : repositoryRoot

  const autonomyLevel: AutonomyLevel =
    ws.autonomyLevel ?? (ws.rolePolicy === 'readonly' ? 'L0' : 'L2')

  return Object.freeze({
    projectId: ws.projectId,
    projectName:
      opts?.project?.name || ws.projectName || path.basename(repositoryRoot) || ws.projectId,
    repositoryRoot,
    selectedWorkingDirectory,
    ...(selectedSubpath ? { selectedSubpath } : {}),
    workspaceId: ws.workspaceId,
    isolatedWorkingDirectory,
    branch: ws.branch,
    baseCommit: ws.commitHash,
    rolePolicy: ws.rolePolicy,
    autonomyLevel,
  })
}

/**
 * Working directory an agent runs in. A selected subfolder is an explicit choice, so if it
 * escapes the workspace or has disappeared this fails closed rather than silently running
 * the agent from the workspace root.
 */
export function getEffectiveIsolatedCwd(ctx: AgentProjectContext): string {
  if (!ctx.selectedSubpath) return ctx.isolatedWorkingDirectory
  const sub = path.resolve(ctx.isolatedWorkingDirectory, ctx.selectedSubpath)
  if (!isWithinDirectory(sub, ctx.isolatedWorkingDirectory)) {
    throw new WorkspaceConfinementError(
      `Selected folder "${ctx.selectedSubpath}" resolves outside workspace ${ctx.workspaceId}; refusing to run`,
    )
  }
  if (!fs.existsSync(sub)) {
    throw new WorkspaceLifecycleError(
      `Selected folder "${ctx.selectedSubpath}" no longer exists in workspace ${ctx.workspaceId}; refusing to fall back to the workspace root. Re-select a folder or restore it.`,
      409,
    )
  }
  return sub
}

export function formatAgentProjectContextPrompt(ctx: AgentProjectContext): string {
  const lines = [
    '[Project & Workspace Context]',
    `Project: ${ctx.projectName} (${ctx.projectId})`,
    `Repository root: ${ctx.repositoryRoot}`,
    `Selected working directory: ${ctx.selectedWorkingDirectory}`,
    ...(ctx.selectedSubpath ? [`Selected folder: ${ctx.selectedSubpath}`] : []),
    `Isolated workspace: ${ctx.workspaceId}`,
    `Isolated working directory: ${ctx.isolatedWorkingDirectory}`,
    `Branch: ${ctx.branch} (base commit: ${ctx.baseCommit})`,
    `Role policy: ${ctx.rolePolicy} | Autonomy level: ${ctx.autonomyLevel}`,
    'Confinement rule: Operate strictly inside your isolated working directory. Never access or modify other projects or Mira core outside this workspace.',
  ]
  return lines.join('\n')
}
