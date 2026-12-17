import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The app renders the workspace under a Suspense boundary (LazyBoundary). A createResource
 * that is read inside the chat and refetched on a timer flips that boundary to its fallback
 * on every refetch: the whole chat unmounted every 4s (screen flash, lost input focus,
 * dropped keystrokes). Polling state in the chat must be a plain signal.
 */
describe('chat polling does not suspend the app', () => {
  const src = readFileSync(join(import.meta.dir, '../components/ChatView.tsx'), 'utf8')

  test('ChatView does not use createResource', () => {
    expect(/\bcreateResource\b/.test(src.replace(/\/\/.*$/gm, ''))).toBe(false)
  })

  test('jobs polling still runs every 4s and ignores stale responses', () => {
    expect(src).toContain('}, 4000)')
    expect(src).toContain('jobsRequestSeq')
  })
})
