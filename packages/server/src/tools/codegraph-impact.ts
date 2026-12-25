/**
 * Tools: getRepoMap / analyzeImpact — Personalized PageRank Repo Map & Blast-Radius Analysis
 */
import { z } from 'zod'
import type { ToolDef, ToolContext } from './registry.js'
import type { JsonValue } from '../types/index.js'
import { codeGraphFor } from '../codegraph/index.js'
import { ensureCodeGraphBuilt } from './codegraph.js'

const getRepoMapSchema = z.object({
  focusFiles: z
    .array(z.string())
    .max(25)
    .optional()
    .describe('Optional active/edited files to boost via Personalized PageRank'),
  failedTests: z
    .array(z.string())
    .max(25)
    .optional()
    .describe('Optional failing test files to seed PageRank personalization'),
  maxTokens: z
    .number()
    .int()
    .min(200)
    .max(12000)
    .optional()
    .describe('Target token budget for ranked symbol summary (default 1800)'),
})

const getRepoMapTool = {
  name: 'getRepoMap',
  description:
    'Generate a compact token-budgeted Repository Map ranked by Personalized PageRank over the AST ' +
    'import graph. Boosts focusFiles and failedTests so only the highest-signal files and signatures enter context.',
  category: 'file',
  schema: getRepoMapSchema,
  metadata: {
    riskLevel: 'low',
    sideEffect: 'none',
    isReadOnly: true,
    isIdempotent: true,
  },
  async execute({ focusFiles, failedTests, maxTokens }, ctx: ToolContext) {
    const graph = codeGraphFor(ctx.db)
    if (!ctx.db) {
      return {
        totalFiles: 0,
        includedFiles: 0,
        rendered: '',
        warning: 'code graph unavailable (no database)',
      }
    }
    await ensureCodeGraphBuilt(graph, ctx.cwd)
    return graph.generateRepoMap({ focusFiles, failedTests, maxTokens }) as unknown as JsonValue
  },
} satisfies ToolDef<typeof getRepoMapSchema>

const analyzeImpactSchema = z.object({
  filePath: z
    .string()
    .describe('Target file (or primary changed file) to compute transitive blast radius and impacted test suites'),
  additionalFiles: z
    .array(z.string())
    .max(25)
    .optional()
    .describe('Additional target files to include in the combined blast-radius graph walk'),
})

const analyzeImpactTool = {
  name: 'analyzeImpact',
  description:
    'Compute transitive reverse-dependency blast radius for one or more files, separating impacted ' +
    'production files from impacted test suites and suggesting a targeted verification command.',
  category: 'file',
  schema: analyzeImpactSchema,
  metadata: {
    riskLevel: 'low',
    sideEffect: 'none',
    isReadOnly: true,
    isIdempotent: true,
  },
  async execute({ filePath, additionalFiles }, ctx: ToolContext) {
    const graph = codeGraphFor(ctx.db)
    if (!ctx.db) {
      return {
        targets: [filePath],
        riskTier: 'low',
        impactedProdFiles: [],
        impactedTestFiles: [],
        warning: 'code graph unavailable (no database)',
      }
    }
    await ensureCodeGraphBuilt(graph, ctx.cwd)
    const targets = [filePath, ...(additionalFiles ?? [])]
    return graph.analyzeImpact(targets) as unknown as JsonValue
  },
} satisfies ToolDef<typeof analyzeImpactSchema>

export const tools = [getRepoMapTool, analyzeImpactTool]
export default tools
