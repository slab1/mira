/**
 * Stream Failover Helper for Multi-Provider Circuit Breakers
 *
 * Ensures a provider that returns HTTP 200 and then fails before yielding its
 * first chunk does NOT prematurely mark the circuit breaker healthy or abort
 * the request before the fallback chain can advance. Also reports mid-stream
 * failures (after partial chunks) so the breaker accurately tracks outages.
 */

export interface PeekedStream<T> {
  /** Replays the already-fetched first chunk followed by the rest of the stream. */
  stream: AsyncIterable<T>
  /** True when the upstream stream yielded at least one chunk before completing. */
  hadFirstChunk: boolean
}

/**
 * Pull the first item from an async iterable before committing to the provider.
 * Any error thrown while fetching the first chunk propagates to the caller so
 * key rotation / circuit-breaker recording / fallback advancement can run.
 */
export async function peekFirstChunkOrFail<T>(
  source: AsyncIterable<T>,
): Promise<PeekedStream<T>> {
  const iterator = source[Symbol.asyncIterator]()
  const first = await iterator.next()
  if (first.done) {
    return {
      hadFirstChunk: false,
      stream: {
        async *[Symbol.asyncIterator]() {
          // empty stream
        },
      },
    }
  }
  const firstValue = first.value
  return {
    hadFirstChunk: true,
    stream: {
      async *[Symbol.asyncIterator]() {
        try {
          yield firstValue
          while (true) {
            const next = await iterator.next()
            if (next.done) return
            yield next.value
          }
        } finally {
          if (typeof iterator.return === 'function') {
            await iterator.return().catch(() => {})
          }
        }
      },
    },
  }
}

/**
 * Wrap a stream so circuit-breaker outcome is reported based on actual stream
 * completion rather than merely opening the HTTP response.
 */
export async function* observeStreamOutcome<T>(
  source: AsyncIterable<T>,
  callbacks: {
    onSuccess?: () => void
    onFailure?: (err: unknown) => void
  },
): AsyncGenerator<T> {
  try {
    for await (const item of source) {
      yield item
    }
    callbacks.onSuccess?.()
  } catch (err) {
    callbacks.onFailure?.(err)
    throw err
  }
}
