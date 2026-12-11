import { describe, test, expect } from 'bun:test'
import { createOriginPolicy, isLocalDevOrigin } from './origin-policy.js'

describe('origin policy (production CORS/WS rules)', () => {
  test('missing Origin is always rejected', () => {
    expect(createOriginPolicy([]).isOriginAllowed(null)).toBe(false)
    expect(createOriginPolicy(['https://app.example.com']).isOriginAllowed(undefined)).toBe(false)
  })

  test('empty allowlist (dev) allows localhost and dev tunnels only', () => {
    const { isOriginAllowed } = createOriginPolicy([])
    expect(isOriginAllowed('http://localhost:5173')).toBe(true)
    expect(isOriginAllowed('http://127.0.0.1:3000')).toBe(true)
    expect(isOriginAllowed('https://x.trycloudflare.com')).toBe(true)
    expect(isOriginAllowed('https://evil.example.com')).toBe(false)
  })

  test('explicit allowlist (prod) trusts only listed origins, not hosting wildcards or localhost', () => {
    const { isOriginAllowed } = createOriginPolicy(['https://app.example.com'])
    expect(isOriginAllowed('https://app.example.com')).toBe(true)
    expect(isOriginAllowed('https://app.example.com/')).toBe(true)
    expect(isOriginAllowed('https://x.run.app')).toBe(false)
    expect(isOriginAllowed('https://x.github.dev')).toBe(false)
    expect(isOriginAllowed('http://localhost:5173')).toBe(false)
    expect(isOriginAllowed('not a url')).toBe(false)
  })

  test('MIRA_ALLOW_LOCALHOST=1 re-enables localhost under an explicit allowlist', () => {
    const { isOriginAllowed } = createOriginPolicy(['https://app.example.com'], {
      MIRA_ALLOW_LOCALHOST: '1',
    } as NodeJS.ProcessEnv)
    expect(isOriginAllowed('http://localhost:5173')).toBe(true)
  })

  test('same-host origin and VS Code webviews are allowed', () => {
    const { isOriginAllowed } = createOriginPolicy(['https://app.example.com'])
    expect(isOriginAllowed('https://mira.internal:8443', 'mira.internal:8443')).toBe(true)
    expect(isOriginAllowed('vscode-webview://abc')).toBe(true)
  })

  test('isLocalDevOrigin matches only loopback hosts', () => {
    expect(isLocalDevOrigin('http://localhost:1')).toBe(true)
    expect(isLocalDevOrigin('http://localhost.evil.com')).toBe(false)
    expect(isLocalDevOrigin('garbage')).toBe(false)
  })
})
