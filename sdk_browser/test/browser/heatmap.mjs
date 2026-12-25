// Click capture in a real Chromium, on a real page: selectors, positions, privacy, dead clicks, batching.
// Not part of `npm test` (this package has no dependencies). Run it with Playwright from anywhere:
//   PLAYWRIGHT=/path/to/node_modules/@playwright/test node test/browser/heatmap.mjs
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || '@playwright/test')
const root = fileURLToPath(new URL('../../', import.meta.url))
const received = [], requests = []

const PAGE = options => `<!doctype html><title>Secret title</title>
<style>body{margin:0;height:3000px} #hero{position:absolute;left:100px;top:200px;width:200px;height:100px}
 #pad{position:absolute;left:100px;top:400px} #far{position:absolute;left:0;top:2000px;width:400px;height:200px}
 .row{position:absolute;left:500px;top:200px} .row button{display:block;width:120px;height:40px}</style>
<button id="hero"><span>Buy for Jane Doe</span></button>
<div class="row"><button>one</button><button id="radix-77">two</button><button id="works">works</button></div>
<div id="pad" data-ziplogger-mask><button>1</button><button>2</button></div>
<div id="wages" class="salary" style="position:absolute;left:100px;top:460px">90210</div>
<input id="note" value="private note" style="position:absolute;left:100px;top:520px">
<input id="pw" type="password" value="hunter2" style="position:absolute;left:100px;top:560px">
<div id="far">far</div>
<script type="module">
 import { ZipLoggerBrowser } from '/index.js'
 import { attachHeatmap } from '/heatmap.js'
 document.getElementById('works').onclick = e => { e.stopPropagation(); document.getElementById('far').textContent = 'changed' }
 window.zl = new ZipLoggerBrowser({ endpoint: location.origin, apiKey: 'test', flushIntervalMs: 300, sessionReplay: { maskSelector: '.salary' } })
 window.heat = attachHeatmap(window.zl, ${JSON.stringify(options)})
</script>`

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname
  if (req.method === 'POST') {
    let body = ''
    for await (const part of req) body += part
    requests.push({ path, body })
    if (path === '/ingest/v1/events') received.push(...body.split('\n').filter(Boolean).map(line => JSON.parse(line)))
    res.writeHead(202, { 'content-type': 'application/json' }).end('{}'); return
  }
  if (path.endsWith('.js')) {
    try { res.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(root + path.slice(1))) } catch { res.writeHead(404).end() }
    return
  }
  res.writeHead(200, { 'content-type': 'text/html' })
    .end(PAGE({ enabled: true, hasConsent: path !== '/noconsent', sampleRate: 1, deadClicks: true }))
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' })
let checks = 0
const check = (name, fn) => { fn(); checks++; console.log('ok', name) }
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  const clicks = () => received.filter(e => e.name === 'heatmap_click').map(e => e.properties)
  const settled = () => page.waitForTimeout(1600)

  await page.goto(`${origin}/orders/4412/items?email=jane@example.com`)
  await page.waitForFunction(() => window.heat?.state === 'collecting')

  await page.mouse.click(150, 225); await settled()                     // a quarter into #hero, on the text inside it
  check('position, sizes and selector of a real click', () => {
    const [c] = clicks()
    assert.equal(clicks().length, 1)
    assert.equal(c.hm_el, '#hero'); assert.equal(c.hm_tag, 'button'); assert.equal(c.hm_route, '/orders/:id/items')
    assert.equal(c.hm_ex, 250); assert.equal(c.hm_ey, 250)
    assert.equal(c.hm_ph, 3000); assert.equal(c.hm_vh, 800)
    assert.equal(c.hm_x, Math.round(150 / c.hm_pw * 1000)); assert.equal(c.hm_y, 75)
  })
  check('a button that does nothing is a dead click', () => assert.equal(clicks()[0].hm_dead, 1))

  await page.mouse.click(550, 220); await page.mouse.click(550, 260); await page.mouse.click(550, 300); await settled()
  check('elements without a proper name are found by place, and life in the page is not a dead click', () => {
    const [one, two, works] = clicks().slice(1)
    assert.equal(one.hm_el, 'body>div:nth-of-type(1)>button:nth-of-type(1)')
    assert.equal(two.hm_el, 'body>div:nth-of-type(1)>button:nth-of-type(2)')
    assert.equal(works.hm_el, '#works'); assert.equal(works.hm_dead, undefined)      // it also stops the event: still seen
  })
  const found = await page.evaluate(sel => sel.map(s => document.querySelectorAll(s).length), clicks().map(c => c.hm_el))
  check('every selector finds exactly one element again', () => assert.deepEqual(found, found.map(() => 1)))

  let before = clicks().length
  for (const sel of ['#pad button', '#wages', '#pw']) await page.locator(sel).first().click()
  await settled()
  check('masked, blocked and password elements record nothing', () => assert.equal(clicks().length, before))

  await page.locator('#note').click(); await page.keyboard.type('typed words'); await settled()
  check('a text field records where, never what', () => { assert.equal(clicks().length, before + 1); assert.equal(clicks().at(-1).hm_el, '#note') })

  await page.evaluate(() => window.scrollTo(0, 1800)); await page.mouse.click(200, 300); await settled()
  check('a scrolled click is placed on the page, not on the window', () => { assert.equal(clicks().at(-1).hm_el, '#far'); assert.equal(clicks().at(-1).hm_y, 700) })

  await page.evaluate(() => { window.scrollTo(0, 0); history.pushState({}, '', '/cart') })
  await page.mouse.click(150, 225, { clickCount: 1 }); await page.mouse.click(151, 226); await page.mouse.click(152, 226); await settled()
  check('three quick clicks are one rage click, on the page the app moved to', () => {
    const last = clicks().slice(-3)
    assert.deepEqual(last.map(c => c.hm_rage), [undefined, undefined, 1]); assert.ok(last.every(c => c.hm_route === '/cart'))
  })

  check('nothing the page says left the browser', () => {
    const heat = JSON.stringify(received.filter(e => e.name === 'heatmap_click'))
    for (const secret of ['Jane', 'jane', 'Secret', 'private note', 'hunter2', 'typed', '90210', 'Buy', '4412']) assert.ok(!heat.includes(secret), secret)
  })
  check('clicks travel in batches', () => assert.ok(requests.filter(r => r.path === '/ingest/v1/events').length < clicks().length + 1, `${requests.length}`))

  before = clicks().length
  await page.mouse.click(550, 220)
  await page.goto('about:blank'); await new Promise(r => setTimeout(r, 500))
  check('a click held back when the page closes is still sent', () => assert.equal(clicks().length, before + 1))

  before = clicks().length
  await page.goto(`${origin}/noconsent`); await page.waitForFunction(() => window.heat)
  await page.mouse.click(150, 225); await settled()
  check('without consent nothing is recorded', () => assert.equal(clicks().length, before))
  await page.evaluate(() => window.heat.setConsent(true)); await page.mouse.click(150, 225); await settled()
  check('and it starts when consent is given', () => assert.equal(clicks().length, before + 1))
  assert.deepEqual(errors, [])
  console.log(`${checks} checks passed, ${clicks().length} clicks, Chromium ${browser.version()}`)
} finally { await browser.close(); server.close() }
