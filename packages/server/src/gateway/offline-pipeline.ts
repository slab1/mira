/**
 * Gateway — Coordinated Lightweight Offline Model Pipeline (20–208 MB)
 *
 * Coordinates multiple tiny specialist models working together on a single task:
 *   Stage 1 (Router):   Semantic intent & tool routing via tiny embedder
 *                       (20–70 MB, e.g. bge-micro-v2 / arctic-embed-xs) with
 *                       deterministic lexical fallback. Narrows available tools
 *                       to 3–5 relevant entries to prevent attention dilution.
 *   Stage 2 (Retrieve): Hybrid BM25-style lexical + dense vector retrieval fused
 *                       via Reciprocal Rank Fusion (RRF), followed by optional
 *                       cross-encoder reranking (or token-coverage cross-score).
 *   Stage 3 (SLM):      Flat, shallow `json_schema`-constrained execution on a
 *                       loopback micro-SLM (135M–360M, e.g. SmolLM2-135M /
 *                       LFM2-350M / Granite-4.0-H-350M) with strict schema
 *                       validation and deterministic fallback.
 *
 * Security invariants:
 *   - Strictly loopback-only HTTP endpoints (`127.0.0.1`, `localhost`, `::1`).
 *   - Bounded timeouts, input sizes, and candidate counts.
 *   - Never claims a neural model ran when a deterministic fallback was used.
 */

import type { MiraDB } from '../storage/db.js'

export type OfflineTaskMode = 'route_action' | 'classify' | 'extract' | 'compact'

export interface OfflineRouteDefinition {
  id: string
  description: string
  utterances: readonly string[]
  keywords: readonly string[]
  scopedTools: readonly string[]
  defaultSlot: 'embed' | 'classify' | 'extract' | 'compact' | 'chat'
}

export interface OfflinePipelineCandidate {
  id: string
  title?: string
  content: string
}

export interface OfflineRankedCandidate extends OfflinePipelineCandidate {
  score: number
  lexicalScore: number
  vectorScore: number | null
  rerankScore: number
}

export interface OfflineRouteResult {
  route: string
  confidence: number
  scopedTools: string[]
  defaultSlot: OfflineRouteDefinition['defaultSlot']
  method: 'embedding' | 'lexical-fallback'
  modelUsed: string | null
  candidates: Array<{ route: string; score: number }>
}

export interface OfflineStageTrace {
  stage: 'route' | 'retrieve' | 'rerank' | 'slm'
  method: string
  model: string | null
  durationMs: number
  fallbackUsed: boolean
  detail: string
}

export interface CoordinatedTaskRequest {
  query: string
  mode?: OfflineTaskMode
  candidates?: readonly OfflinePipelineCandidate[]
  topK?: number
  /** Optional labels for `classify` mode (kept flat for tiny SLMs). */
  labels?: readonly string[]
  /** Optional flat string fields for `extract` mode. */
  fields?: readonly string[]
  /** Confidence threshold for embedding router before falling back to lexical. */
  routeThreshold?: number
}

export interface CoordinatedStructuredOutput {
  intent: string
  label?: string
  selectedTool?: string | null
  extracted?: Record<string, string>
  summary: string
  confidence: number
}

export interface CoordinatedPipelineResult {
  ok: true
  mode: OfflineTaskMode
  selectedRoute: OfflineRouteResult
  scopedTools: string[]
  topContext: OfflineRankedCandidate[]
  structuredOutput: CoordinatedStructuredOutput
  modelsUsed: string[]
  fallbackUsed: boolean
  escalationRecommended: boolean
  escalationReason?: string
  totalLatencyMs: number
  stages: OfflineStageTrace[]
}

export interface LoopbackEmbedderEndpoint {
  baseURL: string
  model: string
}

export interface LoopbackSlmEndpoint {
  baseURL: string
  model: string
  maxTokens?: number
  timeoutMs?: number
}

export interface LoopbackRerankerEndpoint {
  baseURL: string
  model: string
  timeoutMs?: number
}

export interface OfflinePipelineDeps {
  fetchFn?: typeof fetch
  embedder?: LoopbackEmbedderEndpoint
  reranker?: LoopbackRerankerEndpoint
  slm?: LoopbackSlmEndpoint
  /** Optional in-process embedder hook (e.g. ONNX/Model2Vec or unit tests). */
  embedTextsFn?: (texts: string[]) => Promise<number[][]>
  /** Optional in-process reranker hook (e.g. FlashRank ONNX or unit tests). */
  rerankFn?: (query: string, documents: string[]) => Promise<number[]>
  /** Optional direct SLM completion hook for tests or local runners. */
  slmCompleteJsonFn?: (prompt: {
    system: string
    user: string
    schema: Record<string, unknown>
    schemaName: string
  }) => Promise<Record<string, unknown>>
  routes?: readonly OfflineRouteDefinition[]
  /** Optional SQLite DB to persist route anchor embeddings across restarts. */
  db?: MiraDB
  /** Below this confidence score, mark escalationRecommended: true. Default 0.45. */
  escalationThreshold?: number
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MAX_QUERY_LEN = 2_000
const MAX_CANDIDATES = 100
const MAX_CANDIDATE_CHARS = 2_000
const RRF_K = 60
const DEFAULT_ROUTE_THRESHOLD = 0.25

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'i',
  'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'please', 'the', 'this',
  'to', 'want', 'what', 'with', 'you', 'your',
])

export const DEFAULT_OFFLINE_ROUTES: readonly OfflineRouteDefinition[] = [
  {
    id: 'greeting',
    description: 'Simple greeting or conversation opener',
    utterances: ['hello', 'hi there', 'hey mira', 'good morning', 'good evening'],
    keywords: ['hi', 'hello', 'hey', 'yo', 'greetings', 'morning', 'afternoon', 'evening'],
    scopedTools: [],
    defaultSlot: 'chat',
  },
  {
    id: 'status',
    description: 'Check server health, memory usage, API keys, or provider readiness',
    utterances: ['server status', 'check health', 'are providers connected', 'memory usage', 'setup api key'],
    keywords: ['status', 'health', 'rss', 'memory', 'provider', 'providers', 'key', 'keys', 'setup', 'connect'],
    scopedTools: ['diagnose'],
    defaultSlot: 'classify',
  },
  {
    id: 'local_models',
    description: 'Inspect offline models, GGUF files, Ollama, LM Studio, or local runtimes',
    utterances: ['show local models', 'offline model status', 'check ollama', 'which gguf models are installed', 'needle or inkling'],
    keywords: ['local', 'offline', 'model', 'models', 'ollama', 'lmstudio', 'gguf', 'colibri', 'needle', 'inkling', 'runtime'],
    scopedTools: ['list_files'],
    defaultSlot: 'classify',
  },
  {
    id: 'search',
    description: 'Search saved memory, knowledge base, notes, or codebase text',
    utterances: ['search memory for', 'find in codebase', 'lookup notes about', 'where is this implemented'],
    keywords: ['search', 'find', 'lookup', 'grep', 'where', 'locate', 'memory', 'notes'],
    scopedTools: ['grep', 'glob', 'memory_search'],
    defaultSlot: 'embed',
  },
  {
    id: 'read_file',
    description: 'Inspect or read a specific file, symbol, or config',
    utterances: ['read file contents', 'open config file', 'show me this function', 'inspect source file'],
    keywords: ['read', 'open', 'view', 'show', 'file', 'config', 'inspect'],
    scopedTools: ['read', 'glob', 'lsp'],
    defaultSlot: 'extract',
  },
  {
    id: 'code_edit',
    description: 'Fix a bug, modify code, refactor a function, or apply a patch',
    utterances: ['fix this error', 'edit the function', 'patch the bug', 'update this code', 'implement feature'],
    keywords: ['fix', 'edit', 'patch', 'bug', 'error', 'implement', 'refactor', 'update', 'change', 'code'],
    scopedTools: ['read', 'grep', 'edit', 'diagnose'],
    defaultSlot: 'chat',
  },
  {
    id: 'diagnose',
    description: 'Run tests, typechecks, linters, or build verification',
    utterances: ['run tests', 'check typescript errors', 'lint the repo', 'verify the build'],
    keywords: ['test', 'tests', 'tsc', 'typecheck', 'lint', 'eslint', 'build', 'diagnose', 'compile'],
    scopedTools: ['diagnose', 'read', 'grep'],
    defaultSlot: 'classify',
  },
  {
    id: 'compact',
    description: 'Summarize, compress, or condense transcripts, logs, or long notes',
    utterances: ['summarize this thread', 'compact conversation', 'condense these logs', 'tldr summary'],
    keywords: ['summarize', 'summary', 'compact', 'condense', 'compress', 'tldr', 'brief', 'recap'],
    scopedTools: ['read'],
    defaultSlot: 'compact',
  },
  {
    id: 'extract',
    description: 'Extract structured JSON fields, entities, dates, paths, or values from text',
    utterances: ['extract fields from text', 'parse into json', 'pull out names and emails', 'structure this log'],
    keywords: ['extract', 'parse', 'json', 'fields', 'entities', 'emails', 'dates', 'structured'],
    scopedTools: ['read'],
    defaultSlot: 'extract',
  },
  {
    id: 'classify',
    description: 'Categorize, triage, label, or score priority/risk of an item',
    utterances: ['classify this issue', 'triage error severity', 'label this message', 'is this urgent'],
    keywords: ['classify', 'triage', 'label', 'category', 'priority', 'severity', 'risk', 'urgent'],
    scopedTools: [],
    defaultSlot: 'classify',
  },
  {
    id: 'help',
    description: 'Ask what commands or offline capabilities are available',
    utterances: ['help me', 'what can you do offline', 'list commands', 'available capabilities'],
    keywords: ['help', 'commands', 'capabilities', 'usage'],
    scopedTools: [],
    defaultSlot: 'chat',
  },
]

export function assertLoopbackEndpoint(rawUrl: string): URL {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported protocol for local endpoint: ${parsed.protocol}`)
  }
  const host = parsed.hostname.toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`refusing non-loopback offline endpoint host: ${host}`)
  }
  return parsed
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom > 0 ? dot / denom : 0
}

function computeBm25LikeScore(queryTokens: string[], docText: string, avgDocLen: number): number {
  if (queryTokens.length === 0) return 0
  const docTokens = tokenize(docText)
  if (docTokens.length === 0) return 0
  const freqs = new Map<string, number>()
  for (const tok of docTokens) {
    freqs.set(tok, (freqs.get(tok) ?? 0) + 1)
  }
  const lowerDoc = docText.toLowerCase()
  const k1 = 1.2
  const b = 0.75
  const dl = docTokens.length
  let score = 0
  for (const q of new Set(queryTokens)) {
    const tf = freqs.get(q) ?? 0
    if (tf > 0) {
      const denom = tf + k1 * (1 - b + b * (dl / Math.max(1, avgDocLen)))
      score += (tf * (k1 + 1)) / denom
    } else if (q.length >= 3 && lowerDoc.includes(q)) {
      score += 0.35
    }
  }
  return Number(score.toFixed(4))
}

function computeLexicalRerankScore(query: string, queryTokens: string[], docText: string): number {
  if (queryTokens.length === 0) return 0
  const lowerDoc = docText.toLowerCase()
  const lowerQuery = query.trim().toLowerCase()
  const uniqueQ = [...new Set(queryTokens)]
  let matched = 0
  const positions: number[] = []
  for (const tok of uniqueQ) {
    const idx = lowerDoc.indexOf(tok)
    if (idx !== -1) {
      matched++
      positions.push(idx)
    }
  }
  const coverage = matched / uniqueQ.length
  const exactPhraseBonus = lowerQuery.length >= 4 && lowerDoc.includes(lowerQuery) ? 0.35 : 0
  let proximityBonus = 0
  if (positions.length >= 2) {
    positions.sort((a, b) => a - b)
    const span = positions[positions.length - 1] - positions[0]
    proximityBonus = span <= 60 ? 0.2 : span <= 160 ? 0.1 : 0
  }
  return Number(Math.min(1, coverage * 0.65 + exactPhraseBonus + proximityBonus).toFixed(4))
}

function scoreRouteLexically(query: string, route: OfflineRouteDefinition): number {
  const lower = query.toLowerCase()
  const tokens = new Set(tokenize(query))
  let score = 0
  for (const kw of route.keywords) {
    if (kw.includes(' ')) {
      if (lower.includes(kw)) score += 1.4
    } else if (tokens.has(kw)) {
      score += 1.0
    } else if (kw.length >= 4 && lower.includes(kw)) {
      score += 0.5
    }
  }
  for (const utt of route.utterances) {
    if (lower.includes(utt)) score += 1.6
  }
  // Normalize roughly into [0, 1]
  return Number((score / (score + 1.5)).toFixed(4))
}

// Memoized route anchor embeddings keyed by endpoint+model+route-ids
const routeEmbeddingCache = new Map<string, Map<string, number[]>>()

function loadRouteEmbeddingsFromDb(db: MiraDB | undefined, cacheKey: string): Map<string, number[]> | null {
  if (!db?.sqlite) return null
  try {
    db.sqlite.exec(
      'CREATE TABLE IF NOT EXISTS offline_route_embeddings (cache_key TEXT PRIMARY KEY, vectors_json TEXT NOT NULL, updated_at INTEGER NOT NULL)',
    )
    const row = db.sqlite
      .prepare('SELECT vectors_json FROM offline_route_embeddings WHERE cache_key = ?')
      .get(cacheKey) as { vectors_json: string } | undefined
    if (!row) return null
    const parsed = JSON.parse(row.vectors_json) as Record<string, number[]>
    const map = new Map<string, number[]>()
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v) && v.length > 0) map.set(k, v)
    }
    return map.size > 0 ? map : null
  } catch {
    return null
  }
}

function saveRouteEmbeddingsToDb(
  db: MiraDB | undefined,
  cacheKey: string,
  vectors: Map<string, number[]>,
): void {
  if (!db?.sqlite) return
  try {
    db.sqlite.exec(
      'CREATE TABLE IF NOT EXISTS offline_route_embeddings (cache_key TEXT PRIMARY KEY, vectors_json TEXT NOT NULL, updated_at INTEGER NOT NULL)',
    )
    const obj: Record<string, number[]> = {}
    for (const [k, v] of vectors.entries()) obj[k] = v
    db.sqlite
      .prepare(
        'INSERT OR REPLACE INTO offline_route_embeddings (cache_key, vectors_json, updated_at) VALUES (?, ?, ?)',
      )
      .run(cacheKey, JSON.stringify(obj), Date.now())
  } catch {
    // non-fatal cache write error
  }
}

/**
 * Optionally load an in-process ONNX embedder via `@huggingface/transformers` if
 * installed in the environment. Returns null honestly when unavailable — never
 * fabricates embeddings.
 */
export async function tryLoadInProcessOnnxEmbedder(
  modelId = 'Xenova/all-MiniLM-L6-v2',
): Promise<((texts: string[]) => Promise<number[][]>) | null> {
  try {
    const modName = '@huggingface/transformers'
    const mod = (await import(/* @vite-ignore */ modName)) as {
      pipeline?: (task: string, model: string) => Promise<(input: string[], opts: Record<string, unknown>) => Promise<{ tolist: () => number[][] }>>
    }
    if (typeof mod?.pipeline !== 'function') return null
    const extractor = await mod.pipeline('feature-extraction', modelId)
    return async (texts: string[]) => {
      const out = await extractor(texts, { pooling: 'mean', normalize: true })
      return out.tolist()
    }
  } catch {
    return null
  }
}

async function embedTexts(
  texts: string[],
  deps: OfflinePipelineDeps,
): Promise<{ vectors: number[][]; model: string } | null> {
  if (texts.length === 0) return null
  if (deps.embedTextsFn) {
    const vectors = await deps.embedTextsFn(texts)
    return { vectors, model: deps.embedder?.model ?? 'in-process-embedder' }
  }
  if (!deps.embedder) return null
  try {
    const base = assertLoopbackEndpoint(deps.embedder.baseURL).toString().replace(/\/+$/, '')
    const url = base.endsWith('/v1') ? `${base}/embeddings` : `${base}/v1/embeddings`
    const fetchFn = deps.fetchFn ?? fetch
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: deps.embedder.model, input: texts }),
      signal: AbortSignal.timeout(1_200),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { data?: Array<{ embedding?: number[]; index?: number }> }
    if (!Array.isArray(body.data) || body.data.length !== texts.length) return null
    const ordered = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    const vectors = ordered.map((d) => d.embedding ?? [])
    if (vectors.some((v) => v.length === 0)) return null
    return { vectors, model: deps.embedder.model }
  } catch {
    return null
  }
}

async function rerankDocuments(
  query: string,
  docs: string[],
  deps: OfflinePipelineDeps,
): Promise<{ scores: number[]; model: string; method: 'cross-encoder' | 'lexical-rerank' }> {
  if (docs.length === 0) {
    return { scores: [], model: 'lexical-rerank', method: 'lexical-rerank' }
  }
  if (deps.rerankFn) {
    try {
      const scores = await deps.rerankFn(query, docs)
      if (scores.length === docs.length) {
        return {
          scores: scores.map((s) => Number(s)),
          model: deps.reranker?.model ?? 'in-process-reranker',
          method: 'cross-encoder',
        }
      }
    } catch {
      // fall through to lexical rerank
    }
  }
  if (deps.reranker) {
    try {
      const base = assertLoopbackEndpoint(deps.reranker.baseURL).toString().replace(/\/+$/, '')
      const url = `${base}/v1/rerank`
      const fetchFn = deps.fetchFn ?? fetch
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: deps.reranker.model, query, documents: docs }),
        signal: AbortSignal.timeout(deps.reranker.timeoutMs ?? 1_500),
      })
      if (res.ok) {
        const body = (await res.json()) as {
          results?: Array<{ index: number; relevance_score: number }>
        }
        if (Array.isArray(body.results) && body.results.length === docs.length) {
          const out = new Array<number>(docs.length).fill(0)
          for (const r of body.results) {
            if (r.index >= 0 && r.index < docs.length) out[r.index] = r.relevance_score
          }
          return { scores: out, model: deps.reranker.model, method: 'cross-encoder' }
        }
      }
    } catch {
      // fall through to lexical rerank
    }
  }
  const qTokens = tokenize(query)
  return {
    scores: docs.map((d) => computeLexicalRerankScore(query, qTokens, d)),
    model: 'lexical-rerank',
    method: 'lexical-rerank',
  }
}

/**
 * Stage 1: Route user intent & narrow tool schemas via semantic embeddings
 * (falling back cleanly to deterministic lexical scoring when offline).
 */
export async function routeOfflineIntent(
  query: string,
  deps: OfflinePipelineDeps = {},
  opts?: { threshold?: number },
): Promise<OfflineRouteResult> {
  const routes = deps.routes ?? DEFAULT_OFFLINE_ROUTES
  const threshold = opts?.threshold ?? DEFAULT_ROUTE_THRESHOLD
  const clean = query.trim().slice(0, MAX_QUERY_LEN)

  const canTryEmbedding = Boolean(deps.embedTextsFn || deps.embedder)
  if (clean && canTryEmbedding) {
    const cacheKey = `${deps.embedder?.baseURL ?? 'in-process'}|${deps.embedder?.model ?? 'fn'}|${routes.map((r) => r.id).join(',')}`
    let routeVectors = !deps.embedTextsFn ? routeEmbeddingCache.get(cacheKey) : undefined
    if (!routeVectors && !deps.embedTextsFn && deps.db) {
      const persisted = loadRouteEmbeddingsFromDb(deps.db, cacheKey)
      if (persisted && persisted.size === routes.length) {
        routeVectors = persisted
        routeEmbeddingCache.set(cacheKey, persisted)
      }
    }
    if (!routeVectors) {
      const anchors = routes.map((r) => `${r.id}: ${r.description}. Examples: ${r.utterances.join('; ')}`)
      const embeddedAnchors = await embedTexts(anchors, deps)
      if (embeddedAnchors) {
        routeVectors = new Map<string, number[]>()
        routes.forEach((r, idx) => routeVectors!.set(r.id, embeddedAnchors.vectors[idx]))
        // Do not cache custom test closures permanently if routes repeat with different embeddings
        if (!deps.embedTextsFn) {
          routeEmbeddingCache.set(cacheKey, routeVectors)
          saveRouteEmbeddingsToDb(deps.db, cacheKey, routeVectors)
        }
      }
    }

    if (routeVectors) {
      const embeddedQuery = await embedTexts([clean], deps)
      if (embeddedQuery) {
        const qVec = embeddedQuery.vectors[0]
        const scored = routes
          .map((r) => ({
            route: r,
            score: Number(cosineSimilarity(qVec, routeVectors!.get(r.id) ?? []).toFixed(4)),
          }))
          .sort((a, b) => b.score - a.score)
        const best = scored[0]
        if (best && best.score >= threshold) {
          return {
            route: best.route.id,
            confidence: Math.max(0, Math.min(1, best.score)),
            scopedTools: [...best.route.scopedTools],
            defaultSlot: best.route.defaultSlot,
            method: 'embedding',
            modelUsed: embeddedQuery.model,
            candidates: scored.slice(0, 4).map((s) => ({ route: s.route.id, score: s.score })),
          }
        }
      }
    }
  }

  // Deterministic lexical fallback
  const lexical = routes
    .map((r) => ({ route: r, score: scoreRouteLexically(clean, r) }))
    .sort((a, b) => b.score - a.score)
  const top = lexical[0]
  const fallbackRoute = top && top.score > 0 ? top.route : routes.find((r) => r.id === 'help') ?? routes[0]
  return {
    route: fallbackRoute.id,
    confidence: top && top.score > 0 ? top.score : 0.1,
    scopedTools: [...fallbackRoute.scopedTools],
    defaultSlot: fallbackRoute.defaultSlot,
    method: 'lexical-fallback',
    modelUsed: null,
    candidates: lexical.slice(0, 4).map((s) => ({ route: s.route.id, score: s.score })),
  }
}

/**
 * Stage 2: Hybrid BM25-style lexical + dense vector retrieval (fused via RRF)
 * followed by lightweight reranking (cross-encoder hook/endpoint or lexical).
 */
export async function retrieveAndRerankContext(
  query: string,
  candidates: readonly OfflinePipelineCandidate[],
  deps: OfflinePipelineDeps = {},
  topK = 5,
): Promise<{
  ranked: OfflineRankedCandidate[]
  retrieveMethod: 'hybrid-rrf' | 'bm25-only'
  retrieveModel: string | null
  retrieveDurationMs: number
  rerankMethod: 'cross-encoder' | 'lexical-rerank'
  rerankModel: string
  rerankDurationMs: number
}> {
  const tRetrieveStart = Date.now()
  const bounded = candidates.slice(0, MAX_CANDIDATES).map((c) => ({
    id: c.id,
    title: c.title,
    content: c.content.slice(0, MAX_CANDIDATE_CHARS),
  }))
  if (bounded.length === 0) {
    return {
      ranked: [],
      retrieveMethod: 'bm25-only',
      retrieveModel: null,
      retrieveDurationMs: Date.now() - tRetrieveStart,
      rerankMethod: 'lexical-rerank',
      rerankModel: 'lexical-rerank',
      rerankDurationMs: 0,
    }
  }

  const qTokens = tokenize(query)
  const combinedTexts = bounded.map((c) => `${c.title ?? ''} ${c.content}`.trim())
  const avgDocLen =
    combinedTexts.reduce((acc, t) => acc + Math.max(1, tokenize(t).length), 0) / bounded.length
  const lexicalScores = combinedTexts.map((t) => computeBm25LikeScore(qTokens, t, avgDocLen))

  let vectorScores: Array<number | null> = bounded.map(() => null)
  let retrieveMethod: 'hybrid-rrf' | 'bm25-only' = 'bm25-only'
  let retrieveModel: string | null = null

  if (deps.embedTextsFn || deps.embedder) {
    const embedded = await embedTexts([query, ...combinedTexts], deps)
    if (embedded) {
      const qVec = embedded.vectors[0]
      vectorScores = combinedTexts.map((_, i) =>
        Number(cosineSimilarity(qVec, embedded.vectors[i + 1] ?? []).toFixed(4)),
      )
      retrieveMethod = 'hybrid-rrf'
      retrieveModel = embedded.model
    }
  }

  // Fuse lexical + vector rankings with Reciprocal Rank Fusion
  const lexOrder = bounded
    .map((_, i) => i)
    .sort((a, b) => lexicalScores[b] - lexicalScores[a])
  const vecOrder =
    retrieveMethod === 'hybrid-rrf'
      ? bounded.map((_, i) => i).sort((a, b) => (vectorScores[b] ?? -1) - (vectorScores[a] ?? -1))
      : []

  const rrfScores = new Array<number>(bounded.length).fill(0)
  lexOrder.forEach((docIdx, rank) => {
    rrfScores[docIdx] += 1 / (RRF_K + rank + 1)
  })
  vecOrder.forEach((docIdx, rank) => {
    rrfScores[docIdx] += 1 / (RRF_K + rank + 1)
  })

  const poolSize = Math.min(bounded.length, Math.max(topK * 3, 12))
  const poolIndices = bounded
    .map((_, i) => i)
    .sort((a, b) => rrfScores[b] - rrfScores[a])
    .slice(0, poolSize)

  const retrieveDurationMs = Date.now() - tRetrieveStart
  const tRerankStart = Date.now()
  const poolTexts = poolIndices.map((idx) => combinedTexts[idx])
  const reranked = await rerankDocuments(query, poolTexts, deps)
  const rerankDurationMs = Date.now() - tRerankStart

  const ranked = poolIndices
    .map((docIdx, poolPos) => {
      const rScore = reranked.scores[poolPos] ?? 0
      // Combine normalized RRF stability with reranker relevance
      const fused = Number((rrfScores[docIdx] * 10 + rScore * 0.8).toFixed(4))
      return {
        ...bounded[docIdx],
        score: fused,
        lexicalScore: lexicalScores[docIdx],
        vectorScore: vectorScores[docIdx],
        rerankScore: Number(rScore.toFixed(4)),
      }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(topK, 20)))

  return {
    ranked,
    retrieveMethod,
    retrieveModel,
    retrieveDurationMs,
    rerankMethod: reranked.method,
    rerankModel: reranked.model,
    rerankDurationMs,
  }
}

/** Build a shallow, flat JSON schema suited for 135M–360M micro-SLMs. */
export function buildFlatTaskSchema(
  mode: OfflineTaskMode,
  opts?: {
    allowedTools?: readonly string[]
    labels?: readonly string[]
    fields?: readonly string[]
  },
): { name: string; schema: Record<string, unknown> } {
  if (mode === 'classify') {
    const labels = (opts?.labels?.length ? opts.labels : ['low', 'medium', 'high']).slice(0, 8)
    return {
      name: 'mira_micro_classify',
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'summary'],
        properties: {
          label: { type: 'string', enum: labels },
          summary: { type: 'string' },
        },
      },
    }
  }
  if (mode === 'extract') {
    const fields = (opts?.fields?.length ? opts.fields : ['subject', 'target']).slice(0, 6)
    const props: Record<string, unknown> = { summary: { type: 'string' } }
    for (const f of fields) {
      if (/^[a-zA-Z0-9_]{1,32}$/.test(f)) {
        props[f] = { type: 'string' }
      }
    }
    return {
      name: 'mira_micro_extract',
      schema: {
        type: 'object',
        additionalProperties: false,
        required: Object.keys(props),
        properties: props,
      },
    }
  }
  if (mode === 'compact') {
    return {
      name: 'mira_micro_compact',
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: {
          summary: { type: 'string' },
        },
      },
    }
  }
  const tools = ['none', ...(opts?.allowedTools ?? []).slice(0, 5)]
  return {
    name: 'mira_micro_route_action',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['selectedTool', 'summary'],
      properties: {
        selectedTool: { type: 'string', enum: tools },
        summary: { type: 'string' },
      },
    },
  }
}

/** Validate parsed JSON strictly against flat schema constraints to catch SLM drift. */
function validateFlatJsonOutput(
  mode: OfflineTaskMode,
  raw: Record<string, unknown>,
  opts?: {
    allowedTools?: readonly string[]
    labels?: readonly string[]
    fields?: readonly string[]
  },
): CoordinatedStructuredOutput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 400) : ''
  if (!summary) return null

  if (mode === 'classify') {
    const allowed = new Set((opts?.labels?.length ? opts.labels : ['low', 'medium', 'high']).slice(0, 8))
    const label = typeof raw.label === 'string' ? raw.label.trim() : ''
    if (!allowed.has(label)) return null
    return { intent: 'classify', label, summary, confidence: 0.8 }
  }
  if (mode === 'extract') {
    const fields = (opts?.fields?.length ? opts.fields : ['subject', 'target']).slice(0, 6)
    const extracted: Record<string, string> = {}
    for (const f of fields) {
      if (typeof raw[f] === 'string') {
        extracted[f] = (raw[f] as string).trim().slice(0, 200)
      }
    }
    return { intent: 'extract', extracted, summary, confidence: 0.78 }
  }
  if (mode === 'compact') {
    return { intent: 'compact', summary, confidence: 0.78 }
  }
  const allowedTools = new Set(['none', ...(opts?.allowedTools ?? []).slice(0, 5)])
  const picked = typeof raw.selectedTool === 'string' ? raw.selectedTool.trim() : ''
  if (!allowedTools.has(picked)) return null
  return {
    intent: 'route_action',
    selectedTool: picked === 'none' ? null : picked,
    summary,
    confidence: 0.8,
  }
}

/**
 * Stage 3: Execute a flat grammar-constrained (`json_schema`) micro-SLM call.
 * Returns null if the SLM is unavailable or returns semantically invalid output.
 */
export async function runConstrainedMicroSlm(opts: {
  mode: OfflineTaskMode
  query: string
  route: OfflineRouteResult
  topContext: readonly OfflineRankedCandidate[]
  labels?: readonly string[]
  fields?: readonly string[]
  deps: OfflinePipelineDeps
}): Promise<{ output: CoordinatedStructuredOutput; model: string } | null> {
  const { mode, query, route, topContext, deps } = opts
  if (!deps.slmCompleteJsonFn && !deps.slm) return null

  const { name, schema } = buildFlatTaskSchema(mode, {
    allowedTools: route.scopedTools,
    labels: opts.labels,
    fields: opts.fields,
  })
  const contextText = topContext
    .slice(0, 3)
    .map((c, idx) => `[${idx + 1}] ${c.title ? `${c.title}: ` : ''}${c.content.slice(0, 260)}`)
    .join('\n')

  const system =
    'You are a compact structured assistant. Follow the JSON schema strictly. Keep summary to one short sentence.'
  const user = [
    `Task: ${mode}`,
    `Route: ${route.route}`,
    `Allowed tools: ${route.scopedTools.join(', ') || 'none'}`,
    `Query: ${query.slice(0, 500)}`,
    contextText ? `Top context:\n${contextText}` : '',
  ]
    .filter(Boolean)
    .join('\n')

  try {
    let parsed: Record<string, unknown> | null = null
    let model = deps.slm?.model ?? 'in-process-slm'
    if (deps.slmCompleteJsonFn) {
      parsed = await deps.slmCompleteJsonFn({ system, user, schema, schemaName: name })
    } else if (deps.slm) {
      const base = assertLoopbackEndpoint(deps.slm.baseURL).toString().replace(/\/+$/, '')
      const url = base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`
      const fetchFn = deps.fetchFn ?? fetch
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: deps.slm.model,
          temperature: 0.1,
          max_tokens: Math.min(256, Math.max(32, deps.slm.maxTokens ?? 160)),
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: { name, strict: true, schema },
          },
        }),
        signal: AbortSignal.timeout(deps.slm.timeoutMs ?? 8_000),
      })
      if (!res.ok) return null
      const body = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>
      }
      const rawText = body.choices?.[0]?.message?.content?.trim() ?? ''
      if (!rawText) return null
      parsed = JSON.parse(rawText) as Record<string, unknown>
      model = deps.slm.model
    }
    if (!parsed) return null
    const validated = validateFlatJsonOutput(mode, parsed, {
      allowedTools: route.scopedTools,
      labels: opts.labels,
      fields: opts.fields,
    })
    if (!validated) return null
    return { output: validated, model }
  } catch {
    return null
  }
}

function buildDeterministicFallbackOutput(
  mode: OfflineTaskMode,
  query: string,
  route: OfflineRouteResult,
  topContext: readonly OfflineRankedCandidate[],
  opts?: { labels?: readonly string[]; fields?: readonly string[] },
): CoordinatedStructuredOutput {
  const topSnippet = topContext[0]?.content.slice(0, 140).replace(/\s+/g, ' ').trim()
  if (mode === 'classify') {
    const labels = opts?.labels?.length ? opts.labels : ['low', 'medium', 'high']
    const lower = query.toLowerCase()
    const picked =
      /urgent|critical|crash|security|error|fail/.test(lower) && labels.includes('high')
        ? 'high'
        : /warn|slow|retry|issue/.test(lower) && labels.includes('medium')
          ? 'medium'
          : labels[0]
    return {
      intent: 'classify',
      label: picked,
      summary: `Deterministic triage assigned "${picked}" for route "${route.route}".`,
      confidence: Math.min(0.65, Math.max(0.2, route.confidence)),
    }
  }
  if (mode === 'extract') {
    const fields = (opts?.fields?.length ? opts.fields : ['subject', 'target']).slice(0, 6)
    const extracted: Record<string, string> = {}
    for (const f of fields) {
      extracted[f] = f === 'target' && topContext[0]?.title ? topContext[0].title : query.slice(0, 80).trim()
    }
    return {
      intent: 'extract',
      extracted,
      summary: topSnippet
        ? `Matched "${topContext[0]?.title || topContext[0]?.id}": ${topSnippet}`
        : `Extracted deterministic placeholder fields for "${route.route}".`,
      confidence: Math.min(0.6, Math.max(0.2, route.confidence)),
    }
  }
  if (mode === 'compact') {
    const summary = topContext.length
      ? topContext
          .slice(0, 2)
          .map((c) => `${c.title ? `${c.title}: ` : ''}${c.content.slice(0, 100).replace(/\s+/g, ' ').trim()}`)
          .join(' | ')
      : query.slice(0, 180).trim()
    return {
      intent: 'compact',
      summary,
      confidence: topContext.length ? 0.65 : 0.4,
    }
  }
  return {
    intent: route.route,
    selectedTool: route.scopedTools[0] ?? null,
    summary: topSnippet
      ? `Routed to "${route.route}" (${route.scopedTools.slice(0, 2).join(', ') || 'direct reply'}). Top context: ${topSnippet}`
      : `Routed to "${route.route}" (${route.scopedTools.slice(0, 2).join(', ') || 'direct reply'}).`,
    confidence: route.confidence,
  }
}

/**
 * Stage 4: Coordinate embedder (route + retrieve) -> reranker -> micro-SLM on
 * one task with full per-stage trace and graceful deterministic fallbacks.
 */
export async function runCoordinatedOfflineTask(
  req: CoordinatedTaskRequest,
  deps: OfflinePipelineDeps = {},
): Promise<CoordinatedPipelineResult> {
  const startedAll = Date.now()
  const mode: OfflineTaskMode = req.mode ?? 'route_action'
  const query = req.query.trim().slice(0, MAX_QUERY_LEN)
  const topK = Math.max(1, Math.min(req.topK ?? 3, 10))
  const stages: OfflineStageTrace[] = []
  const modelsUsed = new Set<string>()

  // Stage 1: Semantic intent & scoped-tool routing
  const tRoute = Date.now()
  const selectedRoute = await routeOfflineIntent(query, deps, { threshold: req.routeThreshold })
  if (selectedRoute.modelUsed) modelsUsed.add(selectedRoute.modelUsed)
  stages.push({
    stage: 'route',
    method: selectedRoute.method,
    model: selectedRoute.modelUsed,
    durationMs: Date.now() - tRoute,
    fallbackUsed: selectedRoute.method !== 'embedding',
    detail: `route=${selectedRoute.route} conf=${selectedRoute.confidence.toFixed(2)} tools=[${selectedRoute.scopedTools.join(',')}]`,
  })

  // Stage 2: Hybrid retrieval + reranking
  const retrieved = await retrieveAndRerankContext(query, req.candidates ?? [], deps, topK)
  if (retrieved.retrieveModel) modelsUsed.add(retrieved.retrieveModel)
  if (retrieved.rerankMethod === 'cross-encoder') modelsUsed.add(retrieved.rerankModel)
  stages.push({
    stage: 'retrieve',
    method: retrieved.retrieveMethod,
    model: retrieved.retrieveModel,
    durationMs: retrieved.retrieveDurationMs,
    fallbackUsed: retrieved.retrieveMethod !== 'hybrid-rrf',
    detail: `candidates=${(req.candidates ?? []).length} kept=${retrieved.ranked.length}`,
  })
  stages.push({
    stage: 'rerank',
    method: retrieved.rerankMethod,
    model: retrieved.rerankModel,
    durationMs: retrieved.rerankDurationMs,
    fallbackUsed: retrieved.rerankMethod !== 'cross-encoder',
    detail: `topScore=${retrieved.ranked[0]?.rerankScore.toFixed(2) ?? '0.00'}`,
  })

  // Stage 3: Grammar-constrained micro-SLM execution
  const tSlm = Date.now()
  const slmResult = await runConstrainedMicroSlm({
    mode,
    query,
    route: selectedRoute,
    topContext: retrieved.ranked,
    labels: req.labels,
    fields: req.fields,
    deps,
  })
  let structuredOutput: CoordinatedStructuredOutput
  if (slmResult) {
    modelsUsed.add(slmResult.model)
    structuredOutput = slmResult.output
    stages.push({
      stage: 'slm',
      method: 'json-schema-slm',
      model: slmResult.model,
      durationMs: Date.now() - tSlm,
      fallbackUsed: false,
      detail: `intent=${structuredOutput.intent} tool=${structuredOutput.selectedTool ?? 'none'}`,
    })
  } else {
    structuredOutput = buildDeterministicFallbackOutput(mode, query, selectedRoute, retrieved.ranked, {
      labels: req.labels,
      fields: req.fields,
    })
    stages.push({
      stage: 'slm',
      method: 'deterministic-fallback',
      model: null,
      durationMs: Date.now() - tSlm,
      fallbackUsed: true,
      detail: 'SLM unavailable or output failed flat-schema validation',
    })
  }

  const fallbackUsed = stages.some((s) => s.fallbackUsed)
  const escalationThreshold = deps.escalationThreshold ?? 0.45
  const lowConfidence =
    selectedRoute.confidence < escalationThreshold || structuredOutput.confidence < escalationThreshold
  const escalationRecommended = lowConfidence || (fallbackUsed && selectedRoute.route === 'code_edit')
  const escalationReason = escalationRecommended
    ? lowConfidence
      ? `confidence below ${escalationThreshold} (route=${selectedRoute.confidence.toFixed(2)}, output=${structuredOutput.confidence.toFixed(2)})`
      : 'code edit task requires a larger local or cloud model'
    : undefined

  return {
    ok: true,
    mode,
    selectedRoute,
    scopedTools: selectedRoute.scopedTools,
    topContext: retrieved.ranked,
    structuredOutput,
    modelsUsed: [...modelsUsed],
    fallbackUsed,
    escalationRecommended,
    ...(escalationReason ? { escalationReason } : {}),
    totalLatencyMs: Date.now() - startedAll,
    stages,
  }
}

export interface OfflineEvalCase {
  id: string
  query: string
  expectedRoute: string
  mode?: OfflineTaskMode
  candidates?: readonly OfflinePipelineCandidate[]
  expectedTopCandidateId?: string
}

export interface OfflineEvalReport {
  totalCases: number
  routeAccuracy: number
  top3Recall: number
  schemaValidRate: number
  avgLatencyMs: number
  results: Array<{
    id: string
    routeOk: boolean
    predictedRoute: string
    expectedRoute: string
    retrievalOk: boolean | null
    fallbackUsed: boolean
    latencyMs: number
  }>
}

export const DEFAULT_OFFLINE_EVAL_CASES: readonly OfflineEvalCase[] = [
  { id: 'ev1', query: 'hello mira', expectedRoute: 'greeting' },
  { id: 'ev2', query: 'check server health and memory rss', expectedRoute: 'status' },
  { id: 'ev3', query: 'which local gguf models are installed', expectedRoute: 'local_models' },
  { id: 'ev4', query: 'is ollama running right now', expectedRoute: 'local_models' },
  {
    id: 'ev5',
    query: 'search memory for sqlite backup retention',
    expectedRoute: 'search',
    candidates: [
      { id: 'd1', title: 'Backups', content: 'SQLite WAL checkpoint and backup retention schedule.' },
      { id: 'd2', title: 'Themes', content: 'Dark mode CSS palette tokens.' },
      { id: 'd3', title: 'Fonts', content: 'Inter and JetBrains Mono font loading.' },
    ],
    expectedTopCandidateId: 'd1',
  },
  {
    id: 'ev6',
    query: 'find auth token verification in codebase',
    expectedRoute: 'search',
    candidates: [
      { id: 'a1', title: 'auth.ts', content: 'Verifies bearer token signature and role claims.' },
      { id: 'a2', title: 'chart.ts', content: 'Renders SVG bar chart axes.' },
    ],
    expectedTopCandidateId: 'a1',
  },
  { id: 'ev7', query: 'read the config file', expectedRoute: 'read_file' },
  { id: 'ev8', query: 'open and inspect auth.ts', expectedRoute: 'read_file' },
  { id: 'ev9', query: 'fix this failing error in login handler', expectedRoute: 'code_edit' },
  { id: 'ev10', query: 'patch the null check bug in parser', expectedRoute: 'code_edit' },
  { id: 'ev11', query: 'run unit tests and typescript typecheck', expectedRoute: 'diagnose' },
  { id: 'ev12', query: 'lint and compile the repo', expectedRoute: 'diagnose' },
  { id: 'ev13', query: 'summarize this long conversation transcript', expectedRoute: 'compact', mode: 'compact' },
  { id: 'ev14', query: 'give me a brief tldr recap', expectedRoute: 'compact', mode: 'compact' },
  { id: 'ev15', query: 'extract structured json fields from this log', expectedRoute: 'extract', mode: 'extract' },
  { id: 'ev16', query: 'parse out emails and dates into json', expectedRoute: 'extract', mode: 'extract' },
  { id: 'ev17', query: 'classify the severity and priority of this crash', expectedRoute: 'classify', mode: 'classify' },
  { id: 'ev18', query: 'triage whether this warning is urgent', expectedRoute: 'classify', mode: 'classify' },
  { id: 'ev19', query: 'what offline capabilities and commands are available help', expectedRoute: 'help' },
  { id: 'ev20', query: 'check configured api keys and provider status', expectedRoute: 'status' },
]

/** Run a lightweight offline evaluation harness against the coordinated pipeline. */
export async function runOfflineEvalSuite(
  cases: readonly OfflineEvalCase[] = DEFAULT_OFFLINE_EVAL_CASES,
  deps: OfflinePipelineDeps = {},
): Promise<OfflineEvalReport> {
  const results: OfflineEvalReport['results'] = []
  let routeHits = 0
  let retrievalTotal = 0
  let retrievalHits = 0
  let schemaValid = 0
  let totalLatency = 0

  for (const c of cases) {
    const out = await runCoordinatedOfflineTask(
      {
        query: c.query,
        mode: c.mode ?? 'route_action',
        candidates: c.candidates,
        topK: 3,
      },
      deps,
    )
    const routeOk = out.selectedRoute.route === c.expectedRoute
    if (routeOk) routeHits++
    let retrievalOk: boolean | null = null
    if (c.expectedTopCandidateId) {
      retrievalTotal++
      retrievalOk = out.topContext.slice(0, 3).some((d) => d.id === c.expectedTopCandidateId)
      if (retrievalOk) retrievalHits++
    }
    if (typeof out.structuredOutput.summary === 'string' && out.structuredOutput.summary.length > 0) {
      schemaValid++
    }
    totalLatency += out.totalLatencyMs
    results.push({
      id: c.id,
      routeOk,
      predictedRoute: out.selectedRoute.route,
      expectedRoute: c.expectedRoute,
      retrievalOk,
      fallbackUsed: out.fallbackUsed,
      latencyMs: out.totalLatencyMs,
    })
  }

  const total = Math.max(1, cases.length)
  return {
    totalCases: cases.length,
    routeAccuracy: Number((routeHits / total).toFixed(4)),
    top3Recall: retrievalTotal > 0 ? Number((retrievalHits / retrievalTotal).toFixed(4)) : 1,
    schemaValidRate: Number((schemaValid / total).toFixed(4)),
    avgLatencyMs: Number((totalLatency / total).toFixed(2)),
    results,
  }
}
