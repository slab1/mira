/**
 * Gateway — Wire types
 */

import type { z } from 'zod'
import type { JsonValue } from '../types/index.js'
import type { CapabilitySlot, ResolvedCapability } from './capabilities.js'

export type ChunkUsage = {
  inputTokens?: number
  outputTokens?: number
  promptTokens?: number
  completionTokens?: number
  prompt_tokens?: number
  completion_tokens?: number
}

export type GatewayToolCall = {
  id: string
  name: string
  args: Record<string, JsonValue>
  /** provider extras that must round-trip (Gemini 3 `extra_content.google.thought_signature`) */
  extraContent?: JsonValue
}

export type GatewayChunk =
  | { type: 'text-delta'; text?: string; promotedFromReasoning?: boolean }
  | { type: 'reasoning-delta'; text?: string }
  | { type: 'tool-call'; toolCall: GatewayToolCall }
  | { type: 'tool-result'; toolCallID?: string; result?: JsonValue; isError?: boolean }
  | {
      type: 'finish'
      finishReason?: 'stop' | 'tool-calls' | 'length' | 'error'
      usage?: ChunkUsage
    }
  | { type: 'error'; error?: string }
  | { type: 'usage-report'; usage: ChunkUsage }

export type GatewayContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: string } }

export interface GatewayMessage {
  role: string
  content: string | GatewayContentPart[]
  toolCallID?: string
  toolCalls?: Array<{
    id?: string
    name?: string
    args?: Record<string, JsonValue>
    arguments?: string
    extraContent?: JsonValue
  }>
  toolResults?: Array<{
    toolCallID?: string
    name?: string
    result?: JsonValue
    isError?: boolean
  }>
}

export interface StreamOptions {
  model: string
  slot?: CapabilitySlot
  messages: Array<GatewayMessage>
  tools?: Record<string, { description: string; parameters: z.ZodTypeAny }>
  system?: string
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  /** Session ID for per-session cost tracking and enforcement */
  sessionID?: string
  /** Suppress chain-of-thought reasoning output on hybrid thinking endpoints for non-reasoning slots. */
  disableThinking?: boolean
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high'
}

export interface GatewayStats {
  requests: number
  inputTokens: number
  outputTokens: number
  costUSD: number
  avgLatencyMs: number
  byModel: Record<
    string,
    { requests: number; inputTokens: number; outputTokens: number; costUSD: number }
  >
}

export interface Gateway {
  stream(opts: StreamOptions): Promise<AsyncIterable<GatewayChunk>>
  complete(opts: {
    model: string
    slot?: CapabilitySlot
    system?: string
    prompt: string | GatewayContentPart[]
    maxTokens?: number
    sessionID?: string
    disableThinking?: boolean
  }): Promise<{
    text: string
    inputTokens?: number
    outputTokens?: number
    model?: string
    provider?: string
    baseURL?: string
  }>
  summarize(
    messages: GatewayMessage[],
    smallModel?: string,
    opts?: { slot?: CapabilitySlot },
  ): Promise<string>
  listModels(): Promise<Array<{ id: string; name: string; context: number }>>
  stats(): GatewayStats
  resolveCapability?(slot: CapabilitySlot): Promise<ResolvedCapability>
}
