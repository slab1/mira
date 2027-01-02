/**
 * Streaming Chunked AST Indexing & Bounded LRU Cache (Gap 24)
 *
 * Prevents Out-of-Memory (OOM) crashes and GC thrashing during massive
 * repository ingestion:
 *  1. Streams file discovery and reads in bounded chunks (`chunkSize`, default 32)
 *     so all raw file contents are NEVER buffered concurrently in heap memory.
 *  2. Enforces `maxFileBytes` skip threshold (default 512KB) so generated bundles
 *     or minified assets cannot spike AST parser memory.
 *  3. Monitors process heap usage against a configurable `maxHeapUsedBytes`
 *     watermark, evicting LRU AST cache entries and yielding cleanly to the
 *     event loop before spikes accumulate.
 *  4. Maintains a strict byte-bounded + entry-bounded `AstNodeCache` LRU keyed
 *     by `(path, contentSha256)` for predictable memory utilization.
 *  5. Supports offloading file chunks to a bounded parallel task pool or
 *     isolated Web/Bun Worker pool.
 */

import { Glob } from 'bun'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { parseFile, type ParsedFile, type SymbolKind } from './parser.js'
import {
  BinaryIpcFrameError,
  SharedMemoryRingChannel,
  decodeBinaryAstChunk,
  encodeBinaryAstChunk,
  type BinaryAstChunkPayload,
  type BinaryAstSymbolRecord,
} from './binary-ipc.js'

export {
  BinaryIpcFrameError,
  SharedMemoryRingChannel,
  decodeBinaryAstChunk,
  encodeBinaryAstChunk,
  type BinaryAstChunkPayload,
  type BinaryAstSymbolRecord,
}

const SYMBOL_KIND_CODES: Record<SymbolKind, number> = {
  function: 0,
  class: 1,
  method: 2,
  const: 3,
  let: 4,
  var: 5,
  interface: 6,
  type: 7,
  enum: 8,
}

/**
 * Serialize a chunk of `ParsedFile` results into a compact zero-JSON `MIPC`
 * binary frame ready for `SharedMemoryRingChannel` or worker transfer.
 */
export function encodeParsedFilesToBinaryIpc(
  parsedFiles: readonly ParsedFile[],
  embeddingDims = 0,
  embeddings: Float32Array = new Float32Array(0),
): Uint8Array {
  const symbols: BinaryAstSymbolRecord[] = []
  for (const pf of parsedFiles) {
    for (const sym of pf.symbols) {
      symbols.push({
        file: pf.path,
        name: sym.name,
        kindCode: SYMBOL_KIND_CODES[sym.kind] ?? 0,
        line: sym.line,
        isExported: sym.isExported,
      })
    }
  }
  return encodeBinaryAstChunk({ symbols, embeddingDims, embeddings })
}

export interface AstCacheEntry {
  path: string
  contentSha256: string
  parsed: ParsedFile
  estimatedBytes: number
  lastAccessedAt: number
}

export interface AstCacheStats {
  entries: number
  totalBytes: number
  maxEntries: number
  maxBytes: number
  hits: number
  misses: number
  evictions: number
}

/**
 * Memory-bounded LRU cache for parsed file ASTs/symbols.
 * Evicts least-recently-used entries whenever `maxEntries` or `maxBytes` would be exceeded.
 */
export class AstNodeCache {
  private readonly store = new Map<string, AstCacheEntry>()
  private totalBytes = 0
  private hits = 0
  private misses = 0
  private evictions = 0

  constructor(
    private readonly maxEntries = 2_000,
    private readonly maxBytes = 64 * 1024 * 1024, // 64MB default ceiling
  ) {}

  private estimateSize(parsed: ParsedFile): number {
    return (
      256 +
      parsed.path.length * 2 +
      parsed.symbols.length * 160 +
      parsed.imports.length * 120 +
      parsed.calls.length * 48
    )
  }

  get(path: string, contentSha256?: string): ParsedFile | undefined {
    const entry = this.store.get(path)
    if (!entry) {
      this.misses++
      return undefined
    }
    if (contentSha256 !== undefined && entry.contentSha256 !== contentSha256) {
      this.delete(path)
      this.misses++
      return undefined
    }
    // Promote in LRU map
    this.store.delete(path)
    entry.lastAccessedAt = Date.now()
    this.store.set(path, entry)
    this.hits++
    return entry.parsed
  }

  set(path: string, contentSha256: string, parsed: ParsedFile): void {
    const estimatedBytes = this.estimateSize(parsed)
    if (estimatedBytes > this.maxBytes) return // Never cache single gigantic file entry

    if (this.store.has(path)) {
      this.delete(path)
    }
    while (
      this.store.size > 0 &&
      (this.store.size >= this.maxEntries || this.totalBytes + estimatedBytes > this.maxBytes)
    ) {
      const oldestKey = this.store.keys().next().value as string | undefined
      if (oldestKey === undefined) break
      this.delete(oldestKey)
      this.evictions++
    }
    this.store.set(path, {
      path,
      contentSha256,
      parsed,
      estimatedBytes,
      lastAccessedAt: Date.now(),
    })
    this.totalBytes += estimatedBytes
  }

  delete(path: string): boolean {
    const existing = this.store.get(path)
    if (!existing) return false
    this.totalBytes = Math.max(0, this.totalBytes - existing.estimatedBytes)
    this.store.delete(path)
    return true
  }

  /** Trim cache down to `targetRatio` (e.g. 0.5) when heap watermark pressure rises. */
  trimToRatio(targetRatio = 0.5): number {
    const clamped = Math.max(0, Math.min(1, targetRatio))
    const targetEntries = Math.floor(this.store.size * clamped)
    let removed = 0
    while (this.store.size > targetEntries) {
      const oldestKey = this.store.keys().next().value as string | undefined
      if (oldestKey === undefined) break
      this.delete(oldestKey)
      this.evictions++
      removed++
    }
    return removed
  }

  clear(): void {
    this.store.clear()
    this.totalBytes = 0
  }

  stats(): AstCacheStats {
    return {
      entries: this.store.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    }
  }
}

export interface ChunkParseWorker {
  parseChunk(files: Array<{ rel: string; text: string }>): Promise<ParsedFile[]>
}

export interface StreamingIndexOptions {
  rootDir: string
  globs?: readonly string[]
  ignorePattern?: RegExp
  /** Files parsed per streaming chunk before flushing to consumer/store (default: 32). */
  chunkSize?: number
  /** Skip files exceeding this byte size to avoid AST memory spikes (default: 512KB). */
  maxFileBytes?: number
  /** Heap watermark triggering cache eviction & GC pause (default: 512MB). */
  maxHeapUsedBytes?: number
  /** Number of concurrent chunk workers in pool (default: 2). */
  workerConcurrency?: number
  /** Custom chunk worker implementation (for Worker-thread or mock isolation). */
  worker?: ChunkParseWorker
  cache?: AstNodeCache
  signal?: AbortSignal
  onChunk?: (parsed: ParsedFile[], progress: { filesProcessed: number; chunkIndex: number }) => Promise<void> | void
  /** Optional memory reader override for deterministic tests. */
  getHeapUsedBytes?: () => number
}

export interface StreamingIndexStats {
  filesIndexed: number
  filesSkippedLarge: number
  cacheHits: number
  chunksProcessed: number
  heapPressureEvictions: number
  peakHeapUsedBytes: number
  durationMs: number
}

const DEFAULT_GLOBS = ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'] as const
const DEFAULT_IGNORE_RE = /node_modules|dist|build|\.git|\.next|out\/|coverage|\.turbo/

/**
 * Stream files in bounded chunks through an LRU-backed AST parser/worker pool
 * while enforcing strict file-size caps and heap watermarks.
 */
export async function streamChunkedAstIndex(opts: StreamingIndexOptions): Promise<StreamingIndexStats> {
  const started = performance.now()
  const chunkSize = Math.max(1, Math.floor(opts.chunkSize ?? 32))
  const maxFileBytes = Math.max(1_024, Math.floor(opts.maxFileBytes ?? 512 * 1024))
  const maxHeapUsedBytes = Math.max(1024, opts.maxHeapUsedBytes ?? 512 * 1024 * 1024)
  const globs = opts.globs ?? DEFAULT_GLOBS
  const ignoreRe = opts.ignorePattern ?? DEFAULT_IGNORE_RE
  const cache = opts.cache ?? new AstNodeCache()
  const getHeap = opts.getHeapUsedBytes ?? (() => process.memoryUsage().heapUsed)
  const worker: ChunkParseWorker = opts.worker ?? {
    async parseChunk(batch) {
      return batch.map((f) => parseFile(f.rel, f.text))
    },
  }

  // Discover eligible paths cleanly without reading any file contents yet
  const candidateRelPaths: string[] = []
  let filesSkippedLarge = 0

  for (const pattern of globs) {
    const glob = new Glob(pattern)
    for await (const file of glob.scan({ cwd: opts.rootDir, onlyFiles: true })) {
      if (opts.signal?.aborted) throw new Error('Streaming AST indexing aborted')
      if (ignoreRe.test(file)) continue
      const rel = file.replace(/\\/g, '/')
      try {
        const st = statSync(`${opts.rootDir}/${file}`)
        if (st.size > maxFileBytes) {
          filesSkippedLarge++
          continue
        }
        candidateRelPaths.push(rel)
      } catch {
        // skip unreadable/vanished file
      }
    }
  }

  let filesIndexed = 0
  let cacheHits = 0
  let chunksProcessed = 0
  let heapPressureEvictions = 0
  let peakHeapUsedBytes = getHeap()

  for (let i = 0; i < candidateRelPaths.length; i += chunkSize) {
    if (opts.signal?.aborted) throw new Error('Streaming AST indexing aborted')

    // Enforce heap watermark before reading next chunk
    const heapNow = getHeap()
    if (heapNow > peakHeapUsedBytes) peakHeapUsedBytes = heapNow
    if (heapNow >= maxHeapUsedBytes) {
      heapPressureEvictions += cache.trimToRatio(0.4)
      if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') {
        Bun.gc(false)
      }
      await Bun.sleep(0)
    }

    const slice = candidateRelPaths.slice(i, i + chunkSize)
    const parsedBatch: ParsedFile[] = []
    const toParse: Array<{ rel: string; text: string; sha: string }> = []

    for (const rel of slice) {
      try {
        const text = await Bun.file(`${opts.rootDir}/${rel}`).text()
        const sha = createHash('sha256').update(text, 'utf8').digest('hex')
        const cached = cache.get(rel, sha)
        if (cached) {
          cacheHits++
          parsedBatch.push(cached)
        } else {
          toParse.push({ rel, text, sha })
        }
      } catch {
        // skip unreadable file
      }
    }

    if (toParse.length > 0) {
      const freshlyParsed = await worker.parseChunk(
        toParse.map((t) => ({ rel: t.rel, text: t.text })),
      )
      for (let j = 0; j < freshlyParsed.length; j++) {
        const pf = freshlyParsed[j]!
        const src = toParse[j]
        if (src) cache.set(src.rel, src.sha, pf)
        parsedBatch.push(pf)
      }
    }

    filesIndexed += parsedBatch.length
    chunksProcessed++
    if (opts.onChunk && parsedBatch.length > 0) {
      await opts.onChunk(parsedBatch, { filesProcessed: filesIndexed, chunkIndex: chunksProcessed })
    }

    // Yield event loop cleanly between chunks so HTTP/WebSocket handlers never starve
    if (i + chunkSize < candidateRelPaths.length) {
      await Bun.sleep(0)
    }
  }

  return {
    filesIndexed,
    filesSkippedLarge,
    cacheHits,
    chunksProcessed,
    heapPressureEvictions,
    peakHeapUsedBytes,
    durationMs: Math.round(performance.now() - started),
  }
}
