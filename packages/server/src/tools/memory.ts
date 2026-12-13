/**
 * Tools: memory_search, memory_write — Hierarchical Memory (L1→L4)
 * L1 Working (context) → L2 Episodic (trajectory) → L3 Semantic (knowledge graph) → L4 Procedural (skills)
 * Backed by Postgres+pgvector in prod, SQLite FTS5 in dev
 */
import { z } from 'zod'
import type { ToolDef } from './registry.js'
import { sharedKnowledge } from '../learning/knowledge.js'
import { sessionScopeFromDb } from '../memory/scope.js'
import { cautionFlag, effectiveConfidence } from '../memory/provenance.js'

const memorySearchSchema = z.object({
  query: z.string().describe('Search query'),
  scope: z
    .enum(['episodic', 'semantic', 'procedural', 'all'])
    .optional()
    .describe('Memory layer (default all)'),
  limit: z.number().optional().describe('Max results (default 5)'),
})

export const memorySearchTool = {
  name: 'memory_search',
  description:
    'Search past session memory and knowledge graph. Use at session start to recall relevant context.',
  category: 'memory',
  schema: memorySearchSchema,
  async execute({ query, scope = 'all', limit = 5 }, ctx) {
    const kb = sharedKnowledge()
    const reader = sessionScopeFromDb(ctx?.db, ctx?.sessionID)
    const docs = await kb.retrieve(
      {
        query,
        limit,
        tier: scope === 'all' ? undefined : (scope as 'episodic' | 'semantic' | 'procedural'),
      },
      reader,
    )
    // §4: provenance becomes visible to the agent (additive — nothing removed)
    const now = Date.now()
    return {
      query,
      scope,
      results: docs.map((d) => ({
        title: d.title,
        content: d.content,
        tags: d.tags,
        tier: d.tier,
        score: d.score,
        provenance: {
          level: d.provenance,
          confidence: effectiveConfidence(d, now),
          caution: cautionFlag(d, now),
          sourceKind: d.sourceKind,
          sourceRef: d.sourceRef,
          createdBy: d.createdBy,
          evidence: d.evidence,
        },
      })),
      count: docs.length,
    }
  },
} satisfies ToolDef<typeof memorySearchSchema>

const memoryWriteSchema = z.object({
  content: z.string().describe('Content to remember'),
  type: z
    .enum(['episodic', 'semantic', 'procedural'])
    .optional()
    .describe('Memory type (default episodic)'),
  tags: z.array(z.string()).optional().describe('Tags for retrieval'),
  sourceKind: z
    .enum(['agent-authored', 'user-stated', 'tool-output', 'imported'])
    .optional()
    .describe('Origin classification'),
  userQuote: z
    .string()
    .optional()
    .describe('Direct quote from user utterance when sourceKind is user-stated'),
  userUtterances: z
    .array(z.string())
    .optional()
    .describe('Recorded user utterances verifying quote origin'),
})

export const memoryWriteTool = {
  name: 'memory_write',
  description:
    'Persist a finding to hierarchical memory (episodic log + semantic graph). Call at key milestones.',
  category: 'memory',
  schema: memoryWriteSchema,
  async execute(
    { content, type = 'episodic', tags, sourceKind = 'agent-authored', userQuote, userUtterances },
    ctx,
  ) {
    const kb = sharedKnowledge()
    const isUserStated = sourceKind === 'user-stated'
    const entry = await kb.store(
      {
        tier: type as 'episodic' | 'semantic' | 'procedural',
        source: 'user',
        title: content.slice(0, 80),
        content,
        tags: tags ?? [],
        metadata: { sessionID: ctx?.sessionID ?? null },
        // §6.5: origin captured at the agent-facing write chokepoint
        sourceKind,
        sourceRef: ctx?.sessionID ? `session:${ctx.sessionID}` : null,
        createdBy: isUserStated ? 'user' : `agent:${ctx?.agent ?? 'unknown'}`,
        ...(isUserStated ? { userQuote, userUtterances, requireQuoteOrigin: true } : {}),
      },
      sessionScopeFromDb(ctx?.db, ctx?.sessionID),
    )
    return { ok: true, id: entry.id, type, persisted: content.slice(0, 200) }
  },
} satisfies ToolDef<typeof memoryWriteSchema>

export default memorySearchTool
export const tools = [memorySearchTool, memoryWriteTool]
