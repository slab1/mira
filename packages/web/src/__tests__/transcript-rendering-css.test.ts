import { describe, expect, test } from 'bun:test'

describe('long transcript rendering', () => {
  test('off-screen finished turns use content-visibility; streaming and newest turns do not', async () => {
    const css = await Bun.file(new URL('../index.css', import.meta.url)).text()
    const rule = css.match(/\[data-slot='turn-list'\][^{]*\{[^}]*content-visibility:\s*auto[^}]*\}/)
    expect(rule).not.toBeNull()
    expect(rule![0]).toContain("[data-streaming='false']")
    expect(rule![0]).toContain(':not(:last-child)')
    expect(rule![0]).toContain('contain-intrinsic-size: auto')
  })

  test('selector preconditions: SessionTurn root is data-slot=turn and is rendered straight under turn-list', async () => {
    const src = await Bun.file(new URL('../components/SessionTurn.tsx', import.meta.url)).text()
    const list = src.indexOf('data-slot="turn-list"')
    const render = src.indexOf('<SessionTurn', list)
    expect(list).toBeGreaterThan(0)
    expect(render).toBeGreaterThan(list)
    // no wrapper element between the list container and the For/SessionTurn
    const between = src.slice(list, render)
    expect(between).not.toMatch(/<div\b[^>]*>\s*<For/)
    expect(src).toMatch(/<div\s+data-slot="turn"\s+data-turn-id=/)
    expect(src).toContain("data-streaming={turn().isStreaming ? 'true' : 'false'}")
  })
})
