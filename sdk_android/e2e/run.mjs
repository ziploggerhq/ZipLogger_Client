// Drives the sample app on a connected emulator (API 33 or later) through what a user does, against server.mjs.
//   ANDROID_HOME=… node run.mjs [--apk path] [--shots folder] [part of a test's name …]
// Everything is done from outside, as a person would: taps, keys, the screen as Android's accessibility tree has it.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { sign } from './server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1] }
const APK = option('--apk', join(here, '../sample/build/outputs/apk/debug/sample-debug.apk'))
const SHOTS = option('--shots', join(here, 'build/shots'))
const APP = 'dev.ziplogger.chat.sample'
const adbPath = process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : 'adb'
const raw = (...a) => execFileSync(adbPath, a, { maxBuffer: 64 << 20, timeout: 120_000 })
const shell = (c) => raw('shell', c).toString()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`

// ---- the server's other side --------------------------------------------------------------------------------------------------
const PORT = 15960
const test = async (what, body = {}) => (await fetch(`http://127.0.0.1:${PORT}/_test/${what}`, { method: 'POST', body: JSON.stringify(body) })).json()
const sent = async (text) => (await test('state')).conversations.flatMap((c) => c.messages.filter((m) => m.from === 'visitor' && m.text === text).map((m) => ({ ...m, conversation: c.id })))

// ---- the phone ------------------------------------------------------------------------------------------------------------------
/** Everything on the screen, and what was announced (e2e/reader). */
function read() {
  for (let i = 0; i < 20; i++) {
    const data = /data="([^"]*)"/.exec(shell('am broadcast -a dev.ziplogger.chat.READ'))?.[1]
    if (data) return JSON.parse(Buffer.from(data, 'base64').toString())
    execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 300)'])
  }
  throw new Error('The reader does not answer. Is it switched on?')
}
const placed = ({ at: [x0, y0, x1, y1], ...n }) => ({ ...n, text: n.hint ? '' : n.text, id: n.id.split('/').at(-1), x0, y0, x1, y1, x: (x0 + x1) >> 1, y: (y0 + y1) >> 1 })
function nodes() {
  const all = read().nodes.map(placed)
  const web = all.findIndex((n) => n.kind === 'android.webkit.WebView' && n.app === APP)
  if (web < 0) return all
  // What is in the page comes from the page (page.mjs), where the web view is from Android.
  const { x0, y0 } = all[web]
  try {
    raw('forward', 'tcp:15961', `localabstract:webview_devtools_remote_${shell(`pidof ${APP}`).trim()}`)
    const page = JSON.parse(execFileSync(process.execPath, [join(here, 'page.mjs'), '15961'], { timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }))
    return [...all.slice(0, web + 1), ...page.map((n) => placed({ ...n, app: APP, at: n.at.map((v, i) => Math.round(v + (i % 2 ? y0 : x0))) }))]
  } catch { return all.slice(0, web + 1) }      // not there yet
}
const named = (n, what) => n.text === what || n.desc === what || n.id === what
async function until(what, find, ms = 25_000) {
  const end = Date.now() + ms
  for (;;) {
    const found = await find()
    if (found) return found
    if (Date.now() > end) throw new Error(`Never came: ${what}\n${nodes().filter((n) => n.text || n.desc).map((n) => `    ${n.id} "${n.text || n.desc}" ${n.x0},${n.y0} ${n.x1},${n.y1}`).join('\n')}`)
    await sleep(250)
  }
}
const see = (what, ms) => until(`"${what}" on the screen`, () => nodes().find((n) => named(n, what) || n.text.includes(what)), ms)
const notSee = (what, ms) => until(`"${what}" gone from the screen`, () => !nodes().some((n) => named(n, what) || n.text.includes(what)), ms)
const tap = async (what) => { const n = await until(`"${what}" to press`, () => nodes().find((x) => named(x, what))); shell(`input tap ${n.x} ${n.y}`); return n }
const box = () => nodes().find((n) => n.kind === 'android.widget.EditText' && !['ziplogger_email', 'e', 'user'].includes(n.id) && n.app === APP)
const emailBox = () => nodes().find((n) => n.kind === 'android.widget.EditText' && (n.id === 'ziplogger_email' || n.id === 'e'))
/** The keyboard makes a capital of a sentence's first letter. */
const start = (s) => s && s[0].toLowerCase() + s.slice(1)
/**
 * Keys for the field that has the focus. They go through the keyboard. One that does not answer for 2.5 seconds, as when it has just started
 * on a busy computer, gets passed by, and writes the same letters later in other places: Android does that to every field, also in an app
 * without this chat. So it has to be up before, and what stands in the field is looked at after, and never typed again.
 */
async function type(text, field = box) {
  await until('the keyboard, before anything is typed', keyboard)
  const want = ((await until('the field to type in', field)).text) + text
  const since = shell("date '+%m-%d %H:%M:%S.000'").trim()
  shell(`input text ${quote(text.replaceAll(' ', '%s'))}`)
  let got
  try { await until('what was typed', () => start(got = field()?.text) === start(want), 15_000) } catch {
    const slow = shell(`logcat -d -T '${since}' -s InputMethodManager:W`).split('\n').filter((x) => x.includes('Timeout waiting for IME'))
    throw new Error(`The typing went wrong, before anything was sent: the field has ${JSON.stringify(got)}, and not ${JSON.stringify(want)}.\n${slow.length ? `The keyboard did not answer in time, which scrambles any field:\n${slow.slice(-3).join('\n')}` : 'Android did not say that the keyboard was late, so it may be the chat: look for what else changes the field.'}`)
  }
}
const write = async (text) => { const b = await until('the box', box); shell(`input tap ${b.x} ${b.y}`); await sleep(700); await type(text) }
const press = () => tap('Send')
const say = async (text) => { await write(text); await press(); await until(`"${text}" at the server`, async () => (await sent(text)).length === 1) }
/** As its icon does: what is open is brought to the front. */
const icon = (extras = '') => shell(`am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -f 0x10200000 -n ${APP}/.MainActivity ${extras}`)
const app = (extras = '') => (shell(`pidof ${APP} || true`).trim() ? shell(`am start -W -n ${APP}/.MainActivity ${extras}`) : icon(extras))
const open = async (extras = '') => { app(`--es open 1 ${extras}`); await until('the chat', box) }
const stop = () => shell(`am force-stop ${APP}`)
const setting = { dark: (on) => shell(`cmd uimode night ${on ? 'yes' : 'no'}`), turned: (on) => shell(`settings put system accelerometer_rotation 0; settings put system user_rotation ${on ? 1 : 0}`), font: (n) => shell(`settings put system font_scale ${n}`), language: (l) => shell(`cmd locale set-app-locales ${APP} --user 0 --locales ${l || '""'}`), density: (n) => shell(`wm density ${n || 'reset'}`) }
const normal = () => { setting.dark(false); setting.turned(false); setting.font('1.0'); setting.language(''); setting.density() }
const shot = async (name) => { await sleep(900); mkdirSync(SHOTS, { recursive: true }); writeFileSync(join(SHOTS, `${name}.png`), raw('exec-out', 'screencap', '-p')) }
const screen = () => { const [, width, height] = /cur=(\d+)x(\d+)/.exec(shell('dumpsys window displays')); return { width: Number(width), height: Number(height) } }
/** Where the keyboard starts, or null when there is none. */
const keyboard = () => { const m = /InsetsSource[^\n]*type=ime[^\n]*frame=\[\d+,(\d+)\]\[\d+,(\d+)\][^\n]*visible=true/.exec(shell('dumpsys window insets 2>/dev/null; dumpsys window')); return m && m[1] !== m[2] ? Number(m[1]) : null }
const front = () => shell('dumpsys activity activities').match(/topResumedActivity.*/)?.[0] ?? ''
/** The app's process is gone while it is in the background, as Android does it when it needs the memory. */
const killed = async () => { shell('input keyevent HOME'); await sleep(1500); const before = shell(`pidof ${APP}`).trim(); shell(`am kill ${APP}`); await sleep(800); assert.equal(shell(`pidof ${APP} || true`).trim(), '', `still there: ${before}`) }
const crashes = () => shell(`logcat -d -b crash`).includes(APP)

/** From nothing: the app's data is gone, the server knows nobody. */
async function clean(look, server = {}) {
  shell(`am force-stop ${APP}; pm clear ${APP}`)
  await test('reset', server)
  app(`--es look ${look}`)
  await see('Chat with us')
}

// ---- the tests --------------------------------------------------------------------------------------------------------------------
const tests = []
const both = (name, fn) => { for (const look of ['NATIVE', 'WEB']) tests.push([`${look.toLowerCase()}: ${name}`, () => fn(look, look.toLowerCase())]) }
const one = (name, fn) => tests.push([name, fn])

both('write, and read the answer', async (look, l) => {
  await clean(look)
  assert.deepEqual((await test('state')).calls.map((c) => c.path), ['bootstrap'], 'nothing is asked before somebody wrote')
  assert.match((await test('state')).calls[0].agent, / Android .* Mobile$/, 'the team sees that it is a phone')
  await open(); await see('Hi! How can we help?'); await see('Acme Support'); await see('We answer within a day')
  const kinds = nodes().map((n) => n.kind)
  assert.equal(kinds.includes('android.webkit.WebView'), look === 'WEB')
  await say('Where is my invoice?')
  await test('answer', { text: 'It is on its way: https://acme.example/invoices.', name: 'Noa' })
  await see('It is on its way'); await until('Noa', () => nodes().some((n) => n.text.replace(/[\u2068\u2069]/g, '').startsWith('Noa · ')))
  await until('read', async () => (await test('state')).conversations[0].seen === 2)
  await shot(`${l}-light`)
  shell('input keyevent BACK'); if (box()) shell('input keyevent BACK')
  await see('Unread: 0')
})

both('the badge counts what was not seen, and a second conversation', async (look, l) => {
  await clean(look); await open(); await say('First'); await tap('Close'); await see('Unread: 0')
  await test('answer', { text: 'An answer' })
  await see('Unread: 1', 45_000)
  await tap('open'); await see('An answer'); await tap('Conversations')
  await see('New conversation'); await tap('New conversation'); await see('Hi! How can we help?'); await say('Second')
  await tap('Conversations'); await see('Second')
  await test('answer', { conversation: (await sent('First'))[0].conversation, text: 'And one more' })
  await see('And one more', 45_000); await shot(`${l}-list`)
  const second = nodes().find((n) => n.text.startsWith('Second')); shell(`input tap ${second.x} ${second.y}`)
  await until('a thread', box)
  // Back goes to the list it came from, and from there out.
  shell('input keyevent BACK'); await see('New conversation'); shell('input keyevent BACK'); await see('Unread: 1')
})

both('no connection: tried again, then "Try again", in order and once', async (look, l) => {
  await clean(look); await open(); await say('One')
  await test('set', { mode: 'offline' })
  await write('Two'); await press(); await write('Three'); await press()
  await until('two that were not sent', () => nodes().filter((n) => named(n, 'Not sent.')).length === 2, 60_000); await shot(`${l}-failed`)
  await test('set', { mode: 'ok' })
  await tap('Try again')
  await until('Two', async () => (await sent('Two')).length === 1)
  await tap('Try again')
  await until('Three', async () => (await sent('Three')).length === 1)
  await notSee('Not sent.')
  assert.deepEqual((await test('state')).conversations[0].messages.map((m) => m.text), ['One', 'Two', 'Three'])
})

both('closed by the system in the middle of sending: sent at the next start, once', async (look) => {
  await clean(look); await open(); await say('Before')
  await test('set', { mode: 'offline' })
  await write('Do not lose me'); await press(); await see('Do not lose me'); await write('and this is not fini'); await sleep(600)
  stop(); await test('set', { mode: 'ok' })
  app(); await until('it at the server', async () => (await sent('Do not lose me')).length === 1)
  await open(); await see('Do not lose me'); await until('the draft', () => box()?.text.toLowerCase() === 'and this is not fini')
  assert.equal((await sent('Do not lose me')).length, 1)
})

both('put away and brought back in a new process: the chat is still open', async (look) => {
  await clean(look); await open(); await say('Hello'); await write('half'); await sleep(600)
  await killed(); icon()
  await see('Hello'); await until('the draft', () => box()?.text.toLowerCase() === 'half')
})

both('signing in and out keeps people apart', async (look) => {
  await clean(look); await open(); await say('From nobody'); await tap('Close')
  app(`--es user dana --es hash ${sign('dana')}`); await open(); await see('From nobody'); await say('From Dana'); await tap('Close')
  app('--ez sign_out true'); await open(); await notSee('From'); await say('Somebody else'); await tap('Close')
  app('--es user gil'); await open(); await see('Somebody else'); assert.ok(!nodes().some((n) => n.text.includes('Dana'))); await tap('Close')
  app(`--es user dana --es hash ${sign('dana')}`); await open(); await see('From Dana')
  assert.ok(!nodes().some((n) => n.text.includes('Somebody else')))
})

both('a notification opens its conversation', async (look) => {
  await clean(look); await open(); await say('About A'); await tap('Conversations'); await tap('New conversation'); await say('About B'); await tap('Close')
  const [a] = await sent('About A'); const [b] = await sent('About B')
  await test('answer', { conversation: a.conversation, text: 'Answer to A' })
  app(`--es zl_chat ${a.conversation}`); await see('Answer to A'); await see('About A')
  // Another one arrives meanwhile: nothing to show about the conversation that is being read.
  const showing = (id) => /showing=(\w+)/.exec(shell(`am broadcast -a ${APP}.ARRIVED --es zl_chat ${id}`))?.[1]
  assert.deepEqual([showing(a.conversation), showing(b.conversation)], ['true', 'false'])
  // Closed app, too.
  await tap('Close'); await until('nothing shown', () => showing(a.conversation) === 'false'); stop(); app(`--es zl_chat ${b.conversation}`); await see('About B')
  await tap('Close'); await see('Chat with us')
  // A campaign's is not about the chat.
  app('--es zl_id 1 --es zl_track x'); await sleep(1500); assert.ok(!box())
})

both('a notification while the list is on the screen opens its conversation', async (look) => {
  await clean(look); await open(); await say('About A'); await tap('Conversations'); await tap('New conversation'); await say('About B'); await tap('Conversations'); await see('New conversation')
  const [a] = await sent('About A'); const [b] = await sent('About B')
  const pressed = (id) => shell(`am broadcast -a ${APP}.ARRIVED --es zl_chat ${id} --ez pressed true`)
  const back = async () => { shell('input keyevent BACK'); await see('New conversation'); assert.ok(!box()) }
  await test('answer', { conversation: a.conversation, text: 'Answer to A' })
  pressed(a.conversation); await see('Answer to A'); await see('About A'); assert.ok(box())
  await back(); pressed(a.conversation); await until('the one it was in before', box); await see('About A')
  // One that began on another device, which the list has not heard of.
  const { token } = (await test('state')).conversations[0]
  await back(); await fetch(`http://127.0.0.1:${PORT}/engage/v1/chat/messages`, { method: 'POST', headers: { 'x-api-key': 'zk_sample' }, body: JSON.stringify({ token, conversation: 'from-elsewhere', start: true, id: 'from-elsewhere-1', message: 'About C' }) })
  pressed('from-elsewhere'); await see('About C', 8_000)
  // As Android's own notification does it, through the app's activity.
  await back(); app(`--es zl_chat ${b.conversation}`); await see('About B'); assert.ok(box())
})

both('a notification that was answered is not opened again when Android makes the app anew', async (look) => {
  await clean(look); await open(); await say('About A'); const [a] = await sent('About A')
  stop(); app(`--es zl_chat ${a.conversation}`); await see('About A'); await tap('Close'); await see('Chat with us')
  await killed()
  shell('input keyevent APP_SWITCH'); await sleep(2000); const { width, height } = screen(); shell(`input tap ${width >> 1} ${height >> 1}`)
  await see('Chat with us'); await sleep(3000); assert.ok(!box(), 'the chat opened again'); await see('Chat with us')
})

both('dark mode while it is open: it is still where it was', async (look, l) => {
  await clean(look, { theme: { theme: 'auto' } }); await open(); await say('About A'); await tap('Conversations'); await tap('New conversation')
  const dark = async (on) => { setting.dark(on); await sleep(2500) }
  const back = async () => { if (keyboard()) shell('input keyevent BACK'); shell('input keyevent BACK'); await see('New conversation') }
  await write('a new thought'); await dark(true)
  await until('the draft', () => box()?.text.toLowerCase() === 'a new thought'); await see('Hi! How can we help?'); assert.ok(!nodes().some((n) => n.text === 'About A')); await shot(`${l}-new-dark`)
  await back(); await dark(false); await see('New conversation'); assert.ok(!box())
  const a = await see('About A'); shell(`input tap ${a.x} ${a.y}`); await until('the thread', box); await dark(true); await see('About A'); assert.ok(box())
  await back(); await dark(false); await see('New conversation'); assert.ok(!box(), 'on the list, with a conversation behind it')
})

both('turned, in Hebrew, in the dark, with very large text', async (look, l) => {
  await clean(look, { theme: { theme: 'auto' } }); await open(); await say('Hello there')
  await test('answer', { text: 'שלום, איך אפשר לעזור?', name: 'נועה' }); await see('שלום')
  await write('kept'); shell('input keyevent BACK')
  setting.turned(true); await sleep(1500); await until('the draft', () => box()?.text === 'kept'); await see('שלום'); await shot(`${l}-turned`)
  setting.turned(false); await sleep(1500); await until('the draft', () => box()?.text === 'kept')
  setting.dark(true); await sleep(1500); await see('Hello there'); await until('the draft', () => box()?.text === 'kept'); await shot(`${l}-dark`)
  setting.dark(false); setting.language('he-IL'); await sleep(2000); await see('שלום'); await until('the draft', () => box()?.text === 'kept')
  const mine = nodes().find((n) => n.text === 'Hello there'); const theirs = nodes().find((n) => n.text.startsWith('שלום'))
  assert.ok(mine.x < theirs.x, 'in Hebrew the user writes on the left'); await shot(`${l}-hebrew`)
  setting.dark(true); await sleep(1500); await see('שלום'); await shot(`${l}-hebrew-dark`); setting.dark(false)
  setting.language(''); setting.font('2.0'); await sleep(2000); await see('Hello there'); await until('the draft', () => box()?.text === 'kept'); await shot(`${l}-large`)
  setting.font('1.0')
})

both('the keyboard does not cover the box, nor the last message', async (look, l) => {
  await clean(look); await open(); await say('Hello'); await test('fill', { count: 40 }); stop(); await open(); await see('Message number 40')
  await write('typing'); const top = await until('the keyboard', keyboard)
  const b = await until('the box above it', () => { const n = box(); return n?.text === 'typing' && n.y1 <= top + 2 && n }); assert.ok(b)
  const last = await see('Message number 40'); assert.ok(last.y1 <= b.y0 + 4, `the last message ends at ${last.y1}, the box starts at ${b.y0}`)
  const s = nodes().find((n) => named(n, 'Send')); assert.ok(s.y1 <= top + 2); await shot(`${l}-keyboard`)
})

both('lying down with the keyboard, and the email asked: the box is above it, and both arrive', async (look, l) => {
  await clean(look, { chat: { askEmail: true } }); await open(); setting.turned(true); await sleep(1500)
  const above = async (what) => {
    const top = await until('the keyboard', keyboard); await sleep(700)
    for (const n of [box(), nodes().find((x) => named(x, 'Send'))]) assert.ok(n && n.y0 >= 0 && n.y1 <= top + 2 && n.y1 - n.y0 >= 120, `${what}: the keyboard starts at ${top}, and there is ${JSON.stringify(n)}`)
  }
  const mail = await until('the email', emailBox)
  shell(`input tap ${mail.x} ${mail.y}`); await above('in the email'); await type('lying', emailBox); await shot(`${l}-lying-email`)
  await write('From the sofa'); await above('in the box'); assert.equal(box().text, 'From the sofa'); await shot(`${l}-lying`)
  await press(); await see('Please check this answer.'); await above('with the error'); await shot(`${l}-lying-error`)
  const all = nodes(); const [wrong, address] = ['Please check this answer.', 'lying'].map((x) => all.find((n) => n.text === x))
  assert.ok(wrong?.y1 - wrong?.y0 >= 30 && address?.y1 - address?.y0 >= 60, `what is wrong and the email can both be read: ${JSON.stringify([wrong, address])}`)
  assert.deepEqual(await sent('From the sofa'), [])
  await type('@example.com', emailBox); await press()
  await until('it at the server', async () => (await sent('From the sofa')).length === 1)
  assert.equal((await test('state')).conversations[0].email, 'lying@example.com')
  if (keyboard()) shell('input keyevent BACK')
  await see('Close'); await see('From the sofa')
})

both('hostile text is only text', async (look, l) => {
  await clean(look); await open(); await say('Hello')
  const nasty = `<img src=x onerror=alert(1)><script>ZipLoggerNative.post('{"type":"close"}')</script> </script> \u2028 "'\\ \u0000\ud800 \u202Eevil javascript:alert(1) <a href="https://bad.example">x</a>`
  await test('answer', { text: nasty, name: '<b>Eve</b>' }); await until('all of it', () => nodes().some((n) => n.text.includes('<img src=x')))
  await test('answer', { text: 'W'.repeat(4000) }); await test('answer', { text: 'still here' }); await see('still here'); await shot(`${l}-hostile`)
  assert.ok(box())
})

both('earlier messages come in above, and 2,000 of them scroll', async (look) => {
  await clean(look); await open(); await say('Hello'); await test('fill', { count: 2000 }); stop(); await open(); await see('Message number 2000')
  const up = () => shell('input swipe 540 700 540 1900 80')
  await until('Earlier messages', () => { for (let i = 0; i < 6; i++) up(); return nodes().some((n) => named(n, 'Earlier messages')) }, 60_000)
  const before = nodes().find((n) => n.text.startsWith('Message number 1951') || n.text.startsWith('Message number 1952'))
  await tap('Earlier messages'); await until('more', async () => (await test('state')).calls.some((c) => c.path.endsWith('chat/thread') && c.body.before)); await sleep(1500)
  const after = nodes().find((n) => n.text === before.text); assert.ok(after && Math.abs(after.y0 - before.y0) < 200, `it moved from ${before.y0} to ${after?.y0}`)
})

both('the email is asked once, and has to be one', async (look) => {
  await clean(look, { chat: { askEmail: true } }); await open()
  const mail = await until('the field', emailBox)
  shell(`input tap ${mail.x} ${mail.y}`); await sleep(700); await type('nonsense', emailBox)
  await write('Hi'); await press(); await see('Please check this answer.')
  const again = nodes().find((n) => n.text === 'nonsense'); shell(`input tap ${again.x1 - 20} ${again.y}`); await sleep(500); await type('@example.com', emailBox); await press()
  await until('it at the server', async () => (await sent('Hi')).length === 1)
  assert.equal((await test('state')).conversations[0].email, 'nonsense@example.com'); await notSee('nonsense@')
})

both('a link opens outside', async (look) => {
  await clean(look); await open(); await say('Hello'); await test('answer', { text: 'https://acme.example/help' })
  const n = await see('https://acme.example/help'); shell(`input tap ${n.x} ${n.y}`)
  await until('another app', () => !(front() || APP).includes(APP)); shell('input keyevent HOME')
})

both('a link that is held opens nothing', async (look) => {
  await clean(look); await open(); await say('Hello'); await test('answer', { text: 'https://acme.example/help' })
  const n = await see('https://acme.example/help'); shell(`input swipe ${n.x} ${n.y} ${n.x} ${n.y} 1200`); await sleep(2000)
  assert.ok(front().includes(APP), front())
  if (look === 'WEB') return        // a web view has nothing to say about a link that is held
  await tap('Copy'); const b = await until('the box, when the menu is gone', box); shell(`input tap ${b.x} ${b.y}`); await sleep(700); shell('input keyevent PASTE')
  await until('the address in the box', () => box()?.text === 'https://acme.example/help')
})

one('web: lying down, what is beside the page ends its header where the page does', async () => {
  await clean('WEB'); await open(); await say('Hello'); await tap('Close'); setting.turned(true)
  /** Compares the colours left and right of where the page begins. A line of the page's own is no difference. */
  const beside = async (what, from, to) => {
    await sleep(2500)
    const page = read().nodes.map(placed).find((n) => n.kind === 'android.webkit.WebView'); assert.ok(page.x0 > 20, 'there is something beside the page')
    const high = page.y1 - page.y0; assert.ok(high > from && high <= to, `${what}: the page is ${high} high`)
    const picture = raw('exec-out', 'screencap'); const across = picture.readUInt32LE(0)
    const other = []
    for (let y = page.y0; y < page.y1; y++) if ([0, 1, 2].some((i) => Math.abs(picture[16 + 4 * (y * across + page.x0 - 4) + i] - picture[16 + 4 * (y * across + page.x0 + 4) + i]) > 24)) other.push(y)
    assert.ok(other.length <= 8, `${what}: not the same from ${other[0]} to ${other.at(-1)}`)
  }
  for (const font of ['1.0', '2.0']) {
    setting.font(font); await open(); await see('Hello'); await beside(`the thread, ${font}`, 240 * 2.625, 9999); await shot(`web-beside-${font}`)
    await tap('Conversations'); await see('New conversation'); await beside(`the list, ${font}`, 240 * 2.625, 9999)
    const row = nodes().find((n) => n.text.startsWith('Hello')); shell(`input tap ${row.x} ${row.y}`); await until('the thread', box)
    // Everything larger, so that the page is low: 640 is 4 for each of its pixels.
    setting.density(640); await until('the thread', box); await beside(`a low page, ${font}`, 160 * 4, 240 * 4); await shot(`web-beside-low-${font}`)
    setting.density(); await until('the thread', box); await write('x'); await until('the keyboard', keyboard); await beside(`with the keyboard, ${font}`, 0, 160 * 2.625); await shot(`web-beside-keyboard-${font}`)
    shell('input keyevent BACK'); await tap('Close')
  }
})

one('switching the look keeps the thread and the draft', async () => {
  await clean('NATIVE'); await open(); await say('Same words'); await write('unfinished'); await sleep(500); shell('input keyevent BACK'); await tap('Close')
  for (const look of ['WEB', 'NATIVE']) {
    app(`--es look ${look}`); await open(); await see('Same words'); await until('the draft', () => box()?.text.toLowerCase() === 'unfinished')
    assert.equal(nodes().some((n) => n.kind === 'android.webkit.WebView'), look === 'WEB'); await tap('Close')
  }
})

one('the workspace chooses the look of an app that leaves it open', async () => {
  await clean('AUTO', { chat: { appLook: 'web' } }); await open(); await until('the page', () => nodes().some((n) => n.kind === 'android.webkit.WebView')); await tap('Close')
  await clean('AUTO', { chat: { appLook: 'native' } }); await open(); await see('Hi! How can we help?'); assert.ok(!nodes().some((n) => n.kind === 'android.webkit.WebView'))
})

one('switched off: no button, and nothing opens; an open chat closes', async () => {
  await clean('NATIVE'); await open(); await say('Hello'); await test('set', { enabled: false }); stop(); app(); await notSee('Chat with us')
  app('--es open 1'); await see('not opened'); assert.ok(!box())
})

one('the web view stops: the native look goes on with the same words', async () => {
  await clean('WEB'); await open(); await say('Hello'); await write('still writing'); await sleep(600)
  shell('su 0 pkill -9 -f sandboxed_process'); await until('the native box', () => nodes().find((n) => n.id === 'ziplogger_text')?.text.toLowerCase() === 'still writing'); await see('Hello')
})

one('a device is registered with the secret, and taken off at signing out', async () => {
  await clean('NATIVE'); app(`--es user dana --es hash ${sign('dana')}`); app('--es push fcm:token_1'); await open(); await say('Hello'); await tap('Close')
  await until('the device', async () => { const s = await test('state'); return s.devices[0]?.userId === 'dana' && s.devices[0].chatToken === s.conversations[0].token })
  app('--ez sign_out true'); await until('nobody', async () => { const [d] = (await test('state')).devices; return d && d.userId === null && d.chatToken === null })
  const calls = (await test('state')).calls.map((c) => c.path); assert.ok(calls.lastIndexOf('push/unsubscribe') < calls.lastIndexOf('push/subscriptions'))
  app('--es push none'); await until('no device', async () => (await test('state')).devices.length === 0)
})

one('before somebody writes there is the bootstrap, and the push token when the app gives one, and nothing else', async () => {
  await clean('NATIVE'); app('--es push fcm:token_1'); await until('the device', async () => (await test('state')).devices.length === 1); await sleep(5000)
  assert.deepEqual((await test('state')).calls.map((c) => c.path), ['bootstrap', 'push/subscriptions'])
})

one('signed out without a connection: taken off when there is one again, and nobody touches the app', async () => {
  await clean('NATIVE'); app(`--es user dana --es hash ${sign('dana')}`); app('--es push fcm:token_1'); await open(); await say('Hello'); await tap('Close')
  await until('the device', async () => (await test('state')).devices[0]?.userId === 'dana')
  await test('set', { mode: 'offline' }); app('--ez sign_out true'); await sleep(12_000)
  assert.equal((await test('state')).devices[0].userId, 'dana'); assert.ok(front().includes(APP))
  await test('set', { mode: 'ok' })
  await until('nobody', async () => { const { devices: [d], calls } = await test('state'); return calls.some((c) => c.path === 'push/unsubscribe') && d?.userId === null && d.chatToken === null }, 45_000)
})

one('started again with other values while a write waits for its next try: it is not lost', async () => {
  await clean('NATIVE'); await until('bootstrap', async () => (await test('state')).calls.length > 0)
  // Android writes a file beside the old one first. A folder with its name stands in the way of that.
  const folder = shell(`su 0 sh -c 'ls -d /data/data/${APP}/no_backup/ziplogger-chat/*'`).trim()
  shell(`su 0 mkdir ${folder}/secrets.new`)
  const signed = async () => (await test('state')).calls.findLast((c) => c.path === 'bootstrap').body.userHash === sign('dana')
  app(`--es user dana --es hash ${sign('dana')}`); await until('the signature', signed)
  await sleep(6000)                 // tried again after 5 seconds, and then not for 10
  shell(`su 0 rmdir ${folder}/secrets.new; am start -W -n ${APP}/.MainActivity --es look WEB`)
  await see('Look: WEB'); await sleep(1500)
  assert.ok(await signed(), 'the second start does not know the signature')
  stop(); app(); await sleep(1500); assert.ok(await signed(), 'the next process does not know the signature')
})

one('a null from Java is ignored', async () => {
  await clean('NATIVE'); app('--ez nulls true'); await see('nothing was thrown'); await open(); await say('Still here')
  assert.equal((await test('state')).conversations[0].userId, 'java')
})

one('nothing private is in the files or the log', async () => {
  shell('logcat -c'); await clean('NATIVE'); app(`--es user dana --es hash ${sign('dana')}`); await open(); await say('My secret question'); await tap('Close')
  const [{ token }] = (await test('state')).conversations
  const files = shell(`su 0 sh -c 'cd /data/data/${APP}/no_backup/ziplogger-chat/* && ls && cat *'`)
  assert.match(files, /secrets/); assert.ok(!files.includes(token), 'the secret is in a file'); assert.ok(!files.includes(sign('dana')), 'the signature is in a file')
  const log = shell('logcat -d'); for (const word of [token, 'My secret question', sign('dana')]) assert.ok(!log.split('\n').some((x) => x.includes(word) && !x.includes('START u0') && !x.includes('am start')), `the log has "${word}"`)
  // The key is gone, as after a restored backup: a new start, and no crash.
  stop(); shell(`su 0 sh -c 'f=$(ls /data/data/${APP}/no_backup/ziplogger-chat/*/secrets); head -c 40 /dev/urandom > $f'`)
  app('--ez sign_out true'); await open(); await say('A new start')
})

// ---- run them ---------------------------------------------------------------------------------------------------------------------
const chosen = tests.filter(([name]) => !args.length || args.some((a) => name.includes(a)))
// In a process of its own: adb is waited for without looking at anything else.
const server = spawn(process.execPath, [join(here, 'server.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise((up, down) => { server.stdout.once('data', up); server.once('exit', () => down(new Error('server.mjs did not start'))) })
raw('install', '-r', APK)
raw('install', '-r', join(here, 'reader/build/outputs/apk/debug/reader-debug.apk'))
// Right after installing it Android does not know it yet, and takes it off the list again.
await until('the reader', () => shell('dumpsys accessibility').match(/Bound services:.*Chat test reader/) || (shell('settings put secure enabled_accessibility_services dev.ziplogger.chat.reader/dev.ziplogger.chat.reader.Reader; settings put secure accessibility_enabled 1; sleep 2'), false))
shell('settings put secure show_ime_with_hard_keyboard 1; settings put system screen_off_timeout 1800000; input keyevent WAKEUP; wm dismiss-keyguard; pm disable-user --user 0 com.google.android.googlequicksearchbox 2>/dev/null || true')
shell('settings put global window_animation_scale 0; settings put global transition_animation_scale 0; settings put global animator_duration_scale 0')
normal()
let bad = 0
for (const [name, fn] of chosen) {
  const t = Date.now()
  shell('logcat -b crash -c')
  try { await fn(); assert.ok(!crashes(), 'the app crashed'); console.log(`ok    ${name} (${Math.round((Date.now() - t) / 1000)} s)`) } catch (e) {
    bad++
    console.log(`FAIL  ${name}\n${String(e.message).split('\n').slice(0, 30).join('\n')}${crashes() ? `\n${shell('logcat -d -b crash').split('\n').slice(0, 25).join('\n')}` : ''}`)
    const { calls } = await test('state')
    console.log(`the last calls:\n${calls.slice(-12).map((c) => `    ${new Date(c.at).toISOString().slice(14, 23)} ${c.path} ${c.status} ${JSON.stringify({ ...c.body, token: undefined, userHash: undefined }).slice(0, 200)}`).join('\n')}\n    now ${new Date().toISOString().slice(14, 23)}`)
    await shot(`fail-${name.replace(/[^a-z]+/gi, '-')}`)
  }
  normal()
}
stop()
server.kill()
console.log(`${chosen.length - bad} of ${chosen.length}`)
process.exit(bad ? 1 : 0)
