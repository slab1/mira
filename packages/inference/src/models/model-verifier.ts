import type { ModelSpec } from './model-registry.js'

export interface VerifyCheck {
  name: 'present' | 'digest' | 'canary'
  ok: boolean
  detail: string
}

export interface VerifyResult {
  ok: boolean
  checks: VerifyCheck[]
}

export interface VerifyOptions {
  /** Ollama native base URL, e.g. http://127.0.0.1:11434 (no /v1). */
  baseURL?: string
  /** Runs the canary prompt against the model and returns its reply. */
  ask?: (prompt: string) => Promise<string>
}

/**
 * Confirm the Ollama model behind `spec.ollamaTag` is the registered
 * fine-tune rather than an untouched base model: it must exist, match the
 * pinned digest when one is set, and pass the canary when one is set.
 * Fails closed: an unreachable Ollama or a throwing canary is a failure.
 */
export async function verifyInstalledModel(
  spec: ModelSpec,
  opts: VerifyOptions = {},
): Promise<VerifyResult> {
  const baseURL = (opts.baseURL ?? 'http://127.0.0.1:11434').replace(/\/(v1)?\/?$/, '')
  const checks: VerifyCheck[] = []

  let digest: string | undefined
  try {
    const res = await fetch(`${baseURL}/api/tags`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = (await res.json()) as { models?: Array<{ name: string; digest?: string }> }
    const found = data.models?.find(
      (m) => m.name === spec.ollamaTag || m.name === `${spec.ollamaTag}:latest`,
    )
    digest = found?.digest
    checks.push({
      name: 'present',
      ok: !!found,
      detail: found ? `${found.name} installed` : `${spec.ollamaTag} is not installed in Ollama`,
    })
  } catch (err) {
    checks.push({
      name: 'present',
      ok: false,
      detail: `Ollama unreachable: ${(err as Error).message}`,
    })
  }
  const present = checks[0].ok

  if (spec.digest) {
    const ok =
      present && !!digest && digest.replace(/^sha256:/, '') === spec.digest.replace(/^sha256:/, '')
    checks.push({
      name: 'digest',
      ok,
      detail: ok ? 'digest matches registry' : `digest mismatch (installed ${digest ?? 'unknown'})`,
    })
  }

  if (spec.canary) {
    if (!present || !opts.ask) {
      checks.push({
        name: 'canary',
        ok: false,
        detail: present ? 'no ask() provided' : 'model not installed',
      })
    } else {
      try {
        const reply = await opts.ask(spec.canary.prompt)
        const ok = spec.canary.mustMatch.test(reply)
        checks.push({
          name: 'canary',
          ok,
          detail: ok ? 'canary passed' : 'canary reply did not match',
        })
      } catch (err) {
        checks.push({
          name: 'canary',
          ok: false,
          detail: `canary failed: ${(err as Error).message}`,
        })
      }
    }
  }

  return { ok: checks.every((c) => c.ok), checks }
}
