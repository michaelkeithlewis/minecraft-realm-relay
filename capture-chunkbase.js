// Headless screenshot of Chunkbase's predicted structure map for our realm seed.
// Usage: node capture-chunkbase.js <seed> <app> <out.png>
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const CHROME = process.env.CHROME_PATH || undefined // falls back to Playwright's bundled Chromium

const seed = process.argv[2] || '1234567890'
const app = process.argv[3] || 'nether-fortress-finder'
const out = process.argv[4] || '/tmp/chunkbase.png'
const log = (...a) => console.log(...a)

;(async () => {
  const browser = await chromium.launch({ ...(CHROME ? { executablePath: CHROME } : {}), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 1.5 })
  const url = `https://www.chunkbase.com/apps/${app}#seed=${seed}&platform=bedrock`
  log('loading', url)
  try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }) } catch (e) { log('goto warn', e.message) }
  await page.waitForTimeout(2500)
  // dismiss cookie/consent banners if present
  for (const sel of ['button:has-text("Consent")', 'button:has-text("Accept")', 'button:has-text("AGREE")', 'button:has-text("I agree")', '.fc-cta-consent', 'button:has-text("Got it")']) {
    try { const b = await page.$(sel); if (b) { await b.click({ timeout: 1500 }); log('dismissed', sel); await page.waitForTimeout(800) } } catch (_) {}
  }
  // select a Bedrock version (default is Java)
  try {
    const selects = await page.$$('select')
    for (const s of selects) {
      const opts = await s.$$eval('option', os => os.map(o => ({ v: o.value, t: (o.textContent || '').trim() })))
      const bed = opts.find(o => /bedrock/i.test(o.t))
      if (bed) { await s.selectOption(bed.v); log('selected version:', bed.t); await page.waitForTimeout(1500); break }
    }
  } catch (e) { log('version warn', e.message) }
  // set the seed (32-bit form fits Bedrock; full 64-bit overflows)
  try {
    const inp = await page.$('input[type="text"], input[name="seed"], #seedInput, input[placeholder*="seed" i]')
    if (inp) { await inp.fill(''); await inp.fill(String(seed)); await inp.press('Enter'); log('typed seed into input'); await page.waitForTimeout(2000) }
  } catch (e) { log('seed input warn', e.message) }
  await page.waitForTimeout(6000) // let the canvas compute + render structures
  await page.screenshot({ path: out, fullPage: false })
  log('SCREENSHOT SAVED', out)
  // also dump the visible seed/text so we can confirm it loaded the right seed
  try { const t = await page.evaluate(() => document.body.innerText.slice(0, 600)); log('PAGE TEXT:', t.replace(/\n+/g, ' | ').slice(0, 400)) } catch (_) {}
  await browser.close()
})().catch(e => { log('FATAL', e.message); process.exit(1) })
