"""Tests for ziplogger.bot_protection: the shared conformance vectors, and the WSGI and ASGI middleware
against a local fake ZipLogger (policy with ETag/304, report capture, 401 on a wrong key).

Run:  python -m unittest discover sdk_python/tests -v
Needs the "cryptography" package (pip install "ziplogger[bot-protection]"); without it only the
zero-dependency test runs.
"""

import asyncio
import hashlib
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, ROOT)
from ziplogger import bot_protection as bp  # noqa: E402

try:
    import cryptography  # noqa: F401

    HAVE_CRYPTO = True
except ImportError:  # pragma: no cover
    HAVE_CRYPTO = False

needs_crypto = unittest.skipUnless(HAVE_CRYPTO, 'needs cryptography (pip install "ziplogger[bot-protection]")')

with open(os.path.join(os.path.dirname(__file__), "bot-protection-conformance.json"), encoding="utf-8") as _f:
    VECTORS = json.load(_f)
NOW = bp._parse_iso_ms(VECTORS["now"])
POLICY = VECTORS["policy"]
TOKENS = VECTORS["tokens"]
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/131.0.0.0 Safari/537.36")
GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
CSP = ("default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; "
       "frame-ancestors 'none'; base-uri 'none'")


def tok(name):
    return None if name is None else TOKENS.get(name, name)


class QuietLogger:
    def __init__(self):
        self.messages = []

    def warning(self, msg, *args, **kw):
        self.messages.append(("warning", msg % args if args else msg))

    def error(self, msg, *args, **kw):
        self.messages.append(("error", msg % args if args else msg))

    def exception(self, msg, *args, **kw):
        self.error(msg, *args)


def unused_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# ---- the shared conformance vectors (same file as the Node, .NET and WordPress tests) -----------


@needs_crypto
class ConformanceTests(unittest.TestCase):
    def test_now_parses(self):
        self.assertEqual(bp._iso(NOW), "2026-12-15T12:00:00.000Z")

    def test_path_normalisation(self):
        for c in VECTORS["normalize"]:
            self.assertEqual(bp.normalize_path(c["input"]), c["expected"], "normalize %r" % c["input"])

    def test_pattern_matching(self):
        for c in VECTORS["matches"]:
            self.assertEqual(bp.matches_pattern(c["pattern"], c["path"]), c["matches"], "%s ~ %s" % (c["pattern"], c["path"]))

    def test_readings_of_a_path(self):
        for c in VECTORS["views"]:
            views = bp.path_views(*c["targets"])
            self.assertEqual(list(views.all), c["views"], c["targets"])
            self.assertEqual(views.truncated, c["truncated"], c["targets"])

    def test_file_type_patterns(self):
        for c in VECTORS["fileTypes"]:
            self.assertEqual(bp.is_file_type(c["pattern"]), c["fileType"], c["pattern"])

    def test_declared_bot_identification(self):
        for c in VECTORS["identify"]:
            bot = bp.identify_bot(c["userAgent"])
            self.assertEqual(bot.category if bot else None, c.get("category"), c["userAgent"])

    def test_token_validation(self):
        for v in VECTORS["tokenStatus"]:
            status, _ = bp.validate_token(tok(v["token"]), POLICY, v["userAgent"], v["sessionId"], NOW)
            self.assertEqual(status, v["expected"], v["name"])

    def test_decisions(self):
        for v in VECTORS["decisions"]:
            r = v["request"]
            available = v.get("verificationAvailable")
            d = bp.evaluate(POLICY, {
                "method": r["method"], "path": r["path"], "other_paths": r.get("otherPaths"), "other_methods": r.get("otherMethods"),
                "user_agent": r["userAgent"], "client_ip": r["clientIp"],
                "token": tok(r["token"]), "session_id": r["sessionId"], "automation_secret": r["automationSecret"],
            }, NOW, True if available is None else available, v.get("verifiedCrawlerCategory"))
            got = "%s %s %s %s" % (d.action, d.outcome, d.reason, d.rule["id"] if d.rule else "-")
            e = v["expect"]
            want = "%s %s %s %s" % (e["action"], e["outcome"], e["reason"], e.get("rule") or "-")
            self.assertEqual(got, want, v["name"])


@needs_crypto
class CoreTests(unittest.TestCase):
    def test_ipv4_mapped_network_notation(self):
        self.assertTrue(bp.cidr_contains("::ffff:203.0.113.0/120", "203.0.113.7"))
        self.assertFalse(bp.cidr_contains("::ffff:203.0.113.0/120", "203.0.114.7"))
        self.assertFalse(bp.cidr_contains("10.0.0.0/33", "10.0.0.1"))
        self.assertFalse(bp.cidr_contains("not-an-ip/8", "10.0.0.1"))
        self.assertFalse(bp.cidr_contains("10.0.0.0/8\n", "10.0.0.1x"))
        self.assertTrue(bp.cidr_contains("2001:db8::/32", "[2001:db8::1]"))

    def test_get_rule_covers_head(self):
        policy = {"enabled": True, "rules": [{"id": "g", "scope": "page", "patterns": ["/x/**"], "methods": ["GET"],
                                              "mode": "enforce", "priority": 1, "order": 0}]}
        self.assertEqual(bp.select_rule(policy, "HEAD", "/x/1")["id"], "g")
        self.assertIsNone(bp.select_rule(policy, "POST", "/x/1"))

    def test_website_scope_without_patterns_covers_everything(self):
        policy = {"enabled": True, "rules": [{"id": "w", "scope": "website", "patterns": [], "mode": "monitor",
                                              "priority": 1, "order": 0}]}
        self.assertEqual(bp.select_rule(policy, "GET", "/any/thing")["id"], "w")

    def test_wildcard_prefixes_match_long_paths_in_linear_time(self):
        long_path = "/a" * 4000
        started = time.perf_counter()
        self.assertFalse(bp.matches_pattern("/api/*/admin/**", long_path))
        self.assertTrue(bp.matches_pattern("/a/*/a/**", long_path))
        self.assertTrue(bp.matches_pattern("/x*/y/**", "/xa/y"))
        self.assertTrue(bp.matches_pattern("/x*/y/**", "/xa/y/z/w"))
        self.assertFalse(bp.matches_pattern("/x*/y/**", "/xa/yz"))
        self.assertLess(time.perf_counter() - started, 2.0, "took too long")

    def test_googlebot_is_verified_only_through_googlebot_and_google(self):
        self.assertEqual(list(bp.identify_bot(GOOGLEBOT).verify_domains), ["googlebot.com", "google.com"])

    def test_bot_catalogue_matches_node(self):
        self.assertEqual(len(bp.BOTS), 62)
        self.assertEqual(bp.BOTS[0].name, "Googlebot")
        self.assertEqual(bp.BOTS[-1].name, "libwww-perl")

    def test_user_agent_hash_matches_dotnet(self):
        expected = base64.urlsafe_b64encode(hashlib.sha256(b"").digest()[:16]).decode().rstrip("=")
        self.assertEqual(bp.hash_user_agent(""), expected)
        self.assertEqual(bp.hash_user_agent(None), bp.hash_user_agent(""))

    def test_crawler_verification_needs_reverse_and_forward_dns_to_agree(self):
        good = bp.CrawlerVerifier(reverse=lambda ip: ["crawl-66-249-66-1.googlebot.com."], lookup=lambda h: ["66.249.66.1"])
        self.assertEqual(good.verify(GOOGLEBOT, "66.249.66.1"), "search_engine")
        spoofed = bp.CrawlerVerifier(reverse=lambda ip: ["crawl.googlebot.com.evil.net"], lookup=lambda h: ["1.2.3.4"])
        self.assertIsNone(spoofed.verify(GOOGLEBOT, "1.2.3.4"))
        no_forward = bp.CrawlerVerifier(reverse=lambda ip: ["x.googlebot.com"], lookup=lambda h: [{"address": "9.9.9.9"}])
        self.assertIsNone(no_forward.verify(GOOGLEBOT, "1.2.3.4"))

        def never(ip):
            raise AssertionError("should not be called")

        self.assertIsNone(bp.CrawlerVerifier(reverse=never).verify("GPTBot/1.0", "1.2.3.4"))

    def test_a_dns_failure_is_asked_again_after_a_minute(self):
        clock = {"now": NOW}
        down = {"yes": True}

        def reverse(ip):
            if down["yes"]:
                raise OSError("resolver down")
            return ["crawl.googlebot.com"]

        v = bp.CrawlerVerifier(reverse=reverse, lookup=lambda h: ["66.249.66.1"], now=lambda: clock["now"])
        self.assertIsNone(v.verify("Googlebot/2.1", "66.249.66.1"))
        down["yes"] = False
        self.assertIsNone(asyncio.run(v.verify_async("Googlebot/2.1", "66.249.66.1")))
        clock["now"] += 61_000
        self.assertEqual(asyncio.run(v.verify_async("Googlebot/2.1", "66.249.66.1")), "search_engine")

    def test_crawler_verification_is_cached_and_async(self):
        calls = []

        def reverse(ip):
            calls.append(ip)
            return ["crawl-66-249-66-1.googlebot.com"]

        v = bp.CrawlerVerifier(reverse=reverse, lookup=lambda h: ["::ffff:66.249.66.1"], now=lambda: NOW)
        self.assertEqual(asyncio.run(v.verify_async(GOOGLEBOT, "66.249.66.1")), "search_engine")
        self.assertEqual(v.verify(GOOGLEBOT, "::ffff:66.249.66.1"), "search_engine")
        self.assertEqual(calls, ["66.249.66.1"])

    def test_crawler_verification_times_out(self):
        def slow(ip):
            time.sleep(1.0)
            return ["crawl.googlebot.com"]

        v = bp.CrawlerVerifier(reverse=slow, lookup=lambda h: ["66.249.66.1"], timeout=0.1)
        started = time.perf_counter()
        self.assertIsNone(v.verify(GOOGLEBOT, "66.249.66.1"))
        self.assertIsNone(asyncio.run(v.verify_async(GOOGLEBOT, "66.249.66.2")))
        self.assertLess(time.perf_counter() - started, 0.9)

    def test_recorder_caps_drains_and_restores(self):
        r = bp.DecisionRecorder()
        rule = {"id": "r1", "mode": "enforce"}
        d = bp.Decision("block", "block", rule, "blocked", "bot", "valid", None, "/x")
        for i in range(250):
            r.record(d, "GET", NOW + i)
        for i in range(25):
            r.error("e%d" % i, NOW)
        report = r.drain()
        self.assertEqual(report["counters"], [{"ruleId": "r1", "minute": "2026-12-15T12:00:00.000Z", "outcome": "blocked",
                                               "reason": "bot", "count": 250}])
        self.assertEqual(len(report["samples"]), 200)
        self.assertEqual(report["tokens"], {"valid": 250})
        self.assertEqual([e["message"] for e in report["errors"]], ["e%d" % i for i in range(5, 25)])
        self.assertEqual(r.drain()["counters"], [])
        r.restore(report)
        again = r.drain()
        self.assertEqual(again["counters"][0]["count"], 250)
        self.assertEqual(len(again["samples"]), 200)
        self.assertEqual(len(again["errors"]), 20)

    def test_recorder_caps_counter_keys(self):
        r = bp.DecisionRecorder()
        for i in range(5100):
            r.record(bp.Decision("allow", "allow", None, "allowed", "no_rule", "missing", None, "/"), "GET", i * 60000)
        self.assertEqual(len(r.drain()["counters"]), 5000)


# ---- the middleware against a fake ZipLogger --------------------------------------------------


class FakeZipLogger:
    def __init__(self, policy_status=200, report_status=202):
        self.policy_status = policy_status
        self.report_status = report_status
        self.policy_calls = 0
        self.reports = []
        self.requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def _reply(self, status, body=b"", headers=()):
                self.send_response(status)
                for k, v in headers:
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                outer.requests.append((self.command, self.path, self.headers))
                if self.headers.get("X-Api-Key") != "zk_botprotect":
                    return self._reply(401, b"{}")
                if self.path != "/bot/v1/policy":
                    return self._reply(404)
                outer.policy_calls += 1
                etag = '"v%d"' % POLICY["version"]
                if self.headers.get("If-None-Match") == etag:
                    return self._reply(304)
                if outer.policy_status != 200:
                    return self._reply(outer.policy_status, b"{}")
                return self._reply(200, json.dumps(POLICY).encode(), [("ETag", etag), ("Content-Type", "application/json")])

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                outer.requests.append((self.command, self.path, self.headers))
                if self.headers.get("X-Api-Key") != "zk_botprotect":
                    return self._reply(401, b"{}")
                if self.path != "/bot/v1/report":
                    return self._reply(404)
                outer.reports.append(json.loads(body))
                return self._reply(outer.report_status, b"{}")

            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class Resp:
    def __init__(self, status, headers, body):
        self.status = status
        self.headers = {}
        self.raw_headers = headers
        for k, v in headers:
            self.headers.setdefault(k.lower(), v)
        self.body = body

    def header(self, name):
        return self.headers.get(name.lower())

    def json(self):
        return json.loads(self.body)


def request_headers(token=None, cookie=None, ua=UA, accept="text/html", headers=None, session="sess_conformance"):
    h = {"user-agent": ua, "accept": accept}
    if token:
        h["x-ziplogger-verification"] = token
    if token and session:
        h["x-ziplogger-session"] = session
    if cookie:
        h["cookie"] = cookie
    h.update(headers or {})
    return h


class MiddlewareContract:
    """Behaviour every adapter must have. Subclasses set `middleware_class` and implement `call`."""

    middleware_class = None
    kind = None

    def setUp(self):
        self.zl = FakeZipLogger()
        self.addCleanup(self.zl.stop)

    def site(self, **options):
        opts = dict(api_key="zk_botprotect", endpoint=self.zl.url, now=lambda: NOW, diagnostic_headers=True,
                    verify_crawlers=False, logger=QuietLogger())
        opts.update(options)
        mw = self.middleware_class(self.inner_app(), **opts)
        self.assertTrue(mw.ready.wait(15), "first policy fetch did not finish")
        self.addCleanup(mw.close)
        return mw

    # -- policy

    def test_fetches_the_policy_with_the_botprotect_key_and_answers_304_on_etag(self):
        mw = self.site()
        self.assertEqual(self.zl.policy_calls, 1)
        self.assertEqual(mw.client.policy["site"], "zbs_conformance")
        method, path, headers = self.zl.requests[0]
        self.assertEqual((method, path), ("GET", "/bot/v1/policy"))
        self.assertEqual(headers.get("X-Api-Key"), "zk_botprotect")
        self.assertTrue(headers.get("X-ZipLogger-Instance"))
        self.assertIsNone(headers.get("If-None-Match"))
        mw.client.refresh()
        self.assertEqual(self.zl.policy_calls, 2)
        self.assertEqual(self.zl.requests[-1][2].get("If-None-Match"), '"v7"')
        self.assertEqual(mw.client.policy["version"], POLICY["version"])
        self.assertIsNone(mw.client.last_error)
        self.assertTrue(mw.client.verification_available)

    def test_freshness_counts_from_when_the_policy_was_asked_for(self):
        clock = [NOW]
        mw = self.site(now=lambda: clock[0])
        self.assertEqual(mw.client.last_success, NOW)
        # A fetch that was asked for earlier than the last success does not move it back.
        mw.client._success(NOW - 5000)
        self.assertEqual(mw.client.last_success, NOW)
        clock[0] = NOW + 181000
        self.assertFalse(mw.client.verification_available)
        mw.client.refresh()  # 304
        self.assertEqual(mw.client.last_success, NOW + 181000)
        self.assertTrue(mw.client.verification_available)

    def test_a_rejected_key_is_reported_and_nothing_is_enforced(self):
        mw = self.site(api_key="zk_wrong")
        self.assertIsNone(mw.client.policy)
        self.assertIn("401", mw.client.last_error)
        self.assertEqual(self.call(mw, "/checkout/pay").status, 200)

    def test_not_configured_enforces_nothing(self):
        mw = self.site(api_key="__SET_VIA_ENV__", fail_mode_without_policy="closed")
        self.assertEqual(self.zl.policy_calls, 0)
        self.assertEqual(self.call(mw, "/checkout/pay").status, 200)

    def test_a_forked_worker_starts_its_own_policy_thread(self):
        mw = self.site()
        parent_thread = mw.client._thread
        mw.client._pid = -1  # as if this process were a child forked after start()
        self.call(mw, "/checkout/pay")
        self.assertIsNot(mw.client._thread, parent_thread)
        self.assertEqual(mw.client._pid, os.getpid())
        deadline = time.time() + 10
        while self.zl.policy_calls < 2 and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(self.zl.policy_calls, 2, "the new thread refreshes at once")

    # -- decisions

    def test_allows_a_valid_human_header_token_with_its_session(self):
        mw = self.site()
        r = self.call(mw, "/checkout/pay", token=TOKENS["human"])
        self.assertEqual(r.status, 200)
        self.assertEqual(r.body, b"page /checkout/pay")
        self.assertEqual(r.header("x-ziplogger-protection"), "allowed; verified_human")
        self.assertEqual(self.seen_decision().reason, "verified_human")
        # The session can also come from W3C baggage.
        r = self.call(mw, "/checkout/pay", token=TOKENS["human"], session=None,
                      headers={"baggage": "other=1, session.id=sess_conformance;prop"})
        self.assertEqual(r.status, 200)
        # "Bearer " prefix.
        r = self.call(mw, "/checkout/pay", headers={"x-ziplogger-verification": "Bearer " + TOKENS["human"],
                                                    "x-ziplogger-session": "sess_conformance"})
        self.assertEqual(r.status, 200)

    def test_a_header_token_is_only_accepted_with_its_own_session(self):
        mw = self.site()
        none = self.call(mw, "/checkout/pay", token=TOKENS["human"], session=None)
        self.assertEqual(none.status, 302)
        self.assertEqual(none.header("x-ziplogger-protection"), "challenged; invalid_token")
        self.assertEqual(self.call(mw, "/checkout/pay", token=TOKENS["human"], session="someone-else").status, 302)

    def test_challenge_html_get_redirects_to_the_verification_page(self):
        mw = self.site()
        r = self.call(mw, "/checkout/pay?step=2")
        self.assertEqual(r.status, 302)
        self.assertEqual(r.header("location"), "https://app.ziplogger.ai/verify?site=zbs_conformance&return="
                         + urllib.parse.quote("http://127.0.0.1:8000/checkout/pay?step=2", safe=""))
        self.assertEqual(r.header("cache-control"), "no-store")
        self.assertEqual(r.header("x-ziplogger-protection"), "challenged; unverified")
        # Sec-Fetch-Mode: navigate counts as a browser navigation too.
        r = self.call(mw, "/checkout/pay", accept="*/*", headers={"sec-fetch-mode": "navigate"})
        self.assertEqual(r.status, 302)

    def test_challenge_json_answers_401_with_verify_url(self):
        mw = self.site()
        r = self.call(mw, "/checkout/pay", accept="application/json")
        self.assertEqual(r.status, 401)
        self.assertEqual(r.header("www-authenticate"), "ZipLogger-Verification")
        self.assertEqual(r.header("cache-control"), "no-store")
        self.assertTrue(r.header("content-type").startswith("application/json"))
        body = r.json()
        self.assertEqual(body["error"], "bot_verification_required")
        self.assertTrue(body["verifyUrl"].startswith("https://app.ziplogger.ai/verify?site=zbs_conformance&return=http%3A%2F%2F"))
        api = self.call(mw, "/api/orders/1", method="POST", accept="application/json", ua="python-requests/2.32")
        self.assertEqual(api.status, 401)
        self.assertEqual(api.json()["error"], "bot_verification_required")

    def test_block_serves_the_block_page_with_csp(self):
        mw = self.site()
        r = self.call(mw, "/checkout/pay", token=TOKENS["bot"])
        self.assertEqual(r.status, 403)
        self.assertEqual(r.header("content-security-policy"), CSP)
        self.assertEqual(r.header("x-content-type-options"), "nosniff")
        self.assertEqual(r.header("cache-control"), "no-store")
        self.assertTrue(r.header("content-type").startswith("text/html"))
        html = r.body.decode()
        self.assertIn('href="https://app.ziplogger.ai/verify?site=zbs_conformance&amp;return=http%3A%2F%2F127.0.0.1', html)
        self.assertNotIn("{{verifyUrl}}", html)
        self.assertNotIn("<script", html.lower())

    def test_block_answers_403_json_for_api_scope(self):
        mw = self.site()
        r = self.call(mw, "/api/orders/1", method="POST", token=TOKENS["bot"])  # Accept: text/html, still JSON
        self.assertEqual(r.status, 403)
        self.assertEqual(r.json(), {"error": "automated_traffic_blocked"})
        self.assertEqual(r.header("x-ziplogger-protection"), "blocked; bot")
        r = self.call(mw, "/checkout/pay", token=TOKENS["bot"], accept="application/json")
        self.assertEqual(r.json(), {"error": "automated_traffic_blocked"})

    def test_a_monitor_rule_never_blocks(self):
        mw = self.site()
        r = self.call(mw, "/account/orders", token=TOKENS["bot"])
        self.assertEqual(r.status, 200)
        self.assertEqual(r.header("x-ziplogger-protection"), "would_block; bot")
        r = self.call(mw, "/account/orders")
        self.assertEqual(r.status, 200)
        self.assertEqual(r.header("x-ziplogger-protection"), "would_challenge; unverified")

    def test_exclusions_and_always_allow_paths(self):
        mw = self.site()
        self.assertEqual(self.call(mw, "/assets/app.js", ua="curl/8.4.0").status, 200)
        self.assertEqual(self.call(mw, "/healthz", ua="curl/8.4.0").status, 200)
        mw2 = self.site(always_allow_paths=["/checkout/**"])
        self.assertEqual(self.call(mw2, "/checkout/pay").status, 200)
        self.assertIsNone(self.call(mw2, "/checkout/pay").header("x-ziplogger-protection"))

    def test_another_spelling_of_a_path_does_not_get_around_a_rule(self):
        mw = self.site()
        # As the server hands them over: the path is already decoded.
        for path in ("/checkout;x=1/pay", "/health/../checkout/pay", "/assets/../checkout/pay", "/assets/..;/checkout/pay",
                     "/checkout\\pay", "/assets/" + "a" * 2100):
            self.assertIn(self.call(mw, path, accept="application/json").status, (401, 403), path[:60])
        self.assertIsNone(self.call(mw, "/health").header("x-ziplogger-protection"))
        self.assertEqual(self.call(mw, "/checkout/pay.js", method="POST", accept="application/json").status, 401)

    def test_a_method_override_is_judged_as_the_method_it_asks_for(self):
        mw = self.site()
        self.assertEqual(self.call(mw, "/reports/q4", method="POST").status, 200)
        r = self.call(mw, "/reports/q4", method="POST", headers={"x-http-method-override": "GET"})
        self.assertEqual(r.status, 401)

    def test_trusted_automation_secret(self):
        mw = self.site()
        r = self.call(mw, "/checkout/pay", ua="ci-runner", headers={"x-ziplogger-automation": "zla_conformance_secret_value"})
        self.assertEqual(r.status, 200)
        self.assertEqual(r.header("x-ziplogger-protection"), "allowed; trusted_automation")
        r = self.call(mw, "/checkout/pay", ua="ci-runner", headers={"x-ziplogger-automation": "zla_wrong"})
        self.assertEqual(r.status, 302)

    def test_behind_a_proxy_the_client_ip_is_the_right_most_forwarded_address(self):
        mw = self.site(trust_proxy=True)
        spoofed = self.call(mw, "/checkout/pay", ua="DeployCheck/1", headers={"x-forwarded-for": "203.0.113.9, 198.51.100.7"})
        self.assertEqual(spoofed.status, 302, "a client-supplied left-most entry is not trusted")
        real = self.call(mw, "/checkout/pay", ua="DeployCheck/1", headers={"x-forwarded-for": "198.51.100.7, 203.0.113.9"})
        self.assertEqual(real.status, 200)
        self.assertEqual(real.header("x-ziplogger-protection"), "allowed; trusted_automation")
        # Scheme and host come from X-Forwarded-* only behind a trusted proxy.
        r = self.call(mw, "/checkout/pay", headers={"x-forwarded-proto": "https", "x-forwarded-host": "shop.example"})
        self.assertIn("return=https%3A%2F%2Fshop.example%2Fcheckout%2Fpay", r.header("location"))

        two = self.site(trust_proxy=2)
        r = self.call(two, "/checkout/pay", ua="DeployCheck/1",
                      headers={"x-forwarded-for": "1.1.1.1, 203.0.113.9, 10.0.0.1"})
        self.assertEqual(r.status, 200)

        untrusted = self.site()
        r = self.call(untrusted, "/checkout/pay", ua="DeployCheck/1", headers={"x-forwarded-for": "203.0.113.9"})
        self.assertEqual(r.status, 302, "without trust_proxy X-Forwarded-For is ignored")
        r = self.call(untrusted, "/checkout/pay", headers={"x-forwarded-proto": "https", "x-forwarded-host": "shop.example"})
        self.assertIn("return=http%3A%2F%2F127.0.0.1%3A8000%2F", r.header("location"))
        r = self.call(untrusted, "/checkout/pay", ua="DeployCheck/1", remote="203.0.113.50")
        self.assertEqual(r.status, 200)

    def test_verified_crawler_is_allowed_where_the_rule_allows_its_category(self):
        calls = []

        def reverse(ip):
            calls.append(ip)
            return ["crawl-66-249-66-1.googlebot.com."]

        verifier = bp.CrawlerVerifier(reverse=reverse, lookup=lambda h: ["66.249.66.1"], now=lambda: NOW)
        mw = self.site(verify_crawlers=True, crawler_verifier=verifier)
        r = self.call(mw, "/account/orders", ua=GOOGLEBOT, remote="66.249.66.1")
        self.assertEqual(r.header("x-ziplogger-protection"), "allowed; verified_crawler")
        # No DNS where it cannot change the outcome (the checkout rule allows no category).
        r = self.call(mw, "/checkout/pay", ua=GOOGLEBOT, remote="66.249.66.1")
        self.assertEqual(r.status, 302)
        self.assertEqual(calls, ["66.249.66.1"])

    def test_an_exception_in_evaluation_lets_the_request_through(self):
        mw = self.site()
        with mock.patch.object(bp, "evaluate", side_effect=RuntimeError("boom")):
            r = self.call(mw, "/checkout/pay")
        self.assertEqual(r.status, 200)
        self.assertEqual(r.body, b"page /checkout/pay")
        self.assertEqual(mw.recorder.errors[-1]["message"], "evaluation failed: RuntimeError")

    # -- the verification return

    def test_the_verification_return_moves_the_token_into_an_httponly_cookie(self):
        mw = self.site()
        back = self.call(mw, "/checkout/pay?step=2&__zlbv=" + urllib.parse.quote(TOKENS["human"], safe=""))
        self.assertEqual(back.status, 302)
        self.assertEqual(back.header("location"), "/checkout/pay?step=2")
        self.assertEqual(back.header("cache-control"), "no-store")
        cookie = back.header("set-cookie")
        self.assertTrue(cookie.startswith("__zl_bv=" + TOKENS["human"] + "; Path=/; Max-Age="), cookie)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Lax", cookie)
        self.assertNotIn("Secure", cookie)

        page = self.call(mw, "/checkout/pay?step=2", cookie=cookie.split(";")[0])
        self.assertEqual(page.status, 200)
        self.assertEqual(page.header("x-ziplogger-protection"), "allowed; verified_human")

        forged = self.call(mw, "/checkout/pay?__zlbv=" + urllib.parse.quote(TOKENS["tampered"], safe=""))
        self.assertEqual(forged.status, 302)
        self.assertIsNone(forged.header("set-cookie"))

    def test_the_cookie_is_secure_on_https(self):
        mw = self.site()
        back = self.call(mw, "/checkout/pay?__zlbv=" + TOKENS["human"], scheme="https")
        self.assertTrue(back.header("set-cookie").endswith("; HttpOnly; SameSite=Lax; Secure"))

    def test_the_token_hand_over_never_redirects_off_site_and_takes_only_human_tokens(self):
        mw = self.site()
        offsite = self.call(mw, "//evil.example/?__zlbv=x")
        self.assertEqual(offsite.status, 302)
        self.assertEqual(offsite.header("location"), "/evil.example/")
        backslash = self.call(mw, "/%5C/evil.example/?a=1&__zlbv=x")
        location = backslash.header("location")
        self.assertFalse(location[1:2] in ("/", "\\"), location)
        self.assertTrue(location.startswith("/"), location)

        human = self.call(mw, "/checkout/pay?__zlbv=" + TOKENS["human"] + "&x=1")
        self.assertEqual(human.header("location"), "/checkout/pay?x=1")
        self.assertRegex(human.header("set-cookie"), r"^__zl_bv=.+; HttpOnly; SameSite=Lax")
        # A bot token in a link would let anyone lock a visitor out: it is stripped, never stored.
        bot = self.call(mw, "/checkout/pay?__zlbv=" + TOKENS["bot"])
        self.assertEqual(bot.header("location"), "/checkout/pay")
        self.assertIsNone(bot.header("set-cookie"))
        # Any letter case of the parameter is removed, so the clean URL cannot loop.
        self.assertEqual(self.call(mw, "/checkout/pay?__ZLBV=x").header("location"), "/checkout/pay")
        # Remaining parameters are re-encoded the way URLSearchParams does it.
        r = self.call(mw, "/checkout/pay?q=a+b%7E*&__zlbv=x&e")
        self.assertEqual(r.header("location"), "/checkout/pay?q=a+b%7E*&e=")
        # Two values: not a hand-over; evaluated normally.
        two = self.call(mw, "/checkout/pay?__zlbv=x&__zlbv=y")
        self.assertEqual(two.status, 302)
        self.assertTrue(two.header("location").startswith("https://app.ziplogger.ai/verify?"))

    # -- reports

    def test_reports_counters_and_samples_never_the_token(self):
        mw = self.site()
        self.call(mw, "/checkout/pay", token=TOKENS["bot"])
        self.call(mw, "/account/orders")
        self.call(mw, "/checkout/pay", token=TOKENS["human"])
        mw.client.report()
        report = self.zl.reports[-1]
        self.assertEqual(report["kind"], self.kind)
        self.assertEqual(report["policyVersion"], 7)
        self.assertTrue(report["instanceId"])
        self.assertTrue(report["host"])
        self.assertIn("version", report)
        self.assertEqual(sum(c["count"] for c in report["counters"]), 3)
        self.assertTrue(any(c["ruleId"] == "r_checkout" and c["outcome"] == "blocked" and c["reason"] == "bot"
                            for c in report["counters"]))
        self.assertTrue(any(c["ruleId"] == "r_account" and c["outcome"] == "would_challenge" for c in report["counters"]))
        self.assertTrue(all(c["minute"] == "2026-12-15T12:00:00.000Z" for c in report["counters"]))
        self.assertEqual(len(report["samples"]), 2)
        self.assertEqual(report["tokens"], {"valid": 2, "missing": 1})
        self.assertNotIn(TOKENS["bot"].split(".")[2], json.dumps(report))
        self.assertEqual(self.zl.requests[-1][2].get("X-Api-Key"), "zk_botprotect")

    def test_a_failed_report_is_kept_for_the_next_one(self):
        mw = self.site()
        self.zl.report_status = 503
        self.call(mw, "/checkout/pay")
        mw.client.report()
        self.zl.report_status = 202
        mw.client.report()
        self.assertEqual(len(self.zl.reports), 2)
        self.assertEqual(sum(c["count"] for c in self.zl.reports[1]["counters"]), 1)
        # A 4xx is not retried.
        self.zl.report_status = 400
        self.call(mw, "/checkout/pay")
        mw.client.report()
        self.zl.report_status = 202
        mw.client.report()
        self.assertEqual(self.zl.reports[-1]["counters"], [])

    # -- ZipLogger unreachable

    def test_without_a_policy_the_configured_fail_mode_applies(self):
        self.zl.policy_status = 503
        opened = self.site(fail_mode_without_policy="open")
        closed = self.site(fail_mode_without_policy="closed")
        self.assertIsNone(closed.client.policy)
        self.assertEqual(self.call(opened, "/checkout/pay").status, 200)
        r = self.call(closed, "/checkout/pay")
        self.assertEqual(r.status, 503)
        self.assertEqual(r.header("retry-after"), "30")
        self.assertEqual(r.header("cache-control"), "no-store")
        self.assertEqual(r.json(), {"error": "verification_unavailable"})
        # Health checks are never evaluated.
        self.assertEqual(self.call(closed, "/healthz").status, 200)
        self.assertEqual(self.call(closed, "/health").status, 200)

    def test_unreachable_ziplogger_fails_closed_when_asked(self):
        closed = self.site(endpoint="http://127.0.0.1:%d" % unused_port(), fail_mode_without_policy="closed")
        self.assertIn("policy fetch failed", closed.client.last_error)
        self.assertEqual(self.call(closed, "/checkout/pay").status, 503)

    def test_the_cached_policy_survives_a_restart_while_ziplogger_is_down(self):
        folder = tempfile.mkdtemp(prefix="zl-bp-")
        self.addCleanup(shutil.rmtree, folder, True)
        cache = os.path.join(folder, "policy.json")
        first = self.site(policy_cache_path=cache)
        first.close()
        self.assertTrue(os.path.exists(cache))
        self.assertFalse(os.path.exists(cache + ".tmp"))
        with open(cache, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["site"], "zbs_conformance")

        second = self.site(endpoint="http://127.0.0.1:%d" % unused_port(), policy_cache_path=cache)
        self.assertEqual(second.client.policy["site"], "zbs_conformance")
        # Enforced, but verification counts as unavailable: the rule's fail mode applies to unverified visitors.
        self.assertFalse(second.client.verification_available)
        self.assertEqual(self.call(second, "/checkout/pay").status, 200)
        self.assertEqual(self.call(second, "/login", method="POST").status, 503)
        self.assertEqual(self.call(second, "/checkout/pay", token=TOKENS["bot"]).status, 403)


@needs_crypto
class WSGIMiddlewareTests(MiddlewareContract, unittest.TestCase):
    middleware_class = bp.BotProtectionMiddleware
    kind = "python-wsgi"

    def inner_app(self):
        self.environs = []

        def app(environ, start_response):
            self.environs.append(environ)
            path = environ["PATH_INFO"]
            if path.startswith("/api/orders") and environ["REQUEST_METHOD"] == "POST":
                start_response("200 OK", [("Content-Type", "application/json")])
                return [b'{"ordered":true}']
            start_response("200 OK", [("Content-Type", "text/plain")])
            return [("page " + path).encode()]

        return app

    def seen_decision(self):
        return self.environs[-1]["ziplogger.bot_protection"]

    def call(self, mw, target, method="GET", remote="127.0.0.1", scheme="http", **kw):
        path, _, query = target.partition("?")
        environ = {
            "REQUEST_METHOD": method, "SCRIPT_NAME": "", "PATH_INFO": urllib.parse.unquote(path, encoding="latin-1"),
            "QUERY_STRING": query, "SERVER_NAME": "127.0.0.1", "SERVER_PORT": "8000", "SERVER_PROTOCOL": "HTTP/1.1",
            "REMOTE_ADDR": remote, "wsgi.url_scheme": scheme, "HTTP_HOST": "127.0.0.1:8000",
        }
        for k, v in request_headers(**kw).items():
            environ["HTTP_" + k.upper().replace("-", "_")] = v
        captured = {}

        def start_response(status, headers, exc_info=None):
            captured["status"] = int(status.split()[0])
            captured["headers"] = headers

        body = b"".join(mw(environ, start_response))
        return Resp(captured["status"], captured["headers"], body)


@needs_crypto
class ASGIMiddlewareTests(MiddlewareContract, unittest.TestCase):
    middleware_class = bp.BotProtectionASGIMiddleware
    kind = "python-asgi"

    def inner_app(self):
        self.scopes = []

        async def app(scope, receive, send):
            self.scopes.append(scope)
            if scope["type"] != "http":
                return
            path = scope["path"]
            if path.startswith("/api/orders") and scope["method"] == "POST":
                await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
                await send({"type": "http.response.body", "body": b'{"ordered":true}'})
                return
            await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/plain")]})
            await send({"type": "http.response.body", "body": ("page " + path).encode()})

        return app

    def seen_decision(self):
        return self.scopes[-1]["ziplogger.bot_protection"]

    def call(self, mw, target, method="GET", remote="127.0.0.1", scheme="http", **kw):
        path, _, query = target.partition("?")
        headers = [(b"host", b"127.0.0.1:8000")]
        headers += [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in request_headers(**kw).items()]
        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "scheme": scheme,
            "path": urllib.parse.unquote(path), "raw_path": path.encode(), "query_string": query.encode(),
            "root_path": "", "headers": headers, "client": (remote, 50000), "server": ("127.0.0.1", 8000),
        }
        messages = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            messages.append(message)

        asyncio.run(mw(scope, receive, send))
        start = messages[0]
        self.assertEqual(start["type"], "http.response.start")
        headers = [(k.decode("latin-1"), v.decode("latin-1")) for k, v in start.get("headers", [])]
        body = b"".join(m.get("body", b"") for m in messages[1:])
        return Resp(start["status"], headers, body)

    def test_lifespan_and_websocket_pass_through_untouched(self):
        mw = self.site(fail_mode_without_policy="closed")
        for scope in ({"type": "lifespan", "asgi": {"version": "3.0"}},
                      {"type": "websocket", "path": "/checkout/pay", "headers": [], "query_string": b""}):
            async def receive():
                return {}

            async def send(message):
                pass

            asyncio.run(mw(scope, receive, send))
            self.assertIs(self.scopes[-1], scope)


@needs_crypto
class WSGIRealServerTest(unittest.TestCase):
    """One end-to-end run through wsgiref and a real socket."""

    def test_end_to_end(self):
        import http.client
        from wsgiref.simple_server import WSGIRequestHandler, make_server

        zl = FakeZipLogger()
        self.addCleanup(zl.stop)

        def app(environ, start_response):
            start_response("200 OK", [("Content-Type", "text/plain")])
            return [b"page"]

        mw = bp.BotProtectionMiddleware(app, api_key="zk_botprotect", endpoint=zl.url, now=lambda: NOW,
                                        diagnostic_headers=True, logger=QuietLogger())
        self.addCleanup(mw.close)
        self.assertTrue(mw.ready.wait(15))

        class Quiet(WSGIRequestHandler):
            def log_message(self, *args):
                pass

        server = make_server("127.0.0.1", 0, mw, handler_class=Quiet)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def get(path, headers):
            conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=10)
            conn.request("GET", path, headers=headers)
            res = conn.getresponse()
            res.read()
            conn.close()
            return res

        challenged = get("/checkout/pay", {"User-Agent": UA, "Accept": "text/html"})
        self.assertEqual(challenged.status, 302)
        self.assertTrue(challenged.getheader("Location").startswith("https://app.ziplogger.ai/verify?site=zbs_conformance&return=http%3A%2F%2F127.0.0.1"))
        human = get("/checkout/pay", {"User-Agent": UA, "Accept": "text/html", "X-ZipLogger-Verification": TOKENS["human"],
                                      "X-ZipLogger-Session": "sess_conformance"})
        self.assertEqual(human.status, 200)
        self.assertEqual(human.getheader("X-ZipLogger-Protection"), "allowed; verified_human")
        encoded_slash = get("/checkout%2Fpay", {"User-Agent": UA, "Accept": "text/html"})
        self.assertEqual(encoded_slash.status, 302, "the path is matched the way the application routes it")


class WithoutCryptographyTest(unittest.TestCase):
    """The logging handler keeps working with zero dependencies; Bot Protection names the extra to install."""

    def test_handler_works_and_bot_protection_explains_the_extra(self):
        code = r"""
import sys, json, threading
class Block:
    def find_spec(self, name, path=None, target=None):
        if name == "cryptography" or name.startswith("cryptography."):
            raise ImportError("blocked for this test")
        return None
sys.meta_path.insert(0, Block())
sys.path.insert(0, sys.argv[1])
from http.server import BaseHTTPRequestHandler, HTTPServer
got = []
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        got.append(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        self.send_response(202); self.end_headers()
    def log_message(self, *a): pass
srv = HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
import logging, ziplogger
from ziplogger import ZipLoggerHandler
h = ZipLoggerHandler(endpoint="http://127.0.0.1:%d" % srv.server_address[1], api_key="zk", track_sessions=False)
log = logging.getLogger("nocrypto"); log.addHandler(h); log.propagate = False
log.warning("hello without cryptography")
h.close()
assert got and b"hello without cryptography" in got[0], got
from ziplogger import bot_protection
assert bot_protection.normalize_path("/A/") == "/a"
try:
    bot_protection.BotProtectionMiddleware(lambda e, s: [], api_key="zk", auto_start=False)
except ImportError as e:
    assert 'pip install "ziplogger[bot-protection]"' in str(e), str(e)
    print("OK")
else:
    raise SystemExit("constructed without cryptography")
"""
        result = subprocess.run([sys.executable, "-c", code, ROOT], capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "OK")


if __name__ == "__main__":
    unittest.main(verbosity=2)
