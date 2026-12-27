// What the tests of the iOS SDK talk to, both LiveTests.swift and the sample app's UI tests.
//   node sdk_ios/e2e/server.mjs
// 15960: the stand-in for ZipLogger, the same one the Android SDK is tested with.
// 15961: a server that does not behave: every path answers with one kind of trouble.
import { execFile } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { start } from '../../sdk_android/e2e/server.mjs'

const zipLogger = await start(15960)
// One request for each connection. Foundation on Linux waits for its whole timeout when a kept connection is hung up on under a POST.
zipLogger.maxRequestsPerSocket = 1

const followed = []
let pictures = 0
createServer((req, res) => {
  req.resume()
  const json = { 'Content-Type': 'application/json' }
  const [, what, which] = new URL(req.url, 'http://x').pathname.split('/')
  switch (what) {
    // The simulator's own dark mode: the one XCUIDevice sets does not reach every simulator.
    case 'appearance': execFile('xcrun', ['simctl', 'ui', process.env.ZL_SIMULATOR || 'booted', 'appearance', String(which)], (error) => { res.writeHead(error ? 500 : 200, json); res.end(JSON.stringify({ error: error?.message })) }); break
    // The simulator's text size, which a UI test cannot change itself: extra-small … large (as it comes) … accessibility-extra-extra-extra-large.
    case 'text-size': execFile('xcrun', ['simctl', 'ui', process.env.ZL_SIMULATOR || 'booted', 'content_size', String(which)], (error) => { res.writeHead(error ? 500 : 200, json); res.end(JSON.stringify({ error: error?.message })) }); break
    // What is on the screen, or why there is no picture of it: a simulator that hangs does not answer.
    case 'picture': {
      const file = join(tmpdir(), `picture-${process.pid}-${++pictures}.png`)
      execFile('xcrun', ['simctl', 'io', process.env.ZL_SIMULATOR || 'booted', 'screenshot', '--type=png', file], { timeout: 20_000, killSignal: 'SIGKILL' }, async (error) => {
        const png = await readFile(file).catch(() => Buffer.alloc(0))
        await rm(file, { force: true })
        res.writeHead(200, json)
        res.end(JSON.stringify(error || !png.length ? { error: error?.message ?? 'an empty picture' } : { png: png.toString('base64') }))
      })
      break
    }
    // With the key and the secret in it, a request that follows this hands them to somebody else.
    case 'redirect': res.writeHead(307, { Location: 'http://127.0.0.1:15961/followed' }); res.end(); break
    case 'followed': followed.push(req.method); res.writeHead(200, json); res.end('{}'); break
    case 'was-followed': res.writeHead(200, json); res.end(JSON.stringify(followed)); break
    case 'large': res.writeHead(200, json); res.end(`{"x":"${'x'.repeat(3 << 20)}"}`); break
    case 'large-unsaid': {
      res.writeHead(200, json)          // no length: it only shows on the way
      let n = 0
      const more = () => { while (n++ < 60) if (!res.write('x'.repeat(65_536))) { res.once('drain', more); return } res.end() }
      more()
      break
    }
    case 'broken-off': res.writeHead(200, { ...json, 'Content-Length': 1000 }); res.write('{"enabled":'); setTimeout(() => req.socket.destroy(), 50); break
    case 'cookie': res.writeHead(200, { ...json, 'Set-Cookie': 'a=b' }); res.end(JSON.stringify({ cookie: req.headers.cookie ?? null })); break
    case 'hang-up': req.socket.destroy(); break
    case 'silent': break
    default: res.writeHead(404); res.end()
  }
}).listen(15961, '127.0.0.1', () => console.log('ready'))
