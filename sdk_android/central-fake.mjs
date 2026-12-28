// A stand-in for Central's portal: node central-fake.mjs <port> <states,comma> ; prints what it got.
import { createServer } from 'node:http'
const states = process.argv[3].split(','); let i = 0
createServer((q, r) => { const b = []; q.on('data', (d) => b.push(d)).on('end', () => {
  const body = Buffer.concat(b)
  if (q.url.startsWith('/upload')) { console.log(q.method, q.url, q.headers.authorization, /name="bundle"; filename="([^"]+)"/.exec(body.toString('latin1'))?.[1], body.length)
    if (states[0] === '401') { r.writeHead(401); return r.end('{"error":"no"}') }
    r.writeHead(201); return r.end('28570f16-da32') }
  const s = states[Math.min(i++, states.length - 1)]; console.log(q.method, q.url, s)
  if (s === '500') { r.writeHead(500); return r.end('<html>') }
  r.end(JSON.stringify({ deploymentState: s, errors: s === 'FAILED' ? { x: ['Missing signature'] } : {} })) }) }).listen(+process.argv[2])
