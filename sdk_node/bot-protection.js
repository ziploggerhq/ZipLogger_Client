'use strict';
/**
 * ZipLogger Bot Protection for Node.js servers (Express, Connect, Fastify's middie, or plain `http`).
 *
 * The decision is local: a short-lived verification token (ES256 JWS) issued by ZipLogger is checked
 * against the public keys in the site's protection policy, which this module downloads with a secret
 * `botprotect` API key and keeps current. Nothing on the request path waits on ZipLogger.
 *
 * The rules (path normalisation, pattern matching, rule priority, token validation, the decision) are
 * the same in every implementation (ASP.NET Core, WordPress, and this repository's Python, Java, Go, PHP
 * and Ruby SDKs); test/bot-protection-conformance.json, byte-identical in each, pins them.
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

/**
 * Paths are read up to this many characters (query string not counted). A longer one is not matched against patterns:
 * it is never excluded and every rule applies to it.
 */
const MAX_PATH_LENGTH = 2048;

/** The byte written as a percent-escape at `at`, or -1. */
function escapeAt(text, at) {
  if (at + 2 >= text.length || text[at] !== '%') return -1;
  const hex = text.slice(at + 1, at + 3);
  return /^[0-9a-fA-F]{2}$/.test(hex) ? parseInt(hex, 16) : -1;
}

function escapeByte(b) { return '%' + (b < 16 ? '0' : '') + b.toString(16); }
function isControl(b) { return b < 0x20 || b === 0x7f; }
function lowerAscii(text) { return text.replace(/[A-Z]/g, (c) => c.toLowerCase()); }

/** Removes `scheme://authority` from an absolute-form request target. What is left starts with `/`. */
function stripOrigin(target) {
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\\]*/.exec(target);
  if (m) target = target.slice(m[0].length);
  return target[0] === '/' || target[0] === '\\' ? target : '/' + target;
}

/**
 * Percent-decodes and lower-cases ASCII letters. Stays an escape (lower-case hex): a byte sequence that is not valid
 * UTF-8, `%2F %5C %25` when `keepSeparators`, and `%2A` (a star is the wildcard only when written bare in a pattern; in
 * a path it is `%2a`). A control character becomes an escape, or is dropped.
 */
function decodePath(text, keepSeparators, keepControls, isPattern) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const b = escapeAt(text, i);
    if (b < 0) {
      const code = text.charCodeAt(i);
      if (isControl(code)) { if (keepControls) out += escapeByte(code); }
      else if (c === '*' && !isPattern) out += '%2a';
      else out += c;
      continue;
    }
    if (b < 0x80) {
      if (isControl(b)) { if (keepControls) out += escapeByte(b); }
      else if ((keepSeparators && (b === 0x2f || b === 0x5c || b === 0x25)) || b === 0x2a) out += escapeByte(b);
      else out += String.fromCharCode(b);
      i += 2;
      continue;
    }
    // A UTF-8 sequence written as consecutive escapes becomes its character; anything else stays as it is.
    const length = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
    let code = length === 2 ? b & 0x1f : length === 3 ? b & 0x0f : b & 0x07;
    let ok = length > 0;
    for (let k = 1; ok && k < length; k++) {
      const next = escapeAt(text, i + 3 * k);
      ok = next >= 0 && (next & 0xc0) === 0x80;
      code = (code << 6) | (next & 0x3f);
    }
    ok = ok && code >= (length === 2 ? 0x80 : length === 3 ? 0x800 : 0x10000) && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    if (!ok) { out += escapeByte(b); i += 2; continue; }
    out += String.fromCodePoint(code);
    i += 3 * length - 1;
  }
  return lowerAscii(out);
}

function pathView(path, cutFragment, keepParameters, backslashSeparates, resolveDots, keepSeparators, keepControls) {
  if (cutFragment) path = path.split('#', 1)[0];
  let text = decodePath(path, keepSeparators, keepControls, false);
  if (backslashSeparates) text = text.replace(/\\/g, '/');
  const segments = [];
  for (let seg of text.split('/')) {
    if (!keepParameters) seg = seg.split(';', 1)[0];
    if (seg.length === 0) continue;
    if (resolveDots) {
      if (seg === '.') continue;
      if (seg === '..') { segments.pop(); continue; }
    }
    segments.push(seg);
  }
  return '/' + segments.join('/');
}

/**
 * Every distinct reading of a request's path, the canonical one first: `{ all, truncated }`.
 *
 * The middleware cannot know how the application's router reads an unusual path: whether `%2F` separates segments,
 * whether `..` is resolved, whether `;x=1` is dropped, whether `\` is a slash, whether `#` ends the path. Each
 * choice is a reading. A rule applies when it matches any reading; an exclusion only when it covers every one, so
 * writing a path differently can only bring a request under more protection. An ordinary path has one reading.
 * Each target is the request target or path as some layer saw it.
 */
function pathViews(...targets) {
  const all = [];
  let truncated = false;
  const both = [true, false];
  const once = [true];
  for (const target of targets) {
    if (target === null || target === undefined) continue;
    let path = stripOrigin(String(target)).split('?', 1)[0];
    if (path.length > MAX_PATH_LENGTH) { truncated = true; path = path.slice(0, MAX_PATH_LENGTH); }
    // A choice is only tried when the path has the character it is about: otherwise both give the same reading.
    const choices = [
      path.includes('#'), /;|%3b/i.test(path), /\\|%5c/i.test(path), /\.|%2e/i.test(path),
      /%2f|%5c|%25/i.test(path), /[\x00-\x1f\x7f]|%[01][0-9a-f]|%7f/i.test(path),
    ].map((present) => (present ? both : once));
    for (const a of choices[0]) for (const b of choices[1]) for (const c of choices[2])
      for (const d of choices[3]) for (const e of choices[4]) for (const f of choices[5]) {
        const view = pathView(path, a, b, c, d, e, f);
        if (!all.includes(view)) all.push(view);
      }
  }
  if (all.length === 0) all.push('/');
  return { all, truncated };
}

/** The canonical reading of a path: what is recorded and reported. Never empty. */
function normalizePath(path) { return pathViews(path).all[0]; }

/**
 * A pattern that names a file type: its last segment is only wildcards and extensions (a `*.js` anywhere). As an
 * exclusion it covers fetching such a file (GET, HEAD) and nothing else.
 */
function isFileType(pattern) { return /^\*+(\.[A-Za-z0-9]+)+$/.test(String(pattern).split('/').pop()); }

/** Whether an exclusion can apply to a request that may be handled as any of `methods` (upper-case). */
function exclusionApplies(pattern, methods) { return !isFileType(pattern) || methods.every((m) => m === 'GET' || m === 'HEAD'); }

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

/** Whether one reading of a path (see pathViews) matches a rule pattern. `/x/*` and `/x/**` cover `/x` too. */
function matchesPattern(pattern, normalizedPath) {
  // Compared the way a path is read: escapes decoded, ASCII letters lower-cased.
  let p = decodePath(String(pattern), true, true, true);
  if (p.length > 1 && p.endsWith('/') && !p.endsWith('*/')) p = p.replace(/\/+$/, '');
  if (p.endsWith('/**') || p.endsWith('/*')) {
    const prefix = p.slice(0, p.lastIndexOf('/'));
    if (prefix.length === 0) return true;
    if (!prefix.includes('*')) return normalizedPath === prefix || normalizedPath.startsWith(prefix + '/');
    return glob(prefix, normalizedPath) || globPrefix(prefix, normalizedPath);
  }
  // No wildcard: the pattern is the path. Otherwise the text before the first wildcard and after the last one must be
  // there: most patterns are told apart here, without the full comparison.
  const star = p.indexOf('*');
  if (star < 0) return p === normalizedPath;
  const tail = p.slice(p.lastIndexOf('*') + 1);
  if (normalizedPath.length < star + tail.length || !normalizedPath.startsWith(p.slice(0, star)) || !normalizedPath.endsWith(tail)) return false;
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

/** The request's methods, upper-case, the real one first. `others`: what a method override asks for. */
function methodList(method, others) {
  const list = [String(method || 'GET').toUpperCase()];
  for (const o of others || []) {
    const u = String(o || '').toUpperCase();
    if (u && !list.includes(u)) list.push(u);
  }
  return list;
}

/** Whether the rule's method list is empty or names one of the request's methods. */
function coversMethods(rule, methods) {
  const named = (rule.methods || []).map((x) => String(x).toUpperCase());
  // HEAD is a GET without the body (servers route it to GET handlers), so a GET rule covers it too.
  return named.length === 0 || methods.some((m) => named.includes(m) || (m === 'HEAD' && named.includes('GET')));
}

function isExcluded(exclusions, methods, view) {
  return (exclusions || []).some((x) => exclusionApplies(x, methods) && matchesPattern(x, view));
}

/**
 * The rule that covers one reading of a path, or null: lowest priority, then most specific pattern, then the older
 * rule. `method` is one method, or the list of every method the request may be handled as.
 */
function selectRule(policy, method, normalizedPath) {
  const methods = Array.isArray(method) ? method : methodList(method);
  let best = null;
  let bestSpecificity = -1;
  for (const rule of policy.rules || []) {
    if (!isActive(rule) || !coversMethods(rule, methods)) continue;
    let spec = -1;
    const patterns = rule.scope === 'website' && (!rule.patterns || rule.patterns.length === 0) ? ['/**'] : rule.patterns || [];
    for (const p of patterns) if (matchesPattern(p, normalizedPath)) spec = Math.max(spec, specificity(p));
    if (spec < 0) continue;
    if (isExcluded(rule.exclusions, methods, normalizedPath)) continue;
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
 * What each reading of the path comes under, in order: `{ rule }` (each rule once), or `{ rule: null, reason }`. A path
 * too long to read comes under every rule that covers its methods.
 */
function readings(policy, methods, views) {
  const list = [];
  if (views.truncated) {
    for (const rule of policy.rules || []) if (isActive(rule) && coversMethods(rule, methods)) list.push({ rule });
    return list.length > 0 ? list : [{ rule: null, reason: 'no_rule' }];
  }
  for (const view of views.all) {
    let found;
    if (isExcluded(policy.exclusions, methods, view)) found = { rule: null, reason: 'excluded' };
    else {
      const rule = selectRule(policy, methods, view);
      found = rule ? { rule } : { rule: null, reason: 'no_rule' };
    }
    if (!list.some((r) => r.rule === found.rule && r.reason === found.reason)) list.push(found);
  }
  return list;
}

/** The rules evaluate() would judge the request by (none while protection is off). */
function applicableRules(policy, methods, views) {
  return policy.enabled ? readings(policy, methods, views).filter((r) => r.rule).map((r) => r.rule) : [];
}

/** How strict a verdict is: the higher one wins between two readings of the same path. */
function severity(d) {
  if (d.action === 'block' || d.action === 'unavailable') return 5;
  if (d.action === 'challenge') return 4;
  if (d.outcome === 'would_block') return 3;
  if (d.outcome === 'would_challenge') return 2;
  return d.rule ? 1 : 0;
}

/**
 * Decides one request. Pure: the same policy, request, clock and availability always give the same answer.
 * `request`: { method, path, otherPaths, otherMethods, userAgent, clientIp, token, sessionId, automationSecret }.
 * `path` is the raw request target; `otherPaths` the same path as other layers see it; `otherMethods` what else the
 * application may handle the request as (a method override). Every reading of the path (pathViews) is judged on its
 * own and the strictest verdict is the answer.
 * `verifiedCrawlerCategory`: the category of a crawler verified by DNS, or null.
 */
function evaluate(policy, request, nowMs, verificationAvailable = true, verifiedCrawlerCategory = null) {
  const views = pathViews(request.path, ...(request.otherPaths || []));
  const path = views.all[0];
  if (!policy.enabled) return allowDecision(path, null, 'protection_off');
  let strictest = null;
  for (const { rule, reason } of readings(policy, methodList(request.method, request.otherMethods), views)) {
    const d = rule ? judge(policy, request, rule, path, nowMs, verificationAvailable, verifiedCrawlerCategory) : allowDecision(path, null, reason);
    if (strictest === null || severity(d) > severity(strictest)) strictest = d;
  }
  return strictest;
}

/** The verdict of one rule on the request. */
function judge(policy, request, rule, path, nowMs, verificationAvailable, verifiedCrawlerCategory) {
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

  /** The category of a crawler whose claimed identity checks out by DNS, or null. Cached (12 h verified, 30 min not, 1 min when DNS gave no answer). */
  async verify(userAgent, ip) {
    const bot = identifyBot(userAgent);
    if (!bot || bot.verifyDomains.length === 0 || !ip) return null;
    const addr = toV4IfMapped(parseIp(ip));
    if (!addr) return null;
    const key = bot.name + '|' + Buffer.from(addr).toString('hex');
    const hit = this.cache.get(key);
    if (hit && hit.until > this.now()) return hit.category;
    let category = null;
    let answered = false; // no answer (a timeout, no name) says nothing about the address: ask again soon
    try {
      const plain = addr.length === 4 ? Array.from(addr).join('.') : ip;
      const names = await withTimeout(this.reverse(plain), this.timeoutMs);
      const host = String(names?.[0] ?? '').replace(/\.$/, '').toLowerCase();
      answered = host !== '';
      if (host && bot.verifyDomains.some((d) => host === d || host.endsWith('.' + d))) {
        const found = (await withTimeout(this.lookup(host), this.timeoutMs)) || [];
        answered = found.length > 0;
        if (found.some((a) => { const b = toV4IfMapped(parseIp(a.address ?? a)); return b && Buffer.compare(Buffer.from(b), Buffer.from(addr)) === 0; })) category = bot.category;
      }
    } catch { category = null; answered = false; }
    if (this.cache.size > 10000) this.cache.clear();
    this.cache.set(key, { category, until: this.now() + (category ? 12 * 3600e3 : answered ? 30 * 60e3 : 60e3) });
    return category;
  }
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, reject) => { t = setTimeout(() => reject(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}

// ---------------------------------------------------------------------------------------------
// Decision counters and samples

/** At most 256 characters, never ending in half of a surrogate pair (the server could not read such a report). */
function samplePath(path) { return path.slice(0, 256).replace(/[\ud800-\udbff]$/, ''); }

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
        ruleId: d.rule?.id ?? '', at: new Date(nowMs).toISOString(), method: String(method).slice(0, 8), path: samplePath(d.normalizedPath),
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
    // Freshness counts from when the policy was asked for, not from when the answer arrived: a fetch that started
    // before an outage and completes during it must not make the policy look newer than what ZipLogger last said.
    const askedAt = this.now();
    const headers = { 'X-Api-Key': this.options.apiKey, 'X-ZipLogger-Instance': this.instanceId, Accept: 'application/json' };
    // Echo the server's ETag: it changes with every edit and whenever the published keys change.
    if (this.policy && this.etag) headers['If-None-Match'] = this.etag;
    try {
      const res = await this.fetch(this.url('/bot/v1/policy'), { headers, signal: AbortSignal.timeout(10000) });
      if (res.status === 304) { this._success(askedAt); return; }
      if (!res.ok) { this._fail(`policy fetch answered ${res.status}`); return; }
      const body = await res.text();
      const policy = JSON.parse(body);
      if (!policy || policy.format !== POLICY_FORMAT || !policy.site) { this._fail('policy response was not a policy this version understands'); return; }
      this.policy = policy;
      this.etag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null;
      this._success(askedAt);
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

  // Two fetches can overlap (the poller and a manual refresh): keep the later one.
  _success(askedAt) { if (askedAt > this.lastSuccess) this.lastSuccess = askedAt; this.lastError = null; }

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

/**
 * The method a POST asks to be handled as (X-HTTP-Method-Override, read by the method-override middleware and by many
 * API gateways), so a rule for PUT or DELETE covers it as well.
 */
function overriddenMethods(req, method) {
  if (method !== 'POST') return [];
  return ['x-http-method-override', 'x-http-method', 'x-method-override']
    .flatMap((name) => String(header(req, name) || '').split(',')).map((v) => v.trim()).filter((v) => /^[A-Za-z]{1,16}$/.test(v));
}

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
    // The path as the client wrote it and as the server routes it: the application may act on either.
    const rawPath = originalUrl(req);
    const routedPath = (req.baseUrl || '') + (req.url || '');
    const otherPaths = routedPath && routedPath !== rawPath ? [routedPath] : [];
    const views = pathViews(rawPath, ...otherPaths);
    // Never evaluated: only when every reading of the path is on the list.
    if (!views.truncated && views.all.every((v) => opts.alwaysAllowPaths.some((p) => matchesPattern(p, v)))) return next();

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
        method, path: rawPath, otherPaths, otherMethods: overriddenMethods(req, method), userAgent: header(req, 'user-agent') || '', clientIp: clientIp(req, opts.trustProxy),
        // Session binding applies to a token the SDK sends with its own session (header); a cookie may come from the
        // hosted verification page, whose session is not the one the site's own fetches name in baggage. A header
        // token without a session is refused: the SDK always sends both.
        token, sessionId: fromHeader ? sessionFrom(req) ?? '' : null, automationSecret: header(req, AUTOMATION_HEADER) || '',
      };
      // DNS only when it can change the outcome: a rule applies here and lets some crawler category through.
      let crawlerCategory = null;
      const claimed = identifyBot(request.userAgent);
      if (opts.verifyCrawlers && claimed && claimed.verifyDomains.length > 0
        && applicableRules(policy, methodList(method, request.otherMethods), views).some((r) => (r.allowCategories || []).length > 0)) {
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
  pathViews,
  matchesPattern,
  isFileType,
  identifyBot,
  cidrContains,
  CrawlerVerifier,
  DecisionRecorder,
  PolicyClient,
  LIBRARY_VERSION,
};
