/**
 * Model registry: describes models Mira can run locally and tracks which
 * version is active. Nothing here is tied to one GGUF file - a spec lists
 * variants and the registry resolves one for the machine at hand.
 *
 * Switching versions is a pointer move, so rollback is just "previous".
 */

export type ModelFormat = 'hf' | 'gguf'

export interface QuantVariant {
  /** GGUF quant label, e.g. Q4_K_M. */
  quant: string
  /** Approximate weights size in GB (resident memory floor, before KV cache). */
  weightsGB: number
  /** Pinned sha256 of the GGUF file, when known. */
  sha256?: string
  /** True only when the file is confirmed to exist in the model's own repo. */
  verified?: boolean
}

export interface KvCacheShape {
  layers: number
  kvHeads: number
  headDim: number
}

export interface ModelCanary {
  prompt: string
  /** The reply must match this pattern for the model to count as the fine-tune. */
  mustMatch: RegExp
}

export interface ModelSpec {
  id: string
  version: string
  family: string
  baseModel: string
  hfRepo: string
  ggufRepo?: string
  /** Tag the model is registered under in Ollama. */
  ollamaTag: string
  variants: QuantVariant[]
  kv: KvCacheShape
  /** Prompt format the weights were trained with. */
  chatTemplate: 'chatml'
  /** Whether the model emits <think> blocks that must be stripped. */
  thinking: 'strip' | 'none'
  /** Ollama model digest to require once the model has been imported. */
  digest?: string
  canary?: ModelCanary
}

export class ModelRegistry {
  private specs = new Map<string, ModelSpec[]>()
  private active = new Map<string, string[]>()

  register(spec: ModelSpec): void {
    const list = this.specs.get(spec.id) ?? []
    if (list.some((s) => s.version === spec.version)) {
      throw new Error(`model ${spec.id}@${spec.version} is already registered`)
    }
    if (spec.variants.length === 0) {
      throw new Error(`model ${spec.id}@${spec.version} has no variants`)
    }
    list.push(spec)
    this.specs.set(spec.id, list)
    // First registered version becomes active so a fresh registry is usable.
    if (!this.active.has(spec.id)) this.active.set(spec.id, [spec.version])
  }

  versions(id: string): string[] {
    return (this.specs.get(id) ?? []).map((s) => s.version)
  }

  list(): ModelSpec[] {
    return [...this.specs.values()].flat()
  }

  get(id: string, version?: string): ModelSpec | undefined {
    const v = version ?? this.activeVersion(id)
    return (this.specs.get(id) ?? []).find((s) => s.version === v)
  }

  activeVersion(id: string): string | undefined {
    return this.active.get(id)?.at(-1)
  }

  /** Point `id` at a registered version. Returns the previous active version. */
  setActive(id: string, version: string): string | undefined {
    if (!this.get(id, version)) throw new Error(`model ${id}@${version} is not registered`)
    const stack = this.active.get(id) ?? []
    const prev = stack.at(-1)
    if (prev === version) return prev
    stack.push(version)
    this.active.set(id, stack)
    return prev
  }

  /** Return to the version that was active before the current one. */
  rollback(id: string): string {
    const stack = this.active.get(id) ?? []
    if (stack.length < 2) throw new Error(`model ${id} has no earlier version to roll back to`)
    stack.pop()
    return stack[stack.length - 1]
  }
}
