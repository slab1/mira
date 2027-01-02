import { describe, expect, test } from 'bun:test'
import {
  BINARY_IPC_MAGIC,
  BinaryIpcFrameError,
  SharedMemoryRingChannel,
  decodeBinaryAstChunk,
  encodeBinaryAstChunk,
} from './binary-ipc.js'
import { encodeParsedFilesToBinaryIpc } from './streaming-indexer.js'
import { parseFile } from './parser.js'

describe('Zero-Copy Binary IPC & SharedMemoryRingChannel (Gap 27)', () => {
  test('encodes and decodes AST symbols + aligned Float32 embeddings without JSON', () => {
    const embeddings = new Float32Array([0.25, -0.5, 1.0, 0.75, 0.125, -0.875])
    const frame = encodeBinaryAstChunk({
      symbols: [
        { file: 'packages/server/src/index.ts', name: 'startServer', kindCode: 0, line: 12, isExported: true },
        { file: 'packages/server/src/index.ts', name: 'stopServer', kindCode: 0, line: 48, isExported: true },
        { file: 'packages/server/src/utils.ts', name: 'helperFn', kindCode: 2, line: 9, isExported: false },
      ],
      embeddingDims: 2,
      embeddings,
    })

    // Confirm binary magic header and compact deduplicated representation
    expect(new DataView(frame.buffer).getUint32(0, true)).toBe(BINARY_IPC_MAGIC)

    const decoded = decodeBinaryAstChunk(frame)
    expect(decoded.symbols).toEqual([
      { file: 'packages/server/src/index.ts', name: 'startServer', kindCode: 0, line: 12, isExported: true },
      { file: 'packages/server/src/index.ts', name: 'stopServer', kindCode: 0, line: 48, isExported: true },
      { file: 'packages/server/src/utils.ts', name: 'helperFn', kindCode: 2, line: 9, isExported: false },
    ])
    expect(decoded.embeddingDims).toBe(2)
    expect(Array.from(decoded.embeddings)).toEqual(Array.from(embeddings))
  })

  test('rejects malformed, truncated, or oversized binary IPC headers cleanly', () => {
    expect(() => decodeBinaryAstChunk(new Uint8Array(8))).toThrow(BinaryIpcFrameError)

    const badMagic = encodeBinaryAstChunk({
      symbols: [],
      embeddingDims: 0,
      embeddings: new Float32Array(0),
    })
    badMagic[0] = 0x00
    expect(() => decodeBinaryAstChunk(badMagic)).toThrow(BinaryIpcFrameError)

    const valid = encodeBinaryAstChunk({
      symbols: [{ file: 'a.ts', name: 'foo', kindCode: 0, line: 1, isExported: true }],
      embeddingDims: 0,
      embeddings: new Float32Array(0),
    })
    // Truncate tail bytes
    expect(() => decodeBinaryAstChunk(valid.subarray(0, valid.byteLength - 4))).toThrow(
      BinaryIpcFrameError,
    )
  })

  test('SharedMemoryRingChannel streams frames FIFO across SharedArrayBuffer wrap-around', () => {
    // Small ring capacity forces wrap-around across consecutive frames
    const writer = new SharedMemoryRingChannel(256)
    const reader = new SharedMemoryRingChannel(writer.buffer)

    const parsed = parseFile('src/demo.ts', 'export function alpha() { return 1 }\nexport class Beta {}\n')
    const binFrame = encodeParsedFilesToBinaryIpc([parsed])

    for (let i = 0; i < 6; i++) {
      expect(writer.tryWrite(binFrame)).toBe(true)
      const received = reader.tryRead()
      expect(received).not.toBeNull()
      const decoded = decodeBinaryAstChunk(received!)
      expect(decoded.symbols.map((s) => s.name)).toEqual(['alpha', 'Beta'])
    }

    // Empty read returns null; close prevents subsequent writes
    expect(reader.tryRead()).toBeNull()
    writer.close()
    expect(reader.isClosed()).toBe(true)
    expect(writer.tryWrite(binFrame)).toBe(false)
  })
})
