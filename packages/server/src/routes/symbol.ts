import type { Hono } from 'hono'
import { sanitizePath } from '../guardrails/index.js'
import { getSymbolIndex } from '../symbols/index.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import {
  resolveConfinedFile,
  resolveWorkspaceCwd,
  workspaceActorFromRequest,
  type WorkspaceActorDeps,
} from '../workspace/permissions.js'
import { createDatabase } from '../storage/db.js'
import { createCodeGraph, type CodeGraph } from '../codegraph/index.js'

const workspaceGraphCache = new Map<string, { graph: CodeGraph; builtAt: number }>()
const GRAPH_CACHE_TTL_MS = 60_000
const GRAPH_CACHE_MAX = 8

async function getWorkspaceCodeGraph(cwd: string): Promise<CodeGraph> {
  const cached = workspaceGraphCache.get(cwd)
  if (cached && Date.now() - cached.builtAt < GRAPH_CACHE_TTL_MS && cached.graph.stats().files > 0) {
    return cached.graph
  }
  const memDb = createDatabase(':memory:')
  const graph = createCodeGraph({ db: memDb, rootDir: cwd })
  await graph.buildGraph(cwd)
  if (!workspaceGraphCache.has(cwd) && workspaceGraphCache.size >= GRAPH_CACHE_MAX) {
    const oldest = workspaceGraphCache.keys().next().value
    if (oldest) workspaceGraphCache.delete(oldest)
  }
  workspaceGraphCache.set(cwd, { graph, builtAt: Date.now() })
  return graph
}

export function mountSymbolRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps?: WorkspaceActorDeps & { workspaceManager?: WorkspaceManager },
) {
  // GET /workspace/symbol?cwd=/tmp/other&query=Foo  — workspace-aware symbol search
  // GET /workspace/symbol?projectId=proj_123&file=src/foo.ts — symbols in file
  // GET /workspace/symbol?cwd=/tmp/other — list all workspace symbols (limited)
  app.get('/workspace/symbol', async (c) => {
    const cwdQuery = c.req.query('cwd')?.trim()
    const projectId = c.req.query('projectId')?.trim()
    const query = c.req.query('query') ?? c.req.query('name') ?? c.req.query('q')
    const file = c.req.query('file')
    const limitStr = c.req.query('limit')

    const resolved = resolveWorkspaceCwd(cwdQuery, projectId, {
      workspaceManager: deps?.workspaceManager,
      actor: workspaceActorFromRequest(c.req, deps),
    })
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404)
    }
    const cwd = resolved.cwdReal

    let limit = 100
    if (limitStr) {
      const n = parseInt(limitStr, 10)
      if (!isNaN(n) && n > 0) limit = Math.min(n, 500)
    }

    const idx = getSymbolIndex(cwd)

    // File-specific symbols
    if (file) {
      const sanitizedFile = sanitizePath(file)
      if (!sanitizedFile.ok) return c.json({ error: `invalid file: ${sanitizedFile.reason}` }, 400)
      const confined = resolveConfinedFile(cwd, file, false)
      if (!confined.ok) {
        return c.json({ error: confined.error }, confined.status as 400 | 403 | 404)
      }
      const rel = confined.relPath
      try {
        const symbols = await idx.ensureIndexed(rel, cwd)
        return c.json({ cwd, file: rel, symbols: symbols.slice(0, limit), count: symbols.length })
      } catch (e) {
        return c.json({ error: String(e) }, 500)
      }
    }

    // Workspace symbol search
    if (query) {
      try {
        const results = await idx.findSymbolInWorkspace(query, cwd)
        return c.json({ cwd, query, symbols: results.slice(0, limit), count: results.length })
      } catch (e) {
        return c.json({ error: String(e) }, 500)
      }
    }

    // List all symbols (glob + parse)
    try {
      const files = await idx.listFiles('**/*.{ts,tsx,js,jsx}', cwd)
      const all: unknown[] = []
      for (const f of files.slice(0, 50)) {
        const syms = await idx.ensureIndexed(f, cwd)
        for (const s of syms) {
          all.push(s)
          if (all.length >= limit) break
        }
        if (all.length >= limit) break
      }
      return c.json({ cwd, symbols: all, count: all.length, files: files.length })
    } catch (e) {
      return c.json({ error: String(e) }, 500)
    }
  })

  // GET /workspace/repo-map?cwd=...&projectId=...&focus=a.ts,b.ts&maxTokens=1800
  app.get('/workspace/repo-map', async (c) => {
    const cwdQuery = c.req.query('cwd')?.trim()
    const projectId = c.req.query('projectId')?.trim()
    const resolved = resolveWorkspaceCwd(cwdQuery, projectId, {
      workspaceManager: deps?.workspaceManager,
      actor: workspaceActorFromRequest(c.req, deps),
    })
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404)
    }
    const cwd = resolved.cwdReal
    const focusParam = c.req.query('focus') ?? ''
    const failedParam = c.req.query('failedTests') ?? ''
    const maxTokensRaw = Number(c.req.query('maxTokens') ?? 1800)
    const maxTokens = Number.isFinite(maxTokensRaw) && maxTokensRaw > 0 ? maxTokensRaw : 1800

    const focusFiles = focusParam
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const failedTests = failedParam
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    for (const f of [...focusFiles, ...failedTests]) {
      const san = sanitizePath(f)
      if (!san.ok) return c.json({ error: `invalid file: ${san.reason}` }, 400)
    }

    try {
      const graph = await getWorkspaceCodeGraph(cwd)
      const repoMap = graph.generateRepoMap({ focusFiles, failedTests, maxTokens })
      return c.json({ cwd, ...repoMap })
    } catch (e) {
      return c.json({ error: String(e) }, 500)
    }
  })

  // GET /workspace/impact?file=src/foo.ts&cwd=...&projectId=...
  app.get('/workspace/impact', async (c) => {
    const file = c.req.query('file')?.trim()
    if (!file) return c.json({ error: 'file query parameter required' }, 400)

    const cwdQuery = c.req.query('cwd')?.trim()
    const projectId = c.req.query('projectId')?.trim()
    const resolved = resolveWorkspaceCwd(cwdQuery, projectId, {
      workspaceManager: deps?.workspaceManager,
      actor: workspaceActorFromRequest(c.req, deps),
    })
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404)
    }
    const cwd = resolved.cwdReal

    const san = sanitizePath(file)
    if (!san.ok) return c.json({ error: `invalid file: ${san.reason}` }, 400)
    const confined = resolveConfinedFile(cwd, file, false)
    if (!confined.ok) {
      return c.json({ error: confined.error }, confined.status as 400 | 403 | 404)
    }

    try {
      const graph = await getWorkspaceCodeGraph(cwd)
      const impact = graph.analyzeImpact(confined.relPath)
      return c.json({ cwd, file: confined.relPath, ...impact })
    } catch (e) {
      return c.json({ error: String(e) }, 500)
    }
  })
}
