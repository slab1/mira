/**
 * Built-in zero-key Offline Mode (`offline/mira-local`).
 *
 * Provides fast, deterministic, low-memory local responses when no cloud API key
 * is configured and the user selects Offline Mode (or opts in via
 * `MIRA_OFFLINE_FALLBACK=1`). Never makes outbound cloud calls or loads heavy LLM weights.
 */

import { sharedKnowledge } from '../learning/knowledge.js'
import { SYSTEM_MEMORY_SCOPE } from '../memory/scope.js'
import { discoverLocalProviders } from '../gateway/models.js'
import { buildRegistry } from '../gateway/provider.js'
import { getConfig } from '../config/index.js'
import { routeOfflineIntent } from '../gateway/offline-pipeline.js'

export const OFFLINE_LOCAL_MODEL = 'offline/mira-local'

export function isOfflineLocalModel(model?: string | null): boolean {
  const clean = (model ?? '').trim().toLowerCase()
  return clean === OFFLINE_LOCAL_MODEL || clean.startsWith('offline/')
}

export async function generateOfflineReply(userText: string): Promise<string> {
  const text = userText.trim()
  const lower = text.toLowerCase()

  const configuredCloud: string[] = []
  try {
    const reg = buildRegistry(getConfig())
    for (const key of reg.keys()) {
      if (reg.hasKey(key)) configuredCloud.push(key)
    }
  } catch {
    // ignore config lookup errors in offline mode
  }

  let reachableLocal: Array<{ id: string; baseURL: string; models: string[] }> = []
  if (/status|local|ollama|lm ?studio|inkling|needle|colibri|provider|key|model|help/.test(lower)) {
    try {
      const discovered = await discoverLocalProviders({ timeoutMs: 300 })
      reachableLocal = discovered
        .filter((d) => d.reachable)
        .map((d) => ({
          id: d.id,
          baseURL: d.baseURL,
          models: d.models.slice(0, 5).map((m) => m.id),
        }))
    } catch {
      reachableLocal = []
    }
  }

  const routed = await routeOfflineIntent(text)
  const lines: string[] = ['**Offline Mode** (`offline/mira-local` — local fallback, no cloud API key used)', '']

  if (!text || routed.route === 'greeting' || /^(hi|hello|hey|yo|greetings|good (morning|afternoon|evening))\b/.test(lower)) {
    lines.push(
      'I am running in built-in Offline Mode right now. I can check local status, search saved memory, and help you connect a cloud API key or a local runtime like Ollama or LM Studio.',
      '',
      'Try asking: `status`, `local models`, `setup`, or `search <topic>`.',
    )
    return lines.join('\n')
  }

  if (/needle|inkling/.test(lower)) {
    lines.push(
      '- **Needle** (Cactus Compute, ~8–29 MB): ultra-tiny specialist edge model for tool calling, structured extraction, and embeddings on CPU — great as a lightweight router, not a general chat LLM.',
      '- **Inkling 2 Mini** (~26.4B MoE, 1M context, Apache 2.0): strong local conversational/coding model via Ollama (`ollama run inkling-2-mini`) or LM Studio, but requires **~11–20 GB disk / 32 GB+ RAM**, so run it on a workstation rather than inside a small 5 GB container.',
    )
    if (reachableLocal.length > 0) {
      lines.push(
        '',
        'Detected local runtimes right now: ' +
          reachableLocal.map((r) => `\`${r.id}\` (${r.models.join(', ') || r.baseURL})`).join('; '),
      )
    } else {
      lines.push('', 'No local Ollama or LM Studio server is reachable from this container right now.')
    }
    return lines.join('\n')
  }

  if (
    routed.route === 'status' ||
    routed.route === 'local_models' ||
    /\b(status|health|provider|providers|key|keys|setup|connect|help|local|model|models|ollama|lm ?studio|colibri)\b/.test(lower)
  ) {
    const memMB = Math.round(process.memoryUsage().rss / (1024 * 1024))
    lines.push(
      `- **Server memory (RSS):** ${memMB} MB`,
      `- **Configured keyed providers:** ${configuredCloud.length ? configuredCloud.map((p) => `\`${p}\``).join(', ') : 'none yet'}`,
      `- **Reachable local runtimes:** ${reachableLocal.length ? reachableLocal.map((r) => `\`${r.id}\` (${r.models.length} models)`).join(', ') : 'none detected'}`,
      '',
      '**Next steps for full AI responses:**',
      '1. Click **Connect API Key** in the top bar (or set `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `NVIDIA_API_KEY` in `.env`).',
      '2. Or run a local OpenAI-compatible server such as **Ollama** (`http://127.0.0.1:11434/v1`) or **LM Studio** (`http://127.0.0.1:1234/v1`).',
      '3. For Colibri, set `MIRA_COLIBRI_ENABLED=1` and `COLI_BASE_URL` (defaults to `http://127.0.0.1:8088/v1` to avoid port `8000` conflicts).',
    )
    return lines.join('\n')
  }

  // Search local KnowledgeBase / memory safely (bounded, zero recursion)
  const kb = sharedKnowledge()
  const query = text.replace(/^(search|find|lookup|memory)\s+/i, '').trim() || text
  if (kb) {
    try {
      const hits = await kb.retrieve({ query, limit: 4 }, SYSTEM_MEMORY_SCOPE)
      if (hits.length > 0) {
        lines.push(`Found **${hits.length}** matching item(s) in local memory for "${query}":`, '')
        for (const h of hits) {
          lines.push(`- **${h.title || h.tier}**: ${h.content.slice(0, 180)}`)
        }
        lines.push('', '_Connect a provider API key or local Ollama/LM Studio model for full conversational answers._')
        return lines.join('\n')
      }
    } catch {
      // fall through to generic offline reply
    }
  }

  lines.push(
    `I received: "${text.slice(0, 200)}"`,
    '',
    'No cloud API key or local LLM runtime is active, so I cannot generate a full model answer yet. You can:',
    '- Click **Connect API Key** to add `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `NVIDIA_API_KEY`.',
    '- Connect a local runtime (Ollama or LM Studio) on a machine with sufficient RAM.',
    '- Ask `status`, `local models`, `inkling`, `needle`, or `search <topic>` right here offline.',
  )
  return lines.join('\n')
}
