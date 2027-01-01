import { describe, expect, test } from 'bun:test'
import type { CandidateSynthesisContext } from './coordinator.js'
import { createLlmCandidateSynthesizer, parseModelDiff } from './synthesizer.js'

const FILE = 'packages/server/src/gateway/engine.ts'
const DIFF = `--- a/${FILE}
+++ b/${FILE}
@@ -1,2 +1,2 @@
-const a = 1
+const a = 2
 export {}
`

function ctx(suspected: string[]): CandidateSynthesisContext {
  return {
    observed: { failure: 'boom', evidence: null, timestamp: 1, source: 'coordinator' },
    diagnosis: { hypotheses: [], suspectedFiles: suspected } as never,
    proposal: {} as never,
    priorFailures: [],
    usefulResearch: [],
    repoRoot: '/repo',
  } as CandidateSynthesisContext
}

const reader = (m: Record<string, string>) => (abs: string) => m[abs.replace('/repo/', '')] ?? null
const gw = (text: string | Error) => ({
  async complete() {
    if (text instanceof Error) throw text
    return { text }
  },
})

describe('parseModelDiff', () => {
  const allowed = new Set([FILE])
  test('accepts a fenced diff for an allowed file', () => {
    const r = parseModelDiff('RATIONALE: x\n```diff\n' + DIFF + '```', allowed, 10_000)
    expect(r?.files).toEqual([FILE])
  })
  test('rejects other files, new files, renames, oversize, no hunks, NO_PATCH', () => {
    expect(parseModelDiff(DIFF.replaceAll(FILE, 'other.ts'), allowed, 10_000)).toBeNull()
    expect(
      parseModelDiff(`--- /dev/null\n+++ b/${FILE}\n@@ -0,0 +1 @@\n+x\n`, allowed, 10_000),
    ).toBeNull()
    expect(parseModelDiff(DIFF + 'rename from a\n', allowed, 10_000)).toBeNull()
    expect(parseModelDiff(DIFF, allowed, 10)).toBeNull()
    expect(parseModelDiff(`--- a/${FILE}\n+++ b/${FILE}\n`, allowed, 10_000)).toBeNull()
    expect(parseModelDiff('NO_PATCH', allowed, 10_000)).toBeNull()
  })
})

describe('createLlmCandidateSynthesizer', () => {
  const src = { [FILE]: 'const a = 1\nexport {}\n' }
  test('returns a validated candidate', async () => {
    const s = createLlmCandidateSynthesizer({
      gateway: gw('RATIONALE: fix a\n```diff\n' + DIFF + '```'),
      readSource: reader(src),
    })
    const out = await s(ctx([FILE]))
    expect(out?.changedFiles).toEqual([FILE])
    expect(out?.rationale).toBe('fix a')
  })
  test('null when no readable suspected file, gateway throws, or output invalid', async () => {
    const ok = gw('```diff\n' + DIFF + '```')
    expect(
      await createLlmCandidateSynthesizer({ gateway: ok, readSource: reader({}) })(ctx([FILE])),
    ).toBeNull()
    expect(
      await createLlmCandidateSynthesizer({ gateway: gw(new Error('x')), readSource: reader(src) })(
        ctx([FILE]),
      ),
    ).toBeNull()
    expect(
      await createLlmCandidateSynthesizer({ gateway: gw('hello'), readSource: reader(src) })(
        ctx([FILE]),
      ),
    ).toBeNull()
  })
  test('never offers control-plane or traversal paths to the model', async () => {
    let prompt = ''
    const spy = {
      async complete(o: { prompt: string }) {
        prompt = o.prompt
        return { text: 'NO_PATCH' }
      },
    }
    const s = createLlmCandidateSynthesizer({
      gateway: spy,
      readSource: () => 'secret',
    })
    const out = await s(ctx(['../etc/passwd', 'packages/server/src/auth/dev-mode.ts']))
    expect(out).toBeNull()
    expect(prompt).toBe('')
  })
})

describe('servingTier', () => {
  const src = { [FILE]: 'const a = 1\nexport {}\n' }
  const tiered = (extra: Record<string, string>) => ({
    async complete() {
      return { text: '```diff\n' + DIFF + '```', ...extra }
    },
  })
  test('reports the tier of the model that wrote the patch', async () => {
    const run = async (extra: Record<string, string>) =>
      (
        await createLlmCandidateSynthesizer({
          gateway: tiered(extra),
          model: 'auto',
          readSource: reader(src),
        })(ctx([FILE]))
      )?.servingTier
    expect(await run({ model: 'openai/gpt-4o' })).toBe('cloud')
    expect(await run({ model: 'ollama/qwen', provider: 'ollama' })).toBe('local')
    expect(await run({ model: 'offline/mira-local' })).toBe('offline')
    expect(await run({})).toBe('unknown')
  })
})
