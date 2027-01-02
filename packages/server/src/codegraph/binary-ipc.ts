/**
 * Zero-Copy Shared Memory IPC & Compact Binary AST Buffers (Gap 27)
 *
 * Replaces sluggish JSON-over-stdio serialization across cross-language /
 * worker boundaries with:
 *  1. Compact binary wire protocol (`MIPC` magic header, interned UTF-8 string
 *     table, and packed typed-array records) for AST symbols & Float32 vectors.
 *  2. Strict bounds & length validation on every decode step to reject
 *     truncated or oversized headers cleanly (`BinaryIpcFrameError`).
 *  3. Lock-free / `Atomics`-coordinated `SharedMemoryRingChannel` backed by a
 *     `SharedArrayBuffer` for zero-copy streaming frame exchange across Bun
 *     worker threads without JSON stringification or GC churn.
 */

export const BINARY_IPC_MAGIC = 0x4d495043 // 'MIPC'
export const BINARY_IPC_VERSION = 1
const MAX_STRING_TABLE_COUNT = 100_000
const MAX_RECORD_COUNT = 250_000

export class BinaryIpcFrameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BinaryIpcFrameError'
  }
}

export interface BinaryAstSymbolRecord {
  file: string
  name: string
  kindCode: number
  line: number
  isExported: boolean
}

export interface BinaryAstChunkPayload {
  symbols: BinaryAstSymbolRecord[]
  embeddingDims: number
  /** Packed Float32 embeddings (length === symbols.length * embeddingDims, or empty). */
  embeddings: Float32Array
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/**
 * Encode structured AST symbols + optional packed Float32 embeddings into a
 * compact binary `Uint8Array` with deduplicated string interning (zero JSON).
 */
export function encodeBinaryAstChunk(payload: BinaryAstChunkPayload): Uint8Array {
  const stringMap = new Map<string, number>()
  const strings: Uint8Array[] = []
  let stringsTotalBytes = 0

  const intern = (s: string): number => {
    const existing = stringMap.get(s)
    if (existing !== undefined) return existing
    const encoded = textEncoder.encode(s)
    const idx = strings.length
    stringMap.set(s, idx)
    strings.push(encoded)
    stringsTotalBytes += 4 + encoded.byteLength
    return idx
  }

  const symbolCount = payload.symbols.length
  const embeddingDims = Math.max(0, Math.floor(payload.embeddingDims))
  const expectedFloats = embeddingDims > 0 ? symbolCount * embeddingDims : 0
  if (embeddingDims > 0 && payload.embeddings.length !== expectedFloats) {
    throw new BinaryIpcFrameError(
      `Expected ${expectedFloats} embedding floats, got ${payload.embeddings.length}`,
    )
  }

  const fileIds = new Uint32Array(symbolCount)
  const nameIds = new Uint32Array(symbolCount)
  const kindCodes = new Uint8Array(symbolCount)
  const lines = new Uint32Array(symbolCount)
  const flags = new Uint8Array(symbolCount)

  for (let i = 0; i < symbolCount; i++) {
    const sym = payload.symbols[i]!
    fileIds[i] = intern(sym.file)
    nameIds[i] = intern(sym.name)
    kindCodes[i] = sym.kindCode & 0xff
    lines[i] = sym.line >>> 0
    flags[i] = sym.isExported ? 1 : 0
  }

  // Layout:
  // [Header: 20 bytes] magic(4) | version(4) | stringCount(4) | symbolCount(4) | embeddingDims(4)
  // [String Table] (byteLen(4) + utf8Bytes)...
  // [Records: symbolCount * 14 bytes] fileId(4) | nameId(4) | line(4) | kindCode(1) | flags(1)
  // [Padding to 4-byte alignment (0..3 bytes)]
  // [Float32 Embeddings: expectedFloats * 4 bytes]
  const headerBytes = 20
  const recordsBytes = symbolCount * 14
  const unalignedEnd = headerBytes + stringsTotalBytes + recordsBytes
  const padBytes = (4 - (unalignedEnd % 4)) % 4
  const totalBytes = unalignedEnd + padBytes + expectedFloats * 4

  const out = new Uint8Array(totalBytes)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)

  view.setUint32(0, BINARY_IPC_MAGIC, true)
  view.setUint32(4, BINARY_IPC_VERSION, true)
  view.setUint32(8, strings.length, true)
  view.setUint32(12, symbolCount, true)
  view.setUint32(16, embeddingDims, true)

  let offset = headerBytes
  for (const bytes of strings) {
    view.setUint32(offset, bytes.byteLength, true)
    offset += 4
    out.set(bytes, offset)
    offset += bytes.byteLength
  }

  for (let i = 0; i < symbolCount; i++) {
    view.setUint32(offset, fileIds[i]!, true)
    view.setUint32(offset + 4, nameIds[i]!, true)
    view.setUint32(offset + 8, lines[i]!, true)
    out[offset + 12] = kindCodes[i]!
    out[offset + 13] = flags[i]!
    offset += 14
  }

  offset += padBytes
  if (expectedFloats > 0) {
    const floatBytes = new Uint8Array(
      payload.embeddings.buffer,
      payload.embeddings.byteOffset,
      expectedFloats * 4,
    )
    out.set(floatBytes, offset)
  }

  return out
}

/**
 * Decode and bounds-verify a binary `MIPC` AST & embedding frame.
 */
export function decodeBinaryAstChunk(frame: Uint8Array): BinaryAstChunkPayload {
  if (frame.byteLength < 20) {
    throw new BinaryIpcFrameError(`Truncated binary IPC header (${frame.byteLength} bytes)`)
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  const magic = view.getUint32(0, true)
  if (magic !== BINARY_IPC_MAGIC) {
    throw new BinaryIpcFrameError(`Invalid binary IPC magic: 0x${magic.toString(16)}`)
  }
  const version = view.getUint32(4, true)
  if (version !== BINARY_IPC_VERSION) {
    throw new BinaryIpcFrameError(`Unsupported binary IPC version: ${version}`)
  }

  const stringCount = view.getUint32(8, true)
  const symbolCount = view.getUint32(12, true)
  const embeddingDims = view.getUint32(16, true)

  if (stringCount > MAX_STRING_TABLE_COUNT || symbolCount > MAX_RECORD_COUNT) {
    throw new BinaryIpcFrameError(
      `Binary IPC frame exceeds safe limits (strings=${stringCount}, symbols=${symbolCount})`,
    )
  }

  let offset = 20
  const strings: string[] = []
  for (let i = 0; i < stringCount; i++) {
    if (offset + 4 > frame.byteLength) {
      throw new BinaryIpcFrameError('Truncated string length in binary IPC frame')
    }
    const len = view.getUint32(offset, true)
    offset += 4
    if (offset + len > frame.byteLength) {
      throw new BinaryIpcFrameError('String payload exceeds binary IPC frame bounds')
    }
    strings.push(textDecoder.decode(frame.subarray(offset, offset + len)))
    offset += len
  }

  const recordsBytes = symbolCount * 14
  if (offset + recordsBytes > frame.byteLength) {
    throw new BinaryIpcFrameError('Symbol records exceed binary IPC frame bounds')
  }

  const symbols: BinaryAstSymbolRecord[] = new Array(symbolCount)
  for (let i = 0; i < symbolCount; i++) {
    const fileId = view.getUint32(offset, true)
    const nameId = view.getUint32(offset + 4, true)
    const line = view.getUint32(offset + 8, true)
    const kindCode = frame[offset + 12]!
    const isExported = frame[offset + 13]! === 1
    offset += 14
    const file = strings[fileId]
    const name = strings[nameId]
    if (file === undefined || name === undefined) {
      throw new BinaryIpcFrameError(`Invalid interned string index (${fileId}, ${nameId})`)
    }
    symbols[i] = { file, name, kindCode, line, isExported }
  }

  const padBytes = (4 - (offset % 4)) % 4
  offset += padBytes
  const expectedFloats = symbolCount * embeddingDims
  const expectedFloatBytes = expectedFloats * 4
  if (offset + expectedFloatBytes > frame.byteLength) {
    throw new BinaryIpcFrameError('Embedding vector payload exceeds binary IPC frame bounds')
  }

  const embeddings =
    expectedFloats > 0
      ? new Float32Array(
          frame.slice(offset, offset + expectedFloatBytes).buffer,
        )
      : new Float32Array(0)

  return { symbols, embeddingDims, embeddings }
}

// ---------------------------------------------------------------------------
// Zero-Copy SharedArrayBuffer Ring Channel
// ---------------------------------------------------------------------------

const CTRL_WRITE_HEAD = 0
const CTRL_READ_HEAD = 1
const CTRL_CLOSED = 2
const CTRL_HEADER_BYTES = 16 // 4 x Int32

/**
 * Shared-memory ring buffer backed by `SharedArrayBuffer` + `Atomics` for
 * zero-copy binary IPC between Bun main thread and worker threads.
 */
export class SharedMemoryRingChannel {
  readonly buffer: SharedArrayBuffer
  private readonly ctrl: Int32Array
  private readonly arena: Uint8Array
  private readonly arenaSize: number

  constructor(bufferOrCapacity: SharedArrayBuffer | number = 1024 * 1024) {
    if (typeof bufferOrCapacity === 'number') {
      const cap = Math.max(256, Math.floor(bufferOrCapacity))
      this.buffer = new SharedArrayBuffer(CTRL_HEADER_BYTES + cap)
    } else {
      this.buffer = bufferOrCapacity
    }
    this.ctrl = new Int32Array(this.buffer, 0, 4)
    this.arena = new Uint8Array(this.buffer, CTRL_HEADER_BYTES)
    this.arenaSize = this.arena.byteLength
  }

  private freeSpace(): number {
    const w = Atomics.load(this.ctrl, CTRL_WRITE_HEAD)
    const r = Atomics.load(this.ctrl, CTRL_READ_HEAD)
    if (w >= r) return this.arenaSize - (w - r) - 1
    return r - w - 1
  }

  /**
   * Write a binary frame into shared memory. Returns `false` if full or closed.
   */
  tryWrite(payload: Uint8Array): boolean {
    if (Atomics.load(this.ctrl, CTRL_CLOSED) === 1) return false
    const frameBytes = 4 + payload.byteLength
    if (frameBytes >= this.arenaSize) {
      throw new BinaryIpcFrameError(
        `Frame size (${frameBytes}) exceeds ring buffer capacity (${this.arenaSize})`,
      )
    }
    if (this.freeSpace() < frameBytes) return false

    let w = Atomics.load(this.ctrl, CTRL_WRITE_HEAD)
    const header = new Uint8Array(4)
    new DataView(header.buffer).setUint32(0, payload.byteLength, true)

    w = this.writeRingBytes(w, header)
    w = this.writeRingBytes(w, payload)
    Atomics.store(this.ctrl, CTRL_WRITE_HEAD, w)
    Atomics.notify(this.ctrl, CTRL_WRITE_HEAD, 1)
    return true
  }

  /** Read next binary frame from shared memory, or `null` if empty. */
  tryRead(): Uint8Array | null {
    const w = Atomics.load(this.ctrl, CTRL_WRITE_HEAD)
    let r = Atomics.load(this.ctrl, CTRL_READ_HEAD)
    if (w === r) return null

    const lenBytes = this.readRingBytes(r, 4)
    r = (r + 4) % this.arenaSize
    const len = new DataView(lenBytes.buffer).getUint32(0, true)
    const payload = this.readRingBytes(r, len)
    r = (r + len) % this.arenaSize

    Atomics.store(this.ctrl, CTRL_READ_HEAD, r)
    Atomics.notify(this.ctrl, CTRL_READ_HEAD, 1)
    return payload
  }

  close(): void {
    Atomics.store(this.ctrl, CTRL_CLOSED, 1)
    Atomics.notify(this.ctrl, CTRL_WRITE_HEAD)
    Atomics.notify(this.ctrl, CTRL_READ_HEAD)
  }

  isClosed(): boolean {
    return Atomics.load(this.ctrl, CTRL_CLOSED) === 1
  }

  private writeRingBytes(start: number, src: Uint8Array): number {
    const firstLen = Math.min(src.byteLength, this.arenaSize - start)
    this.arena.set(src.subarray(0, firstLen), start)
    if (firstLen < src.byteLength) {
      this.arena.set(src.subarray(firstLen), 0)
    }
    return (start + src.byteLength) % this.arenaSize
  }

  private readRingBytes(start: number, len: number): Uint8Array {
    const out = new Uint8Array(len)
    const firstLen = Math.min(len, this.arenaSize - start)
    out.set(this.arena.subarray(start, start + firstLen), 0)
    if (firstLen < len) {
      out.set(this.arena.subarray(0, len - firstLen), firstLen)
    }
    return out
  }
}
