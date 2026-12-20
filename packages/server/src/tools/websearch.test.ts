import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import {
  websearchTool,
  deepResearchTool,
  parseRssSearchItems,
  __resetWebsearchCooldownForTest,
} from './websearch.js'
import type { ToolContext } from './registry.js'

const baseCtx = (): ToolContext => ({
  sessionID: 'sess-web-test',
  messageID: 'msg-web-test',
})

describe('websearch keyless fallbacks & deep_research', () => {
  const originalFetch = globalThis.fetch
  const savedKeys: Record<string, string | undefined> = {}

  beforeEach(() => {
    __resetWebsearchCooldownForTest()
    for (const k of [
      'FIRECRAWL_API_KEY',
      'TAVILY_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY',
      'GOOGLE_API_KEY',
    ]) {
      savedKeys[k] = process.env[k]
      delete process.env[k]
    }
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    __resetWebsearchCooldownForTest()
    for (const [k, v] of Object.entries(savedKeys)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  test('parseRssSearchItems extracts CDATA, decodes entities, deduplicates URLs, and respects maxItems', () => {
    const xml = `
      <rss><channel>
        <item>
          <title><![CDATA[AI &amp; Robotics Outlook]]></title>
          <link>https://example.com/ai</link>
          <description><![CDATA[Growth projected at &quot;25%&quot; in 2026.]]></description>
        </item>
        <item>
          <title>Duplicate AI Link</title>
          <link>https://example.com/ai</link>
          <description>Should be skipped</description>
        </item>
        <item>
          <title>Second Result</title>
          <link>https://example.com/second</link>
          <description>Market overview</description>
        </item>
      </channel></rss>
    `
    const items = parseRssSearchItems(xml, 5)
    expect(items).toHaveLength(2)
    expect(items[0]).toEqual({
      title: 'AI & Robotics Outlook',
      url: 'https://example.com/ai',
      snippet: 'Growth projected at "25%" in 2026.',
    })
    expect(items[1]?.url).toBe('https://example.com/second')
  })

  test('falls back to Bing RSS when DuckDuckGo returns HTTP 202 CAPTCHA and clamps out-of-range count', async () => {
    const calledUrls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calledUrls.push(url)
      if (url.includes('duckduckgo.com')) {
        return new Response('<html>CAPTCHA challenge</html>', { status: 202 })
      }
      if (url.includes('bing.com/search')) {
        return new Response(
          `<rss><channel>
            <item><title>Result One</title><link>https://example.com/1</link><description>First snippet</description></item>
            <item><title>Result Two</title><link>https://example.com/2</link><description>Second snippet</description></item>
          </channel></rss>`,
          { status: 200 },
        )
      }
      return new Response('', { status: 404 })
    }) as typeof fetch

    const res = (await websearchTool.execute({ query: 'clean energy trends', count: -3 }, baseCtx())) as {
      provider: string
      results: Array<{ title: string; url: string; snippet: string }>
    }

    expect(res.provider).toBe('bing-rss')
    expect(res.results).toHaveLength(1) // clamped to minimum 1
    expect(res.results[0]?.url).toBe('https://example.com/1')
    expect(calledUrls.some((u) => u.includes('bing.com/search'))).toBe(true)

    // Second call while DDG cooldown is active skips DDG straight to Bing
    const beforeCount = calledUrls.length
    const res2 = (await websearchTool.execute({ query: 'biotech growth', count: 5 }, baseCtx())) as {
      provider: string
      results: Array<{ title: string }>
    }
    const newUrls = calledUrls.slice(beforeCount)
    expect(newUrls.some((u) => u.includes('html.duckduckgo.com'))).toBe(false)
    expect(res2.provider).toBe('bing-rss')
    expect(res2.results).toHaveLength(2)
  })

  test('falls back to Wikipedia + DDG Instant API when Bing RSS is empty', async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('html.duckduckgo.com') || url.includes('lite.duckduckgo.com')) {
        return new Response('', { status: 202 })
      }
      if (url.includes('bing.com/search')) {
        return new Response('<rss><channel></channel></rss>', { status: 200 })
      }
      if (url.includes('en.wikipedia.org/w/api.php')) {
        return new Response(
          JSON.stringify({
            query: {
              search: [{ title: 'Renewable energy', snippet: 'Renewable energy comes from natural sources.' }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('api.duckduckgo.com')) {
        return new Response(JSON.stringify({ RelatedTopics: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('', { status: 404 })
    }) as typeof fetch

    const res = (await websearchTool.execute({ query: 'renewable energy', count: 3 }, baseCtx())) as {
      provider: string
      results: Array<{ title: string; url: string; snippet: string }>
    }

    expect(res.provider).toBe('wikipedia-ddg')
    expect(res.results[0]).toEqual({
      title: 'Renewable energy',
      url: 'https://en.wikipedia.org/wiki/Renewable_energy',
      snippet: 'Renewable energy comes from natural sources.',
    })
  })

  test('deep_research uses domain-neutral default sub-queries and enriches dossier with webfetch excerpts', async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('duckduckgo.com')) {
        return new Response('', { status: 202 })
      }
      if (url.includes('bing.com/search')) {
        return new Response(
          `<rss><channel>
            <item>
              <title>Global Healthcare Report</title>
              <link>https://example.org/healthcare-report</link>
              <description>Healthcare spending overview.</description>
            </item>
          </channel></rss>`,
          { status: 200 },
        )
      }
      if (url === 'https://example.org/healthcare-report') {
        return new Response(
          `<html><body><h1>Healthcare Sector 2026</h1><p>${'Detailed analysis of clinical automation, demographics, and cost containment across major markets. '.repeat(3)}</p></body></html>`,
          { status: 200 },
        )
      }
      return new Response('', { status: 404 })
    }) as typeof fetch

    const out = (await deepResearchTool.execute({ query: 'healthcare sector' }, baseCtx())) as {
      subQueries: string[]
      citationCount: number
      dossier: string
    }

    expect(out.subQueries[0]).toBe('healthcare sector')
    expect(out.subQueries.some((q) => q.includes('architecture tradeoffs'))).toBe(false)
    expect(out.citationCount).toBe(1)
    expect(out.dossier).toContain('Source Excerpt: Global Healthcare Report')
    expect(out.dossier).toContain('Healthcare Sector 2026')
  })

  test('webfetch blocks IPv6-mapped metadata URLs and HTTP redirects to internal addresses', async () => {
    const { webfetchTool } = await import('./websearch.js')
    await expect(
      webfetchTool.execute({ url: 'http://[::ffff:169.254.169.254]/latest/meta-data/' }, baseCtx()),
    ).rejects.toThrow()

    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
      })) as unknown as typeof fetch

    await expect(
      webfetchTool.execute({ url: 'https://example.org/redirect' }, baseCtx()),
    ).rejects.toThrow(/Blocked non-public host/)
  })
})
