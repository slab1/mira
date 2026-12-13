import type { ModelSpec } from '../model-registry.js'

/**
 * Build the Ollama Modelfile for a GGUF import. The template and stop tokens
 * are set explicitly: fine-tune exports often ship the wrong ones, which makes
 * a model look broken or silently behave like a different model.
 */
export function buildModelfile(spec: ModelSpec, ggufPath: string, numCtx: number): string {
  if (spec.chatTemplate !== 'chatml')
    throw new Error(`unsupported chat template: ${spec.chatTemplate}`)
  if (!Number.isInteger(numCtx) || numCtx < 512) throw new Error('numCtx must be an integer >= 512')
  if (/[\r\n"]/.test(ggufPath)) throw new Error('invalid GGUF path')
  return [
    `FROM ${ggufPath}`,
    'TEMPLATE """{{- range .Messages }}<|im_start|>{{ .Role }}',
    '{{ .Content }}<|im_end|>',
    '{{ end }}<|im_start|>assistant',
    '"""',
    'PARAMETER stop "<|im_end|>"',
    'PARAMETER stop "<|im_start|>"',
    `PARAMETER num_ctx ${numCtx}`,
    '',
  ].join('\n')
}
