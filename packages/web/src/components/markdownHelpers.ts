export type InlineNode =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'strong'; value: string }
  | { type: 'em'; value: string }
  | { type: 'del'; value: string }
  | { type: 'link'; value: string; href?: string }
  | { type: 'break' }

export type MarkdownBlock =
  | { type: 'paragraph'; value: string }
  | { type: 'quote'; value: string }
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
  return value
    .split('\n')
    .flatMap((line, index) => [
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
