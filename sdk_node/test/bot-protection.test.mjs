import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const bp = require('../bot-protection.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(fs.readFileSync(path.join(here, 'bot-protection-conformance.json'), 'utf8'));
const NOW = Date.parse(vectors.now);
const policy = vectors.policy;
const tokens = vectors.tokens;
const tok = (name) => (name == null ? null : tokens[name] ?? name);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---- the shared conformance vectors (same file as the .NET and WordPress tests) -----------------

test('conformance: path normalisation', () => {
  for (const c of vectors.normalize) assert.equal(bp.normalizePath(c.input), c.expected, `normalize ${JSON.stringify(c.input)}`);
});

test('conformance: pattern matching', () => {
  for (const c of vectors.matches) assert.equal(bp.matchesPattern(c.pattern, c.path), c.matches, `${c.pattern} ~ ${c.path}`);
});

test('conformance: readings of a path', () => {
  for (const c of vectors.views) {
    const views = bp.pathViews(...c.targets);
    assert.deepEqual(views.all, c.views, `views ${JSON.stringify(c.targets)}`);
    assert.equal(views.truncated, c.truncated, `truncated ${JSON.stringify(c.targets)}`);
  }
});

test('conformance: file-type patterns', () => {
  for (const c of vectors.fileTypes) assert.equal(bp.isFileType(c.pattern), c.fileType, c.pattern);
});

test('conformance: declared bot identification', () => {
  for (const c of vectors.identify) assert.equal(bp.identifyBot(c.userAgent)?.category ?? null, c.category ?? null, c.userAgent);
});

test('conformance: token validation', () => {
  for (const v of vectors.tokenStatus) {
    const { status } = bp.validateToken(tok(v.token), policy, v.userAgent, v.sessionId, NOW);
    assert.equal(status, v.expected, v.name);
  }
});

test('conformance: decisions', () => {
  for (const v of vectors.decisions) {
    const r = v.request;
    const d = bp.evaluate(policy, { method: r.method, path: r.path, otherPaths: r.otherPaths, otherMethods: r.otherMethods, userAgent: r.userAgent, clientIp: r.clientIp, token: tok(r.token),
      sessionId: r.sessionId, automationSecret: r.automationSecret }, NOW, v.verificationAvailable ?? true, v.verifiedCrawlerCategory ?? null);
    const got = `${d.action} ${d.outcome} ${d.reason} ${d.rule?.id ?? '-'}`;
    const want = `${v.expect.action} ${v.expect.outcome} ${v.expect.reason} ${v.expect.rule ?? '-'}`;
    assert.equal(got, want, v.name);
  }
});

test('IPv4-mapped network notation', () => {
  assert.equal(bp.cidrContains('::ffff:203.0.113.0/120', '203.0.113.7'), true);
  assert.equal(bp.cidrContains('::ffff:203.0.113.0/120', '203.0.114.7'), false);
  assert.equal(bp.cidrContains('10.0.0.0/33', '10.0.0.1'), false);
  assert.equal(bp.cidrContains('not-an-ip/8', '10.0.0.1'), false);
});

// ---- the middleware against a fake ZipLogger --------------------------------------------------

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function fakeZipLogger({ policyStatus = 200 } = {}) {
  const seen = { policyCalls: 0, reports: [], keys: [] };
  const { server, url } = await listen((req, res) => {
    seen.keys.push(req.headers['x-api-key']);
    if (req.headers['x-api-key'] !== 'zk_botprotect') { res.statusCode = 401; return res.end('{}'); }
    if (req.url === '/bot/v1/policy') {
      seen.policyCalls++;
      if (req.headers['if-none-match'] === `"v${policy.version}"`) { res.statusCode = 304; return res.end(); }
      res.statusCode = policyStatus;
      res.setHeader('ETag', `"v${policy.version}"`);
      return res.end(policyStatus === 200 ? JSON.stringify(policy) : '{}');
    }
    if (req.url === '/bot/v1/report') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { seen.reports.push(JSON.parse(body)); res.statusCode = 202; res.end('{}'); });
      return;
    }
    res.statusCode = 404; res.end();
  });
  return { server, url, seen };
}

async function site(options) {
  const mw = bp.botProtection({ apiKey: 'zk_botprotect', now: () => NOW, diagnosticHeaders: true, verifyCrawlers: false, logger: { warn() {}, error() {} }, ...options });
  await mw.ready;
  const { server, url } = await listen((req, res) => {
    mw(req, res, () => {
      if (req.url.startsWith('/api/orders') && req.method === 'POST') { res.setHeader('Content-Type', 'application/json'); return res.end('{"ordered":true}'); }
      res.end('page ' + req.url);
    });
  });
  return { mw, server, url };
}

async function get(url, { token, cookie, ua = UA, accept = 'text/html', method = 'GET', headers = {}, session = 'sess_conformance' } = {}) {
  const h = { 'user-agent': ua, accept, ...headers };
  if (token) h['x-ziplogger-verification'] = token;
  if (token && session) h['x-ziplogger-session'] = session;
  if (cookie) h.cookie = cookie;
  return fetch(url, { method, headers: h, redirect: 'manual' });
}

test('middleware: fetches the policy with the botprotect key and enforces it locally', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });

  assert.equal(zl.seen.policyCalls, 1);
  assert.equal(s.mw.client.policy.site, 'zbs_conformance');

  const challenged = await get(s.url + '/checkout/pay');
  assert.equal(challenged.status, 302);
  assert.match(challenged.headers.get('location'), /^https:\/\/app\.ziplogger\.ai\/verify\?site=zbs_conformance&return=http%3A%2F%2F127\.0\.0\.1/);

  const human = await get(s.url + '/checkout/pay', { token: tokens.human });
  assert.equal(human.status, 200);
  assert.equal(human.headers.get('x-ziplogger-protection'), 'allowed; verified_human');

  const bot = await get(s.url + '/checkout/pay', { token: tokens.bot });
  assert.equal(bot.status, 403);
  assert.match(bot.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await bot.text();
  assert.match(html, /href="https:\/\/app\.ziplogger\.ai\/verify\?site=zbs_conformance&amp;return=/);
  assert.doesNotMatch(html, /<script/i);

  const api = await get(s.url + '/api/orders/1', { method: 'POST', accept: 'application/json', ua: 'python-requests/2.32' });
  assert.equal(api.status, 401);
  assert.equal((await api.json()).error, 'bot_verification_required');

  const excluded = await get(s.url + '/assets/app.js', { ua: 'curl/8.4.0' });
  assert.equal(excluded.status, 200);

  // ETag: an unchanged policy costs a 304.
  await s.mw.client.refresh();
  assert.equal(zl.seen.policyCalls, 2);
  assert.equal(s.mw.client.policy.version, policy.version);
});

// fetch() tidies a URL before sending it, so the odd spellings go through http.request as written.
function raw(url, target, { method = 'GET', headers = {} } = {}) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    http.request({ hostname, port, path: target, method, headers: { 'user-agent': UA, ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, protection: res.headers['x-ziplogger-protection'] }));
    }).on('error', reject).end();
  });
}

test('middleware: another spelling of a path does not get around a rule', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });

  for (const target of ['/checkout%2Fpay', '/assets/..%2Fcheckout%2Fpay', '/checkout;x=1/pay', '/health/../checkout/pay', '/health/..%2fcheckout/pay',
    'http://shop.example/checkout/pay', '/assets/' + 'a'.repeat(2100)]) {
    const r = await raw(s.url, target);
    assert.ok(r.status === 401 || r.status === 403, `${target.slice(0, 60)}: ${r.status}`);
  }
  assert.equal((await raw(s.url, '/health')).protection, undefined);
  assert.equal((await raw(s.url, '/assets/app.js')).protection, 'allowed; excluded');
  assert.equal((await raw(s.url, '/checkout/pay.js', { method: 'POST' })).status, 401);
});

test('middleware: a method override is judged as the method it asks for', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });

  assert.equal((await raw(s.url, '/reports/q4', { method: 'POST' })).status, 200);
  assert.equal((await raw(s.url, '/reports/q4', { method: 'POST', headers: { 'x-http-method-override': 'GET' } })).status, 401);
});

test('a sampled path never ends in half a character', () => {
  const r = new bp.DecisionRecorder();
  r.record({ rule: null, outcome: 'blocked', reason: 'bot', tokenStatus: 'missing', claims: null, normalizedPath: '/' + 'a'.repeat(254) + '\u{1F600}' }, 'GET', NOW);
  assert.equal(r.drain().samples[0].path, '/' + 'a'.repeat(254));
});

test('middleware: the verification return moves the token into an HttpOnly cookie', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });

  const back = await get(s.url + `/checkout/pay?step=2&__zlbv=${encodeURIComponent(tokens.human)}`);
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('location'), '/checkout/pay?step=2');
  const cookie = back.headers.get('set-cookie');
  assert.match(cookie, /^__zl_bv=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);

  const page = await get(s.url + '/checkout/pay?step=2', { cookie: cookie.split(';')[0] });
  assert.equal(page.status, 200);

  // A forged token in the URL sets no cookie.
  const forged = await get(s.url + `/checkout/pay?__zlbv=${encodeURIComponent(tokens.tampered)}`);
  assert.equal(forged.status, 302);
  assert.equal(forged.headers.get('set-cookie'), null);
});

test('middleware: reports counters and samples, never the token', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });
  await get(s.url + '/checkout/pay', { token: tokens.bot });
  await get(s.url + '/account/orders');
  await get(s.url + '/checkout/pay', { token: tokens.human });
  await s.mw.client.report();
  const report = zl.seen.reports.at(-1);
  assert.equal(report.kind, 'express');
  const total = report.counters.reduce((n, c) => n + c.count, 0);
  assert.equal(total, 3);
  assert.ok(report.counters.some((c) => c.ruleId === 'r_checkout' && c.outcome === 'blocked' && c.reason === 'bot'));
  assert.ok(report.counters.some((c) => c.ruleId === 'r_account' && c.outcome === 'would_challenge'));
  assert.equal(report.samples.length, 2);
  assert.ok(!JSON.stringify(report).includes(tokens.bot.split('.')[2]));
});

test('middleware: unreachable ZipLogger uses the configured fail mode', async (t) => {
  const open = await site({ endpoint: 'http://127.0.0.1:9', failModeWithoutPolicy: 'open' });
  const closed = await site({ endpoint: 'http://127.0.0.1:9', failModeWithoutPolicy: 'closed' });
  t.after(() => { open.server.close(); closed.server.close(); open.mw.close(); closed.mw.close(); });
  assert.equal((await get(open.url + '/checkout/pay')).status, 200);
  const r = await get(closed.url + '/checkout/pay');
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('retry-after'), '30');
  // Health checks are never evaluated.
  assert.equal((await get(closed.url + '/healthz')).status, 200);
});

test('middleware: a rejected key is reported and nothing is enforced', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url, apiKey: 'zk_wrong' });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });
  assert.equal(s.mw.client.policy, null);
  assert.match(s.mw.client.lastError, /401/);
  assert.equal((await get(s.url + '/checkout/pay')).status, 200);
});

test('middleware: the cached policy survives a restart while ZipLogger is down', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zl-bp-'));
  const cache = path.join(dir, 'policy.json');
  const zl = await fakeZipLogger();
  const first = await site({ endpoint: zl.url, policyCachePath: cache });
  first.server.close(); await first.mw.close(); zl.server.close();
  assert.ok(fs.existsSync(cache));

  const second = await site({ endpoint: 'http://127.0.0.1:9', policyCachePath: cache });
  t.after(() => { second.server.close(); second.mw.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(second.mw.client.policy.site, 'zbs_conformance');
  // Enforced, but verification counts as unavailable: the rule's fail mode applies to unverified visitors.
  assert.equal(second.mw.client.verificationAvailable, false);
  assert.equal((await get(second.url + '/checkout/pay')).status, 200);
  assert.equal((await get(second.url + '/login', { method: 'POST' })).status, 503);
  assert.equal((await get(second.url + '/checkout/pay', { token: tokens.bot })).status, 403);
});

test('crawler verification needs reverse and forward DNS to agree', async () => {
  const googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  const good = new bp.CrawlerVerifier({ reverse: async () => ['crawl-66-249-66-1.googlebot.com.'], lookup: async () => [{ address: '66.249.66.1' }] });
  assert.equal(await good.verify(googlebot, '66.249.66.1'), 'search_engine');
  const spoofedPtr = new bp.CrawlerVerifier({ reverse: async () => ['crawl.googlebot.com.evil.net'], lookup: async () => [{ address: '1.2.3.4' }] });
  assert.equal(await spoofedPtr.verify(googlebot, '1.2.3.4'), null);
  const noForward = new bp.CrawlerVerifier({ reverse: async () => ['x.googlebot.com'], lookup: async () => [{ address: '9.9.9.9' }] });
  assert.equal(await noForward.verify(googlebot, '1.2.3.4'), null);
  const unverifiable = new bp.CrawlerVerifier({ reverse: async () => { throw new Error('should not be called'); } });
  assert.equal(await unverifiable.verify('GPTBot/1.0', '1.2.3.4'), null);
});

test('a DNS failure is asked again after a minute', async () => {
  let now = 0;
  let down = true;
  const v = new bp.CrawlerVerifier({ reverse: async () => { if (down) throw new Error('resolver down'); return ['crawl.googlebot.com']; }, lookup: async () => [{ address: '66.249.66.1' }], now: () => now });
  assert.equal(await v.verify('Googlebot/2.1', '66.249.66.1'), null);
  down = false;
  assert.equal(await v.verify('Googlebot/2.1', '66.249.66.1'), null, 'remembered for a minute');
  now += 61_000;
  assert.equal(await v.verify('Googlebot/2.1', '66.249.66.1'), 'search_engine');
});

test('the token binding hash matches the .NET implementation', () => {
  // SHA-256("") first 16 bytes, base64url.
  assert.equal(bp.hashUserAgent(''), crypto.createHash('sha256').update('').digest().subarray(0, 16).toString('base64url'));
  assert.equal(bp.hashUserAgent(null), bp.hashUserAgent(''));
});

test('middleware: a header token is only accepted with its own session', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });
  assert.equal((await get(s.url + '/checkout/pay', { token: tokens.human })).status, 200);
  const none = await get(s.url + '/checkout/pay', { token: tokens.human, session: null });
  assert.equal(none.status, 302);
  assert.equal(none.headers.get('x-ziplogger-protection'), 'challenged; invalid_token');
  assert.equal((await get(s.url + '/checkout/pay', { token: tokens.human, session: 'someone-else' })).status, 302);
});

test('middleware: the token hand-over never redirects off-site and takes only human tokens', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });

  const offsite = await get(s.url + '//evil.example/?__zlbv=x');
  assert.equal(offsite.status, 302);
  assert.equal(offsite.headers.get('location'), '/evil.example/');
  const backslash = await get(s.url + '/%5C/evil.example/?a=1&__zlbv=x');
  assert.ok(!/^\/[\/\\]/.test(backslash.headers.get('location')), backslash.headers.get('location'));

  const human = await get(s.url + '/checkout/pay?__zlbv=' + tokens.human + '&x=1');
  assert.equal(human.headers.get('location'), '/checkout/pay?x=1');
  assert.match(human.headers.get('set-cookie'), /^__zl_bv=.+; HttpOnly; SameSite=Lax/);
  // A bot token in a link would let anyone lock a visitor out: it is stripped, never stored.
  const bot = await get(s.url + '/checkout/pay?__zlbv=' + tokens.bot);
  assert.equal(bot.headers.get('location'), '/checkout/pay');
  assert.equal(bot.headers.get('set-cookie'), null);
  // Any letter case of the parameter is removed, so the clean URL cannot loop.
  assert.equal((await get(s.url + '/checkout/pay?__ZLBV=x')).headers.get('location'), '/checkout/pay');
});

test('middleware: behind a proxy the client IP is the right-most forwarded address', async (t) => {
  const zl = await fakeZipLogger();
  const s = await site({ endpoint: zl.url, trustProxy: true });
  t.after(() => { s.server.close(); zl.server.close(); s.mw.close(); });
  // "Deploy probe" trusts 203.0.113.0/24 with a DeployCheck user agent.
  const spoofed = await get(s.url + '/checkout/pay', { ua: 'DeployCheck/1', headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.7' } });
  assert.equal(spoofed.status, 302, 'a client-supplied left-most entry is not trusted');
  const real = await get(s.url + '/checkout/pay', { ua: 'DeployCheck/1', headers: { 'x-forwarded-for': '198.51.100.7, 203.0.113.9' } });
  assert.equal(real.status, 200);
  assert.equal(real.headers.get('x-ziplogger-protection'), 'allowed; trusted_automation');
});

test('a GET rule covers HEAD requests', () => {
  const policy = { enabled: true, rules: [{ id: 'g', scope: 'page', patterns: ['/x/**'], methods: ['GET'], mode: 'enforce', priority: 1, order: 0 }] };
  assert.equal(bp.selectRule(policy, 'HEAD', '/x/1')?.id, 'g');
  assert.equal(bp.selectRule(policy, 'POST', '/x/1'), null);
});

test('wildcard prefixes match long paths in linear time', () => {
  const longPath = '/a'.repeat(4000);
  const started = process.hrtime.bigint();
  assert.equal(bp.matchesPattern('/api/*/admin/**', longPath), false);
  assert.equal(bp.matchesPattern('/a/*/a/**', longPath), true);
  assert.equal(bp.matchesPattern('/x*/y/**', '/xa/y'), true);
  assert.equal(bp.matchesPattern('/x*/y/**', '/xa/y/z/w'), true);
  assert.equal(bp.matchesPattern('/x*/y/**', '/xa/yz'), false);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 500, 'took too long');
});

test('Googlebot is verified only through googlebot.com and google.com', () => {
  const g = bp.identifyBot('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)');
  assert.deepEqual(g.verifyDomains, ['googlebot.com', 'google.com']);
});
