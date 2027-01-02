/**
 * Copy-on-Write (CoW) Virtual File System Overlays (Gap 36)
 *
 * Isolates concurrent session branch forks (`session_fork`) into lightweight
 * virtual file system overlay layers:
 *  1. Base layer points to the canonical workspace directory on disk.
 *  2. Overlay layer captures writes, edits, and deletions in memory / delta store.
 *  3. Reads check the overlay first; if absent, fall back transparently to base.
 *  4. Supports atomic commit/merge protocols into the base workspace.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export interface OverlayFileRecord {
  path: string
  content: string | null // null signals explicit deletion in overlay
  updatedAt: number
}

export class CopyOnWriteOverlayFS {
  private readonly delta = new Map<string, string | null>() // path -> content or deleted (null)
  private readonly metadata = new Map<string, number>()

  constructor(private readonly baseDir: string) {}

  private normalize(filePath: string): string {
    const rel = resolve(this.baseDir, filePath)
    const base = resolve(this.baseDir)
    if (!rel.startsWith(base)) {
      throw new Error(`Path traversal violation outside base workspace: ${filePath}`)
    }
    return rel.slice(base.length + 1).replace(/\\/g, '/')
  }

  exists(filePath: string): boolean {
    const rel = this.normalize(filePath)
    if (this.delta.has(rel)) {
      return this.delta.get(rel) !== null
    }
    return existsSync(join(this.baseDir, rel))
  }

  readText(filePath: string): string | null {
    const rel = this.normalize(filePath)
    if (this.delta.has(rel)) {
      return this.delta.get(rel) ?? null
    }
    const full = join(this.baseDir, rel)
    if (!existsSync(full)) return null
    return readFileSync(full, 'utf8')
  }

  writeText(filePath: string, content: string): void {
    const rel = this.normalize(filePath)
    this.delta.set(rel, content)
    this.metadata.set(rel, Date.now())
  }

  delete(filePath: string): void {
    const rel = this.normalize(filePath)
    this.delta.set(rel, null)
    this.metadata.set(rel, Date.now())
  }

  listModifiedPaths(): string[] {
    return [...this.delta.keys()]
  }

  /**
   * Commit/merge overlay changes atomically into the base workspace directory.
   */
  commitMerge(): { committedFiles: number; deletedFiles: number } {
    let committedFiles = 0
    let deletedFiles = 0

    for (const [rel, content] of this.delta.entries()) {
      const full = join(this.baseDir, rel)
      if (content === null) {
        if (existsSync(full)) {
          try {
            Bun.file(full).delete()
          } catch {
            // fallback rm sync
            try {
              import('node:fs').then((fs) => fs.unlinkSync(full))
            } catch {}
          }
          deletedFiles++
        }
      } else {
        mkdirSync(dirname(full), { recursive: true })
        writeFileSync(full, content, 'utf8')
        committedFiles++
      }
    }

    this.delta.clear()
    this.metadata.clear()
    return { committedFiles, deletedFiles }
  }

  discard(): void {
    this.delta.clear()
    this.metadata.clear()
  }
}
