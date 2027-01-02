import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CassetteMismatchError, SessionCassette } from './cassette.js'

describe('SessionCassette VCR recorder', () => {
  test('records and deterministically replays LLM stream chunks and tool I/O offline with secret redaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-cassette-'))
    const file = join(dir, 'run.cassette.json')
    try {
      const recorder = new SessionCassette({ name: 'ci-eval-1', mode: 'record' })

      async function* liveChunks() {
        yield { type: 'text', text: 'Calling tool...' }
        yield { type: 'text', text: 'Done!' }
      }

      const recordedChunks = []
      for await (const ch of recorder.wrapLLMStream(
        {
          model: 'gemini-2.5-flash',
          request: { prompt: 'Check status', apiKey: 'sk-proj-1234567890abcdefghij123456' },
        },
        liveChunks,
      )) {
        recordedChunks.push(ch)
      }
      expect(recordedChunks).toHaveLength(2)

      const toolOut = await recorder.wrapToolExecutor(
        'read',
        { path: 'src/app.ts', token: 'super-secret-value' },
        async () => ({ ok: true, content: 'export const x = 1' }),
      )
      expect(toolOut).toEqual({ ok: true, content: 'export const x = 1' })

      await expect(
        recorder.wrapToolExecutor('bash', { command: 'false' }, async () => {
          throw new Error('command failed')
        }),
      ).rejects.toThrow('command failed')

      recorder.save(file)
      const persisted = readFileSync(file, 'utf-8')
      expect(persisted).not.toContain('sk-proj-1234567890abcdefghij123456')
      expect(persisted).not.toContain('super-secret-value')
      expect(persisted).toContain('[REDACTED]')

      const player = SessionCassette.load(file, { mode: 'replay', strict: true })
      const replayedChunks = []
      for await (const ch of player.wrapLLMStream(
        {
          model: 'gemini-2.5-flash',
          request: { prompt: 'Check status', apiKey: 'sk-proj-1234567890abcdefghij123456' },
        },
        () => {
          throw new Error('live LLM must not be called in replay mode')
        },
      )) {
        replayedChunks.push(ch)
      }
      expect(replayedChunks).toEqual(recordedChunks)

      const replayedTool = await player.wrapToolExecutor(
        'read',
        { path: 'src/app.ts', token: 'anything' },
        async () => {
          throw new Error('live tool must not be called in replay mode')
        },
      )
      expect(replayedTool).toEqual({ ok: true, content: 'export const x = 1' })

      await expect(
        player.wrapToolExecutor('bash', { command: 'false' }, async () => ({ ok: true })),
      ).rejects.toThrow('command failed')

      expect(player.remaining).toBe(0)
      await expect(
        player.wrapToolExecutor('read', { path: 'unexpected.ts' }, async () => ({ ok: true })),
      ).rejects.toBeInstanceOf(CassetteMismatchError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('throws CassetteMismatchError when replay order diverges in strict mode', async () => {
    const cassette = new SessionCassette({ name: 'strict-test', mode: 'record' })
    cassette.recordTool({ tool: 'read', args: { path: 'a.ts' }, result: { ok: true } })
    const replay = new SessionCassette({
      name: 'strict-test',
      mode: 'replay',
      strict: true,
      entries: cassette.toJSON().entries,
    })
    await expect(
      replay.wrapToolExecutor('read', { path: 'b.ts' }, async () => ({ ok: true })),
    ).rejects.toBeInstanceOf(CassetteMismatchError)
  })
})
