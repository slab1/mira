/**
 * Dedicated Background Worker Entrypoint (Gap 29)
 *
 * Runs CPU-intensive tasks off the main Bun event loop:
 *  - `parse_chunk`: TypeScript Compiler API AST parsing (`parseFile`)
 *  - `validate_syntax`: Quick TypeScript/JSON syntax diagnostics
 *  - `batch_embed`: Deterministic unit-normalized embedding vectors for batch indexing
 */

import ts from 'typescript'
import { parseFile, type ParsedFile } from './parser.js'

export type WorkerTaskRequest =
  | {
      id: number
      kind: 'parse_chunk'
      files: Array<{ rel: string; text: string }>
    }
  | {
      id: number
      kind: 'validate_syntax'
      file: string
      text: string
    }
  | {
      id: number
      kind: 'batch_embed'
      texts: string[]
      dims: number
    }

export type WorkerTaskResponse =
  | { id: number; ok: true; kind: 'parse_chunk'; result: ParsedFile[] }
  | {
      id: number
      ok: true
      kind: 'validate_syntax'
      result: { valid: boolean; errors: Array<{ line: number; col: number; message: number | string }> }
    }
  | { id: number; ok: true; kind: 'batch_embed'; result: Float32Array; dims: number; count: number }
  | { id: number; ok: false; error: string }

function validateTextSyntax(
  file: string,
  text: string,
): { valid: boolean; errors: Array<{ line: number; col: number; message: string }> } {
  if (file.endsWith('.json')) {
    try {
      JSON.parse(text)
      return { valid: true, errors: [] }
    } catch (err) {
      return {
        valid: false,
        errors: [{ line: 1, col: 1, message: err instanceof Error ? err.message : String(err) }],
      }
    }
  }
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const diagnostics = (sourceFile as unknown as { parseDiagnostics?: ts.Diagnostic[] })
    .parseDiagnostics
  if (!diagnostics || diagnostics.length === 0) return { valid: true, errors: [] }
  return {
    valid: false,
    errors: diagnostics.slice(0, 20).map((d) => {
      const pos = d.start ?? 0
      const lc = sourceFile.getLineAndCharacterOfPosition(pos)
      return {
        line: lc.line + 1,
        col: lc.character + 1,
        message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
      }
    }),
  }
}

/** Deterministic FNV-1a token-hashed float32 embedding (unit L2-normalized). */
function computeBatchEmbeddings(texts: string[], dims: number): Float32Array {
  const safeDims = Math.max(8, Math.min(2048, Math.floor(dims)))
  const out = new Float32Array(texts.length * safeDims)
  for (let i = 0; i < texts.length; i++) {
    const base = i * safeDims
    const tokens = texts[i]!.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean)
    for (const tok of tokens) {
      let h = 2166136261 >>> 0
      for (let c = 0; c < tok.length; c++) {
        h ^= tok.charCodeAt(c)
        h = Math.imul(h, 16777619) >>> 0
      }
      const idx = h % safeDims
      const sign = (h & 1) === 0 ? 1 : -1
      out[base + idx] = (out[base + idx] ?? 0) + sign
    }
    let normSq = 0
    for (let d = 0; d < safeDims; d++) {
      const v = out[base + d]!
      normSq += v * v
    }
    if (normSq > 0) {
      const inv = 1 / Math.sqrt(normSq)
      for (let d = 0; d < safeDims; d++) {
        out[base + d] = out[base + d]! * inv
      }
    }
  }
  return out
}

// Worker message loop
declare const self: Worker

self.onmessage = (event: MessageEvent<WorkerTaskRequest>) => {
  const msg = event.data
  try {
    if (msg.kind === 'parse_chunk') {
      const parsed = msg.files.map((f) => parseFile(f.rel, f.text))
      const resp: WorkerTaskResponse = { id: msg.id, ok: true, kind: 'parse_chunk', result: parsed }
      self.postMessage(resp)
      return
    }
    if (msg.kind === 'validate_syntax') {
      const res = validateTextSyntax(msg.file, msg.text)
      const resp: WorkerTaskResponse = {
        id: msg.id,
        ok: true,
        kind: 'validate_syntax',
        result: res,
      }
      self.postMessage(resp)
      return
    }
    if (msg.kind === 'batch_embed') {
      const vectors = computeBatchEmbeddings(msg.texts, msg.dims)
      const resp: WorkerTaskResponse = {
        id: msg.id,
        ok: true,
        kind: 'batch_embed',
        result: vectors,
        dims: msg.dims,
        count: msg.texts.length,
      }
      self.postMessage(resp, [vectors.buffer])
      return
    }
    self.postMessage({
      id: (msg as { id?: number }).id ?? -1,
      ok: false,
      error: `Unknown worker task kind`,
    } satisfies WorkerTaskResponse)
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies WorkerTaskResponse)
  }
}
