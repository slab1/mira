import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import {
  analyzeEmbeddingRelevance,
  cosineSimilarity,
  DEFAULT_SIMILARITY_THRESHOLD,
  getEmbedder,
  resolveEmbedder,
  resetEmbedFn,
} from './embed-relevance.js'

// Embedding relevance — semantic distance between task text and file content.
// The embedder is INJECTED (never a real API call in tests).

const embedderFrom = (table: Array<[string, number[]]>) => {
  const map = new Map(table)
  return async (text: string): Promise<number[]> => {
    for (const [k, v] of map) if (text.includes(k)) return v
    return [0, 0, 0]
  }
}

let db: MiraDB

beforeEach(async () => {
  db = createDatabase(':memory:')
  await migrate(db)
  delete process.env.MIRA_EMBED_RELEVANCE
  delete process.env.OPENAI_API_KEY
  resetEmbedFn()
})

afterEach(() => {
  delete process.env.MIRA_EMBED_RELEVANCE
  delete process.env.OPENAI_API_KEY
  resetEmbedFn()
})

describe('cosineSimilarity', () => {
  test('identical vectors → 1', () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1)
  })
  test('orthogonal → 0', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0)
  })
  test('mismatched lengths → 0 (never throws)', () => {
    expect(cosineSimilarity([1], [1, 2])).toBe(0)
    expect(cosineSimilarity([], [])).toBe(0)
  })
})

describe('analyzeEmbeddingRelevance', () => {
  test('low similarity → advisory warning with the score', async () => {
    const res = await analyzeEmbeddingRelevance({
      taskText: 'fix the login session expiry bug in the auth flow',
      fileContent: 'function pruneDatabaseCache() { /* vacuum logic */ }',
      db,
      embedFn: embedderFrom([
        ['login session expiry', [1, 0, 0]],
        ['pruneDatabaseCache', [0, 1, 0]],
      ]),
    })
    expect(res.warning).toBeTruthy()
    expect(res.similarity).toBe(0)
    expect(res.warning).toContain('0.00')
  })

  test('high similarity → silent', async () => {
    const res = await analyzeEmbeddingRelevance({
      taskText: 'fix the login session expiry bug in the auth flow',
      fileContent: 'login session expiry handling for the auth flow',
      db,
      embedFn: embedderFrom([
        ['login session expiry', [0.9, 0.1, 0]],
        ['login session expiry handling', [0.9, 0.12, 0]],
      ]),
    })
    expect(res.warning).toBeUndefined()
    expect(res.similarity).toBeGreaterThan(DEFAULT_SIMILARITY_THRESHOLD)
  })

  test('short task text → skipped (too little intent to judge)', async () => {
    const res = await analyzeEmbeddingRelevance({
      taskText: 'fix it',
      fileContent: 'anything',
      db,
      embedFn: embedderFrom([['fix it', [1, 0, 0]]]),
    })
    expect(res.similarity).toBeNull()
    expect(res.warning).toBeUndefined()
  })

  test('env kill switch MIRA_EMBED_RELEVANCE=0', async () => {
    process.env.MIRA_EMBED_RELEVANCE = '0'
    const res = await analyzeEmbeddingRelevance({
      taskText: 'fix the login session expiry bug in the auth flow module now',
      fileContent: 'unrelated content',
      db,
      embedFn: embedderFrom([['login', [1, 0, 0]]]),
    })
    expect(res.similarity).toBeNull()
  })

  test('embeddings are cached per text (same input → one embed)', async () => {
    let calls = 0
    const counting = async (text: string): Promise<number[]> => {
      calls++
      return text.includes('task') ? [1, 0, 0] : [0.9, 0.1, 0]
    }
    const input = {
      taskText: 'task about the login module with plenty of detail here',
      fileContent: 'login module content with detail here as well',
      db,
    }
    await analyzeEmbeddingRelevance({ ...input, embedFn: counting })
    const afterFirst = calls
    await analyzeEmbeddingRelevance({ ...input, embedFn: counting })
    expect(calls).toBe(afterFirst) // second run fully served from cache
  })

  test('cache table persists vectors in sqlite', async () => {
    await analyzeEmbeddingRelevance({
      taskText: 'task about the login module with plenty of detail here',
      fileContent: 'login module content with detail here as well',
      db,
      embedFn: embedderFrom([
        ['task', [1, 0, 0]],
        ['login', [0.9, 0.1, 0]],
      ]),
    })
    const row = db.sqlite.prepare('SELECT COUNT(*) AS c FROM embedding_cache').get() as {
      c: number
    }
    expect(row.c).toBe(2)
  })

  test('failing embedder degrades to similarity null, never throws', async () => {
    const res = await analyzeEmbeddingRelevance({
      taskText: 'task text long enough to be judged by the analyzer',
      fileContent: 'content',
      db,
      embedFn: async () => {
        throw new Error('provider down')
      },
    })
    expect(res.similarity).toBeNull()
    expect(res.warning).toBeUndefined()
  })

  test('without an embedder at all → signal absent, no warning', async () => {
    resetEmbedFn() // nothing resolvable in the test env → getEmbedder() returns null
    const res = await analyzeEmbeddingRelevance({
      taskText: 'task text long enough to be judged by the analyzer',
      fileContent: 'content',
      db,
    })
    expect(res.similarity).toBeNull()
  })

  test('dimension mismatch → signal absent, NOT similarity 0', async () => {
    // Two providers whose vectors have different widths. Reporting 0 here would
    // raise a "completely unrelated" warning off a dimensionality artifact.
    const res = await analyzeEmbeddingRelevance({
      taskText: 'task text long enough to be judged by the analyzer',
      fileContent: 'content',
      db,
      embedFn: async (text: string) => (text.startsWith('path context') ? [1, 2, 3] : [1, 2]),
    })
    expect(res.similarity).toBeNull()
    expect(res.warning).toBeUndefined()
  })
})

describe('gateway-routed embedder', () => {
  test('routes through the configured provider for a non-OpenAI embedding model', () => {
    resetEmbedFn()
    delete process.env.MIRA_EMBEDDING_MODEL
    const dir = mkdtempSync(join(tmpdir(), 'mira-embed-'))
    writeFileSync(
      join(dir, 'mira.json'),
      JSON.stringify({
        provider: {
          local: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Local',
            options: { baseURL: 'http://127.0.0.1:9999/v1', apiKey: 'k' },
          },
        },
      }),
    )
    process.env.MIRA_EMBEDDING_MODEL = 'local/nomic-embed-text'
    const embedder = getEmbedder(dir)
    expect(embedder).toBeTruthy()
    expect(embedder!.provider).toBe('local')
    expect(embedder!.model).toBe('nomic-embed-text')
    // The id is what keys the vector cache — provider-qualified so two
    // providers' vectors can never be compared.
    expect(embedder!.id).toBe('local/nomic-embed-text')
    delete process.env.MIRA_EMBEDDING_MODEL
    resetEmbedFn()
    rmSync(dir, { recursive: true, force: true })
  })

  test('a remote provider with no key → signal absent; loopback keyless → allowed', () => {
    resetEmbedFn()
    const dir = mkdtempSync(join(tmpdir(), 'mira-embed-'))
    try {
      writeFileSync(
        join(dir, 'mira.json'),
        JSON.stringify({
          provider: {
            remoteKeyless: {
              npm: '@ai-sdk/openai-compatible',
              options: { baseURL: 'https://embed.example.com/v1', apiKey: '' },
            },
            localKeyless: {
              npm: '@ai-sdk/openai-compatible',
              options: { baseURL: 'http://127.0.0.1:9999/v1', apiKey: '' },
            },
          },
        }),
      )
      process.env.MIRA_EMBEDDING_MODEL = 'remoteKeyless/some-model'
      expect(getEmbedder(dir)).toBeNull()
      resetEmbedFn()
      process.env.MIRA_EMBEDDING_MODEL = 'localKeyless/nomic-embed-text'
      const local = getEmbedder(dir)
      expect(local).toBeTruthy()
      expect(local?.provider).toBe('localkeyless')
    } finally {
      delete process.env.MIRA_EMBEDDING_MODEL
      resetEmbedFn()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('resolveEmbedder falls back to reachable keyless local embedding runtime', async () => {
    resetEmbedFn()
    const stub = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(JSON.stringify({ data: [{ embedding: [0.5, 0.5, 0] }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    try {
      const embedder = await resolveEmbedder(undefined, {
        config: { provider: {} } as never,
        env: {},
        localProviders: [
          {
            id: 'ollama',
            name: 'Ollama (Local)',
            baseURL: `http://127.0.0.1:${stub.port}/v1`,
            status: 'local',
            reachable: true,
            models: [{ id: 'ollama/nomic-embed-text', name: 'nomic-embed-text', context: 8192 }],
          },
        ],
      })
      expect(embedder).toBeTruthy()
      expect(embedder!.id).toBe('ollama/nomic-embed-text')
      const vec = await embedder!.fn('hello world')
      expect(vec).toEqual([0.5, 0.5, 0])
    } finally {
      stub.stop(true)
    }
  })

  test('an unprefixed model resolves via the default provider (same rule as chat)', () => {
    resetEmbedFn()
    const dir = mkdtempSync(join(tmpdir(), 'mira-embed-'))
    writeFileSync(
      join(dir, 'mira.json'),
      JSON.stringify({
        provider: {
          local: {
            npm: '@ai-sdk/openai-compatible',
            options: { baseURL: 'http://127.0.0.1:9999/v1', apiKey: 'k' },
          },
        },
        routing: { defaultProvider: 'local' },
      }),
    )
    process.env.MIRA_EMBEDDING_MODEL = 'bge-m3'
    const embedder = getEmbedder(dir)
    expect(embedder?.provider).toBe('local')
    expect(embedder?.model).toBe('bge-m3')
    delete process.env.MIRA_EMBEDDING_MODEL
    resetEmbedFn()
    rmSync(dir, { recursive: true, force: true })
  })

  test('an unknown prefix with no reachable provider → signal absent, not a guess', () => {
    resetEmbedFn()
    const dir = mkdtempSync(join(tmpdir(), 'mira-embed-'))
    writeFileSync(
      join(dir, 'mira.json'),
      JSON.stringify({
        provider: {
          keyless: {
            npm: '@ai-sdk/openai-compatible',
            options: { baseURL: 'http://127.0.0.1:9999/v1', apiKey: '' },
          },
        },
        routing: { defaultProvider: 'keyless' },
      }),
    )
    process.env.MIRA_EMBEDDING_MODEL = 'nosuchprovider/model'
    expect(getEmbedder(dir)).toBeNull()
    delete process.env.MIRA_EMBEDDING_MODEL
    resetEmbedFn()
    rmSync(dir, { recursive: true, force: true })
  })

  test('missing API key (NO_API_KEY) returns null silently without console.warn', () => {
    resetEmbedFn()
    const origWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }
    const dir = mkdtempSync(join(tmpdir(), 'mira-embed-nokey-'))
    const origKey = process.env.OPENAI_API_KEY
    try {
      delete process.env.OPENAI_API_KEY
      delete process.env.MIRA_EMBEDDING_MODEL
      delete process.env.MIRA_CAP_EMBED_MODEL
      writeFileSync(
        join(dir, 'mira.json'),
        JSON.stringify({
          provider: {
            openai: {
              npm: '@ai-sdk/openai',
              options: { baseURL: 'https://api.openai.com/v1', apiKey: '{env:OPENAI_API_KEY}' },
            },
          },
        }),
      )
      expect(getEmbedder(dir)).toBeNull()
      expect(warnings.filter((w) => w.includes('[edit-target]'))).toEqual([])
    } finally {
      console.warn = origWarn
      if (origKey !== undefined) process.env.OPENAI_API_KEY = origKey
      resetEmbedFn()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
