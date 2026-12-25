import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { main } = require('../cli-core.js')
const { detect } = require('../cli-symbols.js')

const sha1 = data => createHash('sha1').update(data).digest('hex')
const mapping = Buffer.from('# compiler: R8\ncom.example.Checkout -> a.b:\n    void place() -> a\n')
const elf = size => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(size, 7)])
const dsym = Buffer.from('cffaedfe0c000001000000000a00000000000000', 'hex')
const executable = Buffer.from('cffaedfe0c000001000000000200000000000000', 'hex')
const javaClass = Buffer.from('cafebabe000000340000000000000000000000000000', 'hex')

function folder(files) {
  const dir = mkdtempSync(join(tmpdir(), 'zl-symbols-'))
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), content)
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A server that keeps parts and says "ok" once it has them all; verdict(file) may refuse or keep processing. */
function server({ chunkSize = 1024, verdict = () => ({ state: 'ok', files: [{ kind: 'elf', symbolId: 'id', hasLines: true }] }), trouble = () => null } = {}) {
  const parts = new Map(), calls = [], assembled = []
  const respond = (status, json, headers = {}) => ({ status, ok: status < 300, headers: new Headers(headers), text: async () => JSON.stringify(json) })
  const fetch = async (url, init) => {
    const path = new URL(url).pathname
    calls.push(path)
    const failed = trouble(path, calls.filter(c => c === path).length)
    if (failed instanceof Error) throw failed
    if (failed) return respond(...failed)
    if (path.endsWith('/upload-options')) return respond(200, { url: '/api/v1/symbols/chunks', chunkSize, chunksPerRequest: 4, maxRequestSize: chunkSize * 2, maxFileSize: 1 << 20 })
    if (path.endsWith('/chunks')) {
      let bytes = 0
      for (const [field, file] of init.body.entries()) {
        assert.equal(field, 'file_gzip')
        const data = gunzipSync(Buffer.from(await file.arrayBuffer()))
        assert.equal(sha1(data), file.name)
        parts.set(file.name, data); bytes += data.length
      }
      assert.ok(bytes <= chunkSize * 2, `${bytes} bytes in one request`)
      return respond(200, {})
    }
    const { files } = JSON.parse(init.body)
    return respond(200, { files: files.map(f => {
      const missingChunks = f.chunks.filter(c => !parts.has(c))
      if (missingChunks.length) return { sha1: f.sha1, state: 'not_found', missingChunks }
      assert.equal(sha1(Buffer.concat(f.chunks.map(c => parts.get(c)))), f.sha1)
      assembled.push(f)
      return { sha1: f.sha1, missingChunks: [], ...verdict(f) }
    }) })
  }
  return { fetch, calls, assembled, parts }
}

async function run(args, s, extra = {}) {
  const lines = [], sleeps = []
  let time = 0
  const code = await main(['symbols', 'upload', ...args], {
    fetch: s.fetch, env: { ZIPLOGGER_API_KEY: 'zk_test', ZIPLOGGER_URL: 'https://zl.example.com' }, out: l => lines.push(l), err: l => lines.push(l),
    sleep: async ms => { sleeps.push(ms); time += ms }, now: () => time, ...extra,
  })
  return { code, output: lines.join('\n'), sleeps }
}

test('a directory gives its mapping, libraries and dSYMs, and nothing else', async () => {
  const f = folder({
    'mapping/release/mapping.txt': mapping, 'mapping/release/usage.txt': 'com.example.Unused', 'notes/mapping.txt': 'nothing here to see, really',
    'lib/arm64/libshop.so': elf(3000), 'App.dSYM/Contents/Resources/DWARF/App': dsym, 'App.app/App': executable, 'classes/Checkout.class': javaClass,
  })
  try {
    const s = server()
    const { code, output } = await run([f.dir], s)
    assert.equal(code, 0, output)
    assert.deepEqual(s.assembled.map(a => a.name).sort(), ['App', 'libshop.so', 'mapping.txt'])
    assert.match(output, /3 stored, 0 still being processed, 0 not stored/)
  } finally { f.cleanup() }
})

test('a large file goes in parts, and a second run sends none of them', async () => {
  const content = Buffer.concat([elf(0), Buffer.from(Array.from({ length: 9000 }, (_, i) => (i * 31) % 251))])
  const f = folder({ 'libshop.so': content })
  try {
    const s = server()
    assert.equal((await run([join(f.dir, 'libshop.so'), '--release', 'shop@1', '--dist', '7'], s)).code, 0)
    assert.equal(s.calls.filter(c => c.endsWith('/chunks')).length, Math.ceil(Math.ceil(content.length / 1024) / 2))
    assert.deepEqual([s.assembled[0].release, s.assembled[0].dist], ['shop@1', '7'])
    s.calls.length = 0
    assert.equal((await run([join(f.dir, 'libshop.so')], s)).code, 0)
    assert.equal(s.calls.filter(c => c.endsWith('/chunks')).length, 0)
  } finally { f.cleanup() }
})

test('trouble that passes is retried, with the wait the server asks for', async () => {
  const f = folder({ 'mapping.txt': mapping })
  try {
    const s = server({ trouble: (path, n) => path.endsWith('/chunks') ? [null, [503, { error: 'busy' }, { 'retry-after': '30' }], new Error('socket hang up'), [502, {}]][n] : null })
    const { code, output, sleeps } = await run([join(f.dir, 'mapping.txt')], s)
    assert.equal(code, 0, output)
    assert.deepEqual(sleeps, [30000, 2000, 4000])
  } finally { f.cleanup() }
})

test('a refused key is not retried and a server that stays down ends with an error', async () => {
  const f = folder({ 'mapping.txt': mapping })
  try {
    const denied = server({ trouble: () => [401, { error: 'Invalid API key' }] })
    const first = await run([f.dir], denied)
    assert.equal(first.code, 1); assert.match(first.output, /401.*Invalid API key/); assert.equal(denied.calls.length, 1)
    const down = server({ trouble: () => [503, { error: 'down' }] })
    const second = await run([f.dir], down)
    assert.equal(second.code, 1); assert.equal(down.calls.length, 6)
  } finally { f.cleanup() }
})

test('the exit code says whether the crash reports will be readable', async () => {
  const f = folder({ 'mapping.txt': mapping, 'libthird.so': elf(100) })
  const refuseElf = file => file.name === 'libthird.so' ? { state: 'error', detail: 'The file has no symbols in it.' } : { state: 'ok', files: [] }
  try {
    assert.equal((await run([f.dir], server({ verdict: refuseElf }))).code, 0)
    assert.equal((await run([f.dir, '--strict'], server({ verdict: refuseElf }))).code, 1)
    const named = await run([join(f.dir, 'libthird.so')], server({ verdict: refuseElf }))
    assert.equal(named.code, 1); assert.match(named.output, /no symbols in it[\s\S]*No symbol file was stored/)
    assert.equal((await run([f.dir], server({ verdict: () => ({ state: 'error', detail: 'full' }) }))).code, 1)
  } finally { f.cleanup() }
})

test('a file that is never finished ends at the timeout, and --no-wait does not wait', async () => {
  const f = folder({ 'mapping.txt': mapping })
  try {
    const s = server({ verdict: () => ({ state: 'assembling' }) })
    const slow = await run([f.dir, '--timeout', '5'], s)
    assert.equal(slow.code, 1); assert.equal(slow.sleeps.length, 5); assert.match(slow.output, /did not finish in 5 s/)
    const quick = await run([f.dir, '--no-wait'], s)
    assert.equal(quick.code, 0); assert.deepEqual(quick.sleeps, [])
  } finally { f.cleanup() }
})

test('a server that loses parts does not keep the build in a loop', async () => {
  const f = folder({ 'mapping.txt': mapping })
  try {
    const s = server()
    const fetch = async (url, init) => { s.parts.clear(); return s.fetch(url, init) }
    const { code, output } = await run([f.dir], { ...s, fetch })
    assert.equal(code, 1); assert.match(output, /keeps asking for parts/)
  } finally { f.cleanup() }
})

test('wrong input is named before anything is sent', async () => {
  const f = folder({ 'readme.md': 'hello, this is no symbol file', 'a/mapping.txt': mapping, 'b/mapping.txt': Buffer.concat([mapping, Buffer.from('x.Y -> z:\n')]) })
  try {
    const s = server()
    for (const [args, says] of [[[], /Name a file/], [[join(f.dir, 'nope')], /does not exist/], [[f.dir, '--uuid', 'x'], /names one mapping, but 2/], [[f.dir, '--timeout', 'x'], /number of seconds/]]) {
      const { code, output } = await run(args, s)
      assert.equal(code, 1); assert.match(output, says)
    }
    assert.equal(s.calls.length, 0)
  } finally { f.cleanup() }
})

test('an option the command does not have stops it before anything goes to the default server', async () => {
  const s = server(), { dir, cleanup } = folder({ 'mapping.txt': mapping })
  const lines = []
  const io = { fetch: s.fetch, env: { ZIPLOGGER_API_KEY: 'zk_1' }, git: () => null, cwd: dir, out: l => lines.push(l), err: l => lines.push(l) }
  assert.equal(await main(['symbols', 'upload', join(dir, 'mapping.txt'), '--url', 'https://logs.example.com'], io), 1)
  assert.match(lines.join('\n'), /no option --url\. The server is set with --server\./)
  assert.deepEqual(s.calls, [])
  // The older commands ignored it before, and a pipeline that relies on that goes on.
  lines.length = 0
  assert.equal(await main(['releases', 'finalize', '1.0', '--strictly', 'x'], { ...io, fetch: async () => ({ status: 200, ok: true, headers: new Headers(), text: async () => '{"version":"1.0"}' }) }), 0)
  assert.match(lines.join('\n'), /warning: .*no option --strictly.*ignored/)
  cleanup()
})

test('a server without symbol files is named', async () => {
  const s = server({ trouble: () => [404, {}] }), { dir, cleanup } = folder({ 'mapping.txt': mapping })
  const lines = []
  assert.equal(await main(['symbols', 'upload', join(dir, 'mapping.txt'), '--server', 'https://logs.example.com/'], { fetch: s.fetch, env: { ZIPLOGGER_API_KEY: 'zk_1' }, git: () => null, cwd: dir, out: () => {}, err: l => lines.push(l) }), 1)
  assert.match(lines.join('\n'), /https:\/\/logs\.example\.com does not take symbol files \(404\)/)
  cleanup()
})

test('a compressed mapping is sent unpacked, with its uuid', async () => {
  const f = folder({ 'mapping.txt.gz': gzipSync(mapping) })
  try {
    const s = server()
    const { code, output } = await run([join(f.dir, 'mapping.txt.gz'), '--uuid', '0f3c9c0e-6a55-4b0c-9d5e-2f3a1b7c8d90'], s)
    assert.equal(code, 0, output)
    assert.deepEqual([s.assembled[0].name, s.assembled[0].sha1, s.assembled[0].uuid], ['mapping.txt', sha1(mapping), '0f3c9c0e-6a55-4b0c-9d5e-2f3a1b7c8d90'])
  } finally { f.cleanup() }
})

test('file types are told by content', () => {
  assert.equal(detect(mapping), 'proguard'); assert.equal(detect(elf(8)), 'elf'); assert.equal(detect(dsym), 'dsym')
  assert.equal(detect(executable), 'macho'); assert.equal(detect(javaClass), null); assert.equal(detect(Buffer.from('ab')), null)
})

test('the published package has every file the command needs', () => {
  const { files } = require('../package.json')
  for (const file of ['cli.js', 'cli-core.js', 'cli-symbols.js']) assert.ok(files.includes(file), file)
})
