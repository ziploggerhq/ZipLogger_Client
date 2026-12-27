// What the tests of the iOS SDK talk to, both LiveTests.swift and the sample app's UI tests.
//   node sdk_ios/e2e/server.mjs
// 15960: the stand-in for ZipLogger, the same one the Android SDK is tested with.
// 15961: a server that does not behave: every path answers with one kind of trouble.
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { start } from '../../sdk_android/e2e/server.mjs'

const zipLogger = await start(15960)
// One request for each connection. Foundation on Linux waits for its whole timeout when a kept connection is hung up on under a POST.
zipLogger.maxRequestsPerSocket = 1

const followed = []
createServer((req, res) => {
  req.resume()
  const json = { 'Content-Type': 'application/json' }
  const [, what, which] = new URL(req.url, 'http://x').pathname.split('/')
  switch (what) {
    // The simulator's own dark mode: the one XCUIDevice sets does not reach every simulator.
    case 'appearance': execFile('xcrun', ['simctl', 'ui', process.env.ZL_SIMULATOR || 'booted', 'appearance', String(which)], (error) => { res.writeHead(error ? 500 : 200, json); res.end(JSON.stringify({ error: error?.message })) }); break
    // The simulator's text size, which a UI test cannot change itself: extra-small … large (as it comes) … accessibility-extra-extra-extra-large.
    case 'text-size': execFile('xcrun', ['simctl', 'ui', process.env.ZL_SIMULATOR || 'booted', 'content_size', String(which)], (error) => { res.writeHead(error ? 500 : 200, json); res.end(JSON.stringify({ error: error?.message })) }); break
    // What is on the screen. Without it when the simulator does not answer.
    case 'picture': execFile('xcrun', ['simctl', 'io', process.env.ZL_SIMULATOR || 'booted', 'screenshot', '--type=png', '-'], { encoding: 'buffer', maxBuffer: 64 << 20, timeout: 20_000, killSignal: 'SIGKILL' }, (error, png) => { res.writeHead(200, json); res.end(JSON.stringify(error ? { error: error.message } : { png: png.toString('base64') })) }); break
    case 'freeze': {
      const [, , , delay, ms] = new URL(req.url, 'http://x').pathname.split('/')
      execFile('pgrep', ['-f', { app: 'Example.app/Example', back: 'usr/libexec/backboardd', render: 'SimRenderServer', spring: 'SpringBoard.app/SpringBoard' }[which]], (error, out) => {
        const pids = String(out).trim().split('\n').filter(Boolean).map(Number)
        const all = (signal) => pids.forEach((p) => { try { process.kill(p, signal) } catch (e) { console.log(String(e)) } })
        setTimeout(() => all('SIGSTOP'), Number(delay)); setTimeout(() => all('SIGCONT'), Number(delay) + Number(ms))
        res.writeHead(200, json); res.end(JSON.stringify({ pids: pids.length }))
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
