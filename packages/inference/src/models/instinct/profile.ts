import type { ModelSpec } from '../model-registry.js'

/**
 * Mira Agent Instinct: Qwen/Qwen3-8B fine-tuned with Unsloth.
 *
 * Only Q4_K_M is listed in the Hoodx repo (`mira-agent-instinct.Q4_K_M.gguf`);
 * the others are unverified and ignored by pickVariant unless asked for.
 * Sizes are approximate Qwen3-8B GGUF figures and must be checked
 * against the GGUF repo before pinning `sha256`/`digest`. `digest` and
 * `canary` are left unset on purpose: they are filled in from the first real
 * import so the check can tell the fine-tune from base Qwen3.
 */
export const MIRA_AGENT_INSTINCT: ModelSpec = {
  id: 'mira-agent-instinct',
  version: '0.1.0',
  family: 'qwen3',
  baseModel: 'Qwen/Qwen3-8B',
  hfRepo: 'Hoodx/mira-agent-instinct',
  ggufRepo: 'mradermacher/mira-agent-instinct-GGUF',
  ollamaTag: 'mira-agent-instinct',
  variants: [
    { quant: 'Q4_K_M', weightsGB: 5.0, verified: true },
    { quant: 'Q5_K_M', weightsGB: 5.9, verified: false },
    { quant: 'Q8_0', weightsGB: 8.7, verified: false },
  ],
  kv: { layers: 36, kvHeads: 8, headDim: 128 },
  chatTemplate: 'chatml',
  thinking: 'strip',
}
