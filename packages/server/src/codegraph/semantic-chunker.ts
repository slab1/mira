/**
 * AST-Aware Semantic Code Chunking (Gap 35)
 *
 * Replaces naive fixed-size character/line chunking with syntactic boundary splitting:
 *  1. Parses source files using TypeScript AST (`parseFile`).
 *  2. Chunks code along natural declaration boundaries (functions, classes, methods,
 *     interfaces, enums) rather than mid-statement.
 *  3. Injects contextual header strings (`[File: ... | Symbol: ... kind=...]`)
 *     into every semantic chunk to preserve high retrieval relevance and context.
 */

import { parseFile, type ParsedFile, type SymbolDecl } from './parser.js'

export interface SemanticChunk {
  filePath: string
  symbolName?: string
  symbolKind?: string
  content: string
  startLine: number
  endLine: number
  estimatedTokens: number
}

export interface SemanticChunkOptions {
  maxChunkTokens?: number
  minChunkTokens?: number
}

export function estimateTokens(text: string): number {
  return Math.ceil((text ?? '').length / 4)
}

/**
 * Split source code into semantically coherent AST-bounded chunks with context headers.
 */
export function chunkFileSemantically(
  filePath: string,
  sourceText: string,
  opts: SemanticChunkOptions = {},
): SemanticChunk[] {
  const maxTokens = Math.max(128, Math.floor(opts.maxChunkTokens ?? 800))
  const parsed: ParsedFile = parseFile(filePath, sourceText)
  const lines = sourceText.split('\n')
  const totalLines = lines.length

  if (totalLines <= 15 || parsed.symbols.length === 0) {
    const content = `[File: ${filePath}]\n\n${sourceText}`
    return [
      {
        filePath,
        content,
        startLine: 1,
        endLine: totalLines,
        estimatedTokens: estimateTokens(content),
      },
    ]
  }

  // Sort symbols by line number
  const symbols = [...parsed.symbols].sort((a, b) => a.line - b.line)
  const chunks: SemanticChunk[] = []

  for (let i = 0; i < symbols.length; i++) {
    const sym = symbols[i]!
    const startLine = sym.line
    const endLine = i + 1 < symbols.length ? symbols[i + 1]!.line : totalLines
    const slice = lines.slice(startLine - 1, endLine)
    const code = slice.join('\n')

    const header = `[File: ${filePath} | Symbol: ${sym.name} (${sym.kind}, line ${startLine})]`
    const content = `${header}\n\n${code}`

    chunks.push({
      filePath,
      symbolName: sym.name,
      symbolKind: sym.kind,
      content,
      startLine,
      endLine: Math.max(startLine, endLine),
      estimatedTokens: estimateTokens(content),
    })
  }

  // If there is leading code before the first symbol
  const firstSymbolLine = symbols[0]!.line
  if (firstSymbolLine > 1) {
    const leadingCode = lines.slice(0, firstSymbolLine - 1).join('\n')
    if (leadingCode.trim().length > 0) {
      const header = `[File: ${filePath} | Imports & Module Setup (lines 1-${firstSymbolLine - 1})]`
      const content = `${header}\n\n${leadingCode}`
      chunks.unshift({
        filePath,
        symbolName: 'module-setup',
        symbolKind: 'module',
        content,
        startLine: 1,
        endLine: firstSymbolLine - 1,
        estimatedTokens: estimateTokens(content),
      })
    }
  }

  return chunks
}
