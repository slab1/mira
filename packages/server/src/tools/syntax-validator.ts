/**
 * Defensive Syntax Pre-Validator & Lexical Fallback Wrapper (Gap 19)
 *
 * Catches malformed TypeScript, JavaScript, JSON, and unbalanced delimiters
 * BEFORE mutating files on disk, returning clean structured line/column errors
 * instead of crashing downstream linters/AST parsers with raw stack traces.
 *
 *  - `.ts`/`.tsx`/`.mts`/`.cts`/`.js`/`.jsx`/`.mjs`/`.cjs`: uses the TypeScript
 *    compiler API (`ts.createSourceFile` syntax diagnostics — fast, pure JS, no
 *    subprocess spawn).
 *  - `.json`: strict `JSON.parse` with exact offset → line/column mapping.
 *  - Other code/config files: lexical delimiter/string/comment balance fallback.
 *  - Never throws unhandled exceptions.
 */

import { extname } from 'node:path'
import ts from 'typescript'

export interface SyntaxDiagnostic {
  line: number
  column: number
  code: string
  message: string
  snippet?: string
}

export interface SyntaxValidationResult {
  ok: boolean
  language: string
  validator: 'typescript' | 'json' | 'lexical-fallback' | 'skipped'
  errors: SyntaxDiagnostic[]
  summary: string
}

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const LEXICAL_EXTENSIONS = new Set([
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.kts',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.css',
  '.scss',
  '.less',
  '.sh',
  '.bash',
  '.zsh',
])

function scriptKindFor(ext: string): ts.ScriptKind {
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX
    case '.jsx':
      return ts.ScriptKind.JSX
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS
    default:
      return ts.ScriptKind.TS
  }
}

function lineSnippet(source: string, lineOneIndexed: number): string {
  const lines = source.split('\n')
  const raw = lines[lineOneIndexed - 1] ?? ''
  return raw.slice(0, 160)
}

function offsetToLineCol(source: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(source.length, offset))
  let line = 1
  let lastNewline = -1
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++
      lastNewline = i
    }
  }
  return { line, column: clamped - lastNewline }
}

/** Validate TypeScript/JavaScript syntax using `ts.createSourceFile` parse diagnostics only. */
export function validateTypeScriptSyntax(filePath: string, content: string): SyntaxValidationResult {
  const ext = extname(filePath).toLowerCase()
  try {
    const sf = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKindFor(ext),
    )
    const parseDiagnostics =
      (sf as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics ?? []

    if (parseDiagnostics.length === 0) {
      return {
        ok: true,
        language: ext.slice(1) || 'ts',
        validator: 'typescript',
        errors: [],
        summary: 'OK',
      }
    }

    const errors: SyntaxDiagnostic[] = parseDiagnostics.slice(0, 10).map((d) => {
      const start = d.start ?? 0
      const pos = sf.getLineAndCharacterOfPosition(start)
      const line = pos.line + 1
      const column = pos.character + 1
      return {
        line,
        column,
        code: `TS${d.code}`,
        message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
        snippet: lineSnippet(content, line),
      }
    })

    const first = errors[0]!
    return {
      ok: false,
      language: ext.slice(1) || 'ts',
      validator: 'typescript',
      errors,
      summary: `${errors.length} syntax error(s) in ${filePath}; first at line ${first.line}:${first.column}: ${first.message}`,
    }
  } catch (err) {
    // Defensive fallback: never crash downstream tooling if the parser itself fails.
    return lexicalBalanceCheck(filePath, content, ext.slice(1) || 'ts', err)
  }
}

/** Validate strict JSON syntax with exact 1-indexed line/column coordinates. */
export function validateJsonSyntax(filePath: string, content: string): SyntaxValidationResult {
  try {
    JSON.parse(content)
    return {
      ok: true,
      language: 'json',
      validator: 'json',
      errors: [],
      summary: 'OK',
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Extract position from V8/JSC JSON.parse error messages when available
    let line = 1
    let column = 1
    const posMatch = /position\s+(\d+)/i.exec(msg)
    const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(msg)
    if (lineColMatch) {
      line = Number(lineColMatch[1])
      column = Number(lineColMatch[2])
    } else if (posMatch) {
      const lc = offsetToLineCol(content, Number(posMatch[1]))
      line = lc.line
      column = lc.column
    }
    const diag: SyntaxDiagnostic = {
      line,
      column,
      code: 'JSON_PARSE',
      message: msg,
      snippet: lineSnippet(content, line),
    }
    return {
      ok: false,
      language: 'json',
      validator: 'json',
      errors: [diag],
      summary: `Invalid JSON in ${filePath} at line ${line}:${column}: ${msg}`,
    }
  }
}

/**
 * Lightweight lexical delimiter/string/comment balance checker used as a
 * safe fallback when no dedicated AST parser is available or if one throws.
 */
export function lexicalBalanceCheck(
  filePath: string,
  content: string,
  language = 'unknown',
  parserErr?: unknown,
): SyntaxValidationResult {
  const stack: Array<{ ch: string; line: number; column: number }> = []
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  const closers: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

  let line = 1
  let column = 0
  let inSingle = false
  let inDouble = false
  let inLineComment = false
  let inBlockComment = false
  let escaped = false
  const errors: SyntaxDiagnostic[] = []
  const supportsHashComment = language === 'py' || language === 'sh' || language === 'bash' || language === 'zsh'

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!
    const next = content[i + 1] ?? ''
    column++

    if (ch === '\n') {
      line++
      column = 0
      inLineComment = false
      escaped = false
      continue
    }

    if (inLineComment) continue
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
        column++
      }
      continue
    }

    if (inSingle || inDouble) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if ((inSingle && ch === "'") || (inDouble && ch === '"')) {
        inSingle = false
        inDouble = false
      }
      continue
    }

    if (ch === '/' && next === '/') {
      inLineComment = true
      i++
      column++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      column++
      continue
    }
    if (supportsHashComment && ch === '#') {
      inLineComment = true
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }

    if (pairs[ch]) {
      stack.push({ ch, line, column })
    } else if (closers[ch]) {
      const top = stack[stack.length - 1]
      if (!top || top.ch !== closers[ch]) {
        errors.push({
          line,
          column,
          code: 'UNMATCHED_DELIMITER',
          message: `Unmatched closing "${ch}"`,
          snippet: lineSnippet(content, line),
        })
        if (errors.length >= 10) break
      } else {
        stack.pop()
      }
    }
  }

  if (inBlockComment && errors.length < 10) {
    errors.push({
      line,
      column: Math.max(1, column),
      code: 'UNCLOSED_COMMENT',
      message: 'Unclosed block comment "/*"',
    })
  }
  while (stack.length > 0 && errors.length < 10) {
    const unclosed = stack.pop()!
    errors.push({
      line: unclosed.line,
      column: unclosed.column,
      code: 'UNCLOSED_DELIMITER',
      message: `Unclosed "${unclosed.ch}"`,
      snippet: lineSnippet(content, unclosed.line),
    })
  }

  if (parserErr && errors.length === 0) {
    errors.push({
      line: 1,
      column: 1,
      code: 'PARSER_FALLBACK',
      message: `Parser error handled safely: ${parserErr instanceof Error ? parserErr.message : String(parserErr)}`,
    })
  }

  if (errors.length === 0) {
    return {
      ok: true,
      language,
      validator: 'lexical-fallback',
      errors: [],
      summary: 'OK',
    }
  }

  const first = errors[0]!
  return {
    ok: false,
    language,
    validator: 'lexical-fallback',
    errors,
    summary: `${errors.length} syntax issue(s) in ${filePath}; first at line ${first.line}:${first.column}: ${first.message}`,
  }
}

/**
 * Validate a file's syntax purely in-memory based on its extension.
 * Safe to run on every staged mutation before committing writes.
 */
export function validateFileSyntax(filePath: string, content: string): SyntaxValidationResult {
  const ext = extname(filePath).toLowerCase()
  if (TS_EXTENSIONS.has(ext)) {
    return validateTypeScriptSyntax(filePath, content)
  }
  if (ext === '.json') {
    return validateJsonSyntax(filePath, content)
  }
  if (LEXICAL_EXTENSIONS.has(ext)) {
    return lexicalBalanceCheck(filePath, content, ext.slice(1))
  }
  return {
    ok: true,
    language: ext.slice(1) || 'text',
    validator: 'skipped',
    errors: [],
    summary: 'Skipped (non-code file)',
  }
}
