// What is in the web view of the sample app, as the page itself has it: `node page.mjs <port of its debugging socket>` prints JSON.
// The accessibility tree of Android's web view (133, in the emulator's image) stands still at times, so the tests do not depend on it.
const [target] = await (await fetch(`http://127.0.0.1:${process.argv[2]}/json`)).json()
const socket = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((up, down) => { socket.onopen = up; socket.onerror = () => down(new Error('No page to talk to')) })
const expression = `(() => {
  const root = document.querySelector('ziplogger-engage')?.shadowRoot
  return [...(root?.querySelectorAll('.top b,.top small,.m,.by,.day,button,textarea,input,.err,.mail label') || [])].flatMap((n) => {
    const r = n.getBoundingClientRect()
    // What is scrolled away under the header is not on the screen.
    let around = n.parentElement
    while (around && !/auto|scroll/.test(getComputedStyle(around).overflowY)) around = around.parentElement
    const { top, bottom } = around && n.localName !== 'textarea' ? around.getBoundingClientRect() : { top: 0, bottom: innerHeight }
    if (!r.width || !r.height || r.bottom <= top + 2 || r.top >= bottom - 2) return []
    const field = n.localName === 'textarea' || n.localName === 'input'
    return [{ text: field ? n.value : n.textContent, desc: n.getAttribute('aria-label') || '', id: n.id, kind: field ? 'android.widget.EditText' : n.localName, enabled: !n.disabled, at: [r.left, Math.max(r.top, top), r.right, Math.min(r.bottom, bottom)].map((v) => v * devicePixelRatio) }]
  })
})()`
socket.onmessage = (e) => { console.log(JSON.stringify(JSON.parse(e.data).result.result.value)); socket.close() }
socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
