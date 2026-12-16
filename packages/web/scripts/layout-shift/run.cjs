/**
 * Layout-shift harness for the chat. Measures Cumulative Layout Shift and element
 * mounts/unmounts on a phone-sized viewport while a mock agent streams a turn.
 *
 *   bun scripts/layout-shift/mock-server.ts &            # mock Mira API on :4199
 *   MIRA_DEV_PORT=4199 DISABLE_HMR=true npx vite --port 5199 --host 127.0.0.1 &
 *   node scripts/layout-shift/run.cjs                    # needs playwright
 *
 * Healthy output is an empty or near-zero "layout shifts" list. Not run in CI.
 */
const { chromium } = require('playwright')
;(async () => {
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true })
  const page = await ctx.newPage()
  await page.addInitScript(() => {
    window.__mut = []; window.__ls = []; try { new PerformanceObserver((l)=>{ for (const e of l.getEntries()) window.__ls.push({t: Math.round(e.startTime - window.__t0), v: +e.value.toFixed(4), n: (e.sources||[]).map(s=>({node: s.node && (s.node.getAttribute ? (s.node.getAttribute('data-slot')||String(s.node.className).slice(0,40)||s.node.tagName) : 'text'), prev: s.previousRect && [Math.round(s.previousRect.y),Math.round(s.previousRect.height)], cur: s.currentRect && [Math.round(s.currentRect.y),Math.round(s.currentRect.height)]})).slice(0,4)}) }).observe({type:'layout-shift', buffered:true}) } catch(e){}
    window.__t0 = 0
    const rec = (kind, el) => {
      if (!(el instanceof HTMLElement)) return
      const slot = el.getAttribute('data-slot') || el.className?.toString().split(' ')[0] || el.tagName.toLowerCase()
      window.__mut.push({ t: Math.round(performance.now() - window.__t0), kind, slot, tag: el.tagName })
    }
    new MutationObserver((ms) => {
      for (const m of ms) {
        m.addedNodes.forEach((n) => rec('add', n))
        m.removedNodes.forEach((n) => rec('rm', n))
      }
    }).observe(document, { childList: true, subtree: true })
  })
  page.on('console', (m) => { if (m.type() === 'error') console.log('console.error', m.text().slice(0, 160)) })
  await page.goto('http://127.0.0.1:5199/', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)
  await page.screenshot({ path: 'boot.png' })
  const ta = page.locator('textarea').first()
  console.log('textarea count', await page.locator('textarea').count())
  await ta.click()
  await ta.fill('please read a.ts')
  await page.evaluate(() => { window.__t0 = performance.now(); window.__mut.length = 0 })
  await page.screenshot({ path: 'pre.png' })
  await page.keyboard.press('Enter')
  await page.waitForTimeout(1200)
  await page.screenshot({ path: 'during.png' })
  console.log('composer html', (await page.evaluate(() => { const c=document.querySelector('[data-slot=composer]'); return c ? Array.from(c.children).map(x=>x.tagName+':'+(x.getAttribute('data-slot')||x.className||'').toString().slice(0,50)+':'+Math.round(x.getBoundingClientRect().height)).join(' | ') : 'none' })))
  await page.waitForTimeout(7800)
  await page.screenshot({ path: 'after.png' })
  const mut = await page.evaluate(() => window.__mut)
  console.log('layout shifts', JSON.stringify(await page.evaluate(() => window.__ls)))
  const agg = {}
  for (const m of mut) { const k = `${m.kind} ${m.slot}`; agg[k] = (agg[k] || 0) + 1 }
  console.log(JSON.stringify(agg, null, 1))
  const turns = mut.filter((m) => m.slot === 'turn')
  console.log('turn mutations', JSON.stringify(turns))
  require('fs').writeFileSync('mut.json', JSON.stringify(mut))
  await browser.close()
})()
