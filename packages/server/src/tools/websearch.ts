/**
 * Tools: websearch, webfetch, deep_research — Live Web & Grounded Research Capabilities
 * Uses Firecrawl / Tavily / Gemini Google Search grounding (`gemini-4-hydrogen`)
 * / DuckDuckGo fallback, plus sanitized Markdown extraction.
 */
import { z } from 'zod'
import { GoogleGenAI } from '@google/genai'
import type { ToolDef } from './registry.js'
import { sanitizeResearchContent } from '../evolution/research.js'
import { sanitizeWebContent, stripHiddenHtml } from '../guardrails/web-sanitizer.js'
import { sandboxUntrustedExternalData } from '../guardrails/untrusted-context.js'
import { expandApiKey, isRejectedAqKey, readMiraEnv } from '../providers/auth.js'
import { getConfig } from '../config/index.js'
import { evaluateIsolationPolicy } from '../workspace/isolation-policy.js'
import { resolveNetworkPolicy, validateOutboundAccess } from '../workspace/network-policy.js'
import { isBlockedFetchUrl } from '../guardrails/index.js'

const websearchSchema = z.object({
  query: z.string().describe('Search query'),
  count: z.number().optional().describe('Number of results (default 5, max 10)'),
})

interface SearchRow {
  title?: string
  url?: string
  description?: string
  content?: string
  metadata?: { title?: string; description?: string }
}

const invalidGeminiKeys = new Set<string>()
const cooledDownGeminiModels = new Map<string, number>()
const MODEL_COOLDOWN_MS = 5 * 60 * 1000
let ddgCooldownUntil = 0
const DDG_COOLDOWN_MS = 60 * 1000

export function __resetWebsearchCooldownForTest() {
  ddgCooldownUntil = 0
}

export function markInvalidGeminiKey(key: string | undefined | null) {
  const t = typeof key === 'string' ? key.trim() : ''
  if (t) invalidGeminiKeys.add(t)
}

export function isInvalidGeminiKey(key: string | undefined | null): boolean {
  const t = typeof key === 'string' ? key.trim() : ''
  return Boolean(t && invalidGeminiKeys.has(t))
}

export function markGeminiModelCooldown(model: string) {
  if (model) cooledDownGeminiModels.set(model, Date.now() + MODEL_COOLDOWN_MS)
}

export function isGeminiModelInCooldown(model: string): boolean {
  const until = cooledDownGeminiModels.get(model)
  if (!until) return false
  if (Date.now() > until) {
    cooledDownGeminiModels.delete(model)
    return false
  }
  return true
}

function isUsableGeminiApiKey(value: string | undefined | null): boolean {
  if (!value || typeof value !== 'string') return false
  const t = value.trim()
  return Boolean(
    t &&
    t !== '***' &&
    !t.includes('{env:') &&
    !isRejectedAqKey(t) &&
    !t.startsWith('__') &&
    !t.endsWith('__') &&
    !t.includes('AISTUDIO_SECRET') &&
    !invalidGeminiKeys.has(t),
  )
}

function resolveGeminiSearchKey(): string {
  const envMap = readMiraEnv()
  const cands = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    process.env.GOOGLE_API_KEY,
    envMap.GEMINI_API_KEY,
    envMap.GOOGLE_GENERATIVE_AI_API_KEY,
    envMap.GOOGLE_API_KEY,
  ]
  for (const c of cands) {
    if (isUsableGeminiApiKey(c)) return c!.trim()
  }
  try {
    const raw = getConfig().provider?.google?.options?.apiKey
    const expanded = expandApiKey(raw, 'google')
    for (const k of expanded) {
      if (isUsableGeminiApiKey(k)) return k.trim()
    }
  } catch {}
  return ''
}

function decodeHtmlAndXmlEntities(raw: string): string {
  let current = raw
  let previous: string
  do {
    previous = current
    current = current
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&#x27;|&#39;|&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#(\d+);/g, (_, dec) => {
        const code = Number(dec)
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : ''
      })
      .replace(/\s+/g, ' ')
      .trim()
  } while (current !== previous)
  return current
}

export function parseRssSearchItems(
  xml: string,
  maxItems: number,
): Array<{ title: string; url: string; snippet: string }> {
  const results: Array<{ title: string; url: string; snippet: string }> = []
  const seen = new Set<string>()
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi
  for (const m of xml.matchAll(itemRe)) {
    if (results.length >= maxItems) break
    const block = m[1] ?? ''
    const titleRaw = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''
    const linkRaw = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? ''
    const descRaw = block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? ''
    const title = decodeHtmlAndXmlEntities(titleRaw)
    const link = decodeHtmlAndXmlEntities(linkRaw)
    if (!title || !link) continue
    let cleanUrl: string
    try {
      const parsed = new URL(link)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      cleanUrl = parsed.toString()
    } catch {
      continue
    }
    if (seen.has(cleanUrl)) continue
    seen.add(cleanUrl)
    results.push({
      title,
      url: cleanUrl,
      snippet: sanitizeResearchContent(decodeHtmlAndXmlEntities(descRaw)),
    })
  }
  return results
}

export const websearchTool = {
  name: 'websearch',
  description:
    'Search the live web using Firecrawl, Tavily, Gemini Google Search grounding, or keyless live search fallbacks (Bing RSS, DuckDuckGo, Wikipedia, Google News). Returns titles, URLs, and sanitized snippets.',
  category: 'web',
  metadata: {
    riskLevel: 'low',
    sideEffect: 'read',
    isReadOnly: true,
    isIdempotent: true,
    timeoutMs: 60_000,
  },
  schema: websearchSchema,
  async execute({ query, count = 5 }, ctx) {
    if (ctx?.workspaceContext) {
      const ws = ctx.workspaceContext
      const isoPolicy = evaluateIsolationPolicy({
        executionProfile: ws.executionProfile,
        repositoryPath: ws.repositoryPath,
        trustClass: ws.trustClass,
        isMiraCoreDev: ws.isMiraCoreDev,
      })
      const netSpec = resolveNetworkPolicy({ mode: isoPolicy.networkMode })
      if (netSpec.mode === 'none') {
        throw new Error('Outbound network access blocked by workspace network policy')
      }
    }
    const count_ = Math.max(1, Math.min(Number.isFinite(count) ? Math.floor(count) : 5, 10))
    // 1. Firecrawl
    const firecrawlKey = process.env.FIRECRAWL_API_KEY
    if (firecrawlKey) {
      try {
        const res = await fetch('https://api.firecrawl.dev/v1/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firecrawlKey}` },
          body: JSON.stringify({ query, limit: count_ }),
          signal: AbortSignal.timeout(20_000),
        })
        if (res.ok) {
          const data = (await res.json()) as { data?: SearchRow[]; results?: SearchRow[] }
          const results = (data.data ?? data.results ?? []).slice(0, count_).map((r) => ({
            title: r.title ?? r.metadata?.title ?? r.url,
            url: r.url,
            snippet: sanitizeResearchContent(r.description ?? r.metadata?.description ?? ''),
          }))
          if (results.length) return { query, provider: 'firecrawl', results }
        }
      } catch {}
    }
    // 2. Tavily
    const tavilyKey = process.env.TAVILY_API_KEY
    if (tavilyKey) {
      try {
        const res = await fetch('https://api.tavily.com/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: tavilyKey, query, max_results: count_ }),
          signal: AbortSignal.timeout(20_000),
        })
        if (res.ok) {
          const data = (await res.json()) as { results?: SearchRow[] }
          const results = (data.results ?? []).slice(0, count_).map((r) => ({
            title: r.title,
            url: r.url,
            snippet: sanitizeResearchContent(r.content ?? ''),
          }))
          if (results.length) return { query, provider: 'tavily', results }
        }
      } catch {}
    }
    // 3. Gemini Live Google Search Grounding (server-side, v1beta + model fallback)
    const geminiKey = resolveGeminiSearchKey()
    if (geminiKey) {
      const ai = new GoogleGenAI({
        apiKey: geminiKey,
        httpOptions: { apiVersion: 'v1beta', headers: { 'User-Agent': 'aistudio-build' } },
      })
      const baseModels = ['gemini-4-hydrogen', 'gemini-2.5-flash', 'gemini-3-flash-preview']
      const candidates = [
        ...baseModels.filter((m) => !isGeminiModelInCooldown(m)),
        ...baseModels.filter((m) => isGeminiModelInCooldown(m)),
      ]
      for (const model of candidates) {
        try {
          const resp = await ai.models.generateContent({
            model,
            contents: `Search the web and summarize key verifiable facts for: ${query}`,
            config: { tools: [{ googleSearch: {} }] },
          })
          const chunks = resp.candidates?.[0]?.groundingMetadata?.groundingChunks ?? []
          const results = chunks
            .filter((c) => Boolean(c?.web?.uri))
            .slice(0, count_)
            .map((c) => ({
              title: c.web?.title ?? c.web?.uri ?? 'Web Source',
              url: c.web?.uri ?? '',
              snippet: '',
            }))
          if (results.length || resp.text) {
            return {
              query,
              provider: 'gemini-google-search',
              model,
              summary: sanitizeResearchContent(resp.text ?? ''),
              results,
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (/API_KEY_INVALID|API key not valid|PERMISSION_DENIED|403|401/i.test(msg)) {
            invalidGeminiKeys.add(geminiKey)
            break
          }
          if (
            /429|RESOURCE_EXHAUSTED|quota|404|NOT_FOUND|not found|no longer available/i.test(msg)
          ) {
            markGeminiModelCooldown(model)
            continue
          }
          break
        }
      }
    }
    // 4. Keyless fallback: DuckDuckGo HTML & Lite endpoints (skip while in CAPTCHA cooldown)
    const normalizeDdgHref = (rawHref: string): string | null => {
      let url = rawHref.replace(/&amp;/g, '&').trim()
      if (url.startsWith('//')) url = `https:${url}`
      const uddg = url.match(/[?&]uddg=([^&]+)/)
      if (uddg) {
        try {
          url = decodeURIComponent(uddg[1])
        } catch {}
      }
      try {
        const parsed = new URL(url)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
        if (/duckduckgo\.com$/i.test(parsed.hostname) && parsed.pathname.startsWith('/y.js'))
          return null
        return parsed.toString()
      } catch {
        return null
      }
    }

    const parseDdgHtml = (html: string): Array<{ title: string; url: string; snippet: string }> => {
      const results: Array<{ title: string; url: string; snippet: string }> = []
      const seen = new Set<string>()
      const anchorRe = /<a\b([^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi
      const matches = [...html.matchAll(anchorRe)]
      for (let i = 0; i < matches.length && results.length < count_; i++) {
        const m = matches[i]!
        const attrs = m[1] ?? ''
        const hrefMatch = attrs.match(/\bhref="([^"]+)"/i)
        if (!hrefMatch) continue
        const cleanUrl = normalizeDdgHref(hrefMatch[1]!)
        if (!cleanUrl || seen.has(cleanUrl)) continue
        const title = decodeHtmlAndXmlEntities(m[2] ?? '')
        if (!title) continue
        const start = (m.index ?? 0) + m[0].length
        const end = matches[i + 1]?.index ?? Math.min(html.length, start + 1800)
        const slice = html.slice(start, end)
        const snipMatch = slice.match(
          /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span|td)>/i,
        )
        seen.add(cleanUrl)
        results.push({
          title,
          url: cleanUrl,
          snippet: sanitizeResearchContent(decodeHtmlAndXmlEntities(snipMatch?.[1] ?? '')),
        })
      }
      return results
    }

    if (Date.now() >= ddgCooldownUntil) {
      try {
        const res = await fetch(
          `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
          {
            headers: {
              'User-Agent': 'Mozilla/5.0 (compatible; Mira/0.1; +https://mira.ai)',
              Accept: 'text/html,application/xhtml+xml',
            },
            signal: AbortSignal.timeout(12_000),
          },
        )
        if (res.status === 200) {
          const html = await res.text()
          const results = parseDdgHtml(html)
          if (results.length) return { query, provider: 'duckduckgo', results }
        } else if (res.status === 202 || res.status === 429 || res.status === 403) {
          ddgCooldownUntil = Date.now() + DDG_COOLDOWN_MS
        }
      } catch {}
    }

    if (Date.now() >= ddgCooldownUntil) {
      try {
        const res = await fetch(
          `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`,
          {
            headers: {
              'User-Agent': 'Mozilla/5.0 (compatible; Mira/0.1; +https://mira.ai)',
              Accept: 'text/html',
            },
            signal: AbortSignal.timeout(12_000),
          },
        )
        if (res.status === 200) {
          const html = await res.text()
          const results: Array<{ title: string; url: string; snippet: string }> = []
          const seen = new Set<string>()
          const linkRe = /<a\b([^>]*\bclass=['"][^'"]*result-link[^'"]*['"][^>]*)>([\s\S]*?)<\/a>/gi
          const matches = [...html.matchAll(linkRe)]
          for (let i = 0; i < matches.length && results.length < count_; i++) {
            const m = matches[i]!
            const hrefMatch = (m[1] ?? '').match(/\bhref=['"]([^'"]+)['"]/i)
            if (!hrefMatch) continue
            const cleanUrl = normalizeDdgHref(hrefMatch[1]!)
            if (!cleanUrl || seen.has(cleanUrl)) continue
            const title = decodeHtmlAndXmlEntities(m[2] ?? '')
            if (!title) continue
            const start = (m.index ?? 0) + m[0].length
            const end = matches[i + 1]?.index ?? Math.min(html.length, start + 1500)
            const snipMatch = html
              .slice(start, end)
              .match(/class=['"][^'"]*result-snippet[^'"]*['"][^>]*>([\s\S]*?)<\/td>/i)
            seen.add(cleanUrl)
            results.push({
              title,
              url: cleanUrl,
              snippet: sanitizeResearchContent(decodeHtmlAndXmlEntities(snipMatch?.[1] ?? '')),
            })
          }
          if (results.length) return { query, provider: 'duckduckgo-lite', results }
        } else if (res.status === 202 || res.status === 429 || res.status === 403) {
          ddgCooldownUntil = Date.now() + DDG_COOLDOWN_MS
        }
      } catch {}
    }

    // 5. Keyless Bing Web RSS fallback (no CAPTCHA, structured RSS XML)
    try {
      const res = await fetch(
        `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss&count=${count_}`,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; MiraResearch/1.0; +https://mira.ai)',
            Accept: 'application/rss+xml,application/xml,text/xml',
          },
          signal: AbortSignal.timeout(15_000),
        },
      )
      if (res.status === 200) {
        const xml = await res.text()
        const results = parseRssSearchItems(xml, count_)
        if (results.length) return { query, provider: 'bing-rss', results }
      }
    } catch {}

    // 6. Keyless Wikipedia Search API + DuckDuckGo Instant Answer API fallback
    const wikiAndDdgResults: Array<{ title: string; url: string; snippet: string }> = []
    const wikiSeen = new Set<string>()
    try {
      const res = await fetch(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=${count_}`,
        {
          headers: {
            'User-Agent': 'MiraResearch/1.0 (+https://mira.ai)',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(12_000),
        },
      )
      if (res.status === 200) {
        const data = (await res.json()) as {
          query?: { search?: Array<{ title?: string; snippet?: string }> }
        }
        for (const item of data.query?.search ?? []) {
          if (wikiAndDdgResults.length >= count_) break
          const title = (item.title ?? '').trim()
          if (!title) continue
          const url = `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`
          if (wikiSeen.has(url)) continue
          wikiSeen.add(url)
          wikiAndDdgResults.push({
            title,
            url,
            snippet: sanitizeResearchContent(decodeHtmlAndXmlEntities(item.snippet ?? '')),
          })
        }
      }
    } catch {}

    if (wikiAndDdgResults.length < count_) {
      try {
        const res = await fetch(
          `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
          {
            headers: {
              'User-Agent': 'MiraResearch/1.0 (+https://mira.ai)',
              Accept: 'application/json',
            },
            signal: AbortSignal.timeout(10_000),
          },
        )
        if (res.status === 200) {
          const data = (await res.json()) as {
            Heading?: string
            AbstractText?: string
            AbstractURL?: string
            RelatedTopics?: Array<{
              Text?: string
              FirstURL?: string
              Topics?: Array<{ Text?: string; FirstURL?: string }>
            }>
          }
          if (data.AbstractURL && data.AbstractText && !wikiSeen.has(data.AbstractURL)) {
            wikiSeen.add(data.AbstractURL)
            wikiAndDdgResults.push({
              title: data.Heading || data.AbstractURL,
              url: data.AbstractURL,
              snippet: sanitizeResearchContent(data.AbstractText),
            })
          }
          const flatTopics = (data.RelatedTopics ?? []).flatMap((t) => (t.Topics ? t.Topics : [t]))
          for (const topic of flatTopics) {
            if (wikiAndDdgResults.length >= count_) break
            if (!topic.FirstURL || !topic.Text || wikiSeen.has(topic.FirstURL)) continue
            wikiSeen.add(topic.FirstURL)
            wikiAndDdgResults.push({
              title: topic.Text.split(' - ')[0]?.slice(0, 120) || topic.FirstURL,
              url: topic.FirstURL,
              snippet: sanitizeResearchContent(topic.Text),
            })
          }
        }
      } catch {}
    }

    if (wikiAndDdgResults.length) {
      return { query, provider: 'wikipedia-ddg', results: wikiAndDdgResults.slice(0, count_) }
    }

    // 7. Keyless Google News RSS fallback
    try {
      const res = await fetch(
        `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`,
        {
          headers: {
            'User-Agent': 'MiraResearch/1.0 (+https://mira.ai)',
            Accept: 'application/rss+xml,application/xml,text/xml',
          },
          signal: AbortSignal.timeout(12_000),
        },
      )
      if (res.status === 200) {
        const xml = await res.text()
        const results = parseRssSearchItems(xml, count_)
        if (results.length) return { query, provider: 'google-news-rss', results }
      }
    } catch {}

    return {
      query,
      results: [],
      note: 'All configured and keyless web search providers returned no results or were unreachable for this query.',
    }
  },
} satisfies ToolDef<typeof websearchSchema>

const webfetchSchema = z.object({
  url: z.string().url().describe('URL to fetch'),
  extract: z
    .enum(['markdown', 'text', 'html'])
    .optional()
    .describe('Output format (default markdown)'),
  maxChars: z.number().optional().describe('Max chars (default 15000)'),
  sanitize: z.boolean().optional().describe('Strip untrusted injection patterns (default true)'),
})

function htmlToReadableMarkdown(html: string): string {
  const { cleaned } = stripHiddenHtml(html)
  return cleaned
    .replace(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => `\n${'#'.repeat(Number(lvl))} ${inner.replace(/<[^>]+>/g, '').trim()}\n`)
    .replace(
      /<li[^>]*>([\s\S]*?)<\/li>/gi,
      (_, inner) => `\n- ${inner.replace(/<[^>]+>/g, '').trim()}`,
    )
    .replace(
      /<p[^>]*>([\s\S]*?)<\/p>/gi,
      (_, inner) => `\n${inner.replace(/<[^>]+>/g, '').trim()}\n`,
    )
    .replace(
      /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
      (_, href, label) => `[${label.replace(/<[^>]+>/g, '').trim()}](${href})`,
    )
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function assertSafePublicHttpUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme: ${parsed.protocol}`)
  }
  const blocked = isBlockedFetchUrl(rawUrl)
  if (blocked) {
    throw new Error(`Blocked non-public host: ${blocked}`)
  }
  return parsed
}

export const webfetchTool = {
  name: 'webfetch',
  description:
    'Fetch a URL and extract readable markdown/text content safely through the research trust boundary.',
  category: 'web',
  metadata: {
    riskLevel: 'low',
    sideEffect: 'read',
    isReadOnly: true,
    isIdempotent: true,
    timeoutMs: 60_000,
  },
  schema: webfetchSchema,
  async execute({ url, extract = 'markdown', maxChars = 15000, sanitize = true }, ctx) {
    const netSpec = ctx?.workspaceContext
      ? (() => {
          const ws = ctx.workspaceContext!
          const isoPolicy = evaluateIsolationPolicy({
            executionProfile: ws.executionProfile,
            repositoryPath: ws.repositoryPath,
            trustClass: ws.trustClass,
            isMiraCoreDev: ws.isMiraCoreDev,
          })
          return resolveNetworkPolicy({ mode: isoPolicy.networkMode })
        })()
      : null

    const validateHop = (targetUrl: string): URL => {
      if (netSpec) {
        const netCheck = validateOutboundAccess(targetUrl, netSpec)
        if (!netCheck.allowed) {
          throw new Error(
            netCheck.reason ?? 'Outbound network access blocked by workspace network policy',
          )
        }
      }
      return assertSafePublicHttpUrl(targetUrl)
    }

    const MAX_REDIRECTS = 5
    let currentUrl = validateHop(url).toString()
    let res: Response | null = null
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(currentUrl, {
        headers: { 'User-Agent': 'Mira/0.1 (+https://mira.ai)' },
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        if (!loc) throw new Error(`Redirect (${res.status}) missing Location header`)
        if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS})`)
        const nextUrl = new URL(loc, currentUrl).toString()
        currentUrl = validateHop(nextUrl).toString()
        continue
      }
      break
    }
    if (!res) throw new Error(`Fetch failed for ${url}`)
    if (!res.ok) throw new Error(`Fetch failed: ${res.status} ${res.statusText} for ${currentUrl}`)
    const html = await res.text()
    let extracted =
      extract === 'html'
        ? html
        : extract === 'text'
          ? stripHiddenHtml(html)
              .cleaned.replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
          : htmlToReadableMarkdown(html)
    let firewall: { flagged: boolean; redactedCount: number; threatCategories: string[] } | undefined
    let sandbox:
      | {
          riskLevel: string
          riskScore: number
          anomalies: string[]
          contentSha256: string
        }
      | undefined
    if (sanitize) {
      const fw = sanitizeWebContent(extracted, {
        source: currentUrl,
        maxChars,
        wrapBoundary: false,
      })
      const boxed = sandboxUntrustedExternalData(fw.sanitized, {
        source: currentUrl,
        kind: 'web_page',
        maxChars,
      })
      extracted = boxed.wrapped
      firewall = {
        flagged: fw.flagged || boxed.classification.anomalies.length > 0,
        redactedCount: fw.redactedCount + boxed.redactedCount,
        threatCategories: [...new Set([...fw.threatCategories, ...boxed.classification.categories])],
      }
      sandbox = {
        riskLevel: boxed.classification.riskLevel,
        riskScore: boxed.classification.riskScore,
        anomalies: boxed.classification.anomalies,
        contentSha256: boxed.contentSha256,
      }
    }
    return {
      url,
      status: res.status,
      length: extracted.length,
      sanitized: sanitize,
      content: sanitize ? extracted : extracted.slice(0, maxChars),
      ...(firewall ? { firewall } : {}),
      ...(sandbox ? { sandbox } : {}),
    }
  },
} satisfies ToolDef<typeof webfetchSchema>

const deepResearchSchema = z.object({
  query: z.string().describe('Detailed research question or comparison goal'),
  queries: z
    .array(z.string())
    .optional()
    .describe('Optional 2-4 sub-queries to investigate in parallel'),
})

export const deepResearchTool = {
  name: 'deep_research',
  description:
    'Run a multi-source online investigation with live websearch and page extraction, sanitize findings through the trust boundary, and return a cited dossier.',
  category: 'web',
  metadata: {
    riskLevel: 'low',
    sideEffect: 'read',
    isReadOnly: true,
    isIdempotent: true,
    timeoutMs: 120_000,
  },
  schema: deepResearchSchema,
  async execute({ query, queries }, ctx) {
    const subQueries =
      queries && queries.length > 0
        ? queries.slice(0, 4)
        : [query, `${query} market trends data analysis`, `${query} key drivers challenges outlook`]
    const outputs = await Promise.allSettled(
      subQueries.map((q) => websearchTool.execute({ query: q, count: 5 }, ctx)),
    )
    const citations: Array<{ title: string; url: string; provider: string }> = []
    const seen = new Set<string>()
    const summaries: string[] = []
    const notes: string[] = []
    for (const settled of outputs) {
      if (settled.status !== 'fulfilled') {
        notes.push(
          settled.reason instanceof Error ? settled.reason.message : String(settled.reason),
        )
        continue
      }
      const o = settled.value as {
        query?: string
        provider?: string
        summary?: string
        note?: string
        results?: Array<{ title?: string; url?: string; snippet?: string }>
      }
      if (o.note && (!o.results || o.results.length === 0) && !o.summary) {
        notes.push(`${o.query ?? query}: ${o.note}`)
      }
      if (o.summary) summaries.push(`### ${o.query}\n${o.summary}`)
      for (const r of o.results ?? []) {
        if (r.url && !seen.has(r.url)) {
          seen.add(r.url)
          citations.push({ title: r.title ?? r.url, url: r.url, provider: o.provider ?? 'web' })
        }
        if (!o.summary && (r.snippet || r.title)) {
          summaries.push(
            `- **${r.title ?? r.url}** (${r.url}): ${r.snippet || 'No snippet provided.'}`,
          )
        }
      }
    }

    // Enrich top citations by extracting readable page content when available
    const topTargets = citations.slice(0, 3)
    if (topTargets.length > 0) {
      const fetched = await Promise.allSettled(
        topTargets.map((c) =>
          Promise.race([
            webfetchTool.execute(
              { url: c.url, extract: 'markdown', maxChars: 3500, sanitize: true },
              ctx,
            ),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Excerpt fetch timeout')), 12_000),
            ),
          ]),
        ),
      )
      for (let i = 0; i < fetched.length; i++) {
        const res = fetched[i]!
        const cite = topTargets[i]!
        if (res.status === 'fulfilled') {
          const content = (res.value as { content?: string })?.content?.trim()
          if (content && content.length > 120) {
            summaries.push(`### Source Excerpt: ${cite.title}\nURL: ${cite.url}\n\n${content}`)
          }
        }
      }
    }

    const dossier = summaries.join('\n\n')
    return {
      query,
      subQueries,
      citationCount: citations.length,
      citations,
      dossier,
      ...(notes.length > 0 ? { warnings: notes } : {}),
    }
  },
} satisfies ToolDef<typeof deepResearchSchema>

export default websearchTool
export const tools = [websearchTool, webfetchTool, deepResearchTool]
export const tool = websearchTool
