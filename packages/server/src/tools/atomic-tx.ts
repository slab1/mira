/**
 * Transactional Multi-File Atomic Write Engine (Gap 10)
 *
 * Eliminates partial state desync when multiple file mutations execute
 * concurrently or as a multi-file patch/batch:
 *  1. Acquires sorted per-path async locks to serialize overlapping writers
 *     without deadlocks.
 *  2. Strictly confines every target path inside the workspace root using
 *     canonical ancestor checks (`safeWorkspacePath`).
 *  3. Stages all writes/deletes into an isolated staging directory on the same
 *     filesystem volume so commit swaps use atomic POSIX `rename()`.
 *  4. Executes all guardrail & verification hooks against the staged files
 *     BEFORE mutating any live file on disk.
 *  5. Backs up live pre-images and rolls back every swapped file if any OS-level
 *     rename or post-check fails midway.
 *  6. Always removes the staging directory in `finally`.
 */

import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { safeWorkspacePath } from '../storage/snapshot-paths.js'

export interface FileMutation {
  kind: 'write' | 'delete'
  /** Absolute or workspace-relative path. */
  path: string
  /** UTF-8 string or raw bytes (required when kind === 'write'). */
  content?: string | Buffer
}

export interface StagedMutationEntry {
  kind: 'write' | 'delete'
  /** Resolved canonical absolute target path inside the workspace. */
  targetPath: string
  /** Path relative to workspace root (POSIX separators). */
  relativePath: string
  /** Isolated staged file path (null for deletes). */
  stagedPath: string | null
  /** Byte length of staged write (0 for deletes). */
  bytes: number
}

export interface TransactionVerificationResult {
  ok: boolean
  reason?: string
}

export interface AtomicTransactionOptions {
  /** Workspace root confining all target paths and hosting the staging directory. */
  workspaceRoot: string
  /**
   * Optional guardrail validation hook invoked against every staged mutation
   * BEFORE any real file on disk is touched. Throwing or returning `{ ok: false }`
   * aborts the entire transaction cleanly.
   */
  guardrailCheck?: (
    staged: readonly StagedMutationEntry[],
    stagingDir: string,
  ) => Promise<TransactionVerificationResult | void> | TransactionVerificationResult | void
  /**
   * Optional verification hook (e.g., syntax/typecheck/lint) executed after all
   * mutations are staged and guardrails pass, BEFORE swapping live files.
   */
  verify?: (
    staged: readonly StagedMutationEntry[],
    stagingDir: string,
  ) => Promise<TransactionVerificationResult | void> | TransactionVerificationResult | void
  /**
   * Optional pre-commit snapshot hook invoked once per target right before swap.
   */
  onBeforeSwap?: (entry: StagedMutationEntry) => Promise<void> | void
}

export interface AtomicTransactionResult {
  ok: boolean
  transactionId: string
  committedPaths: string[]
  deletedPaths: string[]
  rolledBack: boolean
  error?: string
  phase?: 'validate' | 'stage' | 'guardrail' | 'verify' | 'commit'
}

// ── Deadlock-free per-path async lock manager ───────────────────────

const pathLocks = new Map<string, Promise<void>>()

async function withSortedPathLocks<T>(paths: readonly string[], fn: () => Promise<T>): Promise<T> {
  const uniqueSorted = [...new Set(paths)].sort()
  const releases: Array<() => void> = []

  try {
    for (const p of uniqueSorted) {
      let release!: () => void
      const next = new Promise<void>((res) => {
        release = res
      })
      const prev = pathLocks.get(p) ?? Promise.resolve()
      const chained = prev.then(() => next)
      pathLocks.set(p, chained)
      await prev
      releases.push(() => {
        release()
        if (pathLocks.get(p) === chained) {
          pathLocks.delete(p)
        }
      })
    }
    return await fn()
  } finally {
    for (let i = releases.length - 1; i >= 0; i--) {
      releases[i]!()
    }
  }
}

function resolveConfinedPath(workspaceRoot: string, rawPath: string): string {
  const root = resolve(workspaceRoot)
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath)
  const safe = safeWorkspacePath(candidate, root)
  if (!safe) {
    throw new Error(`Path "${rawPath}" escapes workspace root "${root}"`)
  }
  return safe
}

/**
 * Atomically write a single file via same-directory temp file + POSIX `rename`.
 * Guarantees readers never observe a half-written/truncated file.
 */
export async function atomicWriteFile(
  targetPath: string,
  content: string | Buffer,
): Promise<{ bytes: number }> {
  const abs = resolve(targetPath)
  const dir = dirname(abs)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.mira-tmp-${process.pid}-${randomBytes(8).toString('hex')}`)
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content
  try {
    writeFileSync(tmp, buf)
    renameSync(tmp, abs)
    return { bytes: buf.byteLength }
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {}
    throw err
  }
}

/**
 * Transactional multi-file staging builder for callers that want to accumulate
 * writes/deletes incrementally before calling `commit()`.
 */
export class FileTransaction {
  private readonly mutations = new Map<string, FileMutation>()
  private readonly root: string

  constructor(private readonly opts: AtomicTransactionOptions) {
    this.root = resolve(opts.workspaceRoot)
  }

  write(path: string, content: string | Buffer): this {
    const abs = resolveConfinedPath(this.root, path)
    this.mutations.set(abs, { kind: 'write', path: abs, content })
    return this
  }

  delete(path: string): this {
    const abs = resolveConfinedPath(this.root, path)
    this.mutations.set(abs, { kind: 'delete', path: abs })
    return this
  }

  get size(): number {
    return this.mutations.size
  }

  async commit(): Promise<AtomicTransactionResult> {
    return executeAtomicFileTransaction([...this.mutations.values()], this.opts)
  }
}

/**
 * Execute a batch of file writes/deletes as one atomic transaction.
 *
 * Guarantees:
 *  - No live file is modified if any path fails confinement, staging fails,
 *    guardrail checks fail, or verification checks fail.
 *  - Concurrent transactions touching overlapping paths are strictly serialized.
 *  - Duplicate mutations for the same path collapse last-write-wins in batch order.
 *  - If an OS-level rename swap fails partway through commit, every already-swapped
 *    file is restored from its exact pre-transaction backup (or unlinked if new).
 */
export async function executeAtomicFileTransaction(
  mutations: readonly FileMutation[],
  opts: AtomicTransactionOptions,
): Promise<AtomicTransactionResult> {
  const txId = `tx_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`
  const root = resolve(opts.workspaceRoot)

  if (mutations.length === 0) {
    return {
      ok: true,
      transactionId: txId,
      committedPaths: [],
      deletedPaths: [],
      rolledBack: false,
    }
  }

  // Phase 1: Validate & confine all paths before acquiring locks or creating staging dir.
  const deduped = new Map<string, FileMutation>()
  try {
    for (const m of mutations) {
      const abs = resolveConfinedPath(root, m.path)
      if (m.kind === 'write' && m.content === undefined) {
        throw new Error(`Write mutation for "${m.path}" missing content`)
      }
      deduped.set(abs, { ...m, path: abs })
    }
  } catch (e) {
    return {
      ok: false,
      transactionId: txId,
      committedPaths: [],
      deletedPaths: [],
      rolledBack: false,
      phase: 'validate',
      error: e instanceof Error ? e.message : String(e),
    }
  }

  const ordered = [...deduped.values()]
  const targetPaths = ordered.map((m) => m.path)

  return withSortedPathLocks(targetPaths, async () => {
    const stagingParent = join(root, '.mira-tx')
    const stagingDir = join(stagingParent, txId)
    const stagedEntries: StagedMutationEntry[] = []

    const cleanupStaging = () => {
      try {
        rmSync(stagingDir, { recursive: true, force: true })
      } catch {}
      try {
        // Remove empty `.mira-tx` container when idle so we leave the workspace spotless.
        rmdirSync(stagingParent)
      } catch {}
    }

    try {
      // Phase 2: Stage all mutations inside isolated staging directory on the same volume.
      try {
        mkdirSync(stagingDir, { recursive: true })
        for (const m of ordered) {
          const rel = relative(root, m.path)
          if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
            throw new Error(`Resolved path "${m.path}" is outside staging root`)
          }
          if (m.kind === 'write') {
            const stagedPath = join(stagingDir, rel)
            mkdirSync(dirname(stagedPath), { recursive: true })
            const buf =
              typeof m.content === 'string' ? Buffer.from(m.content, 'utf-8') : (m.content as Buffer)
            writeFileSync(stagedPath, buf)
            stagedEntries.push({
              kind: 'write',
              targetPath: m.path,
              relativePath: rel.split(sep).join('/'),
              stagedPath,
              bytes: buf.byteLength,
            })
          } else {
            stagedEntries.push({
              kind: 'delete',
              targetPath: m.path,
              relativePath: rel.split(sep).join('/'),
              stagedPath: null,
              bytes: 0,
            })
          }
        }
      } catch (e) {
        return {
          ok: false,
          transactionId: txId,
          committedPaths: [],
          deletedPaths: [],
          rolledBack: false,
          phase: 'stage',
          error: e instanceof Error ? e.message : String(e),
        }
      }

      // Phase 3: Run guardrail checks across the entire staged batch.
      if (opts.guardrailCheck) {
        try {
          const res = await opts.guardrailCheck(stagedEntries, stagingDir)
          if (res && res.ok === false) {
            return {
              ok: false,
              transactionId: txId,
              committedPaths: [],
              deletedPaths: [],
              rolledBack: false,
              phase: 'guardrail',
              error: res.reason ?? 'Guardrail check rejected staged transaction',
            }
          }
        } catch (e) {
          return {
            ok: false,
            transactionId: txId,
            committedPaths: [],
            deletedPaths: [],
            rolledBack: false,
            phase: 'guardrail',
            error: e instanceof Error ? e.message : String(e),
          }
        }
      }

      // Phase 4: Run verification checks against the staged directory BEFORE swapping live files.
      if (opts.verify) {
        try {
          const res = await opts.verify(stagedEntries, stagingDir)
          if (res && res.ok === false) {
            return {
              ok: false,
              transactionId: txId,
              committedPaths: [],
              deletedPaths: [],
              rolledBack: false,
              phase: 'verify',
              error: res.reason ?? 'Verification check failed for staged transaction',
            }
          }
        } catch (e) {
          return {
            ok: false,
            transactionId: txId,
            committedPaths: [],
            deletedPaths: [],
            rolledBack: false,
            phase: 'verify',
            error: e instanceof Error ? e.message : String(e),
          }
        }
      }

      // Phase 5: Capture exact pre-mutation backups and perform atomic rename swaps.
      const backups = new Map<string, { existed: boolean; bytes: Buffer | null }>()
      const createdDirs = new Set<string>()
      const committedPaths: string[] = []
      const deletedPaths: string[] = []
      const swappedTargets: string[] = []

      const rollback = () => {
        for (let i = swappedTargets.length - 1; i >= 0; i--) {
          const target = swappedTargets[i]!
          const backup = backups.get(target)
          if (!backup) continue
          try {
            if (backup.existed && backup.bytes !== null) {
              mkdirSync(dirname(target), { recursive: true })
              const restoreTmp = join(
                dirname(target),
                `.mira-rb-${process.pid}-${randomBytes(4).toString('hex')}`,
              )
              writeFileSync(restoreTmp, backup.bytes)
              renameSync(restoreTmp, target)
            } else if (existsSync(target)) {
              unlinkSync(target)
            }
          } catch (rbErr) {
            console.error(`[atomic-tx] rollback failed for ${target}:`, String(rbErr))
          }
        }
        // Best-effort cleanup of newly created empty directories
        for (const d of [...createdDirs].sort((a, b) => b.length - a.length)) {
          try {
            rmdirSync(d)
          } catch {}
        }
      }

      try {
        for (const entry of stagedEntries) {
          if (opts.onBeforeSwap) {
            await opts.onBeforeSwap(entry)
          }
          if (existsSync(entry.targetPath)) {
            backups.set(entry.targetPath, {
              existed: true,
              bytes: readFileSync(entry.targetPath),
            })
          } else {
            backups.set(entry.targetPath, { existed: false, bytes: null })
          }
        }

        for (const entry of stagedEntries) {
          if (entry.kind === 'write' && entry.stagedPath) {
            const parentDir = dirname(entry.targetPath)
            if (!existsSync(parentDir)) {
              mkdirSync(parentDir, { recursive: true })
              createdDirs.add(parentDir)
            }
            renameSync(entry.stagedPath, entry.targetPath)
            swappedTargets.push(entry.targetPath)
            committedPaths.push(entry.targetPath)
          } else if (entry.kind === 'delete') {
            if (existsSync(entry.targetPath)) {
              unlinkSync(entry.targetPath)
              swappedTargets.push(entry.targetPath)
            }
            deletedPaths.push(entry.targetPath)
          }
        }

        return {
          ok: true,
          transactionId: txId,
          committedPaths,
          deletedPaths,
          rolledBack: false,
        }
      } catch (e) {
        rollback()
        return {
          ok: false,
          transactionId: txId,
          committedPaths: [],
          deletedPaths: [],
          rolledBack: swappedTargets.length > 0,
          phase: 'commit',
          error: e instanceof Error ? e.message : String(e),
        }
      }
    } finally {
      cleanupStaging()
    }
  })
}
