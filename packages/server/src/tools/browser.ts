/**
 * Tool: browser — Playwright-based browser automation with isolated per-session contexts
 *
 * Provides: navigate / fetch / click / type / screenshot / scroll / snapshot / close
 * - Isolated Playwright BrowserContext per session/workspace partition (no shared cookie jar or active page)
 * - Accessibility/ARIA snapshot action for reliable semantic inspection alongside CSS selectors
 * - Route-level SSRF & workspace network-policy enforcement on every browser request
 * - Lazy-initialized shared Chromium process; falls back to native fetch for navigate/fetch
 * All actions return JsonValue, never any/unknown.
 */
import { z } from 'zod'
import type { ToolContext, ToolDef } from './registry.js'
import type { JsonValue } from '../types/index.js'
import { isBlockedFetchUrl } from '../guardrails/index.js'
import { sanitizeWebContent, stripHiddenHtml } from '../guardrails/web-sanitizer.js'
import { evaluateIsolationPolicy } from '../workspace/isolation-policy.js'
import { resolveNetworkPolicy, validateOutboundAccess } from '../workspace/network-policy.js'

// ── Playwright lazy singleton & per-session isolated contexts ──────

type PW = any
type Browser = any
type BrowserContext = any
type Page = any

interface BrowserSessionEntry {
  key: string
  sessionID?: string
  workspaceId?: string
  context: BrowserContext
  page: Page
  lastUsedAt: number
}

const MAX_BROWSER_SESSIONS = 16
const BROWSER_SESSION_IDLE_MS = 15 * 60_000

let _pw: PW | null = null
let _browser: Browser | null = null
let _launching: Promise<Browser | null> | null = null
const _sessions = new Map<string, BrowserSessionEntry>()

async function getPlaywright(): Promise<PW | null> {
  if (_pw) return _pw
  try {
    _pw = await import('playwright')
    return _pw
  } catch {
    return null
  }
}

async function getBrowser(): Promise<Browser | null> {
  if (_browser) return _browser
  if (_launching) return _launching

  const pw = await getPlaywright()
  if (!pw) return null

  const chromium = pw.chromium || (pw.default && pw.default.chromium)
  if (!chromium) return null

  _launching = chromium
    .launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    })
    .then((b: any) => {
      _browser = b
      _launching = null
      b.on('disconnected', () => {
        _browser = null
        _sessions.clear()
      })
      return b
    })
    .catch((err: unknown) => {
      _launching = null
      console.error('[browser] failed to launch chromium:', err)
      return null
    })

  return _launching
}

export function resolveBrowserPartitionKey(ctx?: Partial<ToolContext>, partition?: string): string {
  const custom = partition?.trim()
  const base = ctx?.sessionID
    ? ctx.workspaceId
      ? `${ctx.workspaceId}:${ctx.sessionID}`
      : ctx.sessionID
    : (ctx?.workspaceId ?? 'default')
  return custom ? `${base}:${custom}` : base
}

export function checkOutboundUrlForCtx(
  reqUrl: string,
  ctx?: Partial<ToolContext>,
): { ok: boolean; error?: string } {
  if (reqUrl === 'about:blank' || reqUrl.startsWith('data:text/')) {
    return { ok: true }
  }
  if (ctx?.workspaceContext) {
    const ws = ctx.workspaceContext
    const isoPolicy = evaluateIsolationPolicy({
      executionProfile: ws.executionProfile,
      repositoryPath: ws.repositoryPath,
      trustClass: ws.trustClass,
      isMiraCoreDev: ws.isMiraCoreDev,
    })
    const wsAllowedHosts = Array.isArray(ws.metadata?.allowedHosts)
      ? (ws.metadata.allowedHosts as unknown[]).filter((h): h is string => typeof h === 'string')
      : undefined
    const netSpec = resolveNetworkPolicy({
      mode: isoPolicy.networkMode,
      allowedHosts: wsAllowedHosts,
    })
    const netCheck = validateOutboundAccess(reqUrl, netSpec)
    if (!netCheck.allowed) {
      return {
        ok: false,
        error: netCheck.reason ?? 'Outbound network access blocked by workspace network policy',
      }
    }
  }
  return validateBrowserUrl(reqUrl)
}

async function attachRouteGuards(page: Page, ctx?: Partial<ToolContext>): Promise<void> {
  try {
    await page.route('**/*', (route: any) => {
      const reqUrl = String(route.request?.()?.url?.() ?? '')
      if (checkOutboundUrlForCtx(reqUrl, ctx).ok) {
        return route.continue()
      }
      return route.abort('blockedbyclient')
    })
  } catch {}
}

async function evictStaleSessions(now = Date.now()): Promise<void> {
  for (const [key, entry] of _sessions.entries()) {
    if (now - entry.lastUsedAt > BROWSER_SESSION_IDLE_MS || entry.page?.isClosed?.()) {
      _sessions.delete(key)
      await entry.context?.close?.().catch(() => {})
    }
  }
  while (_sessions.size >= MAX_BROWSER_SESSIONS) {
    let oldestKey: string | null = null
    let oldestTs = Infinity
    for (const [k, entry] of _sessions.entries()) {
      if (entry.lastUsedAt < oldestTs) {
        oldestTs = entry.lastUsedAt
        oldestKey = k
      }
    }
    if (!oldestKey) break
    const evicted = _sessions.get(oldestKey)
    _sessions.delete(oldestKey)
    await evicted?.context?.close?.().catch(() => {})
  }
}

async function createIsolatedContextAndPage(
  ctx?: Partial<ToolContext>,
): Promise<{ context: BrowserContext; page: Page } | null> {
  const browser = await getBrowser()
  if (!browser) return null
  const context =
    typeof browser.newContext === 'function'
      ? await browser.newContext()
      : browser
  const page = await context.newPage()
  await attachRouteGuards(page, ctx)
  return { context, page }
}

async function getOrCreateSessionPage(
  partitionKey: string,
  ctx?: Partial<ToolContext>,
): Promise<Page | null> {
  const existing = _sessions.get(partitionKey)
  if (existing && existing.page && !existing.page.isClosed()) {
    existing.lastUsedAt = Date.now()
    return existing.page
  }
  if (existing) {
    _sessions.delete(partitionKey)
    await existing.context?.close?.().catch(() => {})
  }
  await evictStaleSessions()
  const created = await createIsolatedContextAndPage(ctx)
  if (!created) return null
  _sessions.set(partitionKey, {
    key: partitionKey,
    sessionID: ctx?.sessionID,
    workspaceId: ctx?.workspaceId,
    context: created.context,
    page: created.page,
    lastUsedAt: Date.now(),
  })
  return created.page
}

/** Visible for tests & diagnostics: active isolated browser session partition keys. */
export function listBrowserSessions(): string[] {
  return [..._sessions.keys()]
}

/** Close all browser contexts for a given Mira sessionID (called on session.deleted). */
export async function closeBrowserForSession(sessionID: string): Promise<number> {
  if (!sessionID) return 0
  let closed = 0
  for (const [key, entry] of _sessions.entries()) {
    if (entry.sessionID === sessionID || key === sessionID || key.endsWith(`:${sessionID}`)) {
      _sessions.delete(key)
      await entry.context?.close?.().catch(() => {})
      closed++
    }
  }
  return closed
}

// ── Schema ─────────────────────────────────────────────────────────

const browserSchema = z
  .object({
    action: z
      .enum(['navigate', 'fetch', 'click', 'type', 'screenshot', 'scroll', 'snapshot', 'close'])
      .describe('Browser action'),
    url: z.string().url().optional().describe('URL for navigate/fetch/snapshot'),
    selector: z.string().max(500).optional().describe('CSS selector for click/type/scroll/screenshot'),
    text: z.string().max(5000).optional().describe('Text to type (for type action)'),
    direction: z
      .enum(['up', 'down', 'left', 'right'])
      .optional()
      .describe('Scroll direction (default: down)'),
    amount: z
      .number()
      .int()
      .min(1)
      .max(10000)
      .optional()
      .describe('Scroll amount in pixels (default: 500)'),
    maxChars: z
      .number()
      .int()
      .min(100)
      .max(100000)
      .optional()
      .describe('Max chars for fetch/snapshot (default 15000)'),
    partition: z
      .string()
      .max(80)
      .optional()
      .describe('Optional isolated context partition within the current session'),
  })
  .superRefine((v, ctx) => {
    if ((v.action === 'navigate' || v.action === 'fetch') && !v.url) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: `${v.action} requires url`,
      })
    }
    if (v.action === 'click' && !v.selector) {
      ctx.addIssue({
        code: 'custom',
        path: ['selector'],
        message: 'click requires selector',
      })
    }
    if (v.action === 'type' && (!v.selector || v.text === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['selector'],
        message: 'type requires selector and text',
      })
    }
  })

// ── Helper: strip HTML to readable text ────────────────────────────

function stripHtml(
  html: string,
  maxChars: number,
  source = 'browser',
): {
  text: string
  truncated: boolean
  firewall: { flagged: boolean; redactedCount: number; threatCategories: string[] }
} {
  const { cleaned: withoutHidden } = stripHiddenHtml(html)
  const plain = withoutHidden
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const fw = sanitizeWebContent(plain, {
    source,
    maxChars,
    wrapBoundary: true,
  })
  return {
    text: fw.sanitized,
    truncated: fw.truncated,
    firewall: {
      flagged: fw.flagged,
      redactedCount: fw.redactedCount,
      threatCategories: fw.threatCategories,
    },
  }
}

// ── Error formatting ───────────────────────────────────────────────

function formatError(err: unknown): { error: string; code?: string } {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('timeout') || msg.includes('Timeout')) {
    return { error: `Timeout: element not found or page did not respond in time`, code: 'TIMEOUT' }
  }
  if (msg.includes('strict mode violation') || msg.includes('multiple elements')) {
    return {
      error: `Multiple elements matched selector — use a more specific selector`,
      code: 'STRICT_MODE',
    }
  }
  if (msg.includes('element is not attached') || msg.includes('detached')) {
    return { error: `Element detached from DOM (page may have navigated)`, code: 'STALE_ELEMENT' }
  }
  if (
    msg.includes('page.click') ||
    msg.includes('page.fill') ||
    msg.includes('waiting for selector')
  ) {
    return { error: `Element not found: ${msg}`, code: 'NO_SUCH_ELEMENT' }
  }
  return { error: msg }
}

// ── Playwright action handlers ─────────────────────────────────────

async function pwNavigate(
  partitionKey: string,
  url: string,
  maxChars: number,
  ctx?: Partial<ToolContext>,
): Promise<JsonValue> {
  const page = await getOrCreateSessionPage(partitionKey, ctx)
  if (!page) return { error: 'Playwright chromium not available', via: 'navigate', url }

  try {
    const response = await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 })
    const html = await page.content()
    const { text, truncated, firewall } = stripHtml(html, maxChars, url)
    return {
      url,
      content: text,
      via: 'playwright',
      partition: partitionKey,
      truncated,
      sanitized: true,
      firewall,
      status: response?.status() ?? 0,
    } as JsonValue
  } catch (err) {
    return { ...formatError(err), via: 'navigate', url }
  }
}

async function pwFetch(
  url: string,
  maxChars: number,
  ctx?: Partial<ToolContext>,
): Promise<JsonValue> {
  const created = await createIsolatedContextAndPage(ctx)
  if (!created) {
    return nativeFetch(url, maxChars, ctx)
  }

  const { context, page } = created
  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    const html = await page.content()
    const { text, truncated, firewall } = stripHtml(html, maxChars, url)
    return {
      url,
      content: text,
      via: 'playwright',
      truncated,
      sanitized: true,
      firewall,
      status: response?.status() ?? 0,
    } as JsonValue
  } catch {
    return nativeFetch(url, maxChars, ctx)
  } finally {
    await context?.close?.().catch(() => {})
  }
}

async function nativeFetch(
  url: string,
  maxChars: number,
  ctx?: Partial<ToolContext>,
): Promise<JsonValue> {
  const MAX_REDIRECTS = 5
  let currentUrl = url
  let res: Response | null = null
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const check = checkOutboundUrlForCtx(currentUrl, ctx)
    if (!check.ok) {
      throw new Error(check.error ?? `Blocked URL: ${currentUrl}`)
    }
    res = await fetch(currentUrl, {
      headers: { 'User-Agent': 'Mira/0.1 (+https://mira.ai)' },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) throw new Error(`Redirect (${res.status}) missing Location header`)
      if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS})`)
      currentUrl = new URL(loc, currentUrl).toString()
      continue
    }
    break
  }
  if (!res) throw new Error(`Browser fetch failed for ${url}`)
  if (!res.ok) throw new Error(`Browser fetch failed: ${res.status} ${res.statusText} for ${currentUrl}`)
  const html = await res.text()
  const { text, truncated, firewall } = stripHtml(html, maxChars, currentUrl)
  return { url, content: text, truncated, sanitized: true, firewall, via: 'fetch' } as JsonValue
}

async function ensurePageAtUrl(page: Page, url?: string): Promise<void> {
  if (!url) return
  const currentUrl = page.url()
  if (currentUrl === 'about:blank') {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 })
    return
  }
  try {
    if (!url.startsWith(new URL(currentUrl).origin)) {
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 })
    }
  } catch {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 })
  }
}

async function pwClickWithUrl(
  partitionKey: string,
  url: string,
  selector: string,
  ctx?: Partial<ToolContext>,
): Promise<JsonValue> {
  const page = await getOrCreateSessionPage(partitionKey, ctx)
  if (!page) return { error: 'Playwright chromium not available', via: 'click', selector }

  try {
    await ensurePageAtUrl(page, url)
    await page.click(selector, { timeout: 10_000 })
    return {
      success: true,
      action: 'click',
      selector,
      url: page.url(),
      partition: partitionKey,
      via: 'playwright',
    } as JsonValue
  } catch (err) {
    return { ...formatError(err), via: 'click', selector, url }
  }
}

async function pwTypeWithUrl(
  partitionKey: string,
  url: string,
  selector: string,
  text: string,
  ctx?: Partial<ToolContext>,
): Promise<JsonValue> {
  const page = await getOrCreateSessionPage(partitionKey, ctx)
  if (!page) return { error: 'Playwright chromium not available', via: 'type', selector }

  try {
    await ensurePageAtUrl(page, url)
    await page.fill(selector, text, { timeout: 10_000 })
    return {
      success: true,
      action: 'type',
      selector,
      url: page.url(),
      partition: partitionKey,
      via: 'playwright',
      textLength: text.length,
    } as JsonValue
  } catch (err) {
    return { ...formatError(err), via: 'type', selector, url }
  }
}

async function pwScreenshotWithUrl(
  partitionKey: string,
  url: string,
  selector?: string,
  ctx?: Partial<ToolContext>,
): Promise<JsonValue> {
  const page = await getOrCreateSessionPage(partitionKey, ctx)
  if (!page) return { error: 'Playwright chromium not available', via: 'screenshot' }

  try {
    await ensurePageAtUrl(page, url)

    const opts = { type: 'png' as const, encoding: 'base64' as const }
    if (selector) {
      const element = await page.$(selector)
      if (!element) {
        return {
          error: `Element not found for selector: ${selector}`,
          code: 'NO_SUCH_ELEMENT',
          via: 'screenshot',
        }
      }
      const buf = await element.screenshot(opts)
      return {
        success: true,
        action: 'screenshot',
        selector,
        url: page.url(),
        partition: partitionKey,
        base64: Buffer.from(buf).toString('base64'),
        via: 'playwright',
      } as JsonValue
    }

    const buf = await page.screenshot(opts)
    return {
      success: true,
      action: 'screenshot',
      url: page.url(),
      partition: partitionKey,
      base64: Buffer.from(buf).toString('base64'),
      via: 'playwright',
    } as JsonValue
  } catch (err) {
    return { ...formatError(err), via: 'screenshot' }
  }
}

async function pwScrollWithUrl(
  partitionKey: string,
  url: string,
  selector: string | undefined,
  direction: string,
  amount: number,
  ctx?: Partial<ToolContext>,
): Promise<JsonValue> {
  const page = await getOrCreateSessionPage(partitionKey, ctx)
  if (!page) return { error: 'Playwright chromium not available', via: 'scroll' }

  try {
    await ensurePageAtUrl(page, url)

    if (selector) {
      await page.evaluate(
        ({ sel, dir, amt }: { sel: string; dir: string; amt: number }) => {
          const el = document.querySelector(sel)
          if (!el) throw new Error(`Element not found: ${sel}`)
          const scrollMap: Record<string, [number, number]> = {
            down: [0, amt],
            up: [0, -amt],
            right: [amt, 0],
            left: [-amt, 0],
          }
          const [x, y] = scrollMap[dir] ?? [0, amt]
          el.scrollBy({ left: x, top: y, behavior: 'smooth' })
        },
        { sel: selector, dir: direction, amt: amount },
      )
      return {
        success: true,
        action: 'scroll',
        selector,
        direction,
        amount,
        url: page.url(),
        partition: partitionKey,
        via: 'playwright',
      } as JsonValue
    }

    const scrollMap: Record<string, [number, number]> = {
      down: [0, amount],
      up: [0, -amount],
      right: [amount, 0],
      left: [-amount, 0],
    }
    const [x, y] = scrollMap[direction] ?? [0, amount]
    await page.evaluate(
      ({ px, py }: { px: number; py: number }) => window.scrollBy({ left: px, top: py, behavior: 'smooth' }),
      { px: x, py: y },
    )

    await new Promise((r) => setTimeout(r, 300))

    const scrollY = await page.evaluate(() => window.scrollY)
    const docHeight = await page.evaluate(() => document.documentElement.scrollHeight)
    const viewHeight = await page.evaluate(() => window.innerHeight)

    return {
      success: true,
      action: 'scroll',
      direction,
      amount,
      scrollY,
      docHeight,
      viewHeight,
      atBottom: scrollY + viewHeight >= docHeight - 10,
      atTop: scrollY <= 10,
      url: page.url(),
      partition: partitionKey,
      via: 'playwright',
    } as JsonValue
  } catch (err) {
    return { ...formatError(err), via: 'scroll' }
  }
}

export interface AriaInteractiveElement {
  ref: string
  role: string
  label: string
  selector: string
}

/**
 * Pure ARIA snapshot formatter and size limiter used by `pwSnapshot` and EV-1 evals.
 * Prefers Playwright's structured ARIA tree and falls back to labeled interactive elements.
 */
export function formatAriaSnapshotOutput(
  ariaTree: string,
  interactiveElements: readonly AriaInteractiveElement[],
  maxChars: number,
): { snapshot: string; truncated: boolean } {
  const safeMax = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0
  const snapshotText =
    ariaTree ||
    interactiveElements.map((e) => `[${e.ref}] ${e.role} "${e.label}" (${e.selector})`).join('\n')
  return {
    snapshot: snapshotText.slice(0, safeMax),
    truncated: snapshotText.length > safeMax,
  }
}

async function pwSnapshot(
  partitionKey: string,
  url: string | undefined,
  maxChars: number,
  ctx?: Partial<ToolContext>,
): Promise<JsonValue> {
  const page = await getOrCreateSessionPage(partitionKey, ctx)
  if (!page) return { error: 'Playwright chromium not available', via: 'snapshot' }

  try {
    await ensurePageAtUrl(page, url)
    const title = await page.title().catch(() => '')
    let ariaTree = ''
    try {
      const locator = page.locator('body')
      if (typeof locator?.ariaSnapshot === 'function') {
        ariaTree = String(await locator.ariaSnapshot())
      }
    } catch {}

    const interactiveElements = (await page
      .evaluate(() => {
        const nodes = Array.from(
          document.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"], [role="textbox"]'),
        ).slice(0, 60)
        return nodes.map((el, idx) => {
          const tag = el.tagName.toLowerCase()
          const role = el.getAttribute('role') || tag
          const label =
            el.getAttribute('aria-label') ||
            (el as HTMLInputElement).placeholder ||
            el.textContent?.trim() ||
            el.getAttribute('name') ||
            el.id ||
            ''
          const selector = el.id
            ? `#${el.id}`
            : el.getAttribute('name')
              ? `${tag}[name="${el.getAttribute('name')}"]`
              : `${tag}:nth-of-type(${idx + 1})`
          return {
            ref: `e${idx + 1}`,
            role,
            label: label.slice(0, 80),
            selector,
          }
        })
      })
      .catch(() => [])) as Array<{ ref: string; role: string; label: string; selector: string }>

    const formatted = formatAriaSnapshotOutput(ariaTree, interactiveElements, maxChars)
    const fw = sanitizeWebContent(formatted.snapshot, {
      source: page.url(),
      maxChars,
      wrapBoundary: true,
    })
    const safeInteractive = interactiveElements.map((el) => ({
      ...el,
      label: sanitizeWebContent(el.label, { maxChars: 80, wrapBoundary: false }).sanitized,
    }))
    const safeTitle = sanitizeWebContent(title, { maxChars: 200, wrapBoundary: false }).sanitized

    return {
      success: true,
      action: 'snapshot',
      url: page.url(),
      title: safeTitle,
      partition: partitionKey,
      snapshot: fw.sanitized,
      sanitized: true,
      firewall: {
        flagged: fw.flagged,
        redactedCount: fw.redactedCount,
        threatCategories: fw.threatCategories,
      },
      truncated: formatted.truncated || fw.truncated,
      interactiveElements: safeInteractive as unknown as JsonValue,
      via: 'playwright',
    } as JsonValue
  } catch (err) {
    return { ...formatError(err), via: 'snapshot' }
  }
}

// ── URL validation / guardrails ─────────────────────────────────────

function getBrowserUrlAllowlist(): Set<string> {
  const raw = process.env.MIRA_BROWSER_URL_ALLOWLIST?.trim()
  if (!raw) return new Set()
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  )
}

function getBrowserUrlBlocklist(): Set<string> {
  const raw = process.env.MIRA_BROWSER_URL_BLOCKLIST?.trim()
  if (!raw) return new Set()
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  )
}

function validateBrowserUrl(url?: string): { ok: boolean; error?: string } {
  if (!url) return { ok: true }
  const blocked = isBlockedFetchUrl(url)
  if (blocked) {
    return { ok: false, error: `URL blocked by guardrails: ${blocked}` }
  }
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase()
    const allowlist = getBrowserUrlAllowlist()
    if (
      allowlist.size > 0 &&
      !Array.from(allowlist).some((a) => host === a || host.endsWith('.' + a))
    ) {
      return { ok: false, error: `URL host ${host} not in browser allowlist` }
    }
    const blocklist = getBrowserUrlBlocklist()
    if (
      blocklist.size > 0 &&
      Array.from(blocklist).some((b) => host === b || host.endsWith('.' + b))
    ) {
      return { ok: false, error: `URL host ${host} is in browser blocklist` }
    }
  } catch {
    return { ok: false, error: `Invalid URL format` }
  }
  return { ok: true }
}

// ── Tool definition ────────────────────────────────────────────────

export const browserTool = {
  name: 'browser',
  description:
    'Isolated per-session browser automation: navigate/fetch a URL, snapshot ARIA tree & interactive selectors, click/type selectors, screenshot, scroll, or close the session context. Enforces SSRF guardrails and workspace network policy.',
  category: 'web',
  needsPermission: true,
  metadata: {
    riskLevel: 'medium',
    sideEffect: 'write',
    isReadOnly: false,
    isIdempotent: false,
    timeoutMs: 60_000,
  },
  schema: browserSchema,
  async execute(args, _ctx) {
    const {
      action,
      url,
      selector,
      text,
      direction = 'down',
      amount = 500,
      maxChars = 15000,
      partition,
    } = args as {
      action: string
      url?: string
      selector?: string
      text?: string
      direction?: string
      amount?: number
      maxChars?: number
      partition?: string
    }

    const validActions = ['navigate', 'fetch', 'click', 'type', 'screenshot', 'scroll', 'snapshot', 'close']
    if (!validActions.includes(action)) {
      return { error: `unknown browser action: ${action}` } as JsonValue
    }

    const partitionKey = resolveBrowserPartitionKey(_ctx, partition)

    if (action === 'close') {
      const closed = await closeBrowser(partitionKey)
      return { success: true, action: 'close', partition: partitionKey, closed } as JsonValue
    }

    if (url) {
      const urlCheck = checkOutboundUrlForCtx(url, _ctx)
      if (!urlCheck.ok) {
        return {
          error: urlCheck.error ?? 'URL blocked by policy',
          action,
          url,
          via: urlCheck.error?.includes('network policy') ? 'network-policy' : 'guardrails',
        } as JsonValue
      }
    }

    const pw = await getPlaywright()
    if (!pw) {
      if (action === 'navigate' || action === 'fetch') {
        return nativeFetch(String(url ?? ''), maxChars, _ctx)
      }
      return {
        error:
          'Playwright is required for browser automation actions (click/type/screenshot/scroll/snapshot). Install with: bun add playwright. Navigate/fetch can use native fetch fallback.',
        action,
        via: 'missing-dependency',
        required: 'playwright',
      } as JsonValue
    }

    switch (action) {
      case 'navigate':
        return pwNavigate(partitionKey, String(url!), maxChars, _ctx)
      case 'fetch':
        return pwFetch(String(url!), maxChars, _ctx)
      case 'click':
        return pwClickWithUrl(partitionKey, String(url ?? ''), String(selector!), _ctx)
      case 'type':
        return pwTypeWithUrl(partitionKey, String(url ?? ''), String(selector!), String(text!), _ctx)
      case 'screenshot':
        return pwScreenshotWithUrl(partitionKey, String(url ?? ''), selector, _ctx)
      case 'scroll':
        return pwScrollWithUrl(partitionKey, String(url ?? ''), selector, direction, amount, _ctx)
      case 'snapshot':
        return pwSnapshot(partitionKey, url, maxChars, _ctx)
      default:
        return { error: `unknown browser action: ${action}` } as JsonValue
    }
  },
} satisfies ToolDef<typeof browserSchema>

export default browserTool
export const tools = [browserTool]
export const tool = browserTool

/** Shutdown either a single isolated browser partition or all browser contexts/browser process. */
export async function closeBrowser(partitionKey?: string): Promise<boolean> {
  if (partitionKey) {
    const entry = _sessions.get(partitionKey)
    if (!entry) return false
    _sessions.delete(partitionKey)
    await entry.context?.close?.().catch(() => {})
    return true
  }
  const entries = [..._sessions.values()]
  _sessions.clear()
  for (const entry of entries) {
    await entry.context?.close?.().catch(() => {})
  }
  if (_browser) {
    await _browser.close().catch(() => {})
    _browser = null
  }
  return entries.length > 0
}
