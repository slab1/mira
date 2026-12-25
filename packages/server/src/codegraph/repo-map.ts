/**
 * Precision Code Brain — Personalized PageRank Repo Map & Blast-Radius Impact Analysis
 */

import type { CodeGraph } from './index.js'
import type { SymbolRow } from './graph.js'

export interface RankedRepoFile {
  file: string
  score: number
  dependentsCount: number
  dependenciesCount: number
  topSymbols: Array<{ name: string; kind: string; line: number; signature: string }>
}

export interface RepoMapResult {
  totalFiles: number
  includedFiles: number
  focusFiles: string[]
  maxTokens: number
  estimatedTokens: number
  files: RankedRepoFile[]
  rendered: string
}

export interface ImpactedFileEntry {
  file: string
  distance: number
  isTest: boolean
}

export interface BlastRadiusResult {
  targets: string[]
  riskTier: 'low' | 'medium' | 'high'
  impactedProdFiles: ImpactedFileEntry[]
  impactedTestFiles: ImpactedFileEntry[]
  exportedSymbolCallers: Array<{
    symbol: string
    definedIn: string
    callers: string[]
  }>
  recommendedTestCommand: string | null
}

const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/.*|[^/]+\.(?:test|spec)\.[^.]+)$/i

export function isTestFile(filePath: string): boolean {
  return TEST_FILE_RE.test(filePath)
}

/**
 * Compute a token-budgeted Repository Map ranked via Personalized PageRank
 * over the AST import dependency graph.
 */
export function generateRepoMap(
  graph: CodeGraph,
  opts: {
    focusFiles?: string[]
    failedTests?: string[]
    maxTokens?: number
  } = {},
): RepoMapResult {
  const maxTokens = Math.max(200, Math.min(opts.maxTokens ?? 1800, 12000))
  const allFiles = graph.listFiles()
  if (allFiles.length === 0) {
    return {
      totalFiles: 0,
      includedFiles: 0,
      focusFiles: opts.focusFiles ?? [],
      maxTokens,
      estimatedTokens: 0,
      files: [],
      rendered: '(empty code graph)',
    }
  }

  const fileSet = new Set(allFiles)
  const normalizeFocus = (list?: string[]) =>
    (list ?? []).map((f) => graph.normalizeRelative(f)).filter((f) => fileSet.has(f))

  const focus = normalizeFocus(opts.focusFiles)
  const failed = normalizeFocus(opts.failedTests)
  const seeds = [...new Set([...focus, ...failed])]

  const imports = graph.listAllImports()
  const outAdj = new Map<string, string[]>()
  const inCount = new Map<string, number>()
  const outCount = new Map<string, number>()

  for (const f of allFiles) {
    outAdj.set(f, [])
    inCount.set(f, 0)
    outCount.set(f, 0)
  }

  for (const edge of imports) {
    if (!fileSet.has(edge.fromFile) || !fileSet.has(edge.toFile)) continue
    // Import `from -> to` means `to` is depended on by `from`, AND `from` depends on `to`.
    // Bidirectional weighted random walk surfaces both foundational hubs (`to`) and callers (`from`).
    outAdj.get(edge.fromFile)!.push(edge.toFile)
    outAdj.get(edge.toFile)!.push(edge.fromFile)
    inCount.set(edge.toFile, (inCount.get(edge.toFile) ?? 0) + 1)
    outCount.set(edge.fromFile, (outCount.get(edge.fromFile) ?? 0) + 1)
  }

  // Personalization vector
  const n = allFiles.length
  const p = new Map<string, number>()
  if (seeds.length > 0) {
    const seedSet = new Set(seeds)
    const neighborSet = new Set<string>()
    for (const s of seeds) {
      for (const nb of outAdj.get(s) ?? []) {
        if (!seedSet.has(nb)) neighborSet.add(nb)
      }
    }
    let totalW = 0
    for (const f of allFiles) {
      const w = seedSet.has(f) ? 8 : neighborSet.has(f) ? 3 : 0.25
      p.set(f, w)
      totalW += w
    }
    for (const f of allFiles) p.set(f, (p.get(f) ?? 0) / totalW)
  } else {
    for (const f of allFiles) p.set(f, 1 / n)
  }

  // Iterative Personalized PageRank (20 iterations, damping = 0.85)
  const damping = 0.85
  let rank = new Map<string, number>()
  for (const f of allFiles) rank.set(f, p.get(f) ?? 1 / n)

  for (let iter = 0; iter < 20; iter++) {
    const next = new Map<string, number>()
    for (const f of allFiles) {
      next.set(f, (1 - damping) * (p.get(f) ?? 1 / n))
    }
    let danglingSum = 0
    for (const f of allFiles) {
      const r = rank.get(f) ?? 0
      const neighbors = outAdj.get(f) ?? []
      if (neighbors.length === 0) {
        danglingSum += r
      } else {
        const share = (damping * r) / neighbors.length
        for (const nb of neighbors) {
          next.set(nb, (next.get(nb) ?? 0) + share)
        }
      }
    }
    if (danglingSum > 0) {
      for (const f of allFiles) {
        next.set(f, (next.get(f) ?? 0) + damping * danglingSum * (p.get(f) ?? 1 / n))
      }
    }
    rank = next
  }

  const allSymbols = graph.listAllSymbols()
  const symbolsByFile = new Map<string, SymbolRow[]>()
  for (const sym of allSymbols) {
    let list = symbolsByFile.get(sym.file)
    if (!list) {
      list = []
      symbolsByFile.set(sym.file, list)
    }
    list.push(sym)
  }

  const sorted = [...allFiles].sort((a, b) => {
    const diff = (rank.get(b) ?? 0) - (rank.get(a) ?? 0)
    if (Math.abs(diff) > 1e-9) return diff
    return a.localeCompare(b)
  })

  const maxChars = maxTokens * 4
  const lines: string[] = []
  let usedChars = 0
  const ranked: RankedRepoFile[] = []

  for (const file of sorted) {
    const syms = symbolsByFile.get(file) ?? []
    const preferred = syms
      .filter((s) => s.isExported || s.kind === 'class' || s.kind === 'function' || s.kind === 'method')
      .slice(0, 8)
    const header = `${file} (deps:${outCount.get(file) ?? 0}, rev:${inCount.get(file) ?? 0}, rank:${(rank.get(file) ?? 0).toFixed(4)})`
    const symLines = preferred.map((s) => `  L${s.line} ${s.kind} ${s.name}`)
    const block = [header, ...symLines].join('\n') + '\n'
    if (ranked.length > 0 && usedChars + block.length > maxChars) break

    lines.push(block.trimEnd())
    usedChars += block.length
    ranked.push({
      file,
      score: Number((rank.get(file) ?? 0).toFixed(6)),
      dependentsCount: inCount.get(file) ?? 0,
      dependenciesCount: outCount.get(file) ?? 0,
      topSymbols: preferred.map((s) => ({
        name: s.name,
        kind: s.kind,
        line: s.line,
        signature: s.signature,
      })),
    })
  }

  const rendered = lines.join('\n')
  return {
    totalFiles: allFiles.length,
    includedFiles: ranked.length,
    focusFiles: seeds,
    maxTokens,
    estimatedTokens: Math.ceil(rendered.length / 4),
    files: ranked,
    rendered,
  }
}

/**
 * Compute transitive reverse-dependency blast radius for one or more target files,
 * splitting production impact vs affected test suites + recommended test command.
 */
export function analyzeBlastRadius(
  graph: CodeGraph,
  targetFiles: string | string[],
): BlastRadiusResult {
  const rawTargets = Array.isArray(targetFiles) ? targetFiles : [targetFiles]
  const targets = [...new Set(rawTargets.map((f) => graph.normalizeRelative(f)).filter(Boolean))]
  const targetSet = new Set(targets)

  // Transitive BFS over reverse dependency edges up to depth 5
  const visited = new Map<string, number>()
  const queue: Array<{ file: string; distance: number }> = targets.map((file) => ({
    file,
    distance: 0,
  }))
  for (const t of targets) visited.set(t, 0)

  while (queue.length > 0) {
    const cur = queue.shift()!
    if (cur.distance >= 5) continue
    const deps = graph.findDependents(cur.file, 200)
    for (const dep of deps) {
      if (!visited.has(dep)) {
        const nextDist = cur.distance + 1
        visited.set(dep, nextDist)
        queue.push({ file: dep, distance: nextDist })
      }
    }
  }

  const impactedProdFiles: ImpactedFileEntry[] = []
  const impactedTestFiles: ImpactedFileEntry[] = []

  for (const [file, distance] of visited.entries()) {
    if (distance === 0 && targetSet.has(file)) {
      if (isTestFile(file)) {
        impactedTestFiles.push({ file, distance: 0, isTest: true })
      }
      continue
    }
    const entry: ImpactedFileEntry = { file, distance, isTest: isTestFile(file) }
    if (entry.isTest) impactedTestFiles.push(entry)
    else impactedProdFiles.push(entry)
  }

  impactedProdFiles.sort((a, b) => a.distance - b.distance || a.file.localeCompare(b.file))
  impactedTestFiles.sort((a, b) => a.distance - b.distance || a.file.localeCompare(b.file))

  const exportedSymbolCallers: BlastRadiusResult['exportedSymbolCallers'] = []
  for (const t of targets) {
    const decls = graph.findDeclarationsInFile(t)
    for (const sym of decls) {
      if (!sym.isExported) continue
      const callers = graph.findCallers(sym.name, 30).filter((c) => !c.startsWith(`${t}:`))
      if (callers.length > 0) {
        exportedSymbolCallers.push({ symbol: sym.name, definedIn: t, callers })
      }
    }
  }

  const riskTier: BlastRadiusResult['riskTier'] =
    impactedProdFiles.length >= 5
      ? 'high'
      : impactedProdFiles.length >= 1 || exportedSymbolCallers.length >= 2
        ? 'medium'
        : 'low'

  const recommendedTestCommand =
    impactedTestFiles.length > 0
      ? `bun test ${impactedTestFiles.slice(0, 8).map((t) => t.file).join(' ')}`
      : null

  return {
    targets,
    riskTier,
    impactedProdFiles,
    impactedTestFiles,
    exportedSymbolCallers,
    recommendedTestCommand,
  }
}
