/**
 * Offline measurement of the model-visible tool surface.
 *
 * MEASURED here (deterministic, no model, no network):
 *   - tokens of the tool definitions (description + JSON Schema) the model would be sent
 *   - how that changes with tool_search deferral and as tools are loaded on demand
 *   - the cost of offering run_workflow to an agent that lists it
 *
 * NOT measured here (needs a real model and real tasks): accuracy, wall-clock latency,
 * dollar cost, or how many turns a real model takes. `modelTurns()` is arithmetic over a
 * scripted scenario, labelled MODELED. Nothing here is evidence of a real-world saving.
 *
 * Token counts are a chars/4 estimate of the JSON definition (a lower-bound heuristic,
 * not a tokenizer), good for comparing configurations against each other only.
 */
import { z } from 'zod'
import type { ToolDef } from '../tools/registry.js'
import { ToolRegistry } from '../tools/registry.js'
import { toolSearchTool, TOOL_SEARCH_NAME } from '../tools/tool-search.js'

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

type Surface = Record<string, unknown>

export function surfaceTokens(surface: Surface): { tools: number; tokens: number } {
  let tokens = 0
  for (const [name, def] of Object.entries(surface)) {
    const d = def as { description?: string; parameters?: z.ZodTypeAny }
    const json = d.parameters
      ? JSON.stringify(z.toJSONSchema(d.parameters, { unrepresentable: 'any' }))
      : ''
    tokens += estimateTokens(`${name}\n${d.description ?? ''}\n${json}`)
  }
  return { tools: Object.keys(surface).length, tokens }
}

/** Synthetic MCP tools with a fixed, documented shape so runs are comparable. */
export function syntheticMcpTools(servers: number, toolsPerServer: number): ToolDef[] {
  const out: ToolDef[] = []
  for (let s = 0; s < servers; s++) {
    for (let t = 0; t < toolsPerServer; t++) {
      out.push({
        name: `mcp__server${s}__action${t}`,
        description: `Server ${s} action ${t}: performs a typical remote operation and returns a JSON result. Use for ${['issues', 'messages', 'queries', 'files'][t % 4]}.`,
        schema: z.object({
          id: z.string().describe('Identifier of the target resource'),
          query: z.string().optional().describe('Optional free-text filter'),
          limit: z.number().int().min(1).max(100).optional().describe('Maximum results to return'),
          options: z
            .object({ verbose: z.boolean().optional(), fields: z.array(z.string()).optional() })
            .optional(),
        }),
        category: 'mcp',
        execute: async () => ({ ok: true }),
      })
    }
  }
  return out
}

export interface SurfaceRow {
  label: string
  tools: number
  tokens: number
}

export interface SurfaceReport {
  kind: 'measured-offline'
  estimator: 'chars/4'
  rows: SurfaceRow[]
  notMeasured: string[]
}

/** `registry` must already hold the built-ins you want counted (and `tool_search`). */
export function measureToolSurface(
  registry: ToolRegistry,
  opts: { mcpServers: number; toolsPerServer: number; loadedAfterSearch: number },
): SurfaceReport {
  if (!registry.get(TOOL_SEARCH_NAME)) registry.register(toolSearchTool as unknown as ToolDef)
  for (const t of syntheticMcpTools(opts.mcpServers, opts.toolsPerServer)) registry.register(t)

  const prev = process.env.MIRA_TOOL_SEARCH
  const rows: SurfaceRow[] = []
  try {
    const all = registry.toAISDKTools() as Surface
    const builtinOnly = Object.fromEntries(
      Object.entries(all).filter(([n]) => !n.startsWith('mcp__')),
    )
    rows.push({ label: 'built-ins only', ...surfaceTokens(builtinOnly) })
    rows.push({ label: 'built-ins + all MCP schemas (today)', ...surfaceTokens(all) })

    process.env.MIRA_TOOL_SEARCH = '1'
    const sid = 'bench-session'
    rows.push({
      label: 'tool_search on, nothing loaded',
      ...surfaceTokens(registry.applyToolSearch(all, sid, null)),
    })

    registry.searchDeferred('server0 action', opts.loadedAfterSearch, sid, null)
    rows.push({
      label: `tool_search on, ${opts.loadedAfterSearch} loaded on demand`,
      ...surfaceTokens(registry.applyToolSearch(all, sid, null)),
    })

    const wf = registry.optInToolDefs(['run_workflow']) as Surface
    if (Object.keys(wf).length > 0)
      rows.push({ label: 'run_workflow definition alone', ...surfaceTokens(wf) })
  } finally {
    if (prev === undefined) delete process.env.MIRA_TOOL_SEARCH
    else process.env.MIRA_TOOL_SEARCH = prev
  }

  return {
    kind: 'measured-offline',
    estimator: 'chars/4',
    rows,
    notMeasured: [
      'task accuracy or tool-selection quality with deferral',
      'real model turn counts, latency, or dollar cost',
      'whether a model writes correct run_workflow scripts',
      'container start-up overhead (never run against a real Docker/Podman yet)',
    ],
  }
}

/** MODELED, not measured: model round-trips for N dependent-free tool calls. */
export function modelTurns(toolCalls: number): {
  sequential: number
  workflow: number
  label: 'modeled'
} {
  // sequential: one model turn per call (+1 to answer); workflow: one turn to write the
  // script (+1 to answer), calls run inside the container. Ignores retries and parallel
  // tool calls, both of which narrow the gap in practice.
  return { sequential: toolCalls + 1, workflow: 2, label: 'modeled' }
}

export function formatReport(r: SurfaceReport, calls: number[] = [3, 10, 30]): string {
  const base = r.rows.find((x) => x.label.startsWith('built-ins + all'))?.tokens ?? 0
  const lines = [`Tool surface (${r.kind}, tokens ~ ${r.estimator})`, '']
  for (const row of r.rows) {
    const pct =
      base && row.label !== 'run_workflow definition alone'
        ? ` (${Math.round((row.tokens / base) * 100)}% of today)`
        : ''
    lines.push(
      `  ${row.label.padEnd(44)} ${String(row.tools).padStart(4)} tools  ${String(row.tokens).padStart(7)} tokens${pct}`,
    )
  }
  lines.push('', 'Model turns (MODELED, arithmetic only):')
  for (const n of calls) {
    const m = modelTurns(n)
    lines.push(
      `  ${String(n).padStart(3)} independent reads: sequential ${m.sequential} turns vs workflow ${m.workflow}`,
    )
  }
  lines.push('', 'Not measured:', ...r.notMeasured.map((x) => `  - ${x}`))
  return lines.join('\n')
}
