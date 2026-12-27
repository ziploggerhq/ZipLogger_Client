// Makes chat.html, the page of the "web" look, from the browser SDK's own panel and bridge.js, and copies it into both SDKs.
//   node sdk_mobile/webview/build.mjs            writes the files
//   node sdk_mobile/webview/build.mjs --check    fails when one of them is not what the sources make
//
// The bundler knows only what these files use: imports on one line, and declarations that start in the first column. Whatever else
// it meets is an error, never a guess. Of every module it takes the declarations that are reached and nothing more. That is needed
// and not only smaller: rules.js has a regular expression that Safari before 16.4 cannot read, and one of those stops the whole script.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const repository = resolve(here, '../..')
export const OUTPUTS = [
  'sdk_mobile/webview/chat.html',
  'sdk_android/chat/src/main/assets/ziplogger/chat.html',
  'sdk_ios/Sources/ZipLoggerChat/Resources/chat.html',
].map((f) => resolve(repository, f))

const DECLARATION = /^(export )?(?:(?:async )?function\*? ?|class |const |let )([\w$]+)/
const IMPORT = /^import \{([^}]+)\} from '(\.[^']+)'$/
const lf = (text) => text.replace(/\r\n?/g, '\n')
const names = (list) => list.split(',').map((n) => n.trim()).filter(Boolean).map((n) => {
  if (!/^[\w$]+$/.test(n)) throw new Error(`"${n}": the bundler does not know "as"`)
  return n
})
// A name that is used, and not a property of something (`rows.find`). What is found too much is only a few lines more.
const uses = (code, name) => new RegExp(`(?:\\.\\.\\.|(?<![\\w$.]))${name.replace(/\$/g, '\\$&')}(?![\\w$])`).test(code)

/** One file as { imports: name → file, parts: name → code, exported }. */
export function readModule(file, source) {
  const m = { file, imports: new Map(), parts: new Map(), exported: new Set() }
  let part = null
  let comment = false
  for (const [i, line] of lf(source).split('\n').entries()) {
    if (comment) { comment = !line.includes('*/'); continue }
    if (/^\/\*/.test(line)) { comment = !line.includes('*/'); part = null; continue }
    if (/^\/\//.test(line)) { part = null; continue }
    const from = IMPORT.exec(line)
    const again = /^export \{([^}]+)\}$/.exec(line)
    const declared = DECLARATION.exec(line)
    if (from) { for (const n of names(from[1])) m.imports.set(n, resolve(dirname(file), from[2])); part = null }
    else if (again) { for (const n of names(again[1])) m.exported.add(n); part = null }
    else if (declared) {
      part = declared[2]
      if (m.parts.has(part)) throw new Error(`${file}:${i + 1}: ${part} is there twice`)
      if (declared[1]) m.exported.add(part)
      m.parts.set(part, line.slice(declared[1]?.length || 0))
    } else if (/^(import|export)\b/.test(line)) throw new Error(`${file}:${i + 1}: the bundler does not know this: ${line}`)
    else if (part) m.parts.set(part, `${m.parts.get(part)}\n${line}`)
    else if (line.trim()) throw new Error(`${file}:${i + 1}: code outside a declaration: ${line}`)
  }
  return m
}

/** `entry`'s function `name`, called, with all it needs. Each module keeps a scope of its own, so equal names never meet. */
export function bundle(entry, name, read = (f) => readFileSync(f, 'utf8')) {
  const modules = new Map()
  const order = []                     // what is imported comes first
  const module = (file) => {
    if (!modules.has(file)) modules.set(file, { ...readModule(file, read(file)), needed: new Set(), given: new Set(), taken: new Map() })
    return modules.get(file)
  }
  const need = (m, n) => {
    if (m.needed.has(n)) return
    m.needed.add(n)
    const code = m.parts.get(n)
    for (const other of m.parts.keys()) if (other !== n && uses(code, other)) need(m, other)
    for (const [other, file] of m.imports) if (uses(code, other)) take(m, other, file)
  }
  const take = (m, n, file) => { m.taken.set(n, file); give(module(file), n) }
  const give = (m, n) => {
    if (!m.exported.has(n)) throw new Error(`${m.file} does not export ${n}`)
    m.given.add(n)
    if (m.parts.has(n)) need(m, n)
    else if (m.imports.has(n)) take(m, n, m.imports.get(n))
    else throw new Error(`${m.file} exports ${n}, which is not in it`)
  }
  give(module(entry), name)
  const visit = (m, path = []) => {
    if (order.includes(m)) return
    if (path.includes(m)) throw new Error(`${m.file} imports itself, by way of others`)
    for (const file of new Set(m.taken.values())) visit(module(file), [...path, m])
    order.push(m)
  }
  visit(module(entry))
  const id = (m) => `m${order.indexOf(m)}`
  const code = order.map((m) => {
    const taken = [...new Set(m.taken.values())].map((file) => `const { ${[...m.taken].filter(([, f]) => f === file).map(([n]) => n).join(', ')} } = ${id(module(file))}`)
    const parts = [...m.parts].filter(([n]) => m.needed.has(n)).map(([, c]) => c.trimEnd())
    return `// ${relative(repository, m.file).replace(/\\/g, '/')}\nconst ${id(m)} = (() => {\n${[...taken, ...parts, `return { ${[...m.given].join(', ')} }`].join('\n')}\n})()`
  })
  return `'use strict';\n(() => {\n${code.join('\n')}\n${id(module(entry))}.${name}()\n})()\n`
}

/** What the oldest web views (Chromium 90, Safari 15) cannot read, or what would end the script element. */
const REFUSED = [[/<\/script|<!--/i, 'the end of a script element'], [/\(\?<[=!]/, 'a lookbehind'], [/\.(at|findLast|findLastIndex|replaceAll|toSorted|toReversed)\(/, 'a method that is too new'],
  [/\bstructuredClone\b|\bObject\.hasOwn\b|\bPromise\.withResolvers\b/, 'a function that is too new'], [/\b(eval|innerHTML|insertAdjacentHTML|document\.write|localStorage|sessionStorage|fetch|XMLHttpRequest|WebSocket)\b/, 'something this page has no use for']]

export function page(script) {
  // ASCII only: read with a wrong encoding, it is still the same script.
  const code = script.replace(/[^\n\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  for (const [pattern, what] of REFUSED) if (pattern.test(code)) throw new Error(`The script has ${what}: ${code.match(pattern)[0]}`)
  new vm.Script(code, { filename: 'chat.html' })          // throws when it is not JavaScript
  const hash = createHash('sha256').update(code).digest('base64')
  return `<!DOCTYPE html>
<!-- Made by sdk_mobile/webview/build.mjs. Do not change it here. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https:; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
<title>Chat</title>
<style>html,body{height:100%;margin:0;overflow:hidden}</style>
</head>
<body>
<script>${code}</script>
</body>
</html>
`
}

export const build = () => page(bundle(resolve(here, 'bridge.js'), 'mount'))

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const html = build()
  const short = (f) => relative(repository, f).replace(/\\/g, '/')
  if (process.argv.includes('--check')) {
    const old = OUTPUTS.filter((f) => { try { return lf(readFileSync(f, 'utf8')) !== html } catch { return true } })
    for (const f of old) console.error(`${short(f)} is missing or old. Run: node sdk_mobile/webview/build.mjs`)
    if (old.length) process.exit(1)
    console.log('chat.html is up to date')
  } else for (const f of OUTPUTS) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, html); console.log(`${short(f)}  ${html.length} bytes`) }
}
