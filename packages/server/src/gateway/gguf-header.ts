/**
 * Gateway — Bounded Binary GGUF Header Reader
 *
 * Parses the metadata key-value header of GGUF v2/v3 files without loading
 * weight tensors or spawning external processes.
 *
 * Security invariants:
 *   - Rejects symlinks and non-regular files via `lstatSync`.
 *   - Reads at most `MAX_HEADER_BYTES` (2 MiB) into memory per file.
 *   - Caps metadata KV pairs, array lengths, and string lengths to prevent
 *     malformed headers from allocating large buffers or hanging scans.
 *   - Returns `null` cleanly for non-GGUF, corrupt, or truncated files.
 */

import { closeSync, lstatSync, openSync, readSync } from 'node:fs'

export interface GgufHeaderMetadata {
  version: number
  architecture: string | null
  name: string | null
  fileType: number | null
  quant: string | null
  contextLength: number | null
  embeddingLength: number | null
  poolingType: number | null
  hasChatTemplate: boolean
  isEmbedding: boolean
  isVision: boolean
  family: 'embed' | 'vision' | 'reasoning' | 'chat'
}

const GGUF_MAGIC_0 = 0x47 // 'G'
const GGUF_MAGIC_1 = 0x47 // 'G'
const GGUF_MAGIC_2 = 0x55 // 'U'
const GGUF_MAGIC_3 = 0x46 // 'F'

const MAX_HEADER_BYTES = 2 * 1024 * 1024 // 2 MiB hard cap
const MAX_KV_COUNT = 512
const MAX_STRING_BYTES = 256 * 1024 // chat templates can be ~8-32 KiB
const MAX_ARRAY_ELEMENTS = 4096

const GGUF_TYPE = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12,
} as const

/** llama.cpp `llama_ftype` values mapped to human-readable quantization labels. */
const FTYPE_QUANT: Record<number, string> = {
  0: 'F32',
  1: 'F16',
  2: 'Q4_0',
  3: 'Q4_1',
  7: 'Q8_0',
  8: 'Q5_0',
  9: 'Q5_1',
  10: 'Q2_K',
  11: 'Q3_K_S',
  12: 'Q3_K_M',
  13: 'Q3_K_L',
  14: 'Q4_K_S',
  15: 'Q4_K_M',
  16: 'Q5_K_S',
  17: 'Q5_K_M',
  18: 'Q6_K',
  19: 'IQ2_XXS',
  20: 'IQ2_XS',
  21: 'Q2_K_S',
  22: 'IQ3_XS',
  23: 'IQ3_XXS',
  24: 'IQ1_S',
  25: 'IQ4_NL',
  26: 'IQ3_S',
  27: 'IQ3_M',
  28: 'IQ2_S',
  29: 'IQ2_M',
  30: 'IQ4_XS',
  31: 'IQ1_M',
  32: 'BF16',
  36: 'TQ1_0',
  37: 'TQ2_0',
}

const EMBED_ARCHES = new Set([
  'bert',
  'nomic-bert',
  'jina-bert-v2',
  'modern-bert',
  'bge',
  'gte',
  'arctic',
  'snowflake',
  'e5',
])

const VISION_ARCHES = new Set(['clip', 'mmproj', 'llava', 'vision'])
const REASONING_NAME_RE = /\br1\b|reason|think|qwq|o1-|o3-/i
const EMBED_NAME_RE = /embed|bge|e5-|nomic|mxbai|snowflake|gte-|jina-embed/i
const VISION_NAME_RE = /llava|vision|-vl\b|vl-|pixtral|moondream|qwen.*vl|gemma.*3.*it|mmproj/i

class BoundedCursor {
  offset = 0
  constructor(private readonly buf: Buffer, private readonly length: number) {}

  remaining(): number {
    return Math.max(0, this.length - this.offset)
  }

  readU8(): number | null {
    if (this.offset + 1 > this.length) return null
    return this.buf.readUInt8(this.offset++)
  }

  readI8(): number | null {
    if (this.offset + 1 > this.length) return null
    return this.buf.readInt8(this.offset++)
  }

  readU16(): number | null {
    if (this.offset + 2 > this.length) return null
    const v = this.buf.readUInt16LE(this.offset)
    this.offset += 2
    return v
  }

  readI16(): number | null {
    if (this.offset + 2 > this.length) return null
    const v = this.buf.readInt16LE(this.offset)
    this.offset += 2
    return v
  }

  readU32(): number | null {
    if (this.offset + 4 > this.length) return null
    const v = this.buf.readUInt32LE(this.offset)
    this.offset += 4
    return v
  }

  readI32(): number | null {
    if (this.offset + 4 > this.length) return null
    const v = this.buf.readInt32LE(this.offset)
    this.offset += 4
    return v
  }

  readF32(): number | null {
    if (this.offset + 4 > this.length) return null
    const v = this.buf.readFloatLE(this.offset)
    this.offset += 4
    return v
  }

  readU64AsNumber(): number | null {
    if (this.offset + 8 > this.length) return null
    const v = this.buf.readBigUInt64LE(this.offset)
    this.offset += 8
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null
    return Number(v)
  }

  readI64AsNumber(): number | null {
    if (this.offset + 8 > this.length) return null
    const v = this.buf.readBigInt64LE(this.offset)
    this.offset += 8
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) return null
    return Number(v)
  }

  readF64(): number | null {
    if (this.offset + 8 > this.length) return null
    const v = this.buf.readDoubleLE(this.offset)
    this.offset += 8
    return v
  }

  readString(keepValue: boolean): string | null | undefined {
    const len = this.readU64AsNumber()
    if (len === null || len < 0 || len > MAX_STRING_BYTES) return undefined
    if (this.offset + len > this.length) return undefined
    const start = this.offset
    this.offset += len
    return keepValue ? this.buf.toString('utf8', start, start + len) : null
  }

  skipScalar(type: number): boolean {
    switch (type) {
      case GGUF_TYPE.UINT8:
      case GGUF_TYPE.INT8:
      case GGUF_TYPE.BOOL:
        return this.readU8() !== null
      case GGUF_TYPE.UINT16:
      case GGUF_TYPE.INT16:
        return this.readU16() !== null
      case GGUF_TYPE.UINT32:
      case GGUF_TYPE.INT32:
      case GGUF_TYPE.FLOAT32:
        return this.readU32() !== null
      case GGUF_TYPE.UINT64:
      case GGUF_TYPE.INT64:
      case GGUF_TYPE.FLOAT64:
        if (this.offset + 8 > this.length) return false
        this.offset += 8
        return true
      case GGUF_TYPE.STRING:
        return this.readString(false) !== undefined
      default:
        return false
    }
  }

  skipValue(type: number, depth = 0): boolean {
    if (depth > 2) return false
    if (type !== GGUF_TYPE.ARRAY) return this.skipScalar(type)
    const elemType = this.readU32()
    const count = this.readU64AsNumber()
    if (elemType === null || count === null || count < 0 || count > MAX_ARRAY_ELEMENTS) {
      // Allow large flat fixed-size scalar arrays to be skipped in O(1) without iterating.
      if (elemType !== null && count !== null && count > 0) {
        const scalarSize =
          elemType === GGUF_TYPE.UINT8 || elemType === GGUF_TYPE.INT8 || elemType === GGUF_TYPE.BOOL
            ? 1
            : elemType === GGUF_TYPE.UINT16 || elemType === GGUF_TYPE.INT16
              ? 2
              : elemType === GGUF_TYPE.UINT32 ||
                  elemType === GGUF_TYPE.INT32 ||
                  elemType === GGUF_TYPE.FLOAT32
                ? 4
                : elemType === GGUF_TYPE.UINT64 ||
                    elemType === GGUF_TYPE.INT64 ||
                    elemType === GGUF_TYPE.FLOAT64
                  ? 8
                  : 0
        if (scalarSize > 0 && count * scalarSize <= this.remaining()) {
          this.offset += count * scalarSize
          return true
        }
      }
      return false
    }
    if (elemType === GGUF_TYPE.ARRAY) return false
    const scalarSize =
      elemType === GGUF_TYPE.UINT8 || elemType === GGUF_TYPE.INT8 || elemType === GGUF_TYPE.BOOL
        ? 1
        : elemType === GGUF_TYPE.UINT16 || elemType === GGUF_TYPE.INT16
          ? 2
          : elemType === GGUF_TYPE.UINT32 ||
              elemType === GGUF_TYPE.INT32 ||
              elemType === GGUF_TYPE.FLOAT32
            ? 4
            : elemType === GGUF_TYPE.UINT64 ||
                elemType === GGUF_TYPE.INT64 ||
                elemType === GGUF_TYPE.FLOAT64
              ? 8
              : 0
    if (scalarSize > 0) {
      const byteLen = count * scalarSize
      if (byteLen > this.remaining()) return false
      this.offset += byteLen
      return true
    }
    for (let i = 0; i < count; i++) {
      if (!this.skipValue(elemType, depth + 1)) return false
    }
    return true
  }

  readPrimitive(type: number): string | number | boolean | null | undefined {
    switch (type) {
      case GGUF_TYPE.UINT8:
        return this.readU8() ?? undefined
      case GGUF_TYPE.INT8:
        return this.readI8() ?? undefined
      case GGUF_TYPE.UINT16:
        return this.readU16() ?? undefined
      case GGUF_TYPE.INT16:
        return this.readI16() ?? undefined
      case GGUF_TYPE.UINT32:
        return this.readU32() ?? undefined
      case GGUF_TYPE.INT32:
        return this.readI32() ?? undefined
      case GGUF_TYPE.FLOAT32:
        return this.readF32() ?? undefined
      case GGUF_TYPE.BOOL: {
        const b = this.readU8()
        return b === null ? undefined : b !== 0
      }
      case GGUF_TYPE.UINT64:
        return this.readU64AsNumber() ?? undefined
      case GGUF_TYPE.INT64:
        return this.readI64AsNumber() ?? undefined
      case GGUF_TYPE.FLOAT64:
        return this.readF64() ?? undefined
      case GGUF_TYPE.STRING:
        return this.readString(true)
      default:
        return undefined
    }
  }
}

/** Parse GGUF metadata directly from a buffer (useful for unit tests and pre-read headers). */
export function parseGgufHeaderBuffer(
  buf: Buffer,
  bytesRead = buf.length,
  fallbackName = '',
): GgufHeaderMetadata | null {
  if (bytesRead < 24) return null
  if (
    buf[0] !== GGUF_MAGIC_0 ||
    buf[1] !== GGUF_MAGIC_1 ||
    buf[2] !== GGUF_MAGIC_2 ||
    buf[3] !== GGUF_MAGIC_3
  ) {
    return null
  }
  const cursor = new BoundedCursor(buf, bytesRead)
  cursor.offset = 4
  const version = cursor.readU32()
  if (version !== 2 && version !== 3) return null

  const _tensorCount = cursor.readU64AsNumber()
  const kvCount = cursor.readU64AsNumber()
  if (_tensorCount === null || kvCount === null || kvCount < 0) return null

  const wanted = new Map<string, string | number | boolean>()
  let hasChatTemplate = false
  let hasVisionKey = false
  let hasPoolingKey = false
  const limit = Math.min(kvCount, MAX_KV_COUNT)

  for (let i = 0; i < limit; i++) {
    const key = cursor.readString(true)
    if (typeof key !== 'string' || !key) break
    const valType = cursor.readU32()
    if (valType === null) break

    const lowerKey = key.toLowerCase()
    if (lowerKey === 'tokenizer.chat_template' || lowerKey.startsWith('tokenizer.chat_template.')) {
      hasChatTemplate = true
    }
    if (lowerKey.startsWith('clip.vision.') || lowerKey.includes('.vision.')) {
      hasVisionKey = true
    }
    if (lowerKey.endsWith('.pooling_type')) {
      hasPoolingKey = true
    }

    const shouldCapture =
      lowerKey === 'general.architecture' ||
      lowerKey === 'general.name' ||
      lowerKey === 'general.file_type' ||
      lowerKey.endsWith('.context_length') ||
      lowerKey.endsWith('.embedding_length') ||
      lowerKey.endsWith('.pooling_type')

    if (shouldCapture && valType !== GGUF_TYPE.ARRAY) {
      const value = cursor.readPrimitive(valType)
      if (value === undefined) break
      if (value !== null) wanted.set(lowerKey, value)
    } else {
      if (!cursor.skipValue(valType)) break
    }
  }

  const archRaw = wanted.get('general.architecture')
  const architecture = typeof archRaw === 'string' && archRaw.trim() ? archRaw.trim().toLowerCase() : null
  const nameRaw = wanted.get('general.name')
  const name = typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim().slice(0, 160) : null
  const fileTypeRaw = wanted.get('general.file_type')
  const fileType =
    typeof fileTypeRaw === 'number' && Number.isInteger(fileTypeRaw) && fileTypeRaw >= 0
      ? fileTypeRaw
      : null
  const quant = fileType !== null ? (FTYPE_QUANT[fileType] ?? null) : null

  const ctxRaw = architecture ? wanted.get(`${architecture}.context_length`) : undefined
  const contextLength =
    typeof ctxRaw === 'number' && Number.isFinite(ctxRaw) && ctxRaw > 0 && ctxRaw <= 2_000_000
      ? Math.floor(ctxRaw)
      : null

  const embRaw = architecture ? wanted.get(`${architecture}.embedding_length`) : undefined
  const embeddingLength =
    typeof embRaw === 'number' && Number.isFinite(embRaw) && embRaw > 0 && embRaw <= 131_072
      ? Math.floor(embRaw)
      : null

  const poolRaw = architecture ? wanted.get(`${architecture}.pooling_type`) : undefined
  const poolingType =
    typeof poolRaw === 'number' && Number.isFinite(poolRaw) && poolRaw >= 0
      ? Math.floor(poolRaw)
      : null

  const combinedLabel = `${name ?? ''} ${fallbackName}`.trim()
  const isEmbedding = Boolean(
    hasPoolingKey ||
      (poolingType !== null && poolingType > 0) ||
      (architecture && EMBED_ARCHES.has(architecture) && !hasChatTemplate) ||
      (!hasChatTemplate && EMBED_NAME_RE.test(combinedLabel)),
  )
  const isVision = Boolean(
    !isEmbedding &&
      (hasVisionKey ||
        (architecture && VISION_ARCHES.has(architecture)) ||
        VISION_NAME_RE.test(combinedLabel)),
  )
  const family: GgufHeaderMetadata['family'] = isEmbedding
    ? 'embed'
    : isVision
      ? 'vision'
      : REASONING_NAME_RE.test(combinedLabel)
        ? 'reasoning'
        : 'chat'

  return {
    version,
    architecture,
    name,
    fileType,
    quant,
    contextLength,
    embeddingLength,
    poolingType,
    hasChatTemplate,
    isEmbedding,
    isVision,
    family,
  }
}

/**
 * Safely inspect the header of a local `.gguf` file on disk.
 * Rejects symlinks and non-regular files and reads at most 2 MiB.
 */
export function readGgufHeader(
  filePath: string,
  fallbackName = '',
  maxHeaderBytes = MAX_HEADER_BYTES,
): GgufHeaderMetadata | null {
  let fd: number | null = null
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile() || st.size < 24) return null
    const readCap = Math.max(24, Math.min(Math.floor(maxHeaderBytes), MAX_HEADER_BYTES, st.size))
    const buf = Buffer.allocUnsafe(readCap)
    fd = openSync(filePath, 'r')
    const bytesRead = readSync(fd, buf, 0, readCap, 0)
    return parseGgufHeaderBuffer(buf, bytesRead, fallbackName)
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}
