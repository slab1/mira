import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const WEB_ROOT = resolve(import.meta.dir, '../..')
const REPO_ROOT = resolve(WEB_ROOT, '../..')

function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf-8')
}

function webSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      out.push(...webSourceFiles(full))
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name) &&
      !full.includes(`${join('src', '__tests__')}`)
    ) {
      out.push(full)
    }
  }
  return out
}

describe('web security baseline', () => {
  test('vite config never embeds secrets and guards the dev token endpoint', () => {
    const vite = read('packages/web/vite.config.ts')
    expect(vite).not.toContain('FIRST_RUN_TOKEN')
    expect(vite).not.toContain("'import.meta.env.VITE_MIRA_TOKEN'")
    expect(vite).not.toContain('JSON.stringify(FIRST_RUN_TOKEN)')
    expect(vite).toContain("envPrefix: ['VITE_API_URL']")
    expect(vite).not.toContain('configurePreviewServer')
    expect(vite).toContain('isLoopbackDevTokenRequest')
    expect(vite).toContain("apply: 'serve'")
    expect(vite).toContain('host: WEB_HOST')
    expect(vite).not.toContain('host: true')
    expect(vite).not.toContain('cors: true')
    // /auth must not be proxied — the token route is only the guarded dev middleware.
    expect(vite).not.toContain("'/auth':")
  })

  test('no web source reads a build-time token from import.meta.env', () => {
    for (const file of webSourceFiles(join(WEB_ROOT, 'src'))) {
      const content = readFileSync(file, 'utf-8')
      expect(content).not.toContain('VITE_MIRA_TOKEN')
    }
  })

  test('client never persists the bearer token in localStorage', () => {
    const client = read('packages/web/src/api/client.ts')
    expect(client).not.toContain('localStorage.setItem(TOKEN_KEY')
    expect(client).not.toContain('localStorage.getItem(TOKEN_KEY')
    expect(client).toContain("const TOKEN_ORIGIN_KEY = 'mira_token_origin'")
    expect(client).toContain('hasUnconfirmedApiUrl')
    // Terminal WS auth must not place the token in the query string.
    expect(client).not.toContain("params.set('token', token)")
  })

  test('index.html ships a CSP and loads no third-party fonts', () => {
    const html = read('packages/web/index.html')
    expect(html).toContain('http-equiv="Content-Security-Policy"')
    expect(html).toContain("script-src 'self'")
    expect(html).toContain("object-src 'none'")
    expect(html).not.toContain('fonts.googleapis.com')
    expect(html).not.toContain('fonts.gstatic.com')
  })

  test('server sends CSP and frame protection headers on responses', () => {
    const middleware = read('packages/server/src/middleware/index.ts')
    expect(middleware).toMatch(/c\.header\(\s*'Content-Security-Policy'/)
    expect(middleware).toContain("c.header('X-Frame-Options', 'DENY')")
    expect(middleware).toContain('MIRA_WEB_CSP')
  })

  test('proposal PR links are protocol-validated before rendering', () => {
    // The page is split across Evolution.tsx and pages/evolution/*.tsx; the guarantee covers all of it.
    const dir = join(WEB_ROOT, 'src', 'pages', 'evolution')
    const evolution = [
      read('packages/web/src/pages/Evolution.tsx'),
      ...readdirSync(dir)
        .filter((f) => f.endsWith('.tsx'))
        .map((f) => readFileSync(join(dir, f), 'utf-8')),
    ].join('\n')
    expect(evolution).toContain('safeHttpHref(p.prUrl)')
    expect(evolution).not.toContain('href={p.prUrl}')
  })

  test('production web source has no @ts-nocheck suppressions', () => {
    const files = webSourceFiles(join(WEB_ROOT, 'src'))
    expect(files.length).toBeGreaterThan(0)
    const suppressed = files.filter((f) => readFileSync(f, 'utf-8').includes('@ts-nocheck'))
    expect(suppressed).toEqual([])
  })

  test('PWA manifest references real icon files, not data: placeholders', () => {
    const manifest = JSON.parse(read('packages/web/public/manifest.json')) as {
      icons?: Array<{ src?: string; sizes?: string; purpose?: string; type?: string }>
    }
    const icons = manifest.icons ?? []
    expect(icons.length).toBeGreaterThanOrEqual(3)
    for (const icon of icons) {
      expect(typeof icon.src).toBe('string')
      expect(String(icon.src)).not.toContain('data:')
      expect(existsSync(join(WEB_ROOT, 'public', String(icon.src)))).toBe(true)
    }
    expect(icons.some((i) => i.purpose === 'maskable' && i.src?.endsWith('.png'))).toBe(true)
    expect(icons.some((i) => i.sizes === '192x192')).toBe(true)
    expect(icons.some((i) => i.sizes === '512x512')).toBe(true)
    const sw = read('packages/web/public/sw.js')
    expect(sw).toContain('./icons/icon-192.png')
  })
})
