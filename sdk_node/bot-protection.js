'use strict';
/**
 * ZipLogger Bot Protection for Node.js servers (Express, Connect, Fastify's middie, or plain `http`).
 *
 * The decision is local: a short-lived verification token (ES256 JWS) issued by ZipLogger is checked
 * against the public keys in the site's protection policy, which this module downloads with a secret
 * `botprotect` API key and keeps current. Nothing on the request path waits on ZipLogger.
 *
 * The rules (path normalisation, pattern matching, rule priority, token validation, the decision) are
 * the same as the ASP.NET Core and WordPress implementations; test/bot-protection-conformance.json pins
 * them across all three.
 */
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');

const LIBRARY_VERSION = require('./package.json').version;
const POLICY_FORMAT = 1;
const ISSUER = 'ziplogger';
const TOKEN_TYPE = 'zlbv';
const SKEW_SECONDS = 60;
const MAX_TOKEN_LENGTH = 2048;
const SESSION_HEADER = 'x-ziplogger-session';
const AUTOMATION_HEADER = 'x-ziplogger-automation';

// ---------------------------------------------------------------------------------------------
// Paths and patterns

function isHex(c) { return /^[0-9a-fA-F]$/.test(c); }
function isUnreserved(ch) { return /^[A-Za-z0-9\-._~]$/.test(ch); }

/**
 * Normalises a request path: decodes percent-encoded unreserved characters, keeps every other escape
 * (an encoded slash is never a separator), lower-cases, turns `\` into `/`, collapses repeated
 * slashes, resolves `.` and `..`, drops the query string and a trailing slash. Never empty.
 */
function normalizePath(path) {
  if (!path) return '/';
  const q = path.search(/[?#]/);
  if (q >= 0) path = path.slice(0, q);
  let decoded = '';
  for (let i = 0; i < path.length; i++) {
    const c = path[i];
    if (c === '%' && i + 2 < path.length && isHex(path[i + 1]) && isHex(path[i + 2])) {
      const ch = String.fromCharCode(parseInt(path.substr(i + 1, 2), 16));
      if (isUnreserved(ch)) decoded += ch.toLowerCase();
      else decoded += '%' + path[i + 1].toLowerCase() + path[i + 2].toLowerCase();
      i += 2;
      continue;
    }
    decoded += c === '\\' ? '/' : c.toLowerCase();
  }
  const segments = [];
  for (const seg of decoded.split('/')) {
    if (seg.length === 0 || seg === '.') continue;
    if (seg === '..') { segments.pop(); continue; }
    segments.push(seg);
  }
  return '/' + segments.join('/');
}

function tokenize(pattern) {
  const tokens = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*') {
      if (pattern[i + 1] === '*') { tokens.push('**'); i++; } else tokens.push('*');
    } else tokens.push(pattern[i]);
  }
  return tokens;
}

/**
 * `*` matches anything but `/`, `**` matches anything. Dynamic programming, no regex backtracking.
 * Returns the final row: row[j] says whether the whole pattern matches text.slice(0, j).
 */
function globRow(pattern, text) {
  const tokens = tokenize(pattern);
  let prev = new Array(text.length + 1).fill(false);
  prev[0] = true;
  for (const t of tokens) {
    const cur = new Array(text.length + 1).fill(false);
    if (t === '**') {
      for (let j = 0; j <= text.length; j++) cur[j] = prev[j] || (j > 0 && cur[j - 1]);
    } else if (t === '*') {
      for (let j = 0; j <= text.length; j++) cur[j] = prev[j] || (j > 0 && text[j - 1] !== '/' && cur[j - 1]);
    } else {
      for (let j = 1; j <= text.length; j++) cur[j] = prev[j - 1] && text[j - 1] === t;
    }
    prev = cur;
  }
  return prev;
}

function glob(pattern, text) { return globRow(pattern, text)[text.length]; }

/** The prefix matches a leading run of whole segments. One pass, read at each '/': linear in the path, not quadratic. */
function globPrefix(prefix, path) {
  const row = globRow(prefix, path);
  for (let i = 1; i < path.length; i++) if (path[i] === '/' && row[i]) return true;
  return row[path.length];
}

/** Whether an already normalised path matches a rule pattern. `/x/*` and `/x/**` cover `/x` too. */
function matchesPattern(pattern, normalizedPath) {
  let p = String(pattern).toLowerCase();
  if (p.length > 1 && p.endsWith('/') && !p.endsWith('*/')) p = p.replace(/\/+$/, '');
  if (p.endsWith('/**') || p.endsWith('/*')) {
    const prefix = p.slice(0, p.lastIndexOf('/'));
    if (prefix.length === 0) return true;
    if (!prefix.includes('*')) return normalizedPath === prefix || normalizedPath.startsWith(prefix + '/');
    return glob(prefix, normalizedPath) || globPrefix(prefix, normalizedPath);
  }
  return glob(p, normalizedPath);
}

function specificity(pattern) {
  let n = 0;
  for (const c of pattern) if (c !== '*') n++;
  return n;
}

// ---------------------------------------------------------------------------------------------
// Declared bots

const BOTS = [
  // Not googleusercontent.com: every Google Cloud VM has a matching *.bc.googleusercontent.com PTR record.
  ['Googlebot', 'Googlebot', 'search_engine', ['googlebot.com', 'google.com']],
  ['Google-InspectionTool', 'Google-InspectionTool', 'search_engine', ['google.com']],
  ['AdsBot-Google', 'AdsBot-Google', 'search_engine', ['google.com']],
  ['Bingbot', 'bingbot', 'search_engine', ['search.msn.com']],
  ['Applebot', 'Applebot', 'search_engine', ['applebot.apple.com']],
  ['YandexBot', 'YandexBot', 'search_engine', ['yandex.ru', 'yandex.net', 'yandex.com']],
  ['Baiduspider', 'Baiduspider', 'search_engine', ['baidu.com', 'baidu.jp']],
  ['Yahoo Slurp', 'Slurp', 'search_engine', ['crawl.yahoo.net']],
  ['DuckDuckBot', 'DuckDuckBot', 'search_engine', []],
  ['PetalBot', 'PetalBot', 'search_engine', ['petalsearch.com']],
  ['SeznamBot', 'SeznamBot', 'search_engine', ['seznam.cz']],
  ['GPTBot', 'GPTBot', 'ai_crawler', []],
  ['OAI-SearchBot', 'OAI-SearchBot', 'ai_crawler', []],
  ['ChatGPT-User', 'ChatGPT-User', 'ai_crawler', []],
  ['ClaudeBot', 'ClaudeBot', 'ai_crawler', []],
  ['Claude-User', 'Claude-User', 'ai_crawler', []],
  ['Claude-SearchBot', 'Claude-SearchBot', 'ai_crawler', []],
  ['anthropic-ai', 'anthropic-ai', 'ai_crawler', []],
  ['PerplexityBot', 'PerplexityBot', 'ai_crawler', []],
  ['Perplexity-User', 'Perplexity-User', 'ai_crawler', []],
  ['Amazonbot', 'Amazonbot', 'ai_crawler', ['crawl.amazonbot.amazon']],
  ['CCBot', 'CCBot', 'ai_crawler', []],
  ['Bytespider', 'Bytespider', 'ai_crawler', []],
  ['Meta-ExternalAgent', 'meta-externalagent', 'ai_crawler', []],
  ['cohere-ai', 'cohere-ai', 'ai_crawler', []],
  ['Diffbot', 'Diffbot', 'ai_crawler', []],
  ['YouBot', 'YouBot', 'ai_crawler', []],
  ['UptimeRobot', 'UptimeRobot', 'monitoring', []],
  ['Pingdom', 'Pingdom', 'monitoring', []],
  ['StatusCake', 'StatusCake', 'monitoring', []],
  ['Site24x7', 'Site24x7', 'monitoring', []],
  ['Better Stack', 'Better Uptime', 'monitoring', []],
  ['Datadog Synthetics', 'DatadogSynthetics', 'monitoring', []],
  ['New Relic Synthetics', 'NewRelicSynthetics', 'monitoring', []],
  ['Checkly', 'Checkly', 'monitoring', []],
  ['ZipLogger Synthetics', 'ZipLogger-Synthetics', 'monitoring', []],
  ['Lighthouse', 'Lighthouse', 'monitoring', []],
  ['GTmetrix', 'GTmetrix', 'monitoring', []],
  ['Facebook preview', 'facebookexternalhit', 'link_preview', []],
  ['Twitterbot', 'Twitterbot', 'link_preview', []],
  ['LinkedInBot', 'LinkedInBot', 'link_preview', []],
  ['Slackbot', 'Slackbot', 'link_preview', []],
  ['Discordbot', 'Discordbot', 'link_preview', []],
  ['WhatsApp', 'WhatsApp/', 'link_preview', []],
  ['TelegramBot', 'TelegramBot', 'link_preview', []],
  ['Headless Chrome', 'HeadlessChrome', 'automated_browser', []],
  ['PhantomJS', 'PhantomJS', 'automated_browser', []],
  ['Scrapy', 'Scrapy', 'scraper', []],
  ['curl', 'curl/', 'scraper', []],
  ['Wget', 'Wget/', 'scraper', []],
  ['python-requests', 'python-requests', 'scraper', []],
  ['python-httpx', 'python-httpx', 'scraper', []],
  ['aiohttp', 'aiohttp', 'scraper', []],
  ['urllib', 'Python-urllib', 'scraper', []],
  ['Go http client', 'Go-http-client', 'scraper', []],
  ['Java http client', 'Java/', 'scraper', []],
  ['Apache HttpClient', 'Apache-HttpClient', 'scraper', []],
  ['OkHttp', 'okhttp', 'scraper', []],
  ['axios', 'axios/', 'scraper', []],
  ['node-fetch', 'node-fetch', 'scraper', []],
  ['undici', 'undici', 'scraper', []],
  ['libwww-perl', 'libwww-perl', 'scraper', []],
].map(([name, token, category, verifyDomains]) => ({ name, token, lower: token.toLowerCase(), category, verifyDomains }));

/** The bot a user agent names, if any. A user agent is a label, never proof. */
function identifyBot(userAgent) {
  if (!userAgent || !String(userAgent).trim()) return null;
  const ua = String(userAgent).toLowerCase();
  for (const bot of BOTS) if (ua.includes(bot.lower)) return bot;
  return null;
}

// ---------------------------------------------------------------------------------------------
// IP networks

function parseIp(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (net.isIPv4(s)) return Uint8Array.from(s.split('.').map(Number));
  if (!net.isIPv6(s)) return null;
  let tail = [];
  const lastColon = s.lastIndexOf(':');
  const after = s.slice(lastColon + 1);
  if (after.includes('.')) {
    tail = after.split('.').map(Number);
    s = s.slice(0, lastColon + 1) + '0:0';
  }
  const [head, rest] = s.split('::');
  const h = head ? head.split(':') : [];
  const r = rest !== undefined ? (rest ? rest.split(':') : []) : null;
  const groups = r === null ? h : [...h, ...new Array(8 - h.length - r.length).fill('0'), ...r];
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => { const v = parseInt(g || '0', 16); bytes[i * 2] = v >> 8; bytes[i * 2 + 1] = v & 0xff; });
  if (tail.length === 4) bytes.set(tail, 12);
  return bytes;
}

function toV4IfMapped(bytes) {
  if (bytes && bytes.length === 16 && bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12);
  return bytes;
}

/** Whether `ip` is inside `cidr` (IPv4 or IPv6; IPv4-mapped IPv6 compares as IPv4). */
function cidrContains(cidr, ip) {
  if (!cidr || typeof cidr !== 'string') return false;
  const parts = cidr.trim().split('/');
  let network = parseIp(parts[0]);
  let addr = typeof ip === 'string' ? parseIp(ip) : ip;
  if (!network || !addr) return false;
  const max = network.length * 8;
  let prefix = max;
  if (parts.length === 2) {
    if (!/^\d+$/.test(parts[1])) return false;
    prefix = Number(parts[1]);
    if (prefix < 0 || prefix > max) return false;
  } else if (parts.length !== 1) return false;
  addr = toV4IfMapped(addr);
  if (network.length === 16 && toV4IfMapped(network).length === 4) {
    network = toV4IfMapped(network);
    prefix = Math.max(0, prefix - 96);
  }
  if (addr.length !== network.length) return false;
  const full = Math.floor(prefix / 8);
  for (let i = 0; i < full; i++) if (addr[i] !== network[i]) return false;
  const rest = prefix % 8;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return (addr[full] & mask) === (network[full] & mask);
}

// ---------------------------------------------------------------------------------------------
// Verification tokens

function fromBase64Url(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error('bad base64url');
  return Buffer.from(s, 'base64url');
}

function base64Url(buf) { return Buffer.from(buf).toString('base64url'); }

/** The token's browser binding: first 16 bytes of SHA-256 of the User-Agent, base64url. */
function hashUserAgent(userAgent) {
  return base64Url(crypto.createHash('sha256').update(String(userAgent ?? ''), 'utf8').digest().subarray(0, 16));
}

function fixedEquals(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const keyCache = new Map();
function publicKey(k) {
  const id = `${k.kid}:${k.x}:${k.y}`;
  let key = keyCache.get(id);
  if (!key) {
    key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: k.x, y: k.y }, format: 'jwk' });
    if (keyCache.size > 64) keyCache.clear();
    keyCache.set(id, key);
  }
  return key;
}

const isStr = (v) => v === undefined || v === null || typeof v === 'string';
const isInt = (v) => v === undefined || (typeof v === 'number' && Number.isInteger(v));

function readClaims(json) {
  const c = JSON.parse(json);
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('claims');
  for (const f of ['iss', 'tid', 'site', 'sid', 'cls', 'cat', 'uah', 'jti']) if (!isStr(c[f])) throw new Error(f);
  if (!isInt(c.v) || !isInt(c.iat) || !isInt(c.exp)) throw new Error('numbers');
  if (c.hs !== undefined && typeof c.hs !== 'number') throw new Error('hs');
  return {
    version: c.v ?? 1, issuer: c.iss === undefined ? ISSUER : c.iss, tenant: c.tid ?? '', site: c.site ?? '', session: c.sid ?? '',
    classification: c.cls === undefined ? 'unknown' : c.cls, humanScore: c.hs ?? 0, category: c.cat ?? null,
    userAgentHash: c.uah ?? '', issuedAt: c.iat ?? 0, expiresAt: c.exp ?? 0, id: c.jti ?? '',
  };
}

/**
 * Validates a verification token against a policy and the request it came with. Never throws.
 * Returns `{ status, claims }` where status is one of: missing, valid, malformed, bad_signature,
 * unknown_key, expired, not_yet_valid, wrong_tenant, wrong_site, wrong_session, wrong_browser, revoked.
 */
function validateToken(token, policy, userAgent, sessionId, nowMs) {
  if (typeof token !== 'string' || !token.trim()) return { status: 'missing', claims: null };
  if (token.length > MAX_TOKEN_LENGTH) return { status: 'malformed', claims: null };
  const parts = token.split('.');
  if (parts.length !== 3) return { status: 'malformed', claims: null };
  let kid;
  try {
    const header = JSON.parse(fromBase64Url(parts[0]).toString('utf8'));
    if (!header || typeof header !== 'object' || Array.isArray(header)) return { status: 'malformed', claims: null };
    // Only ES256: "none", HS256 with the public key as a secret and every other confusion stop here.
    if (header.alg !== 'ES256' || header.typ !== TOKEN_TYPE) return { status: 'malformed', claims: null };
    if (header.kid !== undefined && header.kid !== null && typeof header.kid !== 'string') return { status: 'malformed', claims: null };
    kid = header.kid ?? null;
  } catch { return { status: 'malformed', claims: null }; }

  const key = kid === null ? null : (policy.keys || []).find((k) => k.kid === kid);
  if (!key) return { status: 'unknown_key', claims: null };

  let signature;
  try { signature = fromBase64Url(parts[2]); } catch { return { status: 'malformed', claims: null }; }
  if (signature.length !== 64) return { status: 'bad_signature', claims: null };
  let ok = false;
  try {
    ok = crypto.verify('sha256', Buffer.from(parts[0] + '.' + parts[1], 'ascii'), { key: publicKey(key), dsaEncoding: 'ieee-p1363' }, signature);
  } catch { ok = false; }
  if (!ok) return { status: 'bad_signature', claims: null };

  let c;
  try { c = readClaims(fromBase64Url(parts[1]).toString('utf8')); } catch { return { status: 'malformed', claims: null }; }
  if (c.issuer !== ISSUER || c.version !== 1) return { status: 'malformed', claims: null };

  const now = Math.floor(nowMs / 1000);
  if (c.expiresAt + SKEW_SECONDS < now) return { status: 'expired', claims: c };
  if (c.issuedAt - SKEW_SECONDS > now) return { status: 'not_yet_valid', claims: c };
  if (!fixedEquals(c.tenant, policy.tenant)) return { status: 'wrong_tenant', claims: c };
  if (!fixedEquals(c.site, policy.site)) return { status: 'wrong_site', claims: c };
  if (policy.revokedBefore && c.issuedAt < Math.floor(Date.parse(policy.revokedBefore) / 1000)) return { status: 'revoked', claims: c };
  if ((policy.revokedTokenIds || []).includes(c.id)) return { status: 'revoked', claims: c };
  if (!fixedEquals(c.userAgentHash, hashUserAgent(userAgent))) return { status: 'wrong_browser', claims: c };
  // null/undefined: not session-bound (cookie). Anything else, '' included, must be the token's own session.
  if (sessionId != null && !fixedEquals(c.session, sessionId)) return { status: 'wrong_session', claims: c };
  return { status: 'valid', claims: c };
}

// ---------------------------------------------------------------------------------------------
// The decision

function isActive(rule) { return rule.mode === 'monitor' || rule.mode === 'enforce'; }

/** The rule that covers a request, or null: lowest priority, then most specific pattern, then the older rule. */
function selectRule(policy, method, normalizedPath) {
  let best = null;
  let bestSpecificity = -1;
  const m = String(method || 'GET').toUpperCase();
  for (const rule of policy.rules || []) {
    if (!isActive(rule)) continue;
    const methods = rule.methods || [];
    // HEAD is a GET without the body (servers route it to GET handlers), so a GET rule covers it too.
    if (methods.length > 0 && !methods.some((x) => { const u = String(x).toUpperCase(); return u === m || (m === 'HEAD' && u === 'GET'); })) continue;
    let spec = -1;
    const patterns = rule.scope === 'website' && (!rule.patterns || rule.patterns.length === 0) ? ['/**'] : rule.patterns || [];
    for (const p of patterns) if (matchesPattern(p, normalizedPath)) spec = Math.max(spec, specificity(p));
    if (spec < 0) continue;
    if ((rule.exclusions || []).some((x) => matchesPattern(x, normalizedPath))) continue;
    if (best === null || rule.priority < best.priority
      || (rule.priority === best.priority && spec > bestSpecificity)
      || (rule.priority === best.priority && spec === bestSpecificity && rule.order < best.order)) {
      best = rule;
      bestSpecificity = spec;
    }
  }
  return best;
}

function isTrustedAutomation(policy, request) {
  for (const t of policy.trustedAutomation || []) {
    if (t.secretHash && request.automationSecret) {
      const hash = crypto.createHash('sha256').update(String(request.automationSecret), 'utf8').digest('hex');
      if (fixedEquals(hash, String(t.secretHash).toLowerCase())) return true;
    }
    if ((t.cidrs || []).length > 0 && request.clientIp && t.cidrs.some((c) => cidrContains(c, request.clientIp))) {
      if (!t.userAgentContains || String(request.userAgent || '').toLowerCase().includes(String(t.userAgentContains).toLowerCase())) return true;
    }
  }
  return false;
}

function unknownAction(rule) {
  if (rule.unknownPolicy === 'allow') return 'allow';
  if (rule.unknownPolicy === 'block') return 'block';
  return 'challenge';
}

function allowDecision(path, rule, reason) {
  return { action: 'allow', intended: 'allow', rule, outcome: 'allowed', reason, tokenStatus: 'missing', claims: null, normalizedPath: path };
}

function finish(path, rule, intended, reason, status, claims) {
  const enforce = rule.mode === 'enforce';
  const action = enforce ? intended : 'allow';
  let outcome = 'allowed';
  if (intended === 'block') outcome = enforce ? 'blocked' : 'would_block';
  else if (intended === 'challenge') outcome = enforce ? 'challenged' : 'would_challenge';
  else if (intended === 'unavailable') outcome = enforce ? 'unavailable' : 'would_block';
  return { action, intended, rule, outcome, reason, tokenStatus: status, claims, normalizedPath: path };
}

/**
 * Decides one request. Pure: the same policy, request, clock and availability always give the same answer.
 * `request`: { method, path, userAgent, clientIp, token, sessionId, automationSecret }.
 * `verifiedCrawlerCategory`: the category of a crawler verified by DNS, or null.
 */
/** The rule evaluate() would apply (protection on, path not excluded), or null. */
function applicableRule(policy, method, normalizedPath) {
  if (!policy.enabled) return null;
  for (const x of policy.exclusions || []) if (matchesPattern(x, normalizedPath)) return null;
  return selectRule(policy, method, normalizedPath);
}

function evaluate(policy, request, nowMs, verificationAvailable = true, verifiedCrawlerCategory = null) {
  const path = normalizePath(request.path);
  if (!policy.enabled) return allowDecision(path, null, 'protection_off');
  for (const x of policy.exclusions || []) if (matchesPattern(x, path)) return allowDecision(path, null, 'excluded');
  const rule = selectRule(policy, request.method, path);
  if (!rule) return allowDecision(path, null, 'no_rule');
  if (isTrustedAutomation(policy, request)) return allowDecision(path, rule, 'trusted_automation');
  if ((rule.allowCategories || []).length > 0 && verifiedCrawlerCategory && rule.allowCategories.includes(verifiedCrawlerCategory)) {
    return allowDecision(path, rule, 'verified_crawler');
  }

  const { status, claims } = validateToken(request.token, policy, request.userAgent, request.sessionId, nowMs);
  let intended;
  let reason;
  if (status === 'valid' && claims) {
    if (claims.classification === 'human' && claims.humanScore >= rule.humanThreshold) return finish(path, rule, 'allow', 'verified_human', status, claims);
    if (claims.classification === 'bot' && 1 - claims.humanScore >= rule.botThreshold) return finish(path, rule, 'block', 'bot', status, claims);
    intended = unknownAction(rule);
    reason = 'below_threshold';
  } else {
    reason = status === 'missing' ? 'unverified' : status === 'expired' ? 'expired_token' : 'invalid_token';
    intended = unknownAction(rule);
  }
  if (intended !== 'allow' && !verificationAvailable) {
    return rule.failMode === 'closed'
      ? finish(path, rule, 'unavailable', 'fail_closed', status, claims)
      : finish(path, rule, 'allow', 'fail_open', status, claims);
  }
  return finish(path, rule, intended, reason, status, claims);
}

// ---------------------------------------------------------------------------------------------
// Crawler verification (reverse DNS + forward confirmation)

class CrawlerVerifier {
  constructor({ reverse = dns.reverse, lookup = (h) => dns.lookup(h, { all: true }), now = Date.now, timeoutMs = 1500 } = {}) {
    this.reverse = reverse;
    this.lookup = lookup;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.cache = new Map();
  }

  /** The category of a crawler whose claimed identity checks out by DNS, or null. Cached (12 h verified, 30 min not). */
  async verify(userAgent, ip) {
    const bot = identifyBot(userAgent);
    if (!bot || bot.verifyDomains.length === 0 || !ip) return null;
    const addr = toV4IfMapped(parseIp(ip));
    if (!addr) return null;
    const key = bot.name + '|' + Buffer.from(addr).toString('hex');
    const hit = this.cache.get(key);
    if (hit && hit.until > this.now()) return hit.category;
    let category = null;
    try {
      const plain = addr.length === 4 ? Array.from(addr).join('.') : ip;
      const names = await withTimeout(this.reverse(plain), this.timeoutMs);
      const host = String(names?.[0] ?? '').replace(/\.$/, '').toLowerCase();
      if (host && bot.verifyDomains.some((d) => host === d || host.endsWith('.' + d))) {
        const found = await withTimeout(this.lookup(host), this.timeoutMs);
        if ((found || []).some((a) => { const b = toV4IfMapped(parseIp(a.address ?? a)); return b && Buffer.compare(Buffer.from(b), Buffer.from(addr)) === 0; })) category = bot.category;
      }
    } catch { category = null; }
    if (this.cache.size > 10000) this.cache.clear();
    this.cache.set(key, { category, until: this.now() + (category ? 12 * 3600e3 : 30 * 60e3) });
    return category;
  }
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, reject) => { t = setTimeout(() => reject(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}

// ---------------------------------------------------------------------------------------------
// Decision counters and samples

class DecisionRecorder {
  constructor() { this._reset(); this.errors = []; this.unsentErrors = []; }
  _reset() { this.counters = new Map(); this.samples = []; this.tokens = {}; }

  record(d, method, nowMs) {
    const minute = Math.floor(nowMs / 60000);
    const key = JSON.stringify([d.rule?.id ?? '', minute, d.outcome, d.reason]);
    if (this.counters.size < 5000 || this.counters.has(key)) this.counters.set(key, (this.counters.get(key) || 0) + 1);
    if (d.rule) {
      const bucket = d.tokenStatus === 'valid' ? 'valid' : d.tokenStatus === 'missing' ? 'missing' : d.tokenStatus === 'expired' ? 'expired' : 'invalid';
      this.tokens[bucket] = (this.tokens[bucket] || 0) + 1;
    }
    if (d.outcome !== 'allowed' && this.samples.length < 200) {
      this.samples.push({
        ruleId: d.rule?.id ?? '', at: new Date(nowMs).toISOString(), method: String(method).slice(0, 8), path: d.normalizedPath.slice(0, 256),
        outcome: d.outcome, reason: d.reason, sessionId: d.claims?.session ?? null, classification: d.claims?.classification ?? null,
        humanScore: d.claims?.humanScore ?? null,
      });
    }
  }

  error(message, nowMs) {
    const e = { at: new Date(nowMs).toISOString(), message: String(message).slice(0, 300) };
    this.errors.push(e); if (this.errors.length > 20) this.errors.shift();
    this.unsentErrors.push(e); if (this.unsentErrors.length > 20) this.unsentErrors.shift();
  }

  drain() {
    const report = {
      counters: [...this.counters].map(([k, count]) => {
        const [ruleId, minute, outcome, reason] = JSON.parse(k);
        return { ruleId, minute: new Date(minute * 60000).toISOString(), outcome, reason, count };
      }),
      samples: this.samples, tokens: this.tokens, errors: this.unsentErrors,
    };
    this._reset();
    this.unsentErrors = [];
    return report;
  }

  restore(report) {
    for (const c of report.counters) {
      const key = JSON.stringify([c.ruleId, Math.floor(Date.parse(c.minute) / 60000), c.outcome, c.reason]);
      if (this.counters.size < 5000 || this.counters.has(key)) this.counters.set(key, (this.counters.get(key) || 0) + c.count);
    }
    this.samples.push(...report.samples.slice(0, Math.max(0, 200 - this.samples.length)));
    for (const [k, v] of Object.entries(report.tokens)) this.tokens[k] = (this.tokens[k] || 0) + v;
    this.unsentErrors.push(...report.errors.slice(0, Math.max(0, 20 - this.unsentErrors.length)));
  }
}

// ---------------------------------------------------------------------------------------------
// Policy client

class PolicyClient {
  constructor(options, recorder) {
    this.options = options;
    this.recorder = recorder;
    this.now = options.now || Date.now;
    this.fetch = options.fetch || globalThis.fetch;
    this.instanceId = options.instanceId || `${os.hostname()}-${crypto.randomBytes(3).toString('hex')}`;
    this.policy = null;
    this.lastSuccess = -Infinity;
    this.lastReport = this.now();
    this.lastError = null;
    this.timer = null;
    this._loadCache();
  }

  get configured() {
    const k = this.options.apiKey;
    if (!k || String(k).startsWith('__SET_VIA')) return false;
    try { new URL(this.options.endpoint); return true; } catch { return false; }
  }

  /** Verification is reachable: the policy was fetched or confirmed unchanged recently. */
  get verificationAvailable() {
    const p = this.policy;
    if (!p) return false;
    return this.now() - this.lastSuccess <= Math.max(60, p.unavailableAfterSeconds || 180) * 1000;
  }

  url(path) { return String(this.options.endpoint).replace(/\/+$/, '') + path; }

  setPolicy(policy, fresh = true) { this.policy = policy; if (fresh) this.lastSuccess = this.now(); }

  async refresh() {
    const headers = { 'X-Api-Key': this.options.apiKey, 'X-ZipLogger-Instance': this.instanceId, Accept: 'application/json' };
    // Echo the server's ETag: it changes with every edit and whenever the published keys change.
    if (this.policy && this.etag) headers['If-None-Match'] = this.etag;
    try {
      const res = await this.fetch(this.url('/bot/v1/policy'), { headers, signal: AbortSignal.timeout(10000) });
      if (res.status === 304) { this._success(); return; }
      if (!res.ok) { this._fail(`policy fetch answered ${res.status}`); return; }
      const body = await res.text();
      const policy = JSON.parse(body);
      if (!policy || policy.format !== POLICY_FORMAT || !policy.site) { this._fail('policy response was not a policy this version understands'); return; }
      this.policy = policy;
      this.etag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null;
      this._success();
      this._saveCache(body);
    } catch (e) {
      this._fail('policy fetch failed: ' + (e && e.message ? e.message : String(e)));
    }
  }

  async report() {
    const report = this.recorder.drain();
    this.lastReport = this.now();
    Object.assign(report, {
      instanceId: this.instanceId, kind: this.options.kind || 'express', version: LIBRARY_VERSION, host: os.hostname(),
      policyVersion: this.policy?.version ?? 0,
    });
    try {
      const res = await this.fetch(this.url('/bot/v1/report'), {
        method: 'POST', headers: { 'X-Api-Key': this.options.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(report), signal: AbortSignal.timeout(10000),
      });
      if (!res.ok && res.status >= 500) this.recorder.restore(report);
    } catch { this.recorder.restore(report); }
  }

  /** Starts polling (timers are unref'd: they never keep the process alive). */
  start(firstDelayMs = 0) {
    if (this.timer || !this.configured) return;
    const tick = async () => {
      await this.refresh();
      const p = this.policy;
      if (this.now() - this.lastReport >= Math.max(15, p?.reportSeconds ?? 60) * 1000) await this.report();
      const delay = Math.min(600, Math.max(5, p?.refreshSeconds ?? 30)) * 1000;
      this.timer = setTimeout(tick, delay);
      this.timer.unref?.();
    };
    this.timer = setTimeout(tick, firstDelayMs);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.configured) await this.report();
  }

  _success() { this.lastSuccess = this.now(); this.lastError = null; }

  _fail(message) {
    this.lastError = message;
    this.recorder.error(message, this.now());
    (this.options.logger || console).warn(`ZipLogger Bot Protection: ${message}. The last known policy stays in force.`);
  }

  _loadCache() {
    const p = this.options.policyCachePath;
    if (!p || !fs.existsSync(p)) return;
    try {
      const policy = JSON.parse(fs.readFileSync(p, 'utf8'));
      // Enforced, but not proof that ZipLogger is reachable: lastSuccess stays unset.
      if (policy && policy.format === POLICY_FORMAT) this.policy = policy;
    } catch (e) {
      (this.options.logger || console).warn(`ZipLogger Bot Protection: the policy cache ${p} could not be read: ${e.message}`);
    }
  }

  _saveCache(body) {
    const p = this.options.policyCachePath;
    if (!p) return;
    try {
      fs.writeFileSync(p + '.tmp', body);
      fs.renameSync(p + '.tmp', p);
    } catch (e) {
      (this.options.logger || console).warn(`ZipLogger Bot Protection: the policy cache ${p} could not be written: ${e.message}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The middleware

function header(req, name) {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function parseCookies(req) {
  const out = {};
  for (const part of String(header(req, 'cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    if (!(k in out)) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); } }
  }
  return out;
}

function wantsHtml(req) {
  return String(header(req, 'accept') || '').toLowerCase().includes('text/html') || header(req, 'sec-fetch-mode') === 'navigate';
}

/** The browser session, from the SDK's header or its W3C baggage entry. */
function sessionFrom(req) {
  const direct = String(header(req, SESSION_HEADER) || '').trim();
  if (direct && direct.length <= 128) return direct;
  for (const entry of String(header(req, 'baggage') || '').split(',')) {
    const kv = entry.split(';')[0].split('=');
    if (kv.length >= 2 && kv[0].trim() === 'session.id') {
      let v;
      try { v = decodeURIComponent(kv.slice(1).join('=').trim()); } catch { return null; }
      return v.length > 0 && v.length <= 128 ? v : null;
    }
  }
  return null;
}

function isSecure(req, trustProxy) {
  if (req.socket && req.socket.encrypted) return true;
  return Boolean(trustProxy) && String(header(req, 'x-forwarded-proto') || '').split(',')[0].trim() === 'https';
}

function originalUrl(req) { return req.originalUrl || req.url || '/'; }

/** A path on this site: leading slashes and backslashes collapse to one, so //evil.example cannot redirect off-site. */
function safeLocalPath(path) { return '/' + String(path || '').replace(/^[/\\]+/, ''); }

/**
 * The client address. Without trustProxy it is the socket address. With it, X-Forwarded-For is read from the RIGHT:
 * each proxy appends the address it received the request from, so the left-most entries are whatever the client sent.
 * trustProxy: true trusts one proxy hop; a number n trusts n hops.
 */
function clientIp(req, trustProxy) {
  const remote = (req.socket && req.socket.remoteAddress) || null;
  const hops = trustProxy === true ? 1 : Number.isInteger(trustProxy) && trustProxy > 0 ? trustProxy : 0;
  if (!hops) return remote;
  const list = String(header(req, 'x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return remote;
  return list[Math.max(0, list.length - hops)];
}

function absoluteUrl(req, trustProxy) {
  const host = (trustProxy && header(req, 'x-forwarded-host')) || header(req, 'host') || 'localhost';
  return `${isSecure(req, trustProxy) ? 'https' : 'http'}://${String(host).split(',')[0].trim()}${originalUrl(req)}`;
}

function verifyUrl(policy, req, trustProxy) {
  const sep = policy.verifyUrl.includes('?') ? '&' : '?';
  return `${policy.verifyUrl}${sep}return=${encodeURIComponent(absoluteUrl(req, trustProxy))}`;
}

function htmlEncode(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sendJson(res, status, body, extra = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.statusCode = 302;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

/**
 * Creates the middleware. Options:
 * - `apiKey` (required): a workspace key with the `botprotect` scope. Secret; server-side only.
 * - `endpoint`: ZipLogger base URL (default https://app.ziplogger.ai).
 * - `policyCachePath`: file for the last good policy, so a restart while ZipLogger is unreachable still enforces it.
 * - `failModeWithoutPolicy`: 'open' (default) or 'closed' before any policy was ever loaded.
 * - `alwaysAllowPaths`: never evaluated (default /health, /healthz, /favicon.ico, /robots.txt).
 * - `verifyCrawlers` (default true), `diagnosticHeaders` (default false), `trustProxy` (default false:
 *   the client IP is the socket address; true behind one proxy you control, or the number of proxy hops,
 *   reads X-Forwarded-For from the right).
 * The returned function has `.client`, `.recorder`, `.ready` (first policy fetch) and `.close()`.
 */
function botProtection(options = {}) {
  const opts = {
    endpoint: 'https://app.ziplogger.ai',
    failModeWithoutPolicy: 'open',
    alwaysAllowPaths: ['/health', '/healthz', '/favicon.ico', '/robots.txt'],
    verifyCrawlers: true,
    diagnosticHeaders: false,
    trustProxy: false,
    kind: 'express',
    ...options,
  };
  const now = opts.now || Date.now;
  const recorder = opts.recorder || new DecisionRecorder();
  const client = opts.client || new PolicyClient(opts, recorder);
  const crawlers = opts.crawlerVerifier || new CrawlerVerifier({ now });
  const logger = opts.logger || console;
  let ready = Promise.resolve();
  if (opts.autoStart !== false) {
    if (client.configured) {
      ready = client.refresh().then(() => client.start(Math.min(600, Math.max(5, client.policy?.refreshSeconds ?? 30)) * 1000));
    }
    else logger.warn('ZipLogger Bot Protection is not configured (apiKey); no rule is enforced.');
  }

  async function handle(req, res, next) {
    const policy = client.policy;
    const rawPath = originalUrl(req);
    if (opts.alwaysAllowPaths.some((p) => matchesPattern(p, normalizePath(rawPath)))) return next();

    if (!policy) {
      if (client.configured && opts.failModeWithoutPolicy === 'closed') {
        recorder.error('no protection policy loaded; failing closed', now());
        return sendJson(res, 503, { error: 'verification_unavailable' }, { 'Retry-After': '30' });
      }
      return next();
    }

    // Returning from the verification page: move the token from the URL into an HttpOnly cookie, reload clean.
    const method = String(req.method || 'GET').toUpperCase();
    const qIndex = rawPath.indexOf('?');
    if (method === 'GET' && qIndex >= 0) {
      const params = new URLSearchParams(rawPath.slice(qIndex + 1));
      const names = [...new Set([...params.keys()].filter((k) => k.toLowerCase() === String(policy.tokenParam).toLowerCase()))];
      const values = names.flatMap((k) => params.getAll(k));
      if (values.length === 1) {
        const { status, claims } = validateToken(values[0], policy, header(req, 'user-agent'), null, now());
        // Only a human token is handed over in a link (the verification page issues nothing else); accepting a bot token
        // here would let anyone lock a visitor out by sending them a link carrying one.
        if (status === 'valid' && claims && claims.classification === 'human') {
          const maxAge = Math.max(1, claims.expiresAt - Math.floor(now() / 1000));
          const secure = isSecure(req, opts.trustProxy) ? '; Secure' : '';
          res.setHeader('Set-Cookie', `${policy.cookieName}=${values[0]}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`);
        }
        for (const k of names) params.delete(k);
        const rest = params.toString();
        return redirect(res, safeLocalPath(rawPath.slice(0, qIndex)) + (rest ? '?' + rest : ''));
      }
    }

    let decision;
    try {
      const authz = String(header(req, String(policy.headerName).toLowerCase()) || '').trim();
      const fromHeader = /^bearer /i.test(authz) ? authz.slice(7).trim() : authz;
      const token = fromHeader || parseCookies(req)[policy.cookieName] || null;
      const request = {
        method, path: rawPath, userAgent: header(req, 'user-agent') || '', clientIp: clientIp(req, opts.trustProxy),
        // Session binding applies to a token the SDK sends with its own session (header); a cookie may come from the
        // hosted verification page, whose session is not the one the site's own fetches name in baggage. A header
        // token without a session is refused: the SDK always sends both.
        token, sessionId: fromHeader ? sessionFrom(req) ?? '' : null, automationSecret: header(req, AUTOMATION_HEADER) || '',
      };
      // DNS only when it can change the outcome: a rule applies here and lets some crawler category through.
      let crawlerCategory = null;
      const claimed = identifyBot(request.userAgent);
      if (opts.verifyCrawlers && claimed && claimed.verifyDomains.length > 0
        && ((applicableRule(policy, method, normalizePath(rawPath)) || {}).allowCategories || []).length > 0) {
        crawlerCategory = await crawlers.verify(request.userAgent, request.clientIp);
      }
      decision = evaluate(policy, request, now(), client.verificationAvailable, crawlerCategory);
      recorder.record(decision, method, now());
    } catch (e) {
      // A bug here must not take the site down: let the request through and make the error visible.
      logger.error(`ZipLogger Bot Protection could not evaluate ${rawPath}; the request was allowed.`, e);
      recorder.error('evaluation failed: ' + (e && e.name ? e.name : 'Error'), now());
      return next();
    }

    if (opts.diagnosticHeaders) res.setHeader('X-ZipLogger-Protection', `${decision.outcome}; ${decision.reason}`);
    req.zipLoggerProtection = decision;

    if (decision.action === 'allow') return next();
    if (decision.action === 'challenge') {
      const url = verifyUrl(policy, req, opts.trustProxy);
      if (decision.rule?.scope !== 'api' && wantsHtml(req) && method === 'GET') return redirect(res, url);
      return sendJson(res, 401, { error: 'bot_verification_required', verifyUrl: url }, { 'WWW-Authenticate': 'ZipLogger-Verification' });
    }
    if (decision.action === 'block') {
      if (decision.rule?.scope !== 'api' && wantsHtml(req) && policy.blockPageHtml) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        // The block page carries no script; this makes sure nothing injected into it could run.
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.end(policy.blockPageHtml.split('{{verifyUrl}}').join(htmlEncode(verifyUrl(policy, req, opts.trustProxy))));
      }
      return sendJson(res, 403, { error: 'automated_traffic_blocked' });
    }
    return sendJson(res, 503, { error: 'verification_unavailable' }, { 'Retry-After': '30' });
  }

  function middleware(req, res, next) {
    handle(req, res, next).catch((e) => {
      logger.error('ZipLogger Bot Protection failed; the request was allowed.', e);
      next();
    });
  }
  middleware.client = client;
  middleware.recorder = recorder;
  middleware.ready = ready;
  middleware.close = () => client.stop();
  return middleware;
}

module.exports = {
  botProtection,
  evaluate,
  selectRule,
  validateToken,
  hashUserAgent,
  normalizePath,
  matchesPattern,
  identifyBot,
  cidrContains,
  CrawlerVerifier,
  DecisionRecorder,
  PolicyClient,
  LIBRARY_VERSION,
};
