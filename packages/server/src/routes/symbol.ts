import type { Hono } from 'hono'
import { sanitizePath } from '../guardrails/index.js'
import { getSymbolIndex } from '../symbols/index.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import { resolveConfinedFile, resolveWorkspaceCwd } from '../workspace/permissions.js'

export function mountSymbolRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps?: { workspaceManager?: WorkspaceManager },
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
}
