import { For } from 'solid-js'
import {
  parseInlineMarkdown,
  parseMarkdownBlocks,
  textForSpeech,
  speechSynthesisAvailable,
  speakText,
  stopSpeaking,
  type MarkdownBlock,
  type InlineNode,
} from './markdownHelpers'

export {
  parseInlineMarkdown,
  parseMarkdownBlocks,
  textForSpeech,
  speechSynthesisAvailable,
  speakText,
  stopSpeaking,
}
export type { MarkdownBlock, InlineNode }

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
