import type { Hono } from 'hono'
import { isIgnored, loadIgnorePatterns } from './workspace-ignore.js'
import { Glob } from 'bun'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isPathAllowed, sanitizePath } from '../guardrails/index.js'
import { dirname, join, sep } from 'node:path'
import type { MiraDB } from '../storage/db.js'
import { snapshotFile } from '../storage/snapshots.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import {
  isSensitiveRelativePath,
  resolveConfinedFile,
  resolveWorkspaceCwd,
  type WorkspaceActor,
} from '../workspace/permissions.js'

export const MAX_PREVIEW_BYTES = 512 * 1024
const BROWSER_EDITOR_SESSION_ID = '__browser_editor__'

function recordBrowserEditSnapshot(
  db: MiraDB | undefined,
  opts: { cwd: string; absPath: string; existedBefore: boolean; sessionId?: string },
): string | null {
  const sqlite = db?.sqlite
  if (!sqlite) return null
  try {
    let targetSessionId = opts.sessionId?.trim() || BROWSER_EDITOR_SESSION_ID
    const existingSession = sqlite
      .prepare('SELECT id FROM sessions WHERE id = ?')
      .get(targetSessionId) as { id: string } | undefined
    if (!existingSession) {
      targetSessionId = BROWSER_EDITOR_SESSION_ID
      const now = Date.now()
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO sessions (id, title, agent, cwd, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(targetSessionId, 'Browser File Editor', 'human-editor', opts.cwd, now, now)
    }

    if (opts.existedBefore) {
      const snap = snapshotFile(db!, { sessionID: targetSessionId, path: opts.absPath })
      return snap?.id ?? null
    }

    const snapId = `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    sqlite
      .prepare(
        `INSERT INTO file_snapshots (id, session_id, message_id, path, content, created_at)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(snapId, targetSessionId, null, opts.absPath, Date.now())
    return snapId
  } catch {
    return null
  }
}

export interface WorkspaceFileRouteDeps {
  db?: MiraDB
  manager: WorkspaceManager
  actorFromReq?: (c: { req: { header: (name: string) => string | undefined } }) => WorkspaceActor | undefined
}

export function mountWorkspaceFileRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  deps: WorkspaceFileRouteDeps,
) {
  const { manager, actorFromReq } = deps

  app.get('/workspace/tree', async (c) => {
    const cwdQuery = c.req.query('cwd')
    const projectId = c.req.query('projectId')
    const limitStr = c.req.query('limit')
    const cursor = c.req.query('cursor')
    const includeDirsStr = c.req.query('includeDirs')

    const cwdRes = resolveWorkspaceCwd(cwdQuery, projectId, {
      workspaceManager: manager,
      actor: actorFromReq?.(c),
    })
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    const { cwdReal, isExplicitCwd, allowedRoots } = cwdRes

    // Parse limit
    let limit = 500
    if (limitStr) {
      const n = parseInt(limitStr, 10)
      if (!isNaN(n) && n > 0) limit = Math.min(n, 1000)
      else if (limitStr) {
        return c.json({ error: 'invalid limit' }, 400)
      }
    }
    const includeDirs = includeDirsStr === 'true' || includeDirsStr === '1'

    const patterns = loadIgnorePatterns(cwdReal)
    const glob = new Glob('**/*')
    const rootWithSep = cwdReal.endsWith(sep) ? cwdReal : cwdReal + sep

    // Collect files — dot:true to include .env.example while enforcing sensitive-path & symlink confinement
    const allFiles: string[] = []
    try {
      for await (const file of glob.scan({ cwd: cwdReal, dot: true, onlyFiles: !includeDirs })) {
        const sanitized = sanitizePath(file)
        if (!sanitized.ok) continue
        if (isSensitiveRelativePath(file)) continue
        const absFile = join(cwdReal, file)
        try {
          const realFile = realpathSync(absFile)
          if (realFile !== cwdReal && !realFile.startsWith(rootWithSep)) continue
        } catch {
          continue
        }
        if (
          !isExplicitCwd &&
          allowedRoots.length > 0 &&
          !isPathAllowed(absFile, allowedRoots, cwdReal)
        )
          continue
        if (isIgnored(file, patterns)) continue
        allFiles.push(file)
        if (allFiles.length >= 5000) break
      }
    } catch {}
    allFiles.sort()

    // Handle cursor pagination: cursor can be offset number or last path string
    let startIdx = 0
    if (cursor) {
      const n = parseInt(cursor, 10)
      if (!isNaN(n) && String(n) === cursor) {
        startIdx = Math.max(0, n)
      } else {
        const idx = allFiles.indexOf(cursor)
        startIdx = idx >= 0 ? idx + 1 : 0
      }
    }

    const sliced = allFiles.slice(startIdx, startIdx + limit)
    const truncated = allFiles.length > startIdx + limit
    const nextCursor = truncated ? (sliced[sliced.length - 1] ?? null) : null

    // Build file objects with stat
    const files = sliced.map((relPath) => {
      const absPath = join(cwdReal, relPath)
      let isDir = false
      let size = 0
      let mtime = 0
      try {
        const st = statSync(absPath)
        isDir = st.isDirectory()
        size = isDir ? 0 : st.size
        mtime = st.mtimeMs
      } catch {}
      return { path: relPath, isDir, size, mtime }
    })

    return c.json({
      files,
      truncated,
      cwd: cwdReal,
      nextCursor,
    })
  })

  // GET /workspace/file?path=...&cwd=... — confined read-only text preview
  app.get('/workspace/file', async (c) => {
    const cwdRes = resolveWorkspaceCwd(c.req.query('cwd'), c.req.query('projectId'), {
      workspaceManager: manager,
      actor: actorFromReq?.(c),
    })
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    const reqPath = c.req.query('path') ?? ''
    const fileRes = resolveConfinedFile(cwdRes.cwdReal, reqPath, false)
    if (!fileRes.ok) {
      return c.json({ error: fileRes.error }, fileRes.status as 400 | 403 | 404)
    }
    try {
      const st = statSync(fileRes.resolvedPath)
      if (!st.isFile()) {
        return c.json({ error: 'target is not a regular file' }, 400)
      }
      if (st.size > MAX_PREVIEW_BYTES) {
        return c.json({
          ok: true,
          path: fileRes.relPath,
          cwd: cwdRes.cwdReal,
          size: st.size,
          mtime: st.mtimeMs,
          binary: false,
          tooLarge: true,
          content: null,
          lines: 0,
        })
      }
      const buf = readFileSync(fileRes.resolvedPath)
      const sampleLen = Math.min(buf.length, 8192)
      let isBinary = false
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          isBinary = true
          break
        }
      }
      if (isBinary) {
        return c.json({
          ok: true,
          path: fileRes.relPath,
          cwd: cwdRes.cwdReal,
          size: st.size,
          mtime: st.mtimeMs,
          binary: true,
          tooLarge: false,
          content: null,
          lines: 0,
        })
      }
      const content = buf.toString('utf-8')
      return c.json({
        ok: true,
        path: fileRes.relPath,
        cwd: cwdRes.cwdReal,
        size: st.size,
        mtime: st.mtimeMs,
        binary: false,
        tooLarge: false,
        content,
        lines: content.length === 0 ? 0 : content.split('\n').length,
      })
    } catch (e) {
      return c.json({ error: `failed to read file: ${String(e)}` }, 500)
    }
  })

  // Shared handler for PUT (save/create) and POST (create new file)
  const writeWorkspaceFile = async (c: any, createOnly: boolean) => {
    let body: {
      path?: string
      content?: string
      cwd?: string
      projectId?: string
      sessionId?: string
    }
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400)
    }
    const cwdRes = resolveWorkspaceCwd(body.cwd, body.projectId, {
      workspaceManager: manager,
      actor: actorFromReq?.(c),
    })
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    if (typeof body.content !== 'string') {
      return c.json({ error: 'content string is required' }, 400)
    }
    if (body.content.includes('\0')) {
      return c.json({ error: 'binary null bytes are not allowed in text files' }, 400)
    }
    if (Buffer.byteLength(body.content, 'utf8') > MAX_PREVIEW_BYTES) {
      return c.json({ error: `file exceeds ${MAX_PREVIEW_BYTES / 1024} KB edit limit` }, 413)
    }
    const fileRes = resolveConfinedFile(cwdRes.cwdReal, body.path ?? '', true)
    if (!fileRes.ok) {
      return c.json({ error: fileRes.error }, fileRes.status as 400 | 403 | 404)
    }
    const existedBefore = existsSync(fileRes.resolvedPath)
    if (createOnly && existedBefore) {
      return c.json({ error: `file already exists: ${fileRes.relPath}` }, 409)
    }
    if (existedBefore) {
      try {
        const st = statSync(fileRes.resolvedPath)
        if (!st.isFile()) {
          return c.json({ error: 'target is a directory, not a file' }, 400)
        }
      } catch {}
    }

    const snapshotId = recordBrowserEditSnapshot(deps?.db, {
      cwd: cwdRes.cwdReal,
      absPath: fileRes.resolvedPath,
      existedBefore,
      sessionId: body.sessionId,
    })

    try {
      mkdirSync(dirname(fileRes.resolvedPath), { recursive: true })
      writeFileSync(fileRes.resolvedPath, body.content, 'utf-8')
      const st = statSync(fileRes.resolvedPath)
      return c.json({
        ok: true,
        path: fileRes.relPath,
        cwd: cwdRes.cwdReal,
        size: st.size,
        mtime: st.mtimeMs,
        created: !existedBefore,
        snapshotId,
      })
    } catch (e) {
      return c.json({ error: `failed to write file: ${String(e)}` }, 500)
    }
  }

  app.put('/workspace/file', (c) => writeWorkspaceFile(c, false))
  app.post('/workspace/file', (c) => writeWorkspaceFile(c, true))

  // GET /workspace/git-status?cwd=... — porcelain status + current branch
  app.get('/workspace/git-status', async (c) => {
    const cwdRes = resolveWorkspaceCwd(c.req.query('cwd'), c.req.query('projectId'), {
      workspaceManager: manager,
      actor: actorFromReq?.(c),
    })
    if (!cwdRes.ok) {
      return c.json({ error: cwdRes.error }, cwdRes.status as 400 | 403 | 404)
    }
    try {
      const statusProc = Bun.spawnSync(
        ['git', '-C', cwdRes.cwdReal, 'status', '--porcelain=v1', '-uall'],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      if (statusProc.exitCode !== 0) {
        return c.json({ isGitRepo: false, branch: null, files: {} })
      }
      const branchProc = Bun.spawnSync(
        ['git', '-C', cwdRes.cwdReal, 'rev-parse', '--abbrev-ref', 'HEAD'],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      const branch =
        branchProc.exitCode === 0
          ? new TextDecoder().decode(branchProc.stdout).trim() || null
          : null

      const raw = new TextDecoder().decode(statusProc.stdout)
      const files: Record<string, string> = {}
      for (const line of raw.split('\n')) {
        if (line.length < 4) continue
        const xy = line.slice(0, 2)
        let rel = line.slice(3).trim()
        if (rel.includes(' -> ')) {
          rel = rel.split(' -> ').pop()?.trim() ?? rel
        }
        if (rel.startsWith('"') && rel.endsWith('"')) {
          rel = rel.slice(1, -1)
        }
        if (!rel) continue
        let badge = 'M'
        if (xy === '??') badge = '?'
        else if (xy.includes('A')) badge = 'A'
        else if (xy.includes('D')) badge = 'D'
        else if (xy.includes('R')) badge = 'R'
        files[rel] = badge
      }
      return c.json({ isGitRepo: true, branch, files })
    } catch {
      return c.json({ isGitRepo: false, branch: null, files: {} })
    }
  })
}
