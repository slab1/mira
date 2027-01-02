/**
 * Ed25519 / HMAC Cryptographic Session Checkpoint Signing (Gap 23)
 *
 * Protects serialized session exports, checkpoints, and memory snapshots against
 * local filesystem tampering, fabricated approval history, or state injection:
 *  1. Supports Ed25519 asymmetric keypairs (`crypto.generateKeyPairSync('ed25519')`
 *     or PEM keys from env) and HMAC-SHA256 symmetric secrets.
 *  2. Canonical deterministic serialization ensures signatures depend solely on
 *     logical checkpoint fields (excluding the `signature` envelope itself).
 *  3. Reads keys strictly from environment or process-scoped ephemeral CSPRNG
 *     keys — zero hardcoded secrets.
 *  4. Verifies signatures with constant-time comparison / Ed25519 verify and
 *     rejects tampered, expired, unknown-key, or missing-signature payloads.
 */

import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto'

export type CheckpointSignatureAlgorithm = 'ed25519' | 'hmac-sha256'

export interface CheckpointSignatureEnvelope {
  v: 1
  alg: CheckpointSignatureAlgorithm
  keyId: string
  payloadSha256: string
  signedAt: number
  sig: string
}

export class CheckpointSignatureError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'UNSIGNED_CHECKPOINT'
      | 'INVALID_SIGNATURE_FORMAT'
      | 'UNKNOWN_KEY_ID'
      | 'PAYLOAD_HASH_MISMATCH'
      | 'INVALID_SIGNATURE'
      | 'EXPIRED_SIGNATURE',
  ) {
    super(message)
    this.name = 'CheckpointSignatureError'
  }
}

export function canonicalJsonForCheckpoint(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonForCheckpoint(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined && k !== 'signature')
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonForCheckpoint(obj[k])}`).join(',')}}`
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export interface CheckpointSignerConfig {
  algorithm?: CheckpointSignatureAlgorithm
  keyId?: string
  /** Optional Ed25519 private key (PEM or KeyObject). */
  ed25519PrivateKey?: string | KeyObject
  /** Optional Ed25519 public key (PEM or KeyObject). */
  ed25519PublicKey?: string | KeyObject
  /** Optional HMAC secret buffer/string. */
  hmacSecret?: string | Buffer
}

export class CheckpointSigner {
  readonly algorithm: CheckpointSignatureAlgorithm
  readonly keyId: string
  private readonly edPrivate?: KeyObject
  private readonly edPublic?: KeyObject
  private readonly hmacSecret?: Buffer

  constructor(config: CheckpointSignerConfig = {}) {
    const alg =
      config.algorithm ??
      (config.hmacSecret || process.env.MIRA_CHECKPOINT_SIGNING_SECRET
        ? 'hmac-sha256'
        : 'ed25519')
    this.algorithm = alg

    if (alg === 'ed25519') {
      const envPriv = process.env.MIRA_CHECKPOINT_ED25519_PRIVATE_KEY
      const envPub = process.env.MIRA_CHECKPOINT_ED25519_PUBLIC_KEY
      if (config.ed25519PrivateKey) {
        this.edPrivate =
          typeof config.ed25519PrivateKey === 'string'
            ? createPrivateKey(config.ed25519PrivateKey)
            : config.ed25519PrivateKey
        this.edPublic = config.ed25519PublicKey
          ? typeof config.ed25519PublicKey === 'string'
            ? createPublicKey(config.ed25519PublicKey)
            : config.ed25519PublicKey
          : createPublicKey(this.edPrivate)
      } else if (config.ed25519PublicKey) {
        this.edPublic =
          typeof config.ed25519PublicKey === 'string'
            ? createPublicKey(config.ed25519PublicKey)
            : config.ed25519PublicKey
      } else if (envPriv) {
        this.edPrivate = createPrivateKey(envPriv.replace(/\\n/g, '\n'))
        this.edPublic = envPub
          ? createPublicKey(envPub.replace(/\\n/g, '\n'))
          : createPublicKey(this.edPrivate)
      } else {
        const pair = generateKeyPairSync('ed25519')
        this.edPrivate = pair.privateKey
        this.edPublic = pair.publicKey
      }
      const pubDer = this.edPublic
        ? this.edPublic.export({ format: 'der', type: 'spki' })
        : randomBytes(16)
      this.keyId = config.keyId ?? `ed25519-${createHash('sha256').update(pubDer).digest('hex').slice(0, 12)}`
    } else {
      const rawSecret =
        config.hmacSecret ??
        process.env.MIRA_CHECKPOINT_SIGNING_SECRET ??
        randomBytes(32)
      this.hmacSecret = typeof rawSecret === 'string' ? Buffer.from(rawSecret, 'utf8') : rawSecret
      this.keyId =
        config.keyId ?? `hmac-${createHash('sha256').update(this.hmacSecret).digest('hex').slice(0, 12)}`
    }
  }

  /** Export public verification key PEM (Ed25519 only). */
  exportPublicKeyPem(): string | null {
    if (!this.edPublic) return null
    return this.edPublic.export({ format: 'pem', type: 'spki' }).toString()
  }

  sign<T extends Record<string, unknown>>(payload: T, signedAt = Date.now()): T & { signature: CheckpointSignatureEnvelope } {
    const canonical = canonicalJsonForCheckpoint(payload)
    const payloadSha256 = sha256Hex(canonical)
    const signingInput = Buffer.from(`mira-checkpoint-v1:${this.keyId}:${signedAt}:${payloadSha256}`, 'utf8')

    let sig: string
    if (this.algorithm === 'ed25519') {
      if (!this.edPrivate) {
        throw new Error('Cannot sign checkpoint with verify-only public key')
      }
      sig = cryptoSign(null, signingInput, this.edPrivate).toString('base64url')
    } else {
      sig = createHmac('sha256', this.hmacSecret!).update(signingInput).digest('base64url')
    }

    return {
      ...payload,
      signature: {
        v: 1,
        alg: this.algorithm,
        keyId: this.keyId,
        payloadSha256,
        signedAt,
        sig,
      },
    }
  }

  verify<T extends Record<string, unknown>>(
    envelope: T & { signature?: unknown },
    opts?: { maxAgeMs?: number; nowMs?: number; acceptKeyIds?: readonly string[] },
  ): CheckpointSignatureEnvelope {
    const rawSig = envelope.signature as Partial<CheckpointSignatureEnvelope> | undefined
    if (!rawSig || typeof rawSig !== 'object') {
      throw new CheckpointSignatureError(
        'Checkpoint payload has no cryptographic signature envelope',
        'UNSIGNED_CHECKPOINT',
      )
    }
    if (
      rawSig.v !== 1 ||
      (rawSig.alg !== 'ed25519' && rawSig.alg !== 'hmac-sha256') ||
      typeof rawSig.keyId !== 'string' ||
      typeof rawSig.payloadSha256 !== 'string' ||
      typeof rawSig.signedAt !== 'number' ||
      typeof rawSig.sig !== 'string'
    ) {
      throw new CheckpointSignatureError(
        'Malformed checkpoint signature envelope',
        'INVALID_SIGNATURE_FORMAT',
      )
    }

    if (opts?.acceptKeyIds && !opts.acceptKeyIds.includes(rawSig.keyId)) {
      throw new CheckpointSignatureError(
        `Untrusted checkpoint signing keyId "${rawSig.keyId}"`,
        'UNKNOWN_KEY_ID',
      )
    }
    if (rawSig.keyId !== this.keyId && !opts?.acceptKeyIds) {
      throw new CheckpointSignatureError(
        `Signature keyId "${rawSig.keyId}" does not match active key "${this.keyId}"`,
        'UNKNOWN_KEY_ID',
      )
    }

    if (opts?.maxAgeMs !== undefined) {
      const now = opts.nowMs ?? Date.now()
      if (now - rawSig.signedAt > opts.maxAgeMs) {
        throw new CheckpointSignatureError(
          'Checkpoint signature has exceeded max allowed age',
          'EXPIRED_SIGNATURE',
        )
      }
    }

    const expectedSha = sha256Hex(canonicalJsonForCheckpoint(envelope))
    const actualBuf = Buffer.from(rawSig.payloadSha256, 'utf8')
    const expectedBuf = Buffer.from(expectedSha, 'utf8')
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new CheckpointSignatureError(
        'Checkpoint payload digest mismatch — state file was modified after signing',
        'PAYLOAD_HASH_MISMATCH',
      )
    }

    const signingInput = Buffer.from(
      `mira-checkpoint-v1:${rawSig.keyId}:${rawSig.signedAt}:${rawSig.payloadSha256}`,
      'utf8',
    )

    if (rawSig.alg === 'ed25519') {
      if (!this.edPublic) {
        throw new CheckpointSignatureError('No Ed25519 public key loaded for verification', 'UNKNOWN_KEY_ID')
      }
      const sigBytes = Buffer.from(rawSig.sig, 'base64url')
      const valid = cryptoVerify(null, signingInput, this.edPublic, sigBytes)
      if (!valid) {
        throw new CheckpointSignatureError('Invalid Ed25519 checkpoint signature', 'INVALID_SIGNATURE')
      }
    } else {
      if (!this.hmacSecret) {
        throw new CheckpointSignatureError('No HMAC secret loaded for verification', 'UNKNOWN_KEY_ID')
      }
      const expectedSig = createHmac('sha256', this.hmacSecret).update(signingInput).digest()
      const providedSig = Buffer.from(rawSig.sig, 'base64url')
      if (expectedSig.length !== providedSig.length || !timingSafeEqual(expectedSig, providedSig)) {
        throw new CheckpointSignatureError('Invalid HMAC checkpoint signature', 'INVALID_SIGNATURE')
      }
    }

    return rawSig as CheckpointSignatureEnvelope
  }
}

let defaultSigner: CheckpointSigner | null = null

export function getDefaultCheckpointSigner(): CheckpointSigner {
  if (!defaultSigner) {
    defaultSigner = new CheckpointSigner()
  }
  return defaultSigner
}

export function setDefaultCheckpointSigner(signer: CheckpointSigner | null): void {
  defaultSigner = signer
}
