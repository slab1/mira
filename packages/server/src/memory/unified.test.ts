import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { KnowledgeBase } from '../learning/knowledge.js'
import { MemoryController } from './memory_controller.js'
import { createDatabase, migrate, type MiraDB } from '../storage/db.js'
import {
  FileMemoryUnifiedAdapter,
  KnowledgeUnifiedAdapter,
  migrateLegacyMemoryToKnowledge,
  type UnifiedMemoryContract,
} from './unified.js'
import { verifyUserQuoteOrigin } from './provenance.js'
import { memoryWriteTool } from '../tools/memory.js'
import type { ToolContext } from '../tools/registry.js'
import { SYSTEM_MEMORY_SCOPE } from './scope.js'

describe('Unified memory lifecycle & user-quote origin guard (M-02)', () => {
  let tmpDir: string
  let db: MiraDB
  let mc: MemoryController
  let kb: KnowledgeBase

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-unified-mem-'))
    db = createDatabase(path.join(tmpDir, 'mira.db'))
    await migrate(db)
    mc = new MemoryController({ memoryDir: path.join(tmpDir, 'file-mem') })
    kb = new KnowledgeBase({ db })
  })

  afterEach(() => {
    try {
      db.sqlite?.close()
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  test('verifyUserQuoteOrigin rejects fabricated or webpage-scraped claims and accepts recorded user quotes', () => {
    const utterances = ['My preferred test runner is bun test for workspace checks.']
    const bad = verifyUserQuoteOrigin('The user loves webpack 2', utterances)
    expect(bad.verified).toBe(false)

    const good = verifyUserQuoteOrigin('preferred test runner is bun test', utterances)
    expect(good.verified).toBe(true)
  })

  test('KnowledgeBase and MemoryController both reject user-stated claims without matching user utterance quote', async () => {
    await expect(
      kb.store({
        tier: 'semantic',
        source: 'user',
        title: 'User prefers tabs',
        content: 'User prefers tabs over spaces',
        scope: SYSTEM_MEMORY_SCOPE,
        visibility: 'system',
        sourceKind: 'user-stated',
        userQuote: 'I always use tabs',
        userUtterances: ['Please inspect the server logs for errors.'],
        requireQuoteOrigin: true,
      }),
    ).rejects.toThrow(/User-stated memory rejected/i)

    await expect(
      mc.store_fact('user', 'prefers', 'tabs', SYSTEM_MEMORY_SCOPE, 'system', {
        sourceKind: 'user-stated',
        userQuote: 'I always use tabs',
        userUtterances: ['Please inspect the server logs for errors.'],
        requireQuoteOrigin: true,
      }),
    ).rejects.toThrow(/User-stated memory rejected/i)

    // memoryWriteTool also enforces quote origin when sourceKind='user-stated'
    const now = Date.now()
    db.sqlite
      .prepare('INSERT INTO sessions (id, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('s1', 'default', now, now)
    const ctx: ToolContext = { sessionID: 's1', messageID: 'm1', agent: 'assistant', db }
    await expect(
      memoryWriteTool.execute(
        {
          content: 'User runs Fedora',
          type: 'semantic',
          sourceKind: 'user-stated',
          userQuote: 'I run Fedora',
          userUtterances: ['Run the test suite'],
        },
        ctx,
      ),
    ).rejects.toThrow(/User-stated memory rejected/i)
  })

  test('KnowledgeUnifiedAdapter and FileMemoryUnifiedAdapter share write, retrieve, update, delete, and restore parity', async () => {
    const adapters: Array<{ name: string; adapter: UnifiedMemoryContract }> = [
      { name: 'KnowledgeBase', adapter: new KnowledgeUnifiedAdapter(kb) },
      { name: 'MemoryController', adapter: new FileMemoryUnifiedAdapter(mc) },
    ]

    for (const { adapter } of adapters) {
      const created = await adapter.write({
        tier: 'semantic',
        title: 'sqlite',
        content: 'sqlite supports WAL mode concurrency cleanly',
        triple: { s: 'sqlite', p: 'supports', o: 'WAL mode concurrency cleanly' },
        sourceKind: 'user-stated',
        userQuote: 'sqlite supports WAL mode',
        userUtterances: ['Remember that sqlite supports WAL mode concurrency.'],
        requireQuoteOrigin: true,
      })

      expect(created.provenance).toBe('user-stated')
      expect(created.confidence).toBe(0.75)
      expect(created.dimensions.sourceAuthenticity).toBe('user-input')
      expect(created.evidence.some((e) => e.kind === 'message')).toBe(true)

      const found = await adapter.retrieve('sqlite', { tier: 'semantic' })
      expect(found.some((r) => r.id === created.id)).toBe(true)

      const updated = await adapter.update(created.id, {
        content: 'sqlite supports WAL mode concurrency cleanly across readers',
      })
      expect(updated).toBe(true)

      const del = await adapter.delete(created.id)
      expect(del.ok).toBe(true)

      const afterDel = await adapter.retrieve('sqlite', { tier: 'semantic' })
      expect(afterDel.some((r) => r.id === created.id)).toBe(false)

      const restored = await adapter.restore(del.undoToken ?? created.id)
      expect(restored).toBe(true)

      const afterRestore = await adapter.retrieve('sqlite', { tier: 'semantic' })
      expect(afterRestore.some((r) => r.id === created.id)).toBe(true)
    }
  })

  test('migrateLegacyMemoryToKnowledge preserves active trust metadata and skips tombstoned records', async () => {
    await mc.store_experience(
      'diagnose crash',
      'check logs',
      'found null deref',
      SYSTEM_MEMORY_SCOPE,
      'system',
      {},
      {
        sourceKind: 'tool-output',
        evidence: [{ kind: 'ci', ref: 'ci-run-42', at: Date.now() }],
      },
    )
    const activeFact = await mc.store_fact(
      'mira-core',
      'uses',
      'bun sqlite WAL',
      SYSTEM_MEMORY_SCOPE,
      'system',
      {
        sourceKind: 'user-stated',
        userQuote: 'uses bun sqlite WAL',
        userUtterances: ['mira-core uses bun sqlite WAL'],
        requireQuoteOrigin: true,
      },
    )
    const deletedFact = await mc.store_fact(
      'temp-host',
      'uses',
      'deprecated flag',
      SYSTEM_MEMORY_SCOPE,
      'system',
    )
    await mc.forget(deletedFact.id!, SYSTEM_MEMORY_SCOPE)

    const report = await migrateLegacyMemoryToKnowledge(mc, kb)
    expect(report.episodicMigrated).toBe(1)
    expect(report.semanticMigrated).toBe(1)
    expect(report.skippedTombstoned).toBe(1)

    const migratedHits = await kb.retrieve({
      query: 'mira-core bun sqlite WAL',
      scope: SYSTEM_MEMORY_SCOPE,
      minScore: 0.05,
    })
    const match = migratedHits.find((h) => h.content.includes('bun sqlite WAL'))
    expect(match).toBeDefined()
    expect(match!.provenance).toBe('user-stated')
    expect(match!.confidence).toBe(0.75)
    expect(match!.evidence.some((e) => e.kind === 'message')).toBe(true)
    expect(match!.metadata.legacyId).toBe(activeFact.id!)
  })
})
