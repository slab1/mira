/**
 * tool_search: lets the model discover deferred (MCP) tools on demand instead of
 * receiving every schema each turn. Off by default (features.toolSearch or
 * MIRA_TOOL_SEARCH=1). Authorization is unchanged: a discovered tool is still
 * executed through the normal permission path; searching only controls which
 * schemas the model sees.
 */
import { z } from 'zod'
import type { JsonValue } from '../types/index.js'
import type { ToolDef } from './registry.js'

export const TOOL_SEARCH_NAME = 'tool_search'
export const DEFAULT_SEARCH_LIMIT = 5
export const MAX_SEARCH_LIMIT = 10

export interface SearchableTool {
  name: string
  description: string
}

export function isDeferredName(name: string): boolean {
  return name.startsWith('mcp__')
}

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'that',
  'this',
  'what',
  'why',
  'how',
  'who',
  'is',
  'it',
  'in',
  'on',
  'of',
  'to',
  'a',
  'an',
  'my',
  'me',
  'we',
  'do',
  'be',
  'at',
  'or',
  'are',
  'was',
  'will',
  'can',
  'any',
  'all',
  'show',
  'give',
  'get',
  'their',
  'there',
  'now',
])

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
}

/** Keyword rank over name (weight 3) and description (weight 1). `select:a,b` loads exact names. */
export function rankTools(tools: SearchableTool[], query: string, limit: number): SearchableTool[] {
  const q = query.trim()
  const cap = Math.max(1, Math.min(limit, MAX_SEARCH_LIMIT))
  if (q.toLowerCase().startsWith('select:')) {
    const wanted = new Set(
      q
        .slice(7)
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean),
    )
    return tools.filter((t) => wanted.has(t.name)).slice(0, cap)
  }
  const qt = [...new Set(tokens(q))]
  if (qt.length === 0) return []
  const scored: Array<{ t: SearchableTool; score: number }> = []
  for (const t of tools) {
    const nameTokens = new Set(tokens(t.name))
    const descTokens = new Set(tokens(t.description))
    let score = 0
    for (const tok of qt) {
      if (nameTokens.has(tok)) score += 3
      else if (tok.length >= 4 && t.name.toLowerCase().includes(tok)) score += 2
      if (descTokens.has(tok)) score += 1
    }
    if (score > 0) scored.push({ t, score })
  }
  scored.sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
  return scored.slice(0, cap).map((s) => s.t)
}

const schema = z.object({
  query: z
    .string()
    .min(1)
    .max(200)
    .describe('Keywords for the capability you need, or "select:name1,name2" to load exact tools.'),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
})

export const toolSearchTool = {
  name: TOOL_SEARCH_NAME,
  description:
    'Find additional tools (external MCP integrations) that are not loaded yet. ' +
    'Returns matching tool names, descriptions and argument schemas and makes them ' +
    'callable on your next step. Use when the task needs an integration you cannot see.',
  category: 'other',
  schema,
  async execute({ query, limit }, ctx) {
    if (!ctx.toolSearch) return { ok: false, error: 'tool search is not enabled' }
    return ctx.toolSearch({ query, limit: limit ?? DEFAULT_SEARCH_LIMIT }) as JsonValue
  },
} satisfies ToolDef<typeof schema>

export const tools = [toolSearchTool]
