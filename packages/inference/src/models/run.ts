import type { InferenceEngine } from '../core/inference-engine.js'
import type { InferenceRequest, InferenceResponse } from '../providers/provider.interface.js'
import type { InferencePolicy } from '../security/privacy-policy.js'
import type { ModelRegistry } from './model-registry.js'
import { stripThinking } from './output.js'

export interface RegisteredModelRequest extends Omit<InferenceRequest, 'model'> {
  /** Cloud model to use if the call falls back off the local runtime. */
  fallbackModel?: string
}

export interface AdvisoryResponse extends InferenceResponse {
  modelId: string
  modelVersion: string
  /**
   * Always true. The model's output is a suggestion: callers must still pass
   * any action it implies through the normal permission checks.
   */
  advisory: true
}

/**
 * Run a registry model through the inference engine. Resolves the active
 * version, targets its Ollama tag, strips reasoning blocks per the spec, and
 * labels the result advisory.
 */
export async function runRegisteredModel(
  engine: InferenceEngine,
  registry: ModelRegistry,
  id: string,
  request: RegisteredModelRequest,
  policy?: Partial<InferencePolicy>,
): Promise<AdvisoryResponse> {
  const spec = registry.get(id)
  if (!spec) throw new Error(`model ${id} is not registered`)
  const res = await engine.execute({ ...request, model: spec.ollamaTag }, policy)
  return {
    ...res,
    text: spec.thinking === 'strip' ? stripThinking(res.text) : res.text,
    modelId: spec.id,
    modelVersion: spec.version,
    advisory: true,
  }
}
