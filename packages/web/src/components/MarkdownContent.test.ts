import { describe, expect, test } from 'bun:test'
import { parseInlineMarkdown, parseMarkdownBlocks, textForSpeech } from './markdownHelpers'

describe('chat response markdown', () => {
  test('parses headings, paragraphs, lists, and quoted text into separate blocks', () => {
    expect(
      parseMarkdownBlocks('# Summary\nA clear answer.\n\n- First\n- Second\n\n> Note'),
    ).toEqual([
      { type: 'heading', level: 1, value: 'Summary' },
      { type: 'paragraph', value: 'A clear answer.' },
      { type: 'list', ordered: false, items: ['First', 'Second'] },
      { type: 'quote', value: 'Note' },
    ])
  })

  test('prepares speech text without reading code or markdown syntax', () => {
    expect(textForSpeech('## Hello **there**\n\nUse `npm test`.\n\n```js\nalert(1)\n```')).toBe(
      'Hello there Use npm test.',
    )
  })

  test('parses common inline formatting and leaves unsafe links as text', () => {
    expect(parseInlineMarkdown('**bold** `code` [unsafe](javascript:alert)')).toEqual([
      { type: 'strong', value: 'bold' },
      { type: 'text', value: ' ' },
      { type: 'code', value: 'code' },
      { type: 'text', value: ' ' },
      { type: 'text', value: '[unsafe](javascript:alert)' },
    ])
  })
})
