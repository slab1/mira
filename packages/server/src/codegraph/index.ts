/**
 * Code Graph — AST call graph over TypeScript/JavaScript sources.
 *
 * Built by scanning a project root, parsing each source file (regex-based
 * parser, see parser.ts), and persisting symbols / imports / call sites into
 * SQLite (see graph.ts). Queries are read-only.
 *
 *   buildGraph(cwd?)        — full rebuild: scan → parse → resolve → persist
 *   findCallers(name)       — "file:line" strings of call sites of a function
 *   findDependencies(file)  — project-relative paths the file imports
 *   findDependents(file)    — project-relative paths that import the file
 *
 * One instance per database via codeGraphFor(db) — startup builds the graph
 * once and tools reuse the same instance (lazy-built on first use).
 */

import { Glob } from 'bun'
import { existsSync } from 'node:fs'
import type { MiraDB } from '../storage/db.js'
import { parseFile, type ParsedFile } from './parser.js'
import { AstNodeCache, streamChunkedAstIndex } from './streaming-indexer.js'
import { CodeGraphStore, type CodeGraphStats } from './graph.js'
import {
  GitIncrementalSync,
  type GitChangeSet,
  type IncrementalSyncResult,
  type SemanticVectorStoreAdapter,
} from './git-sync.js'
import {
  analyzeBlastRadius,
  generateRepoMap,
  type BlastRadiusResult,
  type RepoMapResult,
} from './repo-map.js'

export interface CodeGraphDeps {
  db?: MiraDB
  rootDir?: string
}

export interface BuildResult {
  files: number
  symbols: number
  imports: number
  calls: number
  durationMs: number
}

const SOURCE_GLOBS = ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx']
const IGNORE_RE = /node_modules|dist|build|\.git|\.next|out\/|coverage|\.turbo/
const RESOLVE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.json']

export class CodeGraph {
  private store: CodeGraphStore
  private astCache = new AstNodeCache()
  private inFlightBuild: { root: string; promise: Promise<BuildResult> } | null = null
  private builtRoots = new Set<string>()

  constructor(private deps: CodeGraphDeps = {}) {
    this.store = new CodeGraphStore(deps.db)
  }

  /**
   * Ensure the graph has been built at least once for `cwd`, sharing any
   * in-flight startup or tool build promise so concurrent callers do not run
   * duplicate parses or competing SQLite transactions.
   */
  async ensureBuilt(cwd?: string): Promise<void> {
    const root = cwd ?? this.deps.rootDir ?? process.cwd()
    if (this.inFlightBuild && this.inFlightBuild.root === root) {
      await this.inFlightBuild.promise
      return
    }
    if (this.stats().files > 0 || this.builtRoots.has(root)) return
    await this.buildGraph(root)
  }

  /** Full rebuild: scan project → parse → resolve imports → persist (transactional). */
  async buildGraph(cwd?: string): Promise<BuildResult> {
    const root = cwd ?? this.deps.rootDir ?? process.cwd()
    if (this.inFlightBuild && this.inFlightBuild.root === root) {
      return this.inFlightBuild.promise
    }
    const promise = this._runBuildGraph(root)
      .then((result) => {
        this.builtRoots.add(root)
        return result
      })
      .finally(() => {
        if (this.inFlightBuild?.promise === promise) {
          this.inFlightBuild = null
        }
      })
    this.inFlightBuild = { root, promise }
    return promise
  }

  private async _runBuildGraph(root: string): Promise<BuildResult> {
    const started = performance.now()
    this.store.clear()

    // Stream files in bounded chunks with heap watermarks & LRU AST caching so
    // raw file contents are never accumulated concurrently for massive repositories.
    const files: string[] = []
    const parsedFiles: ParsedFile[] = []
    await streamChunkedAstIndex({
      rootDir: root,
      globs: SOURCE_GLOBS,
      ignorePattern: IGNORE_RE,
      cache: this.astCache,
      onChunk(chunk) {
        for (const pf of chunk) {
          files.push(pf.path)
          parsedFiles.push(pf)
        }
      },
    })

    const now = Date.now()

    // Global symbol name set — call sites are only kept for names that are
    // declared somewhere in the project or imported by the calling file.
    const globalNames = new Set<string>()
    for (const pf of parsedFiles) for (const sym of pf.symbols) globalNames.add(sym.name)

    // Pre-resolve relative imports outside the SQLite transaction, yielding
    // periodically and memoizing filesystem checks so startup does not block
    // HTTP/SSE handlers on large workspaces.
    const existsCache = new Map<string, boolean>()
    const resolvedImportsByFile = new Map<
      string,
      Array<{ resolved: string; specifier: string; line: number }>
    >()
    const localNamesByFile = new Map<string, Set<string>>()
    for (let i = 0; i < parsedFiles.length; i++) {
      const pf = parsedFiles[i]!
      const baseDir = pf.path.split('/').slice(0, -1)
      const localNames = new Set<string>()
      const resolvedList: Array<{ resolved: string; specifier: string; line: number }> = []
      for (const imp of pf.imports) {
        for (const n of imp.names) localNames.add(n)
        const resolved = resolveImport(root, baseDir, imp.specifier, existsCache)
        if (resolved) {
          resolvedList.push({ resolved, specifier: imp.specifier, line: imp.line })
        }
      }
      localNamesByFile.set(pf.path, localNames)
      resolvedImportsByFile.set(pf.path, resolvedList)
      if ((i + 1) % 60 === 0 && i + 1 < parsedFiles.length) {
        await Bun.sleep(0)
      }
    }

    let symbolCount = 0
    let importCount = 0
    let callCount = 0

    const store = this.store
    store.transaction(() => {
      for (const rel of files) store.insertFile(rel, now)

      for (const pf of parsedFiles) {
        for (const sym of pf.symbols) {
          store.insertSymbol(pf.path, sym)
          symbolCount++
        }

        const resolvedList = resolvedImportsByFile.get(pf.path) ?? []
        for (const imp of resolvedList) {
          store.insertImport(pf.path, imp.resolved, imp.specifier, imp.line)
          importCount++
        }

        const localNames = localNamesByFile.get(pf.path) ?? new Set<string>()
        // Call sites: keep identifiers that are project symbols or imported
        // names (locally declared names are already in globalNames)
        for (const call of pf.calls) {
          if (!globalNames.has(call.name) && !localNames.has(call.name)) continue
          store.insertCall(pf.path, call.name, call.line)
          callCount++
        }
      }
    })

    return {
      files: files.length,
      symbols: symbolCount,
      imports: importCount,
      calls: callCount,
      durationMs: Math.round(performance.now() - started),
    }
  }

  /** Files/lines that call the given function: ["src/foo.ts:42", …]. */
  findCallers(functionName: string, limit = 50): string[] {
    return this.store.findCallers(functionName, limit).map((r) => `${r.file}:${r.line}`)
  }

  /** Project-relative paths the given file imports. Accepts relative or absolute. */
  findDependencies(filePath: string, limit = 100): string[] {
    return this.store.findDependencies(this.normalizePath(filePath), limit)
  }

  /** Project-relative paths that import the given file (reverse deps). */
  findDependents(filePath: string, limit = 100): string[] {
    return this.store.findDependents(this.normalizePath(filePath), limit)
  }

  /** Declarations of a symbol across the project. */
  findSymbolDeclarations(name: string, limit = 50) {
    return this.store.findSymbol(name, limit)
  }

  /** All symbols declared in a file (removal-safety analysis input). */
  findDeclarationsInFile(filePath: string, limit = 200) {
    return this.store.findDeclarationsInFile(this.normalizePath(filePath), limit)
  }

  listFiles(limit = 5000): string[] {
    return this.store.listFiles(limit)
  }

  listAllImports(limit = 20000): Array<{ fromFile: string; toFile: string }> {
    return this.store.listAllImports(limit)
  }

  listAllSymbols(limit = 20000) {
    return this.store.listAllSymbols(limit)
  }

  generateRepoMap(opts?: {
    focusFiles?: string[]
    failedTests?: string[]
    maxTokens?: number
  }): RepoMapResult {
    return generateRepoMap(this, opts)
  }

  analyzeImpact(targetFiles: string | string[]): BlastRadiusResult {
    return analyzeBlastRadius(this, targetFiles)
  }

  normalizeRelative(filePath: string): string {
    return this.normalizePath(filePath)
  }

  /** Incrementally sync modified/renamed/deleted files from git and prune orphaned vectors. */
  async syncIncremental(opts?: {
    cwd?: string
    sinceCommit?: string
    vectorStore?: SemanticVectorStoreAdapter
    changes?: GitChangeSet
  }): Promise<IncrementalSyncResult> {
    const root = opts?.cwd ?? this.deps.rootDir ?? process.cwd()
    const syncer = new GitIncrementalSync({
      rootDir: root,
      store: this.store,
      cache: this.astCache,
      vectorStore: opts?.vectorStore,
    })
    return opts?.changes ? syncer.applyChanges(opts.changes) : syncer.syncFromGit(opts?.sinceCommit)
  }

  /** Garbage-collect any graph or vector entries pointing to files removed from disk. */
  async gcOrphanedNodes(opts?: { cwd?: string; vectorStore?: SemanticVectorStoreAdapter }) {
    const root = opts?.cwd ?? this.deps.rootDir ?? process.cwd()
    const syncer = new GitIncrementalSync({
      rootDir: root,
      store: this.store,
      cache: this.astCache,
      vectorStore: opts?.vectorStore,
    })
    return syncer.gcOrphanedNodes()
  }

  stats(): CodeGraphStats {
    return this.store.stats()
  }

  /** Normalize a user-supplied path to a project-relative forward-slash path. */
  private normalizePath(filePath: string): string {
    const root = this.deps.rootDir ?? process.cwd()
    let p = filePath.replace(/\\/g, '/')
    const rootNorm = root.replace(/\\/g, '/')
    if (p.startsWith(`${rootNorm}/`)) p = p.slice(rootNorm.length + 1)
    return p
  }
}

/** Resolve a relative import specifier to a project-relative file path (best effort). */
function resolveImport(
  root: string,
  baseDir: string[],
  specifier: string,
  existsCache?: Map<string, boolean>,
): string | null {
  if (!specifier.startsWith('.')) return null // bare module — not a file dependency
  const parts: string[] = []
  for (const seg of [...baseDir, ...specifier.split('/')]) {
    if (seg === '.' || seg === '') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  const joined = parts.join('/')
  if (!joined) return null
  // Try exact, then extensions, then directory index files
  const candidates = [
    joined,
    ...RESOLVE_EXTS.map((e) => `${joined}${e}`),
    ...RESOLVE_EXTS.map((e) => `${joined}/index${e}`),
  ]
  for (const cand of candidates) {
    const full = `${root}/${cand}`
    let hit = existsCache?.get(full)
    if (hit === undefined) {
      hit = existsSync(full)
      existsCache?.set(full, hit)
    }
    if (hit) return cand
  }
  // Best effort: prefer the .ts extension for extensionless specifiers
  return /\.[a-z]+$/.test(joined) ? joined : `${joined}.ts`
}

export function createCodeGraph(deps: CodeGraphDeps = {}): CodeGraph {
  return new CodeGraph(deps)
}

// ── Shared instance (one per database) ──────────────────────────────
// Startup builds the graph once; tools reuse the same instance via
// codeGraphFor(db). WeakMap keyed by db → no leaks, no cross-db bleed.

const graphCache = new WeakMap<object, CodeGraph>()

export function codeGraphFor(db?: MiraDB): CodeGraph {
  if (!db) return new CodeGraph({})
  const key = db as object
  let g = graphCache.get(key)
  if (!g) {
    g = new CodeGraph({ db })
    graphCache.set(key, g)
  }
  return g
}

export { parseFile } from './parser.js'
export type { ParsedFile, SymbolDecl, ImportDecl, CallSite, SymbolKind } from './parser.js'
export { CodeGraphStore } from './graph.js'
export type { CallerRef, CodeGraphStats, SymbolRow } from './graph.js'
export { generateRepoMap, analyzeBlastRadius, isTestFile } from './repo-map.js'
export type {
  RankedRepoFile,
  RepoMapResult,
  ImpactedFileEntry,
  BlastRadiusResult,
} from './repo-map.js'
export { OffThreadWorkerPool, type WorkerPoolOptions, type WorkerPoolStats } from './worker-pool.js'
export {
  GitIncrementalSync,
  detectGitChanges,
  parseGitNameStatus,
  type GitChangeSet,
  type GitIncrementalSyncOptions,
  type IncrementalSyncResult,
  type SemanticVectorStoreAdapter,
} from './git-sync.js'
