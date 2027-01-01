/**
 * LLM-backed candidate synthesizer for the EvolutionCoordinator.
 *
 * Turns a causal diagnosis into a unified diff. The model output is untrusted:
 * it is accepted only if it is a well-formed diff that touches nothing outside
 * the files the diagnosis suspected, never a control-plane path, with a bounded
 * size. Anything else returns null and the cycle stops at DIAGNOSED, as before.
 *
 * Opt-in (MIRA_EVOLUTION_SYNTHESIZE=1) — see bootstrap/main.ts.
 */
import { modelTierOf } from '../gateway/model-tier.js'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import type { CandidateSynthesisContext, SynthesizedCandidate } from './coordinator.js'
import type { CapabilitySlot } from '../gateway/capabilities.js'
import { protectedWriteReason } from './apply-guard.js'
import { isProtectedControlPlanePath } from './control-plane.js'

export interface SynthesizerGateway {
  complete(opts: {
    model: string
    slot?: CapabilitySlot
    system?: string
    prompt: string
    maxTokens?: number
  }): Promise<{ text: string; model?: string; provider?: string; baseURL?: string }>
}

export interface SynthesizerOptions {
  gateway: SynthesizerGateway
  /** Model id; 'auto' lets the router pick its default. */
  model?: string
  /** Capability slot for patch synthesis (defaults to 'reasoning'). */
  slot?: CapabilitySlot
  maxPatchChars?: number
  maxFiles?: number
  maxFileChars?: number
  /** Test seam: read a repo-relative file; defaults to the filesystem. */
  readSource?: (absPath: string) => string | null
}

const SYSTEM = [
  "You are Mira's self-improvement engineer. You are given a failure, a causal diagnosis and the current source of the suspected files.",
  'Reply with ONE unified diff (git format, "--- a/<path>" / "+++ b/<path>", @@ hunks) that makes the smallest change fixing the root cause. Include a test change only if a test file is among the provided files.',
  'Rules: touch only the provided files; no new dependencies; no secrets; no formatting-only edits. If you cannot fix it confidently from what you were given, reply with exactly NO_PATCH.',
  'Put a one-line rationale on the first line as "RATIONALE: ...", then the diff inside a ```diff fence.',
].join('\n')

function defaultRead(abs: string): string | null {
  try {
    return existsSync(abs) ? readFileSync(abs, 'utf8') : null
  } catch {
    return null
  }
}

/** Repo-relative, forward-slash, no traversal, inside root. */
function safeRelative(root: string, rel: string): string | null {
  if (!rel || rel.startsWith('/') || rel.includes('\0')) return null
  const abs = resolve(root, rel)
  const rootAbs = resolve(root)
  if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) return null
  const norm = rel.split('\\').join('/').replace(/^\.\//, '')
  if (norm.split('/').includes('..')) return null
  return norm
}

export interface ParsedDiff {
  patch: string
  files: string[]
}

/** Extract and validate a unified diff from raw model text. */
export function parseModelDiff(
  text: string,
  allowedFiles: ReadonlySet<string>,
  maxPatchChars: number,
): ParsedDiff | null {
  if (/^\s*NO_PATCH\b/m.test(text)) return null
  const fence = text.match(/```(?:diff|patch)?\n([\s\S]*?)```/)
  const body = (fence ? fence[1] : text).trim()
  if (!body || body.length > maxPatchChars) return null
  const lines = body.split('\n')
  const files: string[] = []
  let hunks = 0
  for (const line of lines) {
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const raw = line.slice(4).trim().split('\t')[0]
      if (raw === '/dev/null') return null // creating/deleting files is out of scope
      const rel = raw.replace(/^[ab]\//, '')
      if (!allowedFiles.has(rel)) return null
      if (line.startsWith('+++ ')) files.push(rel)
    } else if (line.startsWith('@@')) {
      hunks++
    } else if (
      /^(rename|copy|deleted file|new file|old mode|new mode|similarity|Binary files)/.test(line)
    ) {
      return null
    }
  }
  if (files.length === 0 || hunks === 0) return null
  return { patch: body.endsWith('\n') ? body : body + '\n', files: [...new Set(files)] }
}

export function createLlmCandidateSynthesizer(opts: SynthesizerOptions) {
  const maxPatch = opts.maxPatchChars ?? 10_000
  const maxFiles = opts.maxFiles ?? 3
  const maxFileChars = opts.maxFileChars ?? 12_000
  const read = opts.readSource ?? defaultRead

  return async function synthesize(
    ctx: CandidateSynthesisContext,
  ): Promise<SynthesizedCandidate | null> {
    const sources: Array<{ rel: string; text: string }> = []
    for (const candidate of ctx.diagnosis.suspectedFiles ?? []) {
      if (sources.length >= maxFiles) break
      const rel = safeRelative(ctx.repoRoot, candidate)
      if (!rel || isProtectedControlPlanePath(rel)) continue
      const abs = resolve(ctx.repoRoot, rel)
      if (protectedWriteReason(abs, ctx.repoRoot)) continue
      const text = read(abs)
      if (text === null) continue
      sources.push({ rel, text: text.slice(0, maxFileChars) })
    }
    if (sources.length === 0) return null

    const prior = ctx.priorFailures
      .slice(0, 3)
      .map((p) => `- ${JSON.stringify(p).slice(0, 300)}`)
      .join('\n')
    const prompt = [
      `FAILURE:\n${ctx.observed.failure}`,
      `DIAGNOSIS:\n${JSON.stringify(ctx.diagnosis.hypotheses ?? []).slice(0, 2000)}`,
      prior ? `PRIOR FAILED ATTEMPTS (do not repeat):\n${prior}` : '',
      ...sources.map((s) => `FILE ${s.rel}:\n\`\`\`\n${s.text}\n\`\`\``),
    ]
      .filter(Boolean)
      .join('\n\n')

    let out: { text: string; model?: string; provider?: string; baseURL?: string }
    try {
      out = await opts.gateway.complete({
        model: opts.model ?? 'auto',
        slot: opts.slot ?? 'reasoning',
        system: SYSTEM,
        prompt,
        maxTokens: 3000,
      })
    } catch {
      return null
    }
    const allowed = new Set(sources.map((s) => s.rel))
    const parsed = parseModelDiff(out.text ?? '', allowed, maxPatch)
    if (!parsed) return null
    const rationale = out.text.match(/^RATIONALE:\s*(.+)$/m)?.[1]?.slice(0, 300)
    const servingTier = modelTierOf({
      model: out.model ?? opts.model,
      providerKey: out.provider,
      baseURL: out.baseURL,
    })
    return { patch: parsed.patch, changedFiles: parsed.files, rationale, servingTier }
  }
}
