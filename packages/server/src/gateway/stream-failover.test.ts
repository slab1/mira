import { describe, expect, test } from 'bun:test'
import { observeStreamOutcome, peekFirstChunkOrFail } from './stream-failover.js'

describe('stream failover helper', () => {
  test('propagates pre-first-chunk errors so fallback chain can advance', async () => {
    const failingStream: AsyncIterable<string> = {
      async *[Symbol.asyncIterator]() {
        throw new Error('503 Service Unavailable')
        yield 'unreachable'
      },
    }
    await expect(peekFirstChunkOrFail(failingStream)).rejects.toThrow('503 Service Unavailable')
  })

  test('replays peeked first chunk followed by remaining chunks seamlessly', async () => {
    const source: AsyncIterable<string> = {
      async *[Symbol.asyncIterator]() {
        yield 'hello'
        yield ' '
        yield 'world'
      },
    }
    const peeked = await peekFirstChunkOrFail(source)
    expect(peeked.hadFirstChunk).toBe(true)
    let okCount = 0
    let failCount = 0
    const out: string[] = []
    for await (const ch of observeStreamOutcome(peeked.stream, {
      onSuccess: () => {
        okCount += 1
      },
      onFailure: () => {
        failCount += 1
      },
    })) {
      out.push(ch)
    }
    expect(out.join('')).toBe('hello world')
    expect(okCount).toBe(1)
    expect(failCount).toBe(0)
  })

  test('reports mid-stream failure to circuit breaker callback', async () => {
    const source: AsyncIterable<string> = {
      async *[Symbol.asyncIterator]() {
        yield 'partial'
        throw new Error('stream reset')
      },
    }
    const peeked = await peekFirstChunkOrFail(source)
    let okCount = 0
    let failCount = 0
    const collected: string[] = []
    await expect(
      (async () => {
        for await (const ch of observeStreamOutcome(peeked.stream, {
          onSuccess: () => {
            okCount += 1
          },
          onFailure: () => {
            failCount += 1
          },
        })) {
          collected.push(ch)
        }
      })(),
    ).rejects.toThrow('stream reset')
    expect(collected).toEqual(['partial'])
    expect(okCount).toBe(0)
    expect(failCount).toBe(1)
  })
})
