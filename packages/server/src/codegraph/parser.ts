/**
 * Code Graph Parser — TypeScript Compiler API AST parser (v2).
 *
 * Replaces regex v1 with full TypeScript/JavaScript/JSX/TSX AST parsing via
 * `ts.createSourceFile` (zero extra native dependencies — uses installed `typescript`).
 *
 * Extracts:
 *   - Symbol declarations (function, class, Class.method, const/let/var, interface, type, enum)
 *   - Import / export-from / dynamic import() / CommonJS require() edges + bound local names
 *   - Call sites, constructor `new` sites, scoped `obj.method()` calls, template `${fn()}`,
 *     and JSX component tag references `<Component />`
 */

import ts from 'typescript'

export type SymbolKind =
  | 'function'
  | 'class'
  | 'method'
  | 'const'
  | 'let'
  | 'var'
  | 'interface'
  | 'type'
  | 'enum'

export interface SymbolDecl {
  name: string
  kind: SymbolKind
  line: number // 1-based
  signature: string // trimmed source line (capped)
  isExported: boolean
}

export interface ImportDecl {
  specifier: string // raw module specifier ('./foo', 'zod', …)
  line: number // 1-based
  names: string[] // bound names introduced into the file (default + named + namespace)
  isReexport: boolean // `export … from '…'`
}

export interface CallSite {
  name: string
  line: number // 1-based
}

export interface ParsedFile {
  path: string
  symbols: SymbolDecl[]
  imports: ImportDecl[]
  calls: CallSite[]
}

const CALL_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'function',
  'await',
  'typeof',
  'new',
  'delete',
  'void',
  'in',
  'of',
  'do',
  'else',
  'try',
  'finally',
  'throw',
  'case',
  'yield',
  'async',
  'import',
  'require',
  'super',
])

const SIGNATURE_MAX = 140

function scriptKindFor(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS
  }
  return ts.ScriptKind.TS
}

function lineAt(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1
}

function signatureAt(text: string, pos: number): string {
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1
  let lineEnd = text.indexOf('\n', pos)
  if (lineEnd === -1) lineEnd = text.length
  const trimmed = text.slice(lineStart, lineEnd).trim()
  return trimmed.length > SIGNATURE_MAX ? trimmed.slice(0, SIGNATURE_MAX) : trimmed
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false
  const mods = ts.getModifiers(node)
  if (!mods) return false
  return mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
}

function collectBindingNames(binding: ts.BindingName | undefined): string[] {
  if (!binding) return []
  if (ts.isIdentifier(binding)) return [binding.text]
  const out: string[] = []
  if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) {
        out.push(...collectBindingNames(el.name))
      }
    }
  }
  return out
}

export function parseFile(path: string, rawText: string): ParsedFile {
  const sf = ts.createSourceFile(
    path,
    rawText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(path),
  )

  const symbols: SymbolDecl[] = []
  const imports: ImportDecl[] = []
  const calls: CallSite[] = []
  const seenCalls = new Set<string>()
  const seenDecls = new Set<string>()

  const pushSymbol = (name: string, kind: SymbolKind, pos: number, isExported: boolean) => {
    if (!name) return
    const line = lineAt(sf, pos)
    const key = `${name}:${line}:${kind}`
    if (seenDecls.has(key)) return
    seenDecls.add(key)
    symbols.push({
      name,
      kind,
      line,
      signature: signatureAt(rawText, pos),
      isExported,
    })
  }

  const pushCall = (name: string, pos: number) => {
    if (!name || CALL_KEYWORDS.has(name)) return
    const line = lineAt(sf, pos)
    const key = `${name}:${line}`
    if (seenCalls.has(key)) return
    seenCalls.add(key)
    calls.push({ name, line })
  }

  const classStack: string[] = []

  const visit = (node: ts.Node) => {
    // ── Imports & Re-exports ──
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const names: string[] = []
      const clause = node.importClause
      if (clause) {
        if (clause.name) names.push(clause.name.text)
        const bindings = clause.namedBindings
        if (bindings) {
          if (ts.isNamespaceImport(bindings)) {
            names.push(bindings.name.text)
          } else if (ts.isNamedImports(bindings)) {
            for (const spec of bindings.elements) {
              names.push(spec.name.text)
            }
          }
        }
      }
      imports.push({
        specifier: node.moduleSpecifier.text,
        line: lineAt(sf, node.getStart(sf)),
        names: [...new Set(names)],
        isReexport: false,
      })
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const names: string[] = []
      if (node.exportClause) {
        if (ts.isNamedExports(node.exportClause)) {
          for (const spec of node.exportClause.elements) {
            names.push(spec.name.text)
          }
        } else if (ts.isNamespaceExport(node.exportClause)) {
          names.push(node.exportClause.name.text)
        }
      }
      imports.push({
        specifier: node.moduleSpecifier.text,
        line: lineAt(sf, node.getStart(sf)),
        names: [...new Set(names)],
        isReexport: true,
      })
    }

    // ── Declarations ──
    else if (ts.isFunctionDeclaration(node) && node.name) {
      pushSymbol(node.name.text, 'function', node.name.getStart(sf), hasExportModifier(node))
    } else if (ts.isClassDeclaration(node) && node.name) {
      const className = node.name.text
      const classExported = hasExportModifier(node)
      pushSymbol(className, 'class', node.name.getStart(sf), classExported)
      classStack.push(className)
      ts.forEachChild(node, visit)
      classStack.pop()
      return
    } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      const currentClass = classStack[classStack.length - 1]
      const methodName = currentClass ? `${currentClass}.${node.name.text}` : node.name.text
      pushSymbol(methodName, 'method', node.name.getStart(sf), Boolean(currentClass))
    } else if (ts.isInterfaceDeclaration(node)) {
      pushSymbol(node.name.text, 'interface', node.name.getStart(sf), hasExportModifier(node))
    } else if (ts.isTypeAliasDeclaration(node)) {
      pushSymbol(node.name.text, 'type', node.name.getStart(sf), hasExportModifier(node))
    } else if (ts.isEnumDeclaration(node)) {
      pushSymbol(node.name.text, 'enum', node.name.getStart(sf), hasExportModifier(node))
    } else if (ts.isVariableStatement(node)) {
      const isExported = hasExportModifier(node)
      const flags = node.declarationList.flags
      const kind: SymbolKind =
        (flags & ts.NodeFlags.Const) !== 0
          ? 'const'
          : (flags & ts.NodeFlags.Let) !== 0
            ? 'let'
            : 'var'
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          pushSymbol(decl.name.text, kind, decl.name.getStart(sf), isExported)
        }
        // Extract CommonJS require() bound names
        if (
          decl.initializer &&
          ts.isCallExpression(decl.initializer) &&
          ts.isIdentifier(decl.initializer.expression) &&
          decl.initializer.expression.text === 'require' &&
          decl.initializer.arguments.length >= 1 &&
          ts.isStringLiteral(decl.initializer.arguments[0]!)
        ) {
          imports.push({
            specifier: decl.initializer.arguments[0]!.text,
            line: lineAt(sf, decl.initializer.getStart(sf)),
            names: collectBindingNames(decl.name),
            isReexport: false,
          })
        }
      }
    }

    // ── Calls, Dynamic Imports, Requires, and JSX Components ──
    if (ts.isCallExpression(node)) {
      const expr = node.expression
      if (expr.kind === ts.SyntaxKind.ImportKeyword) {
        const arg0 = node.arguments[0]
        if (arg0 && ts.isStringLiteral(arg0)) {
          imports.push({
            specifier: arg0.text,
            line: lineAt(sf, node.getStart(sf)),
            names: [],
            isReexport: false,
          })
        }
      } else if (ts.isIdentifier(expr)) {
        if (expr.text === 'require') {
          // Top-level / non-var-decl require('...') fallback
          const arg0 = node.arguments[0]
          if (arg0 && ts.isStringLiteral(arg0)) {
            const line = lineAt(sf, node.getStart(sf))
            if (!imports.some((i) => i.specifier === arg0.text && i.line === line)) {
              imports.push({
                specifier: arg0.text,
                line,
                names: [],
                isReexport: false,
              })
            }
          }
        } else {
          pushCall(expr.text, expr.getStart(sf))
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const propName = expr.name.text
        pushCall(propName, expr.name.getStart(sf))
        if (ts.isIdentifier(expr.expression)) {
          pushCall(`${expr.expression.text}.${propName}`, expr.getStart(sf))
        }
      }
    } else if (ts.isNewExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        pushCall(node.expression.text, node.expression.getStart(sf))
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        pushCall(node.expression.name.text, node.expression.name.getStart(sf))
      }
    } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName
      if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) {
        pushCall(tag.text, tag.getStart(sf))
      } else if (ts.isPropertyAccessExpression(tag)) {
        pushCall(tag.name.text, tag.name.getStart(sf))
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { path, symbols, imports, calls }
}
