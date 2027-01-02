/**
 * Tool: write — Create/overwrite files (with mkdir -p)
 * Fallback-aware: creates parent dirs automatically
 */
import { z } from "zod"
import type { ToolDef } from "./registry.js"
import { mkdir } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"

import { confineToolPath } from "../workspace/permissions.js"
import { atomicWriteFile } from "./atomic-tx.js"
import { validateFileSyntax } from "./syntax-validator.js"

const writeSchema = z.object({
  path: z.string().describe("File path to write"),
  content: z.string().describe("File content"),
  skipSyntaxCheck: z.boolean().optional().describe("Bypass pre-write syntax validation if intentionally writing a partial fragment"),
})

export const writeTool = {
  name: "write",
  description: "Create or overwrite a file. Creates parent directories if needed. Prefer edit for partial updates.",
  category: "file",
  needsPermission: true,
  schema: writeSchema,
  async execute({ path, content, skipSyntaxCheck }, ctx) {
    const abs = ctx.workspaceContext
      ? confineToolPath(ctx.workspaceContext, path, "write", ctx.cwd).resolvedPath
      : (() => {
          const cwd = ctx.cwd ?? process.cwd()
          return isAbsolute(path) ? path : join(cwd, path)
        })()
    if (!skipSyntaxCheck) {
      const check = validateFileSyntax(abs, content)
      if (!check.ok) {
        return {
          ok: false,
          path,
          error: check.summary,
          validator: check.validator,
          syntaxErrors: check.errors.map((e) => ({
            line: e.line,
            column: e.column,
            code: e.code,
            message: e.message,
            ...(e.snippet !== undefined ? { snippet: e.snippet } : {}),
          })),
        }
      }
    }
    await mkdir(dirname(abs), { recursive: true })
    const { bytes } = await atomicWriteFile(abs, content)
    return { ok: true, path, bytes }
  },
} satisfies ToolDef<typeof writeSchema>

export default writeTool
export const tools = [writeTool]
export const tool = writeTool
