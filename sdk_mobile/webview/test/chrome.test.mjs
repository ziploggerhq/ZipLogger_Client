// chat.html in a real Chrome with a stand-in for the app. Playwright is no part of this repository: say where it is.
//   ZL_PLAYWRIGHT=<folder with node_modules/@playwright/test> [SHOTS=<folder for pictures>] node --test sdk_mobile/webview/test/chrome.test.mjs
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { build } from '../build.mjs'

const from = process.env.ZL_PLAYWRIGHT
const skip = from ? false : 'ZL_PLAYWRIGHT is not set'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
let browser
before(async () => { if (from) browser = await createRequire(join(resolve(from), 'package.json'))('@playwright/test').chromium.launch({ channel: 'chrome', headless: true }) })
after(() => browser?.close())

const team = (n, text, rest) => ({ id: `t${n}`, n, from: 'team', name: 'Noa', text, at: `2026-12-26T10:0${n % 10}:00Z`, ...rest })
const visitor = (n, text, rest) => ({ id: `v${n}`, n, from: 'visitor', text, at: `2026-12-26T10:0${n % 10}:00Z`, ...rest })
const START = { theme: {}, chat: { title: 'Talk to us', greeting: 'Hi! How can we help?', replyTime: 'We answer within a few hours', teamName: 'Acme' }, labels: {}, dir: 'ltr', language: 'en-US',
  current: null, list: [], messages: [], more: false, wantsEmail: false, draft: '', draftVersion: 1 }

/** The page as the app loads it. `say(state)` is the app; `sent()` is what it was told, `seen` what went wrong or out. */
async function open(state, { view = { width: 390, height: 844 }, ios, html = build(), init, scheme } = {}) {
  const context = await browser.newContext({ viewport: view, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: scheme || 'light', serviceWorkers: 'block' })
  const page = await context.newPage()
  const seen = { errors: [], requests: [], pages: 0 }
  page.on('pageerror', (e) => seen.errors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') seen.errors.push(m.text()) })
  context.on('page', () => seen.pages++)
  await context.route('**/*', (route) => {
    const url = route.request().url()
    if (url === 'https://chat.invalid/') return route.fulfill({ contentType: 'text/html', body: html })
    seen.requests.push(url)
    return url.endsWith('/face.png') ? route.fulfill({ contentType: 'image/png', body: PNG }) : route.abort()
  })
  await context.addInitScript((apple) => {
    globalThis.told = []
    globalThis.violations = []
    document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`))
    const post = (json) => { if (typeof json !== 'string') throw new Error('not a string'); told.push(JSON.parse(json)) }
    if (apple) globalThis.webkit = { messageHandlers: { ziplogger: { postMessage: post } } }; else globalThis.ZipLoggerNative = { post }
    const append = Element.prototype.append
    Element.prototype.append = function (...parts) { if (parts.some((p) => p === null || p === undefined || p === false)) console.error('appended nothing'); append.apply(this, parts) }
  }, !!ios)
  if (init) await context.addInitScript(init)
  await page.goto('https://chat.invalid/')
  const t = { page, context, seen, state: { ...START, ...state },
    // As an app writes it: an escaped literal in a script.
    say: (more) => { Object.assign(t.state, more); return page.evaluate(`ZipLoggerChatView.state(${JSON.stringify(JSON.stringify(t.state)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')})`) },
    sent: (type) => page.evaluate((x) => told.filter((m) => !x || m.type === x), type),
    shot: async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }) },
    end: () => page.evaluate(() => { const l = document.querySelector('ziplogger-engage').shadowRoot.querySelector('.log'); return Math.round(l.scrollHeight - l.scrollTop - l.clientHeight) }),
    async close() { assert.deepEqual(seen.errors, []); assert.deepEqual(await page.evaluate(() => violations), []); assert.equal(seen.pages, 0, 'no new window'); assert.equal(page.url(), 'https://chat.invalid/'); await context.close() } }
  assert.deepEqual(await t.sent(), [{ type: 'ready' }])
  if (state) assert.equal(await t.say({}), true)
  return t
}
const one = (id, rest) => ({ id, status: 'open', unread: 0, lastFrom: 'team', preview: 'Sure, here it is', lastMessageAt: '2026-12-26T10:05:00Z', ...rest })

test('a first message: greeting, email, draft, send, and the app answers with the state', { skip }, async () => {
  const t = await open({ wantsEmail: true, draft: 'I was ', theme: { accentColor: '#0f766e' }, chat: { ...START.chat, avatarUrl: 'https://example.com/face.png' } })
  const { page } = t
  assert.equal(await page.evaluate(() => document.activeElement.localName), 'body', 'no keyboard before it is wanted')
  await page.getByText('Hi! How can we help?').waitFor()
  await t.shot('1-first')
  const field = page.getByRole('textbox', { name: 'Write a message…' })
  assert.equal(await field.inputValue(), 'I was ')
  await field.click()
  await page.keyboard.press('End')
  await page.keyboard.type('here')
  assert.deepEqual((await t.sent('draft')).at(-1), { type: 'draft', text: 'I was here' })
  await page.getByLabel(/Your email/).fill('nobody')
  await page.getByRole('button', { name: 'Send' }).click()
  await page.getByText('Please check this answer.').waitFor()
  assert.deepEqual(await t.sent('send'), [])
  await page.getByLabel(/Your email/).fill('a@example.com')
  await page.getByRole('button', { name: 'Send' }).click()
  assert.deepEqual((await t.sent()).slice(-2), [{ type: 'draft', text: '' }, { type: 'send', text: 'I was here', email: 'a@example.com' }])
  await t.say({ current: 'c1', wantsEmail: false, draft: '', messages: [visitor(1, 'I was here', { state: 'sending' })] })
  assert.equal(await page.getByLabel(/Your email/).isVisible(), false)
  await t.say({ list: [one('c1')], messages: [visitor(1, 'I was here'), team(2, 'Sure, here it is')] })
  await page.getByText('Sure, here it is').waitFor()
  assert.deepEqual(await t.sent('seeing'), [{ type: 'seeing', id: null }, { type: 'seeing', id: 'c1' }])
  assert.deepEqual(t.seen.requests, ['https://example.com/face.png'])
  await t.close()
})

test('the list, a conversation, the ways back, and a new one', { skip }, async () => {
  const t = await open({ list: [one('a', { unread: 2, preview: 'Your parcel is on its way' }), one('b', { preview: 'שלום, איך אפשר לעזור לך היום עם ההזמנה?' })] })
  const { page } = t
  await t.shot('2-list')
  assert.deepEqual(await t.sent('seeing'), [{ type: 'seeing', id: false }])
  await page.getByText('Your parcel is on its way').click()
  assert.deepEqual((await t.sent()).slice(-2), [{ type: 'open', id: 'a' }, { type: 'seeing', id: 'a' }])
  assert.equal(await page.evaluate(() => document.querySelector('ziplogger-engage').shadowRoot.activeElement.className), 'log', 'reading, not writing')
  await t.say({ list: t.state.list })                      // on its way before the tap: it still says "no conversation"
  assert.equal((await t.sent('seeing')).length, 2)
  await t.say({ current: 'a', messages: [team(1, 'Your parcel is on its way')] })
  await page.getByRole('log').getByText('Your parcel is on its way').waitFor()
  await page.getByRole('button', { name: 'Conversations' }).click()
  assert.deepEqual((await t.sent('seeing')).at(-1), { type: 'seeing', id: false })
  await page.getByRole('button', { name: 'New conversation' }).click()
  assert.deepEqual((await t.sent()).slice(-2), [{ type: 'begin' }, { type: 'seeing', id: null }])
  await t.say({ current: null, messages: [] })
  assert.equal(await page.evaluate(() => ZipLoggerChatView.back()), true, 'the back button of the device: to the list')
  assert.equal(await page.evaluate(() => ZipLoggerChatView.back()), false, 'and out')
  await page.getByRole('button', { name: 'Close' }).click()
  assert.deepEqual(await t.sent('close'), [{ type: 'close' }])
  await page.getByText('New conversation').waitFor()       // still there until the app takes the screen away
  await page.keyboard.press('Escape')
  assert.equal((await t.sent('close')).length, 2)
  await t.say({})
  assert.deepEqual((await t.sent('seeing')).at(-1), { type: 'seeing', id: false }, 'a page that is used again says what is seen')
  await t.close()
})

test('a notification opens its conversation over the list', { skip }, async () => {
  const t = await open({ list: [one('a'), one('b')], openVersion: 0 })
  const last = async () => (await t.sent('seeing')).at(-1).id
  assert.equal(await last(), false)
  await t.say({ current: 'b', messages: [team(1, 'Good news')], openVersion: 1 })
  await t.page.getByRole('log').getByText('Good news').waitFor()
  assert.equal(await last(), 'b')
  await t.page.getByRole('button', { name: 'Conversations' }).click()
  await t.say({ list: [one('b'), one('a')] })
  assert.equal(await last(), false, 'other news leave the list alone')
  await t.say({ openVersion: 2 })
  assert.equal(await last(), 'b', 'also the conversation it was in before')
  assert.deepEqual((await t.sent()).filter((m) => m.type !== 'seeing'), [{ type: 'ready' }])
  await t.page.getByRole('button', { name: 'Conversations' }).click()
  await t.say({ current: null, messages: [], openVersion: 3, draft: 'Order 1042: ', draftVersion: 2 })
  assert.equal(await last(), null, 'words the app prepared, for a conversation that has not begun')
  assert.equal(await t.page.locator('textarea').inputValue(), 'Order 1042: ')
  await t.close()
})

test('a screen that is made again begins where the last one was', { skip }, async () => {
  const list = [one('a'), one('b')]
  const messages = [team(1, 'Good news')]
  for (const [what, state, seeing] of [
    ['on the list, with a conversation behind it', { current: 'a', messages, listing: true }, false],
    ['writing a new conversation', { listing: false }, null],
    ['in a conversation', { current: 'a', messages, listing: false }, 'a'],
    ['no list any more', { list: [], listing: true }, null],
    ['the app says nothing: no conversation', {}, false],
    ['the app says nothing: a conversation', { current: 'a', messages }, 'a'],
  ]) {
    const t = await open({ list, draft: 'half', ...state })
    assert.deepEqual(await t.sent(), [{ type: 'ready' }, { type: 'seeing', id: seeing }], what)
    assert.equal(await t.page.locator('textarea').inputValue(), 'half', what)
    // It is for the beginning only.
    if (seeing === null && !state.list) {
      assert.equal(await t.page.evaluate(() => ZipLoggerChatView.back()), true, 'the list is there to go back to')
      await t.say({ list: [one('b'), one('a')] })
      assert.deepEqual((await t.sent('seeing')).at(-1), { type: 'seeing', id: false })
    }
    await t.close()
  }
})

test('lying down with the keyboard: the box is above it, and the email is not lost', { skip }, async () => {
  for (const [height, ios] of [[150, false], [105, false], [120, true], [165, true], [190, true]]) {
    const t = await open({ wantsEmail: true }, { view: { width: 780, height: 330 }, ios })
    const { page } = t
    const at = (selector) => page.evaluate((s) => { const r = document.querySelector('ziplogger-engage').shadowRoot; const x = r.querySelector(s).getBoundingClientRect(); return { top: x.top, bottom: x.bottom, height: x.height, moved: r.querySelector('.box').scrollTop } }, selector)
    const fits = async (what) => { for (const s of ['textarea', '.send']) { const r = await at(s); assert.ok(r.moved === 0 && r.top >= 0 && r.bottom <= height && r.height >= 48, `${what}, ${height}: ${s} ${JSON.stringify(r)}`) } }
    await page.getByLabel(/Your email/).fill('nobody')
    await page.locator('textarea').tap()
    await page.setViewportSize({ width: 780, height })
    await fits('the keyboard came')
    await page.keyboard.type('Hello ')
    await fits('one line')
    await page.keyboard.insertText('word '.repeat(300))
    await fits('many lines')
    await t.shot(`9-lying-${height}`)
    // An iPhone has no back button: where there is room for the header, it stays.
    assert.equal(await page.getByRole('button', { name: 'Close' }).isVisible(), height > 160, `${height}: Close`)
    await page.getByRole('button', { name: 'Send' }).click()
    assert.deepEqual(await t.sent('send'), [], 'what is no address is not left out without a word')
    await fits('the error')
    await page.keyboard.press('Control+A')
    await page.keyboard.type('a@example.com')
    assert.ok((await at('.mail')).height >= 20)
    await page.getByRole('button', { name: 'Send' }).click()
    assert.equal((await t.sent('send'))[0].email, 'a@example.com')
    await page.setViewportSize({ width: 780, height: 330 })
    assert.equal(await page.getByRole('button', { name: 'Close' }).isVisible(), true)
    assert.equal((await at('.top')).top, 0)
    await t.close()
  }
})

test('lying down with very large text: a line in the box is not cut off while the email is written', { skip }, async () => {
  const init = () => { const real = CSS.supports.bind(CSS); CSS.supports = (...a) => a[1] === '-apple-system-body' || real(...a) }
  const html = build()
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1]
  const sha = (x) => createHash('sha256').update(x).digest('base64')
  const large = script.replace(/font = '-apple-system-body'/, "font = '34px sans-serif'")
  for (const [line, o] of [[48, { init, html: html.replace(script, () => large).replace(sha(script), () => sha(large)) }], [24, {}]]) {
    const t = await open({ wantsEmail: true, draft: 'From the sofa' }, { view: { width: 866, height: 127 }, ...o })
    await t.page.getByLabel(/Your email/).focus()
    const box = await t.page.evaluate(() => { const f = document.querySelector('ziplogger-engage').shadowRoot.querySelector('textarea'); const c = getComputedStyle(f); return { line: parseFloat(c.lineHeight), room: f.clientHeight - parseFloat(c.paddingTop), above: parseFloat(c.paddingTop) } })
    assert.equal(box.line, line)
    assert.ok(box.room >= line - 2, `a line of ${line} has ${box.room}`)
    if (line === 24) assert.equal(box.above, 11, 'with the usual letters nothing moves')
    await t.shot(`10-large-${line}`)
    await t.close()
  }
})

test('what people write is text, whatever it is, and links go to the app', { skip }, async () => {
  const bad = ['</script><script>told.push("run")</script>', '<img src=x onerror="told.push(1)">', 'a\u2028b\u2029c \u0000 "quoted" \\" \' ${told.push(2)} `', '<!-- <script>', 'javascript:told.push(3)', '\ud83d alone', '👩‍👩‍👧 مرحبا']
  const t = await open({ current: 'a', list: [one('a', { preview: bad[0] })], messages: [...bad.map((x, i) => team(i + 1, x, { name: bad[1] })), team(8, 'See https://example.com/a?b=1&c=%22x. or javascript:alert(1) or https://user:pw@example.com/')],
    chat: { title: bad[0], greeting: bad[1], replyTime: bad[2], teamName: '<b>x', avatarUrl: 'javascript:told.push(4)' }, labels: { writeMessage: '"><img src=x onerror=told.push(5)>' }, draft: '</textarea><script>told.push(6)</script>', theme: { accentColor: 'red;}*{display:none', background: '#fff' } })
  const { page } = t
  const drawn = await page.evaluate(() => { const r = document.querySelector('ziplogger-engage').shadowRoot; return { texts: [...r.querySelectorAll('.m')].map((n) => n.textContent), html: [...r.querySelectorAll('img,script,b *,iframe')].length, links: [...r.querySelectorAll('a')].map((a) => a.href), draft: r.querySelector('textarea').value } })
  assert.deepEqual(drawn.texts.slice(1, 8), bad)
  assert.equal(drawn.html, 0)
  assert.equal(drawn.draft, '</textarea><script>told.push(6)</script>')
  assert.deepEqual(drawn.links, ['https://example.com/a?b=1&c=%22x'])
  const link = page.getByRole('link')
  await link.click()
  await link.click({ button: 'middle' })
  await link.click({ modifiers: ['Control'] })
  await link.focus()
  await page.keyboard.press('Enter')
  assert.deepEqual(await t.sent('link'), Array(3).fill({ type: 'link', url: 'https://example.com/a?b=1&c=%22x' }))
  assert.deepEqual((await t.sent()).filter((m) => typeof m !== 'object'), [])
  assert.deepEqual(t.seen.requests, [])
  await t.shot('3-hostile')
  await t.close()
})

test('Hebrew, dark, a phone lying down, and the notch', { skip }, async () => {
  const messages = [team(1, 'שלום! ההזמנה שלך (מספר 4512) יצאה לדרך.'), visitor(2, 'תודה! מתי היא תגיע?'), team(3, 'Tomorrow, before 12:00. https://example.com/track/4512'), visitor(4, 'לא נשלח', { state: 'failed' })]
  const t = await open({ dir: 'rtl', language: 'he_IL', current: 'a', list: [one('a')], messages, more: true, theme: { theme: 'dark', accentColor: '#7c3aed' },
    chat: { title: 'דברו איתנו', replyTime: 'עונים תוך כמה שעות', teamName: 'התמיכה' }, labels: { you: 'אני', writeMessage: 'כתיבת הודעה…', older: 'הודעות קודמות', notSent: 'לא נשלח.', retry: 'ניסיון נוסף', close: 'סגירה' } })
  const { page } = t
  const cdp = await t.context.newCDPSession(page)
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } })
  await t.shot('4-hebrew')
  const at = (selector) => page.evaluate((s) => { const r = document.querySelector('ziplogger-engage').shadowRoot.querySelector(s).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }, selector)
  assert.equal((await at('.m.me')).left, 16, 'their own on the left')
  assert.ok((await at('.x')).left < 20 && (await at('.x')).top >= 59, 'close is on the left, under the notch')
  assert.ok((await at('.send')).bottom <= 844 - 34 - 12)
  for (const s of ['.x', '.back', '.send', '.fail button', '.old', 'textarea']) { const r = await at(s); assert.ok(r.width >= 48 && r.height >= 48, `${s} is ${r.width}x${r.height}`) }
  const box = await at('.box')
  assert.deepEqual([box.left, box.top, box.width, box.height], [0, 0, 390, 844])
  // The tip of the arrow is at half of its height: compared with its upper end, it is where "back" is. Counted in a page that may read pictures.
  const other = await t.context.newPage()
  const tip = await other.evaluate(async (png) => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]))
    const c = new OffscreenCanvas(image.width, image.height).getContext('2d')
    c.drawImage(image, 0, 0)
    const { data } = c.getImageData(0, 0, image.width, image.height)
    const ink = Array.from({ length: image.height }, (_, y) => { const x = Array.from({ length: image.width }, (_, i) => i).filter((i) => data[4 * (y * image.width + i) + 1] > 200); return x.length ? x.reduce((a, b) => a + b) / x.length : null }).filter((x) => x !== null)
    return ink[ink.length >> 1] - ink[0]
  }, (await page.getByRole('button', { name: 'Conversations' }).screenshot()).toString('base64'))
  assert.ok(tip > 2, `back leads to the right in Hebrew: ${tip}`)
  await other.close()
  t.seen.pages--
  await page.getByRole('button', { name: 'ניסיון נוסף' }).click()
  assert.deepEqual(await t.sent('again'), [{ type: 'again', id: 'v4' }])
  const older = page.getByRole('button', { name: 'הודעות קודמות' })
  await older.click()
  assert.equal(await older.isDisabled(), true)
  await t.say({ messages: [team(0, 'הודעה ישנה'), ...messages], more: false })
  assert.equal(await older.count(), 0)
  await page.setViewportSize({ width: 844, height: 390 })
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 21, left: 59, right: 59 } })
  await t.shot('5-hebrew-lying')
  assert.ok((await at('.x')).left >= 59 && (await at('.back')).right <= 844 - 59 + 1)
  assert.equal((await at('.box')).width, 844)
  await t.close()
})

test('a tablet is filled too', { skip }, async () => {
  const t = await open({ current: 'a', list: [one('a')], messages: [team(1, 'A long answer. '.repeat(40)), visitor(2, 'Thanks')], theme: { launcherPosition: 'bottom_left' } }, { view: { width: 1024, height: 1366 } })
  const box = await t.page.evaluate(() => { const r = document.querySelector('ziplogger-engage').shadowRoot.querySelector('.box').getBoundingClientRect(); return [r.left, r.top, r.width, r.height] })
  assert.deepEqual(box, [0, 0, 1024, 1366])
  await t.shot('6-tablet')
  await t.close()
})

test('the end of a long conversation stays above the keyboard, and who reads further up is left there', { skip }, async () => {
  const messages = Array.from({ length: 40 }, (_, i) => (i % 3 ? team : visitor)(i + 1, `Message ${i + 1} `.repeat(5)))
  const t = await open({ current: 'a', list: [one('a')], messages }, { init: () => {
    const real = globalThis.visualViewport
    const fake = Object.assign(new EventTarget(), { scale: 1, offsetTop: 0 })
    Object.defineProperty(fake, 'height', { get: () => fake.set ?? real.height })
    Object.defineProperty(globalThis, 'visualViewport', { value: fake })
  } })
  const { page } = t
  assert.equal(await t.end(), 0)
  await page.setViewportSize({ width: 390, height: 500 })          // Android: the view gets smaller
  await page.waitForFunction(() => { const l = document.querySelector('ziplogger-engage').shadowRoot.querySelector('.log'); return l.scrollHeight - l.scrollTop - l.clientHeight < 2 })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => { visualViewport.set = 480; visualViewport.offsetTop = 40; visualViewport.dispatchEvent(new Event('resize')) })   // iOS: the keyboard is over it
  const box = () => page.evaluate(() => { const r = document.querySelector('ziplogger-engage').shadowRoot.querySelector('.box').getBoundingClientRect(); return [r.top, r.bottom] })
  assert.deepEqual(await box(), [40, 520])
  await page.waitForFunction(() => { const l = document.querySelector('ziplogger-engage').shadowRoot.querySelector('.log'); return l.scrollHeight - l.scrollTop - l.clientHeight < 2 })
  await page.evaluate(() => { visualViewport.set = undefined; visualViewport.offsetTop = 0; visualViewport.dispatchEvent(new Event('resize')) })
  assert.deepEqual(await box(), [0, 844])
  await page.evaluate(() => { document.querySelector('ziplogger-engage').shadowRoot.querySelector('.log').scrollTop = 200 })
  await page.waitForTimeout(100)
  const place = () => page.evaluate(() => document.querySelector('ziplogger-engage').shadowRoot.querySelector('.log').scrollTop)
  await t.say({ messages: [...messages, team(41, 'New')] })
  assert.equal(await place(), 200)
  await page.setViewportSize({ width: 390, height: 500 })
  await page.waitForTimeout(100)
  assert.equal(await place(), 200)
  await t.shot('7-small')
  await t.close()
})

test('other words, colours or draft while it is open; what is being written stays', { skip }, async () => {
  const t = await open({ current: 'a', list: [one('a'), one('b')], messages: [team(1, 'Hello')], theme: { theme: 'auto' } }, { scheme: 'dark' })
  const { page } = t
  const field = page.locator('textarea')
  const back = () => page.evaluate(() => getComputedStyle(document.querySelector('ziplogger-engage').shadowRoot.querySelector('.box')).backgroundColor)
  assert.equal(await back(), 'rgb(31, 41, 55)')
  await field.click()
  await page.keyboard.type('Half a sen')
  const drafts = (await t.sent('draft')).length
  await page.emulateMedia({ colorScheme: 'light' })
  await page.waitForFunction(() => document.body.style.background === 'rgb(255, 255, 255)')
  assert.equal(await back(), 'rgb(255, 255, 255)')
  await t.say({ labels: { writeMessage: 'Schreiben…' }, draft: 'Half', theme: { accentColor: '#112233' } })
  assert.equal(await field.inputValue(), 'Half a sen', 'the draft of the app is older than what is in the box')
  assert.equal(await field.getAttribute('placeholder'), 'Schreiben…')
  await page.keyboard.type('tence')
  assert.equal(await field.inputValue(), 'Half a sentence', 'and the box still has the focus')
  assert.equal((await t.sent('draft')).length, drafts + 5)
  await t.say({ draft: 'From the app', draftVersion: 2 })
  assert.equal(await field.inputValue(), 'From the app')
  assert.equal((await t.sent('draft')).length, drafts + 5, 'and the app is not told what it said')
  await page.getByRole('button', { name: 'Conversations' }).click()
  await t.say({ theme: {} })
  assert.deepEqual((await t.sent('seeing')).at(-1), { type: 'seeing', id: false }, 'the list stays the list')
  await t.close()
})

test('a new conversation stays on the screen when the panel is made again, also with others in the list', { skip }, async () => {
  const t = await open({ list: [one('a'), one('b')], theme: { theme: 'auto' } })
  const { page } = t
  const field = page.locator('textarea')
  await page.getByRole('button', { name: 'New conversation' }).click()
  await field.fill('A new thought')
  const before = (await t.sent('seeing')).length
  await t.say({ chat: { ...START.chat, title: 'Acme Support' } })
  await page.getByText('Acme Support').waitFor()
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForFunction(() => document.body.style.background === 'rgb(31, 41, 55)')
  assert.equal(await field.isVisible(), true)
  assert.equal(await field.inputValue(), 'A new thought')
  assert.equal((await t.sent('seeing')).length, before, 'nothing else was on the screen in between')
  assert.equal(await page.evaluate(() => ZipLoggerChatView.back()), true, 'and the list is there to go back to')
  assert.equal(await field.isVisible(), false)
  await t.close()
})

test('iOS: the other way to the app, no constructed style sheets, no color-mix, the larger text', { skip }, async () => {
  // Safari 15 is not here to be asked. What it does not have is taken away.
  const html = build()
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1]
  const sha = (x) => createHash('sha256').update(x).digest('base64')
  const withText = (px) => { const less = script.replace(/color-mix\(/g, 'color-none(').replace(/font = '-apple-system-body'/, `font = '${px}px sans-serif'`); return html.replace(script, () => less).replace(sha(script), () => sha(less)) }
  const shown = async (o) => {
    const t = await open({ current: 'a', list: [one('a')], messages: [team(1, 'Hello'), visitor(2, 'Not sent', { state: 'failed' })] }, o)
    const styles = await t.page.evaluate(() => { const r = document.querySelector('ziplogger-engage').shadowRoot; const of = (s, p) => getComputedStyle(r.querySelector(s))[p]
      return { sheets: r.adoptedStyleSheets.length, foot: of('.foot', 'boxShadow'), face: of('.face', 'backgroundColor'), field: of('textarea', 'borderTopColor'), box: of('.box', 'position'), back: of('.back', 'width'), size: of('.z', 'webkitTextSizeAdjust'), letters: [of('textarea', 'fontSize'), of('.mail input', 'fontSize')].map(parseFloat) } })
    return { t, styles }
  }
  const apple = () => { globalThis.CSSStyleSheet = function () { throw new TypeError('Illegal constructor') }; const real = CSS.supports.bind(CSS); CSS.supports = (...a) => a[1] === '-apple-system-body' || real(...a) }
  const old = await shown({ ios: true, html: withText(34), init: apple })
  await old.t.shot('8-ios')
  const now = await shown({})
  assert.deepEqual([old.styles.sheets, now.styles.sheets, old.styles.size, now.styles.size], [0, 2, '200%', '100%'])
  for (const k of ['foot', 'face', 'field', 'box', 'back']) assert.equal(old.styles[k], now.styles[k], k)
  assert.equal(now.styles.foot, 'rgba(31, 41, 51, 0.18) 0px -1px 0px 0px')
  assert.equal(await old.t.page.evaluate(() => { const f = document.querySelector('ziplogger-engage').shadowRoot.querySelector('textarea'); return f.scrollHeight <= f.clientHeight }), true, 'the larger text fits in the box')
  assert.equal((await old.t.sent('seeing')).length, 1)
  // Below 16 pixels, counted after the text size, iOS zooms to the field, and the panel is not fitted above the keyboard any more.
  assert.deepEqual([old.styles.letters, now.styles.letters], [[32, 32], [16, 16]])
  for (const [px, size] of [[16, 94], [15, 88], [14, 82], [10, 80]]) {
    const small = await shown({ ios: true, html: withText(px), init: apple })
    assert.equal(small.styles.size, `${size}%`)
    for (const letters of small.styles.letters) assert.ok(letters >= 16 && letters < 17.5, `${letters} at ${size}%`)
    await small.t.close()
  }
  await old.t.close()
  await now.t.close()
})
