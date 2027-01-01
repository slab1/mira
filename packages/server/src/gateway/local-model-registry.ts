/**
 * Gateway — Persistent SQLite Local Model Registry
 *
 * Indexes discovered local model files with opaque deterministic IDs, private
 * server-side paths, content-fingerprint deduplication, and GGUF header metadata
 * so Mira can reuse models across nested directories and third-party apps
 * without exposing host paths or re-downloading duplicates.
 *
 * Security invariants:
 *   - All SQL queries are parameterized prepared statements.
 *   - `resolvedPath` never leaves the server (public DTOs omit it completely).
 *   - Every resolved path check verifies symlink rejection (`lstatSync`) and
 *     strict directory confinement inside the active canonical scan roots.
 */

import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs'
import { basename, extname, resolve, sep } from 'node:path'
import type { MiraDB } from '../storage/db.js'
import { ALLOWED_GGUF_FILENAME_RE } from './offline-catalog.js'
import { readGgufHeader, type GgufHeaderMetadata } from './gguf-header.js'

export interface LocalModelRegistryEntry {
  id: string
  filename: string
  stem: string
  resolvedPath: string
  source: string
  sourceLabel: string
  format: string
  sizeBytes: number
  fingerprint: string
  sha256: string | null
  family: 'embed' | 'vision' | 'reasoning' | 'chat'
  quant: string | null
  architecture: string | null
  contextLength: number | null
  embeddingLength: number | null
  isEmbedding: boolean
  hasChatTemplate: boolean
  mtimeMs: number
  lastUsedAt: number | null
  pinned: boolean
  updatedAt: number
  dedupedFromCount: number
}

export type PublicLocalModelRecord = Omit<LocalModelRegistryEntry, 'resolvedPath'>

export interface ScannedGgufInput {
  filename: string
  stem: string
  resolvedPath: string
  source: string
  sourceLabel: string
  format: string
  sizeBytes: number
  mtimeMs: number
  header?: GgufHeaderMetadata | null
  family: 'embed' | 'vision' | 'reasoning' | 'chat'
  quant?: string
  sha256?: string | null
}

const SOURCE_PRIORITY: Record<string, number> = {
  env: 100,
  config: 90,
  home: 80,
  workspace: 70,
  llamacpp: 60,
  lmstudio: 50,
  huggingface: 40,
  jan: 30,
  gpt4all: 20,
  system: 10,
}

const SAMPLE_BYTES = 64 * 1024 // 64 KiB each from start, middle, end (192 KiB max)

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS local_models (
    id TEXT PRIMARY KEY,
    filename TEXT NOT NULL,
    stem TEXT NOT NULL,
    resolved_path TEXT NOT NULL,
    source TEXT NOT NULL,
    source_label TEXT NOT NULL,
    format TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    sha256 TEXT,
    family TEXT NOT NULL,
    quant TEXT,
    architecture TEXT,
    context_length INTEGER,
    embedding_length INTEGER,
    is_embedding INTEGER NOT NULL DEFAULT 0,
    has_chat_template INTEGER NOT NULL DEFAULT 0,
    mtime_ms INTEGER NOT NULL,
    last_used_at INTEGER,
    pinned INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    deduped_from_count INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_local_models_fp ON local_models(size_bytes, fingerprint);
  CREATE INDEX IF NOT EXISTS idx_local_models_stem ON local_models(stem);
`

/**
 * Compute a fast, deterministic content fingerprint for deduplication across
 * directories: SHA-256 of byte length plus up to 64 KiB from head, mid, tail.
 */
export function computeFileFingerprint(filePath: string, sizeBytes: number): string {
  const hash = createHash('sha256')
  hash.update(`size:${sizeBytes}\n`)
  if (sizeBytes <= 0) return hash.digest('hex')

  let fd: number | null = null
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) return hash.digest('hex')
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(Math.min(SAMPLE_BYTES, sizeBytes))
    if (sizeBytes <= SAMPLE_BYTES * 3) {
      let offset = 0
      while (offset < sizeBytes) {
        const toRead = Math.min(buf.length, sizeBytes - offset)
        const read = readSync(fd, buf, 0, toRead, offset)
        if (read <= 0) break
        hash.update(read === buf.length ? buf : buf.subarray(0, read))
        offset += read
      }
    } else {
      const positions = [
        0,
        Math.floor((sizeBytes - SAMPLE_BYTES) / 2),
        Math.max(0, sizeBytes - SAMPLE_BYTES),
      ]
      for (const pos of positions) {
        const read = readSync(fd, buf, 0, SAMPLE_BYTES, pos)
        if (read > 0) {
          hash.update(read === buf.length ? buf : buf.subarray(0, read))
        }
      }
    }
  } catch {
    // Fall back to size-only hash on unreadable files
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
  return hash.digest('hex')
}

export function opaqueModelIdFromFingerprint(fingerprint: string): string {
  return `lm_${fingerprint.slice(0, 12)}`
}

/**
 * Derive a deterministic deduplication/ID key for a `.gguf` file.
 * Real GGUF files (>=24 bytes header minimum) deduplicate purely by content
 * fingerprint across directories and renamed copies; tiny stub files (<24 B)
 * mix in the filename so distinct placeholder stubs never falsely collide.
 */
export function computeGgufRegistryId(
  fingerprint: string,
  sizeBytes: number,
  stem: string,
): string {
  if (sizeBytes >= 24) {
    return opaqueModelIdFromFingerprint(fingerprint)
  }
  const mixed = createHash('sha256')
    .update(`${fingerprint}:stub:${stem.toLowerCase()}`)
    .digest('hex')
  return opaqueModelIdFromFingerprint(mixed)
}

export function isOpaqueLocalModelId(value: string): boolean {
  return /^lm_[0-9a-f]{12}$/i.test(value.trim())
}

export function toPublicLocalModel(entry: LocalModelRegistryEntry): PublicLocalModelRecord {
  const { resolvedPath: _privatePath, ...pub } = entry
  void _privatePath
  return pub
}

export function isConfinedToRoots(targetPath: string, allowedRoots: readonly string[]): boolean {
  const resolvedTarget = resolve(targetPath)
  for (const root of allowedRoots) {
    const resolvedRoot = resolve(root)
    if (resolvedTarget.startsWith(resolvedRoot + sep)) {
      return true
    }
  }
  return false
}

function sourceRank(source: string): number {
  return SOURCE_PRIORITY[source.toLowerCase()] ?? 0
}

function rowToEntry(row: Record<string, unknown>): LocalModelRegistryEntry {
  return {
    id: String(row.id),
    filename: String(row.filename),
    stem: String(row.stem),
    resolvedPath: String(row.resolved_path),
    source: String(row.source),
    sourceLabel: String(row.source_label),
    format: String(row.format),
    sizeBytes: Number(row.size_bytes),
    fingerprint: String(row.fingerprint),
    sha256: typeof row.sha256 === 'string' && row.sha256 ? row.sha256 : null,
    family:
      row.family === 'embed' ||
      row.family === 'vision' ||
      row.family === 'reasoning' ||
      row.family === 'chat'
        ? row.family
        : 'chat',
    quant: typeof row.quant === 'string' && row.quant ? row.quant : null,
    architecture:
      typeof row.architecture === 'string' && row.architecture ? row.architecture : null,
    contextLength:
      typeof row.context_length === 'number' && Number.isFinite(row.context_length)
        ? row.context_length
        : null,
    embeddingLength:
      typeof row.embedding_length === 'number' && Number.isFinite(row.embedding_length)
        ? row.embedding_length
        : null,
    isEmbedding: Number(row.is_embedding) === 1,
    hasChatTemplate: Number(row.has_chat_template) === 1,
    mtimeMs: Number(row.mtime_ms),
    lastUsedAt:
      typeof row.last_used_at === 'number' && Number.isFinite(row.last_used_at)
        ? row.last_used_at
        : null,
    pinned: Number(row.pinned) === 1,
    updatedAt: Number(row.updated_at),
    dedupedFromCount: Math.max(1, Number(row.deduped_from_count) || 1),
  }
}

export class LocalModelRegistry {
  private sqlite: NonNullable<MiraDB['sqlite']> | null = null
  private memoryById = new Map<string, LocalModelRegistryEntry>()
  private pathCache = new Map<
    string,
    { sizeBytes: number; mtimeMs: number; fingerprint: string; header: GgufHeaderMetadata | null }
  >()

  constructor(db?: MiraDB) {
    if (db?.sqlite) {
      this.attachDatabase(db)
    }
  }

  attachDatabase(db: MiraDB): void {
    const sqlite = db.sqlite
    if (!sqlite) return
    sqlite.exec(CREATE_TABLE_SQL)
    this.sqlite = sqlite
    try {
      const rows = sqlite
        .prepare('SELECT * FROM local_models ORDER BY pinned DESC, updated_at DESC')
        .all() as Array<Record<string, unknown>>
      this.memoryById.clear()
      for (const row of rows) {
        const entry = rowToEntry(row)
        this.memoryById.set(entry.id, entry)
        this.pathCache.set(entry.resolvedPath, {
          sizeBytes: entry.sizeBytes,
          mtimeMs: entry.mtimeMs,
          fingerprint: entry.fingerprint,
          header: entry.architecture || entry.contextLength || entry.embeddingLength
            ? {
                version: 3,
                architecture: entry.architecture,
                name: null,
                fileType: null,
                quant: entry.quant,
                contextLength: entry.contextLength,
                embeddingLength: entry.embeddingLength,
                poolingType: null,
                hasChatTemplate: entry.hasChatTemplate,
                isEmbedding: entry.isEmbedding,
                isVision: entry.family === 'vision',
                family: entry.family,
              }
            : null,
        })
      }
    } catch {
      // Best-effort hydration on startup
    }
  }

  /** Fast memoized fingerprint + header inspection (re-reads only when size or mtime changes). */
  inspectFile(
    filePath: string,
    sizeBytes: number,
    mtimeMs: number,
    fallbackName: string,
  ): { fingerprint: string; header: GgufHeaderMetadata | null } {
    const cached = this.pathCache.get(filePath)
    if (cached && cached.sizeBytes === sizeBytes && cached.mtimeMs === mtimeMs) {
      return { fingerprint: cached.fingerprint, header: cached.header }
    }
    const fingerprint = computeFileFingerprint(filePath, sizeBytes)
    const header =
      extname(filePath).toLowerCase() === '.gguf' ? readGgufHeader(filePath, fallbackName) : null
    this.pathCache.set(filePath, { sizeBytes, mtimeMs, fingerprint, header })
    return { fingerprint, header }
  }

  /**
   * Reconcile a full scan of local `.gguf` files against the registry,
   * deduplicating identical files across directories by `(sizeBytes, fingerprint)`.
   */
  syncFromScan(items: readonly ScannedGgufInput[]): LocalModelRegistryEntry[] {
    const now = Date.now()
    const deduped = new Map<string, LocalModelRegistryEntry>()
    const dedupeCounts = new Map<string, number>()

    for (const item of items) {
      const inspected =
        item.header !== undefined
          ? {
              fingerprint: this.inspectFile(item.resolvedPath, item.sizeBytes, item.mtimeMs, item.stem)
                .fingerprint,
              header: item.header,
            }
          : this.inspectFile(item.resolvedPath, item.sizeBytes, item.mtimeMs, item.stem)
      const id = computeGgufRegistryId(inspected.fingerprint, item.sizeBytes, item.stem)
      const existingMem = this.memoryById.get(id)
      const header = inspected.header
      const family = header?.family ?? item.family
      const quant = header?.quant ?? item.quant ?? null

      const candidate: LocalModelRegistryEntry = {
        id,
        filename: item.filename,
        stem: item.stem,
        resolvedPath: item.resolvedPath,
        source: item.source,
        sourceLabel: item.sourceLabel,
        format: item.format,
        sizeBytes: item.sizeBytes,
        fingerprint: inspected.fingerprint,
        sha256: item.sha256 ?? existingMem?.sha256 ?? null,
        family,
        quant,
        architecture: header?.architecture ?? null,
        contextLength: header?.contextLength ?? null,
        embeddingLength: header?.embeddingLength ?? null,
        isEmbedding: Boolean(header?.isEmbedding || family === 'embed'),
        hasChatTemplate: Boolean(header?.hasChatTemplate),
        mtimeMs: item.mtimeMs,
        lastUsedAt: existingMem?.lastUsedAt ?? null,
        pinned: existingMem?.pinned ?? false,
        updatedAt: now,
        dedupedFromCount: 1,
      }

      const prev = deduped.get(id)
      if (!prev) {
        deduped.set(id, candidate)
        dedupeCounts.set(id, 1)
      } else {
        dedupeCounts.set(id, (dedupeCounts.get(id) ?? 1) + 1)
        const preferCandidate =
          sourceRank(candidate.source) > sourceRank(prev.source) ||
          (sourceRank(candidate.source) === sourceRank(prev.source) &&
            candidate.resolvedPath.length < prev.resolvedPath.length)
        if (preferCandidate) {
          deduped.set(id, {
            ...candidate,
            sha256: candidate.sha256 ?? prev.sha256,
            lastUsedAt: candidate.lastUsedAt ?? prev.lastUsedAt,
            pinned: candidate.pinned || prev.pinned,
          })
        } else {
          prev.sha256 = prev.sha256 ?? candidate.sha256
        }
      }
    }

    const finalEntries: LocalModelRegistryEntry[] = []
    for (const [id, entry] of deduped) {
      entry.dedupedFromCount = dedupeCounts.get(id) ?? 1
      finalEntries.push(entry)
    }

    // Update memory index (keep records we just saw; drop deleted paths cleanly)
    this.memoryById.clear()
    for (const entry of finalEntries) {
      this.memoryById.set(entry.id, entry)
    }

    if (this.sqlite) {
      try {
        const upsert = this.sqlite.prepare(`
          INSERT INTO local_models (
            id, filename, stem, resolved_path, source, source_label, format,
            size_bytes, fingerprint, sha256, family, quant, architecture,
            context_length, embedding_length, is_embedding, has_chat_template,
            mtime_ms, last_used_at, pinned, updated_at, deduped_from_count
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?, ?
          )
          ON CONFLICT(id) DO UPDATE SET
            filename = excluded.filename,
            stem = excluded.stem,
            resolved_path = excluded.resolved_path,
            source = excluded.source,
            source_label = excluded.source_label,
            format = excluded.format,
            size_bytes = excluded.size_bytes,
            fingerprint = excluded.fingerprint,
            sha256 = COALESCE(excluded.sha256, local_models.sha256),
            family = excluded.family,
            quant = excluded.quant,
            architecture = excluded.architecture,
            context_length = excluded.context_length,
            embedding_length = excluded.embedding_length,
            is_embedding = excluded.is_embedding,
            has_chat_template = excluded.has_chat_template,
            mtime_ms = excluded.mtime_ms,
            updated_at = excluded.updated_at,
            deduped_from_count = excluded.deduped_from_count
        `)
        const tx = this.sqlite.transaction((entries: LocalModelRegistryEntry[]) => {
          for (const e of entries) {
            upsert.run(
              e.id,
              e.filename,
              e.stem,
              e.resolvedPath,
              e.source,
              e.sourceLabel,
              e.format,
              e.sizeBytes,
              e.fingerprint,
              e.sha256,
              e.family,
              e.quant,
              e.architecture,
              e.contextLength,
              e.embeddingLength,
              e.isEmbedding ? 1 : 0,
              e.hasChatTemplate ? 1 : 0,
              e.mtimeMs,
              e.lastUsedAt,
              e.pinned ? 1 : 0,
              e.updatedAt,
              e.dedupedFromCount,
            )
          }
          // Prune stale rows whose files no longer exist on disk
          const allIds = this.sqlite!
            .prepare('SELECT id, resolved_path FROM local_models')
            .all() as Array<{ id: string; resolved_path: string }>
          const keepIds = new Set(entries.map((e) => e.id))
          const del = this.sqlite!.prepare('DELETE FROM local_models WHERE id = ?')
          for (const row of allIds) {
            if (!keepIds.has(row.id) && !existsSync(row.resolved_path)) {
              del.run(row.id)
            }
          }
        })
        tx(finalEntries)
      } catch {
        // Non-fatal: in-memory registry remains authoritative
      }
    }

    return finalEntries
  }

  /** Record a verified full SHA-256 digest (e.g. after downloader verification). */
  recordVerifiedSha256(filePath: string, sha256: string): void {
    const resolvedPath = resolve(filePath)
    const digest = sha256.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(digest)) return
    for (const entry of this.memoryById.values()) {
      if (entry.resolvedPath === resolvedPath) {
        entry.sha256 = digest
        entry.updatedAt = Date.now()
      }
    }
    if (this.sqlite) {
      try {
        this.sqlite
          .prepare('UPDATE local_models SET sha256 = ?, updated_at = ? WHERE resolved_path = ?')
          .run(digest, Date.now(), resolvedPath)
      } catch {}
    }
  }

  /** Register or update a single verified `.gguf` file immediately after download. */
  registerFile(input: ScannedGgufInput): LocalModelRegistryEntry | null {
    try {
      const st = lstatSync(input.resolvedPath)
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) return null
      const inspected = this.inspectFile(input.resolvedPath, st.size, st.mtimeMs, input.stem)
      const id = computeGgufRegistryId(inspected.fingerprint, st.size, input.stem)
      const existing = this.memoryById.get(id)
      const header = input.header ?? inspected.header
      const family = header?.family ?? input.family
      const entry: LocalModelRegistryEntry = {
        id,
        filename: input.filename || basename(input.resolvedPath),
        stem: input.stem || basename(input.resolvedPath, extname(input.resolvedPath)),
        resolvedPath: resolve(input.resolvedPath),
        source: input.source,
        sourceLabel: input.sourceLabel,
        format: input.format,
        sizeBytes: st.size,
        fingerprint: inspected.fingerprint,
        sha256: input.sha256 ?? existing?.sha256 ?? null,
        family,
        quant: header?.quant ?? input.quant ?? null,
        architecture: header?.architecture ?? null,
        contextLength: header?.contextLength ?? null,
        embeddingLength: header?.embeddingLength ?? null,
        isEmbedding: Boolean(header?.isEmbedding || family === 'embed'),
        hasChatTemplate: Boolean(header?.hasChatTemplate),
        mtimeMs: st.mtimeMs,
        lastUsedAt: existing?.lastUsedAt ?? null,
        pinned: existing?.pinned ?? false,
        updatedAt: Date.now(),
        dedupedFromCount: existing?.dedupedFromCount ?? 1,
      }
      this.memoryById.set(id, entry)
      if (this.sqlite) {
        this.sqlite
          .prepare(`
            INSERT INTO local_models (
              id, filename, stem, resolved_path, source, source_label, format,
              size_bytes, fingerprint, sha256, family, quant, architecture,
              context_length, embedding_length, is_embedding, has_chat_template,
              mtime_ms, last_used_at, pinned, updated_at, deduped_from_count
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?, ?, ?
            )
            ON CONFLICT(id) DO UPDATE SET
              filename = excluded.filename,
              stem = excluded.stem,
              resolved_path = excluded.resolved_path,
              source = excluded.source,
              source_label = excluded.source_label,
              size_bytes = excluded.size_bytes,
              fingerprint = excluded.fingerprint,
              sha256 = COALESCE(excluded.sha256, local_models.sha256),
              family = excluded.family,
              quant = excluded.quant,
              architecture = excluded.architecture,
              context_length = excluded.context_length,
              embedding_length = excluded.embedding_length,
              is_embedding = excluded.is_embedding,
              has_chat_template = excluded.has_chat_template,
              mtime_ms = excluded.mtime_ms,
              updated_at = excluded.updated_at
          `)
          .run(
            entry.id,
            entry.filename,
            entry.stem,
            entry.resolvedPath,
            entry.source,
            entry.sourceLabel,
            entry.format,
            entry.sizeBytes,
            entry.fingerprint,
            entry.sha256,
            entry.family,
            entry.quant,
            entry.architecture,
            entry.contextLength,
            entry.embeddingLength,
            entry.isEmbedding ? 1 : 0,
            entry.hasChatTemplate ? 1 : 0,
            entry.mtimeMs,
            entry.lastUsedAt,
            entry.pinned ? 1 : 0,
            entry.updatedAt,
            entry.dedupedFromCount,
          )
      }
      return entry
    } catch {
      return null
    }
  }

  /** Record that a model was launched/reused. */
  touch(identifier: string): void {
    const entry = this.find(identifier)
    if (!entry) return
    const now = Date.now()
    entry.lastUsedAt = now
    if (this.sqlite) {
      try {
        this.sqlite.prepare('UPDATE local_models SET last_used_at = ? WHERE id = ?').run(now, entry.id)
      } catch {}
    }
  }

  /** Pin or unpin a registered local model for slot preference. */
  setPinned(id: string, pinned: boolean): boolean {
    const entry = this.find(id)
    if (!entry) return false
    entry.pinned = pinned
    if (this.sqlite) {
      try {
        this.sqlite
          .prepare('UPDATE local_models SET pinned = ?, updated_at = ? WHERE id = ?')
          .run(pinned ? 1 : 0, Date.now(), entry.id)
      } catch {}
    }
    return true
  }

  find(identifier: string): LocalModelRegistryEntry | null {
    const raw = identifier.trim()
    if (!raw) return null
    const slash = raw.indexOf('/')
    const bare =
      slash > 0 && /^(llama-server|llama-embed|mlx-lm)$/i.test(raw.slice(0, slash).trim())
        ? raw.slice(slash + 1).trim()
        : raw
    const lower = bare.toLowerCase()
    const lowerStem = lower.replace(/\.gguf$/i, '')

    // Exact opaque ID
    const direct = this.memoryById.get(bare) ?? this.memoryById.get(lower)
    if (direct) return direct

    let best: LocalModelRegistryEntry | null = null
    for (const entry of this.memoryById.values()) {
      const match =
        entry.id.toLowerCase() === lower ||
        entry.filename.toLowerCase() === lower ||
        entry.stem.toLowerCase() === lowerStem
      if (!match) continue
      if (
        !best ||
        (entry.pinned && !best.pinned) ||
        (entry.pinned === best.pinned && sourceRank(entry.source) > sourceRank(best.source))
      ) {
        best = entry
      }
    }
    return best
  }

  /**
   * Resolve a server-side `.gguf` path for a registered model, strictly
   * enforcing symlink rejection and confinement inside `allowedRoots`.
   */
  resolveConfinedPath(identifier: string, allowedRoots: readonly string[]): string | null {
    const raw = identifier.trim()
    if (!raw) return null
    const slash = raw.indexOf('/')
    const bare =
      slash > 0 && /^(llama-server|llama-embed|mlx-lm)$/i.test(raw.slice(0, slash).trim())
        ? raw.slice(slash + 1).trim()
        : raw
    if (!isOpaqueLocalModelId(bare) && !ALLOWED_GGUF_FILENAME_RE.test(bare)) {
      const withExt = bare.toLowerCase().endsWith('.gguf') ? bare : `${bare}.gguf`
      if (!ALLOWED_GGUF_FILENAME_RE.test(withExt)) return null
    }
    const entry = this.find(bare)
    if (!entry) return null
    if (allowedRoots.length > 0 && !isConfinedToRoots(entry.resolvedPath, allowedRoots)) {
      return null
    }
    try {
      const st = lstatSync(entry.resolvedPath)
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) return null
      return entry.resolvedPath
    } catch {
      return null
    }
  }

  listPublic(): PublicLocalModelRecord[] {
    return [...this.memoryById.values()]
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.filename.localeCompare(b.filename)
      })
      .map(toPublicLocalModel)
  }

  /** Test helper: clear in-memory registry entries (leaves attached DB untouched unless closed). */
  clearMemory(): void {
    this.memoryById.clear()
    this.pathCache.clear()
  }
}

export const defaultLocalModelRegistry = new LocalModelRegistry()
