import { For } from 'solid-js'

type InlineNode =
  | { type: 'text'; value: string }
  | { type: 'code' | 'strong' | 'em' | 'del' | 'link'; value: string; href?: string }
  | { type: 'break' }

export type MarkdownBlock =
  | { type: 'paragraph' | 'quote'; value: string }
  | { type: 'heading'; level: number; value: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'rule' }

const INLINE_PATTERN =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|_[^_\n]+_|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\))/g
const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const LIST_PATTERN = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.*)$/
const RULE_PATTERN = /^\s*(?:(?:-{3,})|(?:_{3,})|(?:\*{3,}))\s*$/

function isSafeLink(href: string): boolean {
  if (/[\u0000-\u0020\\]/.test(href)) return false
  return /^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(href)
}

function textNodes(value: string): InlineNode[] {
  return value.split('\n').flatMap((line, index) => [
    ...(index > 0 ? [{ type: 'break' as const }] : []),
    ...(line ? [{ type: 'text' as const, value: line }] : []),
  ])
}

export function parseInlineMarkdown(text: string): InlineNode[] {
  const nodes: InlineNode[] = []
  INLINE_PATTERN.lastIndex = 0
  let last = 0
  let match: RegExpExecArray | null

  while ((match = INLINE_PATTERN.exec(text)) !== null) {
    if (match.index > last) nodes.push(...textNodes(text.slice(last, match.index)))
    const token = match[0]
    if (token.startsWith('`')) {
      nodes.push({ type: 'code', value: token.slice(1, -1) })
    } else if (token.startsWith('**') || token.startsWith('__')) {
      nodes.push({ type: 'strong', value: token.slice(2, -2) })
    } else if (token.startsWith('~~')) {
      nodes.push({ type: 'del', value: token.slice(2, -2) })
    } else if (token.startsWith('*') || token.startsWith('_')) {
      nodes.push({ type: 'em', value: token.slice(1, -1) })
    } else {
      const href = match[3] ?? ''
      if (isSafeLink(href)) nodes.push({ type: 'link', value: match[2] ?? href, href })
      else nodes.push(...textNodes(token))
    }
    last = INLINE_PATTERN.lastIndex
  }
  if (last < text.length) nodes.push(...textNodes(text.slice(last)))
  return nodes
}

export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []

  for (let index = 0; index < lines.length;) {
    const line = lines[index]!
    if (!line.trim()) {
      index++
      continue
    }

    const heading = line.match(HEADING_PATTERN)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1]!.length, value: heading[2]! })
      index++
      continue
    }

    if (RULE_PATTERN.test(line)) {
      blocks.push({ type: 'rule' })
      index++
      continue
    }

    if (/^\s*>/.test(line)) {
      const quote: string[] = []
      while (index < lines.length && /^\s*>/.test(lines[index]!)) {
        quote.push(lines[index]!.replace(/^\s*>\s?/, ''))
        index++
      }
      blocks.push({ type: 'quote', value: quote.join('\n') })
      continue
    }

    const listMatch = line.match(LIST_PATTERN)
    if (listMatch) {
      const ordered = /^\s*\d+[.)]\s+/.test(line)
      const items: string[] = []
      while (index < lines.length) {
        const item = lines[index]!.match(LIST_PATTERN)
        if (!item || /^\s*\d+[.)]\s+/.test(lines[index]!) !== ordered) break
        items.push(item[1]!)
        index++
      }
      blocks.push({ type: 'list', ordered, items })
      continue
    }

    const paragraph: string[] = []
    while (index < lines.length && lines[index]!.trim()) {
      const next = lines[index]!
      if (
        paragraph.length > 0 &&
        (HEADING_PATTERN.test(next) ||
          RULE_PATTERN.test(next) ||
          /^\s*>/.test(next) ||
          LIST_PATTERN.test(next))
      ) {
        break
      }
      paragraph.push(next)
      index++
    }
    blocks.push({ type: 'paragraph', value: paragraph.join('\n') })
  }

  return blocks
}

function InlineMarkdown(props: { text: string }) {
  return (
    <For each={parseInlineMarkdown(props.text)}>
      {(node) => {
        if (node.type === 'text') return node.value
        if (node.type === 'break') return <br />
        if (node.type === 'code') return <code class="chat-markdown-inline-code">{node.value}</code>
        if (node.type === 'strong') return <strong>{node.value}</strong>
        if (node.type === 'em') return <em>{node.value}</em>
        if (node.type === 'del') return <del>{node.value}</del>
        return (
          <a href={node.href} target="_blank" rel="noopener noreferrer">
            {node.value}
          </a>
        )
      }}
    </For>
  )
}

function MarkdownBlocks(props: { text: string }) {
  return (
    <For each={parseMarkdownBlocks(props.text)}>
      {(block) => {
        if (block.type === 'paragraph') {
          return (
            <p class="chat-markdown-paragraph">
              <InlineMarkdown text={block.value} />
            </p>
          )
        }
        if (block.type === 'heading') {
          return (
            <div
              class="chat-markdown-heading"
              role="heading"
              aria-level={block.level}
              data-level={block.level}
            >
              <InlineMarkdown text={block.value} />
            </div>
          )
        }
        if (block.type === 'list') {
          return block.ordered ? (
            <ol class="chat-markdown-list">
              <For each={block.items}>
                {(item) => (
                  <li>
                    <InlineMarkdown text={item} />
                  </li>
                )}
              </For>
            </ol>
          ) : (
            <ul class="chat-markdown-list">
              <For each={block.items}>
                {(item) => (
                  <li>
                    <InlineMarkdown text={item} />
                  </li>
                )}
              </For>
            </ul>
          )
        }
        if (block.type === 'quote') {
          return (
            <blockquote class="chat-markdown-quote">
              <MarkdownBlocks text={block.value} />
            </blockquote>
          )
        }
        return <hr class="chat-markdown-rule" />
      }}
    </For>
  )
}

export function MarkdownContent(props: { text: string }) {
  return (
    <div class="chat-markdown">
      <MarkdownBlocks text={props.text} />
    </div>
  )
}

export function textForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

let activeUtterance: SpeechSynthesisUtterance | null = null
let activeStateChange: ((speaking: boolean) => void) | null = null

export function speechSynthesisAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.speechSynthesis?.speak === 'function' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  )
}

export function speakText(
  text: string,
  onStateChange: (speaking: boolean) => void,
): SpeechSynthesisUtterance | null {
  if (!speechSynthesisAvailable()) return null
  if (activeUtterance) {
    window.speechSynthesis.cancel()
    activeStateChange?.(false)
  }

  const utterance = new SpeechSynthesisUtterance(text)
  activeUtterance = utterance
  activeStateChange = onStateChange
  utterance.onend = () => {
    if (activeUtterance === utterance) {
      activeUtterance = null
      activeStateChange?.(false)
      activeStateChange = null
    }
  }
  utterance.onerror = () => {
    if (activeUtterance === utterance) {
      activeUtterance = null
      activeStateChange?.(false)
      activeStateChange = null
    }
  }
  onStateChange(true)
  window.speechSynthesis.speak(utterance)
  return utterance
}

export function stopSpeaking(
  onStateChange: (speaking: boolean) => void,
  target?: SpeechSynthesisUtterance | null,
): void {
  if (target && activeUtterance !== target) return
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel()
  }
  const activeCallback = activeStateChange
  activeUtterance = null
  activeStateChange = null
  activeCallback?.(false)
  if (activeCallback !== onStateChange) onStateChange(false)
}
