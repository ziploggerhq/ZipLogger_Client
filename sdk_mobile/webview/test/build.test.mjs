import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { build, bundle, OUTPUTS, page } from '../build.mjs'

const files = (all) => (f) => { const name = f.replace(/\\/g, '/').split('/').pop(); if (!(name in all)) throw new Error(`no ${name}`); return all[name] }
const run = (all) => { const said = []; vm.runInNewContext(bundle('/x/a.js', 'main', files(all)), { say: (x) => said.push(x) }); return said }

test('both SDKs have the page that the sources make', () => {
  const html = build()
  for (const f of OUTPUTS) assert.equal(readFileSync(f, 'utf8').replace(/\r\n/g, '\n'), html, `${f} is old: node sdk_mobile/webview/build.mjs`)
})

test('the policy allows this one script and no network but pictures', () => {
  const html = build()
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1]
  const policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1]
  assert.equal(policy, `default-src 'none'; img-src https:; style-src 'unsafe-inline'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'; base-uri 'none'; form-action 'none'`)
  assert.equal(html.split('<script').length, 2)
  assert.doesNotMatch(html, /[^\n\x20-\x7e]/, 'ASCII only')
  assert.doesNotMatch(html, /\bsrc="|\bhref="|url\(|@import/)
})

test('what the panel does not reach is left out', () => {
  const html = build()
  assert.match(html, /showChat/)
  for (const gone of ['parseMarkdown', 'class Engage', 'placeBeside', 'showModal(', '(?<']) assert.ok(!html.includes(gone), gone)
})

test('equal names in two files do not meet, and only what is used comes along', () => {
  const out = bundle('/x/a.js', 'main', files({
    'a.js': "import { value } from './b.js'\nconst name = 'a'\n/** a note */\nexport function main() {\n  say(name + value)\n}\nexport const unused = 1\n",
    'b.js': "// a note\nimport { deep } from './c.js'\nconst name = 'b'\nexport const value = `${name}\n.css{}`\n  + deep\nconst never = 2\nexport { deep }\n",
    'c.js': "export const deep = 'c'\r\n",
  }))
  assert.doesNotMatch(out, /unused|never|a note/)
  assert.deepEqual(run({ 'a.js': "import { value } from './b.js'\nconst name = 'a'\nexport function main() { say(name + value) }", 'b.js': "const name = 'b'\nexport const value = name" }), ['ab'])
})

test('what the bundler does not know is an error', () => {
  const bad = (a, message, b = 'export const x = 1') => assert.throws(() => bundle('/x/a.js', 'main', files({ 'a.js': a, 'b.js': b })), message)
  bad("import * as b from './b.js'\nexport function main() {}", /does not know this/)
  bad("import { x as y } from './b.js'\nexport function main() {}", /does not know "as"/)
  bad("import { z } from './b.js'\nexport function main() { z() }", /does not export z/)
  bad('say(1)\nexport function main() {}', /outside a declaration/)
  bad('export default 1', /does not know this/)
  bad("import { x } from './b.js'\nexport function main() { x() }", /imports itself/, "import { main } from './a.js'\nexport const x = () => main()")
})

test('a script that an old web view cannot read, or that would end its element, is refused', () => {
  for (const bad of ["const a = '</script>'", "const a = '<!-- '", 'const a = /(?<!b)a/', 'const a = [1].at(-1)', "const a = localStorage.getItem('x')"]) assert.throws(() => page(bad), /The script has/)
  assert.throws(() => page('const a ='), SyntaxError)
})
