import { Index, Match, Switch, createMemo } from 'solid-js'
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
  const nodes = createMemo(() => parseInlineMarkdown(props.text))
  return (
    <Index each={nodes()}>
      {(node) => (
        <Switch
          fallback={
            <a href={(node() as Extract<InlineNode, { type: 'link' }>).href} target="_blank" rel="noopener noreferrer">
              {(node() as Extract<InlineNode, { type: 'link' }>).value}
            </a>
          }
        >
          <Match when={node().type === 'text'}>{(node() as Extract<InlineNode, { type: 'text' }>).value}</Match>
          <Match when={node().type === 'break'}><br /></Match>
          <Match when={node().type === 'code'}>
            <code class="chat-markdown-inline-code">{(node() as Extract<InlineNode, { type: 'code' }>).value}</code>
          </Match>
          <Match when={node().type === 'strong'}>
            <strong>{(node() as Extract<InlineNode, { type: 'strong' }>).value}</strong>
          </Match>
          <Match when={node().type === 'em'}>
            <em>{(node() as Extract<InlineNode, { type: 'em' }>).value}</em>
          </Match>
          <Match when={node().type === 'del'}>
            <del>{(node() as Extract<InlineNode, { type: 'del' }>).value}</del>
          </Match>
        </Switch>
      )}
    </Index>
  )
}

function MarkdownBlocks(props: { text: string }) {
  const blocks = createMemo(() => parseMarkdownBlocks(props.text))
  return (
    <Index each={blocks()}>
      {(block) => (
        <Switch fallback={<hr class="chat-markdown-rule" />}>
          <Match when={block().type === 'paragraph'}>
            <p class="chat-markdown-paragraph">
              <InlineMarkdown text={(block() as Extract<MarkdownBlock, { type: 'paragraph' }>).value} />
            </p>
          </Match>
          <Match when={block().type === 'heading'}>
            <div
              class="chat-markdown-heading"
              role="heading"
              aria-level={(block() as Extract<MarkdownBlock, { type: 'heading' }>).level}
              data-level={(block() as Extract<MarkdownBlock, { type: 'heading' }>).level}
            >
              <InlineMarkdown text={(block() as Extract<MarkdownBlock, { type: 'heading' }>).value} />
            </div>
          </Match>
          <Match when={block().type === 'list'}>
            <Switch
              fallback={
                <ul class="chat-markdown-list">
                  <Index each={(block() as Extract<MarkdownBlock, { type: 'list' }>).items}>
                    {(item) => (
                      <li>
                        <InlineMarkdown text={item()} />
                      </li>
                    )}
                  </Index>
                </ul>
              }
            >
              <Match when={(block() as Extract<MarkdownBlock, { type: 'list' }>).ordered}>
                <ol class="chat-markdown-list">
                  <Index each={(block() as Extract<MarkdownBlock, { type: 'list' }>).items}>
                    {(item) => (
                      <li>
                        <InlineMarkdown text={item()} />
                      </li>
                    )}
                  </Index>
                </ol>
              </Match>
            </Switch>
          </Match>
          <Match when={block().type === 'quote'}>
            <blockquote class="chat-markdown-quote">
              <MarkdownBlocks text={(block() as Extract<MarkdownBlock, { type: 'quote' }>).value} />
            </blockquote>
          </Match>
        </Switch>
      )}
    </Index>
  )
}

export function MarkdownContent(props: { text: string }) {
  return (
    <div class="chat-markdown">
      <MarkdownBlocks text={props.text} />
    </div>
  )
}
