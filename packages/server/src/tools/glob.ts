/**
 * Tools: glob, grep, bash — File discovery & search
 */
import { z } from "zod"
import { resolve } from "node:path"
import type { ToolDef } from "./registry.js"
import { Glob } from "bun"
import { confineToolPath, WorkspaceConfinementError } from "../workspace/permissions.js"

const globSchema = z.object({
  pattern: z.string().describe("Glob pattern, e.g. **/*.ts"),
  cwd: z.string().optional().describe("Base directory (default cwd)"),
  limit: z.coerce.number().int().positive().optional().describe("Max results (default 100)"),
})

export const globTool = {
  name: "glob",
  description: "Find files by glob pattern. Example: **/*.ts, src/**/*.tsx. Returns matching paths.",
  category: "file",
  schema: globSchema,
  async execute({ pattern, cwd, limit = 100 }, ctx) {
    if (pattern.split(/[\\/]/).includes("..")) {
      throw new WorkspaceConfinementError(`Glob pattern "${pattern}" cannot contain ".." traversal`)
    }
    const base = ctx.workspaceContext
      ? confineToolPath(ctx.workspaceContext, cwd ?? ".", "read", ctx.cwd).resolvedPath
      : resolve(ctx.cwd ?? process.cwd(), cwd ?? ".")
    const glob = new Glob(pattern)
    const results: string[] = []
    for await (const file of glob.scan({ cwd: base, dot: false })) {
      results.push(file)
      if (results.length >= limit) break
    }
    return { pattern, cwd: base, count: results.length, files: results }
  },
} satisfies ToolDef<typeof globSchema>

const grepSchema = z.object({
  pattern: z.string().describe("Regex pattern to search"),
  include: z.string().optional().describe("Glob filter, e.g. *.ts"),
  path: z.string().optional().describe("Directory to search (default cwd)"),
  limit: z.coerce.number().int().positive().optional().describe("Max matches (default 50)"),
})

export const grepTool = {
  name: "grep",
  description: "Search file contents via regex. Returns file:line matches. Use glob first to narrow scope if needed.",
  category: "file",
  schema: grepSchema,
  async execute({ pattern, include, path, limit = 50 }, ctx) {
    const cwd = ctx.workspaceContext
      ? confineToolPath(ctx.workspaceContext, path ?? ".", "read", ctx.cwd).resolvedPath
      : resolve(ctx.cwd ?? process.cwd(), path ?? ".")
    const grepArgs = [
      "-rn",
      "--color=never",
      "--max-count",
      String(limit),
      ...(include ? [`--include=${include}`] : []),
      "--",
      pattern,
      cwd,
    ]

    // Use ripgrep if available, fallback to grep
    let out = ""
    let code = 1
    try {
      const proc = Bun.spawn(
        ["rg", "-n", "--max-count", String(limit), ...(include ? ["-g", include] : []), "--", pattern, cwd],
        { stdout: "pipe", stderr: "pipe" },
      )
      out = await new Response(proc.stdout).text()
      code = await proc.exited
    } catch {
      code = 1
    }
    if (code !== 0 && !out) {
      // fallback to grep
      const proc = Bun.spawn(["grep", ...grepArgs], { stdout: "pipe", stderr: "pipe" })
      out = await new Response(proc.stdout).text()
      await proc.exited
    }
    const lines = out.split("\n").filter(Boolean).slice(0, limit)
    return { pattern, cwd, count: lines.length, matches: lines }
  },
} satisfies ToolDef<typeof grepSchema>

export default globTool
export const tools = [globTool, grepTool]
