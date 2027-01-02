import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  canonicalJsonForCheckpoint,
  CheckpointSignatureError,
  CheckpointSigner,
} from './checkpoint-signing.js'

describe('CheckpointSigner (Gap 23)', () => {
  test('canonical serialization ignores key ordering and signature field', () => {
    const a = canonicalJsonForCheckpoint({ b: 2, a: 1, signature: { sig: 'x' } })
    const b = canonicalJsonForCheckpoint({ a: 1, b: 2 })
    expect(a).toBe(b)
  })

  test('signs and verifies session checkpoint using Ed25519 keypair and rejects tampered payloads', () => {
    const pair = generateKeyPairSync('ed25519')
    const signer = new CheckpointSigner({
      algorithm: 'ed25519',
      ed25519PrivateKey: pair.privateKey,
      ed25519PublicKey: pair.publicKey,
    })

    const checkpoint = {
      version: 1,
      session: { id: 'sess-ed-1', role: 'developer', approvals: [] as string[] },
    }
    const signed = signer.sign(checkpoint, 1_700_000_000_000)
    expect(signed.signature.alg).toBe('ed25519')
    expect(signer.verify(signed).keyId).toBe(signer.keyId)

    // Public-key-only verifier succeeds on untampered payload
    const verifier = new CheckpointSigner({
      algorithm: 'ed25519',
      ed25519PublicKey: signer.exportPublicKeyPem()!,
      keyId: signer.keyId,
    })
    expect(verifier.verify(signed).payloadSha256).toBe(signed.signature.payloadSha256)

    // Tampered state (privilege escalation / fabricated approval) is rejected
    const tampered = structuredClone(signed)
    tampered.session.role = 'admin'
    expect(() => verifier.verify(tampered)).toThrow(CheckpointSignatureError)
  })

  test('signs and verifies via HMAC-SHA256 and rejects unsigned, wrong-key, or expired envelopes', () => {
    const signer = new CheckpointSigner({ algorithm: 'hmac-sha256', hmacSecret: 'test-secret-32-bytes-minimum-key!' })
    const other = new CheckpointSigner({ algorithm: 'hmac-sha256', hmacSecret: 'different-secret-32-bytes-key!!' })

    const signed = signer.sign({ version: 1, session: { id: 'sess-hmac-1' } }, 1_000)
    expect(signer.verify(signed).alg).toBe('hmac-sha256')

    expect(() => signer.verify({ version: 1, session: { id: 'unsigned' } })).toThrow(/no cryptographic signature/i)
    expect(() => other.verify(signed)).toThrow(CheckpointSignatureError)
    expect(() => signer.verify(signed, { maxAgeMs: 500, nowMs: 2_000 })).toThrow(/exceeded max allowed age/i)
  })
})
