/** While the mock agent streams, can the user type, keep focus, and see the textarea (no overlay)? */
const { chromium } = require('playwright')
;(async () => {
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true })
  const page = await ctx.newPage()
  await page.goto('http://127.0.0.1:5199/', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1200)
  const ta = page.locator('textarea').first()
  await ta.click(); await ta.fill('please read a.ts'); await page.keyboard.press('Enter')
  const rows = []
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(700)
    await page.keyboard.type('x')
    rows.push(await page.evaluate(() => {
      const t = document.querySelector('textarea'); const r = t.getBoundingClientRect()
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return { len: t.value.length, disabled: t.disabled, readOnly: t.readOnly, focused: document.activeElement === t, hitIsTextarea: hit === t, streamingBtns: [...document.querySelectorAll('button')].map(b => (b.getAttribute('aria-label') || '').slice(0, 12)).filter(Boolean).slice(-4) }
    }))
  }
  console.log(JSON.stringify(rows))
  await browser.close()
})()
