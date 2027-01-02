/**
 * Dynamic Redaction Proxy & Secret Sanitization Middleware (Gap 30)
 *
 * Defense-in-depth layer wrapping shell stdout/stderr buffers, streaming logs,
 * and tool outputs before they enter LLM context or persistent storage:
 *  1. Pattern pass: delegates to `compliance/redact.ts` (`redactText`) for API
 *     keys, JWTs, private keys, Bearer headers, and DB connection strings.
 *  2. Dynamic `process.env` literal scrubbing: automatically masks raw values
 *     of secret-named environment variables (even when printed bare via
 *     `echo $SECRET` or `printenv` without a `KEY=` prefix).
 *  3. Shannon entropy filter: masks unknown high-entropy credential-like tokens
 *     appearing in assignment or bearer/auth contexts while preserving normal
 *     file paths, identifiers, and git SHAs.
 *  4. `StreamingRedactionTransform`: chunk-safe streaming proxy with trailing
 *     overlap window so secrets split across chunk boundaries cannot leak.
 */

import { REDACTED, isSecretKey, redactText } from '../compliance/redact.js'

export interface SecretRedactionStats {
  envMatches: number
  entropyMatches: number
  patternChanged: boolean
  totalRedactions: number
}

export interface SecretRedactionResult {
  text: string
  redacted: boolean
  stats: SecretRedactionStats
}

export interface SecretRedactorOptions {
  /** Additional env map to protect (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>
  /** Minimum secret env value length to scrub literally (default: 8). */
  minEnvSecretLength?: number
  /** Enable Shannon entropy token scrubbing on secret-like values (default: true). */
  enableEntropyFilter?: boolean
  /** Minimum entropy bits/char to flag an unknown credential token (default: 4.1). */
  entropyThreshold?: number
  /** Minimum length for entropy candidates (default: 24). */
  minEntropyLength?: number
}

const DEFAULT_MIN_ENV_SECRET_LEN = 8
const DEFAULT_ENTROPY_THRESHOLD = 4.1
const DEFAULT_MIN_ENTROPY_LEN = 24

/** Compute Shannon entropy in bits per character. */
export function shannonEntropy(input: string): number {
  if (!input || input.length === 0) return 0
  const freq = new Map<string, number>()
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    freq.set(ch, (freq.get(ch) ?? 0) + 1)
  }
  let entropy = 0
  const len = input.length
  for (const count of freq.values()) {
    const p = count / len
    entropy -= p * Math.log2(p)
  }
  return entropy
}

/** Skip common non-secret high-entropy strings like hex git SHAs or URLs. */
function isBenignToken(token: string): boolean {
  if (/^[0-9a-f]{40}$/i.test(token)) return true // git commit SHA-1
  if (/^[0-9a-f]{64}$/i.test(token)) return true // SHA-256 digest
  if (token.includes('/') && token.split('/').length > 3) return true // filesystem path
  if (/^https?:\/\//i.test(token)) return true
  if (token === REDACTED) return true
  return false
}

/**
 * Collect literal secret values from `env` whose key names look secret.
 * Sorted longest-first so shorter substrings don't break longer matches.
 */
function collectEnvSecrets(
  env: Readonly<Record<string, string | undefined>>,
  minLen: number,
): string[] {
  const seen = new Set<string>()
  for (const [key, val] of Object.entries(env)) {
    if (!val || val.length < minLen) continue
    if (!isSecretKey(key)) continue
    if (val === REDACTED) continue
    seen.add(val)
  }
  return [...seen].sort((a, b) => b.length - a.length)
}

/** High-entropy token pattern scoped to secret-like assignments or quoted strings. */
const ENTROPY_TOKEN_RE = /([A-Za-z0-9_.-]{1,64}\s*[:=]\s*["']?)([A-Za-z0-9+/=_-]{24,160})(["']?)/g
const RAW_PREFIXED_SECRET_RE = /\b((?:gho|ghu|ghs|ghr|glpat|npm|pypi|hf|xapp|whsec|rk_live|sk_live)[_-][A-Za-z0-9_-]{16,})\b/g

/**
 * Redact known secret patterns, active `process.env` secret values, and unknown
 * high-entropy tokens inside arbitrary stdout/stderr/log text.
 */
export function redactSecretText(
  input: string,
  opts: SecretRedactorOptions = {},
): SecretRedactionResult {
  if (!input) {
    return {
      text: input,
      redacted: false,
      stats: { envMatches: 0, entropyMatches: 0, patternChanged: false, totalRedactions: 0 },
    }
  }

  let out = input
  let envMatches = 0
  let entropyMatches = 0

  // 1. Dynamic literal scrubbing of active secret-bearing env vars (catches bare `echo $SECRET`)
  const env = opts.env ?? process.env
  const minEnvLen = opts.minEnvSecretLength ?? DEFAULT_MIN_ENV_SECRET_LEN
  const envSecrets = collectEnvSecrets(env, minEnvLen)
  for (const secretVal of envSecrets) {
    if (out.includes(secretVal)) {
      const parts = out.split(secretVal)
      envMatches += parts.length - 1
      out = parts.join(REDACTED)
    }
  }

  // 2. Shared compliance pattern pass (API keys, JWTs, PEM keys, DB URIs, Bearer, KEY=val)
  const afterPattern = redactText(out, { pii: false })
  const patternChanged = afterPattern !== out
  out = afterPattern

  // 3. Additional provider key prefixes not covered by baseline list
  out = out.replace(RAW_PREFIXED_SECRET_RE, () => {
    entropyMatches++
    return REDACTED
  })

  // 4. Shannon entropy pass on assignment-style values to catch custom/rotated secrets
  if (opts.enableEntropyFilter !== false) {
    const threshold = opts.entropyThreshold ?? DEFAULT_ENTROPY_THRESHOLD
    const minLen = opts.minEntropyLength ?? DEFAULT_MIN_ENTROPY_LEN
    out = out.replace(ENTROPY_TOKEN_RE, (full, prefix: string, value: string, suffix: string) => {
      if (value.length < minLen || isBenignToken(value)) return full
      // Require mixed character classes so long lowercase identifiers never false-positive
      const classes =
        (/[a-z]/.test(value) ? 1 : 0) +
        (/[A-Z]/.test(value) ? 1 : 0) +
        (/[0-9]/.test(value) ? 1 : 0) +
        (/[+/=_-]/.test(value) ? 1 : 0)
      if (classes >= 3 && shannonEntropy(value) >= threshold) {
        entropyMatches++
        return `${prefix}${REDACTED}${suffix}`
      }
      return full
    })
  }

  const totalRedactions = envMatches + entropyMatches + (patternChanged ? 1 : 0)
  return {
    text: out,
    redacted: out !== input,
    stats: {
      envMatches,
      entropyMatches,
      patternChanged,
      totalRedactions,
    },
  }
}

/**
 * Redact stdout and stderr buffers returned by shell/process execution.
 */
export function redactShellOutput(
  output: { stdout: string; stderr: string },
  opts: SecretRedactorOptions = {},
): { stdout: string; stderr: string; redacted: boolean; redactionCount: number } {
  const outRes = redactSecretText(output.stdout, opts)
  const errRes = redactSecretText(output.stderr, opts)
  return {
    stdout: outRes.text,
    stderr: errRes.text,
    redacted: outRes.redacted || errRes.redacted,
    redactionCount: outRes.stats.totalRedactions + errRes.stats.totalRedactions,
  }
}

/**
 * Streaming chunk-safe redactor that retains a trailing overlap buffer across
 * chunk boundaries so secrets split across two stdout/log chunks are still caught.
 */
export class StreamingRedactionTransform {
  private buffer = ''
  private totalRedactions = 0
  private readonly overlapChars: number
  private readonly opts: SecretRedactorOptions

  constructor(opts: SecretRedactorOptions & { overlapChars?: number } = {}) {
    this.opts = opts
    this.overlapChars = Math.max(64, Math.min(4096, Math.floor(opts.overlapChars ?? 256)))
  }

  /** Process an incoming text chunk and emit the safe redacted prefix. */
  push(chunk: string): string {
    if (!chunk) return ''
    this.buffer += chunk
    if (this.buffer.length <= this.overlapChars) return ''

    // Prefer flushing on a newline boundary inside the safe zone so line-scoped secrets stay intact
    const flushLimit = this.buffer.length - this.overlapChars
    const lastNl = this.buffer.lastIndexOf('\n', flushLimit)
    const cut = lastNl >= 0 ? lastNl + 1 : flushLimit

    const segment = this.buffer.slice(0, cut)
    this.buffer = this.buffer.slice(cut)
    const res = redactSecretText(segment, this.opts)
    this.totalRedactions += res.stats.totalRedactions
    return res.text
  }

  /** Flush remaining buffered bytes when the stream closes. */
  flush(): string {
    if (!this.buffer) return ''
    const remaining = this.buffer
    this.buffer = ''
    const res = redactSecretText(remaining, this.opts)
    this.totalRedactions += res.stats.totalRedactions
    return res.text
  }

  get redactionCount(): number {
    return this.totalRedactions
  }
}
