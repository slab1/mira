/**
 * Git-Aware Incremental Indexing & Semantic Garbage Collection (Gap 31)
 *
 * Prevents knowledge graph & vector memory drift when files are edited,
 * renamed, or deleted:
 *  1. Detects added, modified, renamed, and deleted source files via safe
 *     array-arg `git diff` / `git status` (never `shell: true`).
 *  2. Incrementally re-parses ONLY changed files and atomically purges deleted
 *     or renamed-away paths from `CodeGraphStore` and `AstNodeCache`.
 *  3. Calls optional `SemanticVectorStoreAdapter.deleteBySourcePaths()` so
 *     orphaned vector embeddings and stale semantic memory nodes are pruned
 *     immediately on delete/rename.
 *  4. Provides `gcOrphanedNodes()` sweep to remove any indexed paths that no
 *     longer exist on disk (even outside git history).
 *  5. Supports debounced `fs.watch` live synchronization with clean shutdown.
 */

import { existsSync, watch, type FSWatcher } from 'node:fs'
import { join, relative } from 'node:path'
import { parseFile, type ParsedFile } from './parser.js'
import type { CodeGraphStore } from './graph.js'
import type { AstNodeCache } from './streaming-indexer.js'

export interface GitChangeSet {
  modified: string[]
  added: string[]
  deleted: string[]
  renamed: Array<{ from: string; to: string }>
}

export interface SemanticVectorStoreAdapter {
  /** Remove all vector/memory entries associated with the given relative source paths. */
  deleteBySourcePaths(paths: readonly string[]): Promise<number> | number
  /** Optional: list currently indexed source paths for orphan sweep GC. */
  listSourcePaths?(): Promise<string[]> | string[]
}

export interface IncrementalSyncResult {
  reindexed: string[]
  deleted: string[]
  renamedCount: number
  vectorsPruned: number
  durationMs: number
}

export interface GitIncrementalSyncOptions {
  rootDir: string
  store: CodeGraphStore
  cache?: AstNodeCache
  vectorStore?: SemanticVectorStoreAdapter
  /** Optional file-extension filter (default: TS/TSX/JS/JSX). */
  sourcePattern?: RegExp
  /** Optional callback for resolving imports (supplied by CodeGraph). */
  onFilesUpdated?: (parsedFiles: ParsedFile[], deletedPaths: string[]) => void
}

const DEFAULT_SOURCE_RE = /\.(?:ts|tsx|js|jsx)$/i
const DEFAULT_IGNORE_RE = /(?:^|\/)(?:node_modules|dist|build|\.git|\.next|out|coverage|\.turbo)(?:\/|$)/

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * Run git safely with array arguments (never shell interpolation).
 */
async function runGit(rootDir: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const proc = Bun.spawn(['git', ...args], {
      cwd: rootDir,
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const stdout = await new Response(proc.stdout).text()
    const code = await proc.exited
    return { ok: code === 0, stdout }
  } catch {
    return { ok: false, stdout: '' }
  }
}

/**
 * Parse `git diff --name-status -M` or `git status --porcelain` lines into a
 * structured `GitChangeSet`.
 */
export function parseGitNameStatus(output: string): GitChangeSet {
  const modified: string[] = []
  const added: string[] = []
  const deleted: string[] = []
  const renamed: Array<{ from: string; to: string }> = []

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    const status = parts[0] ?? ''
    if (status.startsWith('R') && parts.length >= 3) {
      renamed.push({ from: normalizeRel(parts[1]!), to: normalizeRel(parts[2]!) })
    } else if (status === 'D' && parts[1]) {
      deleted.push(normalizeRel(parts[1]))
    } else if (status === 'A' && parts[1]) {
      added.push(normalizeRel(parts[1]))
    } else if (status === 'M' && parts[1]) {
      modified.push(normalizeRel(parts[1]))
    }
  }

  return { modified, added, deleted, renamed }
}

/**
 * Detect working-tree or commit-range changes via git.
 */
export async function detectGitChanges(
  rootDir: string,
  sinceCommit?: string,
): Promise<GitChangeSet> {
  if (sinceCommit) {
    const diff = await runGit(rootDir, ['diff', '--name-status', '-M', sinceCommit, 'HEAD'])
    if (diff.ok) return parseGitNameStatus(diff.stdout)
  }

  // Working-tree diff (staged + unstaged)
  const diff = await runGit(rootDir, ['diff', '--name-status', '-M', 'HEAD'])
  const base: GitChangeSet = diff.ok
    ? parseGitNameStatus(diff.stdout)
    : { modified: [], added: [], deleted: [], renamed: [] }

  // Include untracked new files from porcelain status
  const status = await runGit(rootDir, ['status', '--porcelain', '-uall'])
  if (status.ok) {
    for (const rawLine of status.stdout.split('\n')) {
      if (rawLine.startsWith('?? ')) {
        const file = normalizeRel(rawLine.slice(3).trim())
        if (file && !base.added.includes(file)) base.added.push(file)
      }
    }
  }

  return base
}

/**
 * Coordinator syncing `CodeGraphStore`, `AstNodeCache`, and optional semantic
 * vector memory incrementally with git changes and filesystem events.
 */
export class GitIncrementalSync {
  private readonly rootDir: string
  private readonly store: CodeGraphStore
  private readonly cache?: AstNodeCache
  private readonly vectorStore?: SemanticVectorStoreAdapter
  private readonly sourceRe: RegExp
  private readonly onFilesUpdated?: (parsedFiles: ParsedFile[], deletedPaths: string[]) => void

  private watcher: FSWatcher | null = null
  private pendingPaths = new Set<string>()
  private debounceTimer: ReturnType<typeof setTimeout> | null = null

  constructor(opts: GitIncrementalSyncOptions) {
    this.rootDir = opts.rootDir
    this.store = opts.store
    this.cache = opts.cache
    this.vectorStore = opts.vectorStore
    this.sourceRe = opts.sourcePattern ?? DEFAULT_SOURCE_RE
    this.onFilesUpdated = opts.onFilesUpdated
  }

  private isEligible(relPath: string): boolean {
    const norm = normalizeRel(relPath)
    if (DEFAULT_IGNORE_RE.test(norm)) return false
    return this.sourceRe.test(norm)
  }

  /**
   * Apply a change set (modified, added, renamed, deleted paths) atomically:
   * purges deleted/renamed-away rows + vector nodes and re-indexes changed files.
   */
  async applyChanges(changes: GitChangeSet): Promise<IncrementalSyncResult> {
    const started = performance.now()
    const toDelete = new Set<string>()
    const toIndex = new Set<string>()

    for (const p of changes.deleted) {
      if (this.isEligible(p)) toDelete.add(normalizeRel(p))
    }
    for (const r of changes.renamed) {
      if (this.isEligible(r.from)) toDelete.add(normalizeRel(r.from))
      if (this.isEligible(r.to)) toIndex.add(normalizeRel(r.to))
    }
    for (const p of [...changes.modified, ...changes.added]) {
      if (this.isEligible(p)) {
        const norm = normalizeRel(p)
        if (existsSync(join(this.rootDir, norm))) {
          toIndex.add(norm)
        } else {
          toDelete.add(norm)
        }
      }
    }

    const deleteList = [...toDelete]
    const indexList = [...toIndex]
    const parsedFiles: ParsedFile[] = []
    const now = Date.now()

    for (const rel of indexList) {
      try {
        const text = await Bun.file(join(this.rootDir, rel)).text()
        parsedFiles.push(parseFile(rel, text))
      } catch {
        deleteList.push(rel)
      }
    }

    // Atomic SQLite graph update: delete stale rows for deleted + modified files first, then insert fresh ASTs
    this.store.transaction(() => {
      const wipePaths = [...new Set([...deleteList, ...parsedFiles.map((p) => p.path)])]
      this.store.deleteFiles(wipePaths)
      for (const pf of parsedFiles) {
        this.store.insertFile(pf.path, now)
        for (const sym of pf.symbols) {
          this.store.insertSymbol(pf.path, sym)
        }
        for (const call of pf.calls) {
          this.store.insertCall(pf.path, call.name, call.line)
        }
      }
    })

    if (this.cache) {
      for (const p of deleteList) this.cache.delete(p)
      for (const pf of parsedFiles) this.cache.delete(pf.path)
    }

    let vectorsPruned = 0
    if (this.vectorStore && deleteList.length > 0) {
      vectorsPruned = await this.vectorStore.deleteBySourcePaths(deleteList)
    }

    this.onFilesUpdated?.(parsedFiles, deleteList)

    return {
      reindexed: parsedFiles.map((p) => p.path),
      deleted: deleteList,
      renamedCount: changes.renamed.length,
      vectorsPruned,
      durationMs: Math.round(performance.now() - started),
    }
  }

  /** Detect git changes since `sinceCommit` (or working tree) and sync incrementally. */
  async syncFromGit(sinceCommit?: string): Promise<IncrementalSyncResult> {
    const changes = await detectGitChanges(this.rootDir, sinceCommit)
    return this.applyChanges(changes)
  }

  /**
   * Garbage-collect any graph nodes or vector embeddings pointing to files that
   * no longer exist on disk (eliminates stale orphaned references).
   */
  async gcOrphanedNodes(): Promise<{ orphanedFilesRemoved: string[]; vectorsPruned: number }> {
    const indexedFiles = this.store.listFiles(50_000)
    const missingFromDisk = new Set<string>()
    for (const rel of indexedFiles) {
      if (!existsSync(join(this.rootDir, rel))) {
        missingFromDisk.add(rel)
      }
    }

    if (this.vectorStore?.listSourcePaths) {
      const vectorPaths = await this.vectorStore.listSourcePaths()
      for (const vp of vectorPaths) {
        const norm = normalizeRel(vp)
        if (!existsSync(join(this.rootDir, norm))) {
          missingFromDisk.add(norm)
        }
      }
    }

    const orphaned = [...missingFromDisk]
    if (orphaned.length === 0) {
      return { orphanedFilesRemoved: [], vectorsPruned: 0 }
    }

    this.store.transaction(() => {
      this.store.deleteFiles(orphaned)
    })
    if (this.cache) {
      for (const p of orphaned) this.cache.delete(p)
    }
    const vectorsPruned = this.vectorStore
      ? await this.vectorStore.deleteBySourcePaths(orphaned)
      : 0

    return { orphanedFilesRemoved: orphaned, vectorsPruned }
  }

  /** Start a debounced recursive filesystem watcher for live incremental sync. */
  startWatcher(
    opts: { debounceMs?: number; onSync?: (res: IncrementalSyncResult) => void } = {},
  ): void {
    if (this.watcher) return
    const debounceMs = Math.max(20, opts.debounceMs ?? 150)

    this.watcher = watch(this.rootDir, { recursive: true }, (_eventType, filename) => {
      if (!filename) return
      const rel = normalizeRel(
        filename.startsWith(this.rootDir) ? relative(this.rootDir, filename) : String(filename),
      )
      if (!this.isEligible(rel)) return
      this.pendingPaths.add(rel)
      if (this.debounceTimer) clearTimeout(this.debounceTimer)
      this.debounceTimer = setTimeout(() => {
        const batch = [...this.pendingPaths]
        this.pendingPaths.clear()
        const modified: string[] = []
        const deleted: string[] = []
        for (const p of batch) {
          if (existsSync(join(this.rootDir, p))) modified.push(p)
          else deleted.push(p)
        }
        void this.applyChanges({ modified, added: [], deleted, renamed: [] }).then((res) => {
          opts.onSync?.(res)
        })
      }, debounceMs)
      this.debounceTimer.unref?.()
    })
  }

  stopWatcher(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.pendingPaths.clear()
    if (this.watcher) {
      this.watcher.close()
      this.watcher = null
    }
  }
}
