import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DeterministicReplayMismatchError,
  VirtualizedExecutionEnvironment,
} from './deterministic-replay.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Deterministic Execution Replay & Time-Travel Environment (Gap 25)', () => {
  test('captures clock, CSPRNG, filesystem, redacted env, LLM, and tools then replays bit-exact offline', async () => {
    let fakeClock = 1_700_000_000_000
    let fileContent = 'export const v = 1\n'

    const recorder = new VirtualizedExecutionEnvironment({
      sessionId: 'sess-replay-1',
      mode: 'record',
      liveNow: () => (fakeClock += 25),
      liveReadFile: (p) =>
        p === 'src/app.ts' ? { exists: true, content: fileContent } : { exists: false, content: null },
      liveGetEnv: (name) =>
        name === 'ANTHROPIC_API_KEY' ? 'sk-ant-super-secret-value' : 'production',
    })

    recorder.markTurn(1, 'inspect')
    const t1 = recorder.now()
    const rand1 = recorder.randomHex(8)
    const f1 = recorder.readTextFile('src/app.ts')
    const envPublic = recorder.getEnv('NODE_ENV')
    const envSecret = recorder.getEnv('ANTHROPIC_API_KEY')
    const llm1 = await recorder.runLlmCall(
      'claude-sonnet-4',
      { prompt: 'Summarize' },
      async () => ({ answer: 'v is 1' }),
    )
    const tool1 = await recorder.runToolCall(
      'bash',
      { cmd: 'bun test' },
      async () => ({ exitCode: 0 }),
    )
    recorder.recordFileWrite('src/app.ts', 'export const v = 2\n')

    expect(envSecret).toBe('sk-ant-super-secret-value')
    expect(envPublic).toBe('production')

    const dir = mkdtempSync(join(tmpdir(), 'mira-replay-'))
    tempDirs.push(dir)
    const traceFile = join(dir, 'trace.json')
    recorder.saveToFile(traceFile)

    // Mutate external world & verify replay NEVER calls live handlers and reproduces exact outputs
    let liveCalled = 0
    const replay = VirtualizedExecutionEnvironment.loadFromFile(traceFile, {
      liveNow: () => {
        liveCalled++
        return 999
      },
      liveReadFile: () => {
        liveCalled++
        return { exists: false, content: null }
      },
      liveGetEnv: () => {
        liveCalled++
        return 'broken'
      },
    })

    replay.markTurn(1)
    expect(replay.now()).toBe(t1)
    expect(replay.randomHex(8)).toBe(rand1)
    expect(replay.readTextFile('src/app.ts')).toEqual(f1)
    expect(replay.getEnv('NODE_ENV')).toBe('production')
    // Secret env var must remain redacted inside snapshot even on replay
    expect(replay.getEnv('ANTHROPIC_API_KEY')).toBe('[REDACTED]')
    expect(
      await replay.runLlmCall('claude-sonnet-4', { prompt: 'Summarize' }, async () => {
        liveCalled++
        return { answer: 'WRONG' }
      }),
    ).toEqual(llm1)
    expect(
      await replay.runToolCall('bash', { cmd: 'bun test' }, async () => {
        liveCalled++
        return { exitCode: 1 }
      }),
    ).toEqual(tool1)
    replay.recordFileWrite('src/app.ts', 'export const v = 2\n')
    expect(liveCalled).toBe(0)
  })

  test('supports time-travel rewindToTurn() and rejects divergent replay steps', async () => {
    let clock = 500
    const recorder = new VirtualizedExecutionEnvironment({
      sessionId: 'sess-timetravel',
      mode: 'record',
      liveNow: () => (clock += 10),
    })

    recorder.markTurn(1)
    const tTurn1 = recorder.now()
    recorder.markTurn(2)
    const tTurn2 = recorder.now()
    const rTurn2 = recorder.randomHex(4)

    const replay = new VirtualizedExecutionEnvironment({
      sessionId: 'sess-timetravel',
      mode: 'replay',
      events: recorder.exportSnapshot().events,
    })

    replay.markTurn(1)
    expect(replay.now()).toBe(tTurn1)
    replay.markTurn(2)
    expect(replay.now()).toBe(tTurn2)
    expect(replay.randomHex(4)).toBe(rTurn2)

    // Time-travel directly back to turn 2 and re-execute identically
    replay.rewindToTurn(2)
    replay.markTurn(2)
    expect(replay.now()).toBe(tTurn2)
    expect(replay.randomHex(4)).toBe(rTurn2)

    // Divergent action must throw DeterministicReplayMismatchError
    replay.rewindToTurn(1)
    replay.markTurn(1)
    expect(() => replay.randomHex(4)).toThrow(DeterministicReplayMismatchError)
  })
})
