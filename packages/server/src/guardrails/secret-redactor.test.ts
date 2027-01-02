import { describe, expect, test } from 'bun:test'
import {
  StreamingRedactionTransform,
  redactSecretText,
  redactShellOutput,
  shannonEntropy,
} from './secret-redactor.js'

describe('Dynamic Redaction Proxy & Secret Sanitization (Gap 30)', () => {
  test('redacts bare process.env secret literals even without KEY= prefix', () => {
    const fakeSecret = 'z9X!vQ8#mK2$pL7&wR4*nB6'
    const res = redactSecretText(`debug output leaked ${fakeSecret} into stdout`, {
      env: { MY_APP_API_KEY: fakeSecret, NODE_ENV: 'production' },
    })

    expect(res.redacted).toBe(true)
    expect(res.text).not.toContain(fakeSecret)
    expect(res.text).toContain('[REDACTED]')
    expect(res.stats.envMatches).toBe(1)
  })

  test('redacts unknown high-entropy credential tokens while preserving git commit SHAs and paths', () => {
    const highEntropy = 'Ab9kQ2mZ7xP4vL8nR3wT6yH1cF5jD0sG'
    const gitSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    expect(shannonEntropy(highEntropy)).toBeGreaterThan(4.1)

    const text = [
      `custom_provider_val="${highEntropy}"`,
      `commit=${gitSha}`,
      `file=/home/user/workspace/project/src/index.ts`,
    ].join('\n')

    const res = redactSecretText(text, { env: {} })
    expect(res.text).not.toContain(highEntropy)
    expect(res.text).toContain('[REDACTED]')
    expect(res.text).toContain(gitSha)
    expect(res.text).toContain('/home/user/workspace/project/src/index.ts')
  })

  test('redactShellOutput scrubs stdout and stderr with DB connection passwords & API keys', () => {
    const fakeKey = 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'
    const res = redactShellOutput(
      {
        stdout: `Connecting to postgres://admin:SuperSecretPass99@db.internal:5432/app\n`,
        stderr: `Auth failed using key ${fakeKey}\n`,
      },
      { env: {} },
    )

    expect(res.redacted).toBe(true)
    expect(res.stdout).not.toContain('SuperSecretPass99')
    expect(res.stdout).toContain('postgres://admin:[REDACTED]@db.internal:5432/app')
    expect(res.stderr).not.toContain(fakeKey)
    expect(res.stderr).toContain('[REDACTED]')
  })

  test('StreamingRedactionTransform catches secrets split across chunk boundaries', () => {
    const fakeToken = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
    const stream = new StreamingRedactionTransform({ overlapChars: 64, env: {} })

    const out1 = stream.push('x'.repeat(120) + '\nHEADER ' + fakeToken.slice(0, 15))
    const out2 = stream.push(fakeToken.slice(15) + ' trailing\n')
    const out3 = stream.flush()
    const combined = out1 + out2 + out3

    expect(combined).not.toContain(fakeToken)
    expect(combined).toContain('[REDACTED]')
    expect(stream.redactionCount).toBeGreaterThanOrEqual(1)
  })
})
