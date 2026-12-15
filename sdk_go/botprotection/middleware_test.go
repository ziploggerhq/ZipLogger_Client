package botprotection

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- a fake ZipLogger -------------------------------------------------------------------------

type fakeZipLogger struct {
	*httptest.Server
	mu           sync.Mutex
	policyCalls  int
	notModified  int
	reports      []map[string]any
	keys         []string
	instances    []string
	reportStatus int
}

func newFakeZipLogger(t *testing.T) *fakeZipLogger {
	t.Helper()
	var version struct {
		Version int64 `json:"version"`
	}
	if err := json.Unmarshal(conf.Policy, &version); err != nil {
		t.Fatal(err)
	}
	etag := `"v` + strconv.FormatInt(version.Version, 10) + `"`
	z := &fakeZipLogger{reportStatus: http.StatusAccepted}
	z.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		z.mu.Lock()
		defer z.mu.Unlock()
		z.keys = append(z.keys, r.Header.Get("X-Api-Key"))
		if r.Header.Get("X-Api-Key") != "zk_botprotect" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, "{}")
			return
		}
		switch r.URL.Path {
		case "/bot/v1/policy":
			z.policyCalls++
			z.instances = append(z.instances, r.Header.Get("X-ZipLogger-Instance"))
			if r.Header.Get("If-None-Match") == etag {
				z.notModified++
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", etag)
			_, _ = w.Write(conf.Policy)
		case "/bot/v1/report":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("report body: %v", err)
			}
			z.reports = append(z.reports, body)
			w.WriteHeader(z.reportStatus)
			_, _ = io.WriteString(w, "{}")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(z.Close)
	return z
}

func (z *fakeZipLogger) lastReport(t *testing.T) map[string]any {
	t.Helper()
	z.mu.Lock()
	defer z.mu.Unlock()
	if len(z.reports) == 0 {
		t.Fatal("no report was posted")
	}
	return z.reports[len(z.reports)-1]
}

func (z *fakeZipLogger) counts() (policyCalls, notModified, reports int) {
	z.mu.Lock()
	defer z.mu.Unlock()
	return z.policyCalls, z.notModified, len(z.reports)
}

func (z *fakeZipLogger) firstCall() (key, instance string) {
	z.mu.Lock()
	defer z.mu.Unlock()
	return z.keys[0], z.instances[0]
}

// ---- a protected site ------------------------------------------------------------------------

type site struct {
	p   *Protection
	url string
}

func quietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func newSite(t *testing.T, endpoint string, configure func(*Options), prepare ...func(*Protection)) *site {
	t.Helper()
	opts := Options{
		APIKey: "zk_botprotect", Endpoint: endpoint, Now: confNow, DiagnosticHeaders: true,
		DisableCrawlerVerification: true, Logger: quietLogger(),
	}
	if configure != nil {
		configure(&opts)
	}
	p, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-p.Ready():
	case <-time.After(15 * time.Second):
		t.Fatal("first policy fetch did not finish")
	}
	app := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/orders") && r.Method == http.MethodPost {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ordered":true}`)
			return
		}
		if d, ok := DecisionFromContext(r.Context()); ok {
			w.Header().Set("X-Test-Decision", d.Outcome)
		}
		_, _ = io.WriteString(w, "page "+r.RequestURI)
	})
	for _, f := range prepare {
		f(p)
	}
	srv := httptest.NewServer(p.Middleware(app))
	t.Cleanup(func() {
		srv.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = p.Close(ctx)
	})
	return &site{p: p, url: srv.URL}
}

type call struct {
	token, cookie, ua, accept, method string
	headers                           map[string]string
	session                           *string
	noSession                         bool
}

var noRedirects = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func get(t *testing.T, target string, c call) (*http.Response, string) {
	t.Helper()
	if c.ua == "" {
		c.ua = testUA
	}
	if c.accept == "" {
		c.accept = "text/html"
	}
	if c.method == "" {
		c.method = http.MethodGet
	}
	req, err := http.NewRequest(c.method, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("User-Agent", c.ua)
	req.Header.Set("Accept", c.accept)
	for k, v := range c.headers {
		req.Header.Set(k, v)
	}
	if c.token != "" {
		req.Header.Set("X-ZipLogger-Verification", c.token)
		if !c.noSession {
			session := "sess_conformance"
			if c.session != nil {
				session = *c.session
			}
			req.Header.Set("X-ZipLogger-Session", session)
		}
	}
	if c.cookie != "" {
		req.Header.Set("Cookie", c.cookie)
	}
	res, err := noRedirects.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res, string(body)
}

func want(t *testing.T, what string, got, expected any) {
	t.Helper()
	if got != expected {
		t.Errorf("%s: got %v, want %v", what, got, expected)
	}
}

func strp(s string) *string { return &s }

// ---- tests -------------------------------------------------------------------------------------

func TestMiddlewareFetchesPolicyWithKeyAndEnforcesLocally(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)

	calls, _, _ := zl.counts()
	key, instance := zl.firstCall()
	want(t, "policy calls", calls, 1)
	want(t, "api key", key, "zk_botprotect")
	want(t, "instance header", instance, s.p.Client().InstanceID())
	want(t, "site", s.p.Client().Policy().Site, "zbs_conformance")
	want(t, "verification available", s.p.Client().VerificationAvailable(), true)

	challenged, _ := get(t, s.url+"/checkout/pay", call{})
	want(t, "challenge status", challenged.StatusCode, 302)
	if !regexp.MustCompile(`^https://app\.ziplogger\.ai/verify\?site=zbs_conformance&return=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fcheckout%2Fpay$`).MatchString(challenged.Header.Get("Location")) {
		t.Errorf("challenge location %q", challenged.Header.Get("Location"))
	}
	want(t, "challenge cache-control", challenged.Header.Get("Cache-Control"), "no-store")

	human, body := get(t, s.url+"/checkout/pay", call{token: conf.Tokens["human"]})
	want(t, "human status", human.StatusCode, 200)
	want(t, "human diagnostics", human.Header.Get("X-ZipLogger-Protection"), "allowed; verified_human")
	want(t, "decision in context", human.Header.Get("X-Test-Decision"), "allowed")
	want(t, "human body", body, "page /checkout/pay")

	bot, html := get(t, s.url+"/checkout/pay", call{token: conf.Tokens["bot"]})
	want(t, "bot status", bot.StatusCode, 403)
	want(t, "bot csp", bot.Header.Get("Content-Security-Policy"), blockPageCSP)
	want(t, "bot nosniff", bot.Header.Get("X-Content-Type-Options"), "nosniff")
	want(t, "bot content type", bot.Header.Get("Content-Type"), "text/html; charset=utf-8")
	want(t, "bot cache-control", bot.Header.Get("Cache-Control"), "no-store")
	if !regexp.MustCompile(`href="https://app\.ziplogger\.ai/verify\?site=zbs_conformance&amp;return=http%3A%2F%2F127`).MatchString(html) {
		t.Errorf("block page %q", html)
	}
	if strings.Contains(strings.ToLower(html), "<script") {
		t.Error("block page has a script")
	}

	api, apiBody := get(t, s.url+"/api/orders/1", call{method: "POST", accept: "application/json", ua: "python-requests/2.32"})
	want(t, "api status", api.StatusCode, 401)
	want(t, "api www-authenticate", api.Header.Get("WWW-Authenticate"), "ZipLogger-Verification")
	want(t, "api content type", api.Header.Get("Content-Type"), "application/json; charset=utf-8")
	want(t, "api cache-control", api.Header.Get("Cache-Control"), "no-store")
	var apiJSON map[string]string
	if err := json.Unmarshal([]byte(apiBody), &apiJSON); err != nil {
		t.Fatal(err)
	}
	want(t, "api error", apiJSON["error"], "bot_verification_required")
	if !strings.HasPrefix(apiJSON["verifyUrl"], "https://app.ziplogger.ai/verify?site=zbs_conformance&return=http%3A%2F%2F127.0.0.1") {
		t.Errorf("api verifyUrl %q", apiJSON["verifyUrl"])
	}
	if strings.Contains(apiBody, "\\u0026") {
		t.Errorf("JSON escapes & the way Node does not: %s", apiBody)
	}

	excluded, _ := get(t, s.url+"/assets/app.js", call{ua: "curl/8.4.0"})
	want(t, "excluded status", excluded.StatusCode, 200)

	// ETag: an unchanged policy costs a 304.
	if err := s.p.Client().Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	calls, notModified, _ := zl.counts()
	want(t, "policy calls after refresh", calls, 2)
	want(t, "304 answers", notModified, 1)
	want(t, "policy version kept", s.p.Client().Policy().Version, int64(7))
}

func TestMiddlewareReturnFlowMovesHumanTokenIntoCookie(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)

	back, _ := get(t, s.url+"/checkout/pay?step=2&__zlbv="+url.QueryEscape(conf.Tokens["human"]), call{})
	want(t, "status", back.StatusCode, 302)
	want(t, "location", back.Header.Get("Location"), "/checkout/pay?step=2")
	want(t, "cache-control", back.Header.Get("Cache-Control"), "no-store")
	cookie := back.Header.Get("Set-Cookie")
	if !regexp.MustCompile(`^__zl_bv=[A-Za-z0-9_\-.]+; Path=/; Max-Age=\d+; HttpOnly; SameSite=Lax$`).MatchString(cookie) {
		t.Errorf("cookie %q", cookie)
	}

	page, _ := get(t, s.url+"/checkout/pay?step=2", call{cookie: strings.SplitN(cookie, ";", 2)[0]})
	want(t, "cookie page", page.StatusCode, 200)
	want(t, "cookie diagnostics", page.Header.Get("X-ZipLogger-Protection"), "allowed; verified_human")

	// A forged token in the URL sets no cookie.
	forged, _ := get(t, s.url+"/checkout/pay?__zlbv="+url.QueryEscape(conf.Tokens["tampered"]), call{})
	want(t, "forged status", forged.StatusCode, 302)
	want(t, "forged cookie", forged.Header.Get("Set-Cookie"), "")
}

func TestMiddlewareReturnFlowCookieIsSecureOverHTTPS(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, func(o *Options) { o.TrustProxyHops = 1 })
	back, _ := get(t, s.url+"/checkout/pay?__zlbv="+conf.Tokens["human"], call{headers: map[string]string{"X-Forwarded-Proto": "https"}})
	if !strings.HasSuffix(back.Header.Get("Set-Cookie"), "; HttpOnly; SameSite=Lax; Secure") {
		t.Errorf("cookie %q", back.Header.Get("Set-Cookie"))
	}
	// And the challenge's return URL is https too.
	ch, _ := get(t, s.url+"/checkout/pay", call{headers: map[string]string{"X-Forwarded-Proto": "https", "X-Forwarded-Host": "shop.example"}})
	if !strings.HasSuffix(ch.Header.Get("Location"), "&return=https%3A%2F%2Fshop.example%2Fcheckout%2Fpay") {
		t.Errorf("location %q", ch.Header.Get("Location"))
	}
}

func TestMiddlewareReportsCountersAndSamplesNeverTheToken(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)
	get(t, s.url+"/checkout/pay", call{token: conf.Tokens["bot"]})
	get(t, s.url+"/account/orders", call{})
	get(t, s.url+"/checkout/pay", call{token: conf.Tokens["human"]})
	if err := s.p.Client().Report(context.Background()); err != nil {
		t.Fatal(err)
	}
	report := zl.lastReport(t)
	want(t, "kind", report["kind"], "go-nethttp")
	want(t, "version", report["version"], Version)
	want(t, "policyVersion", report["policyVersion"], float64(7))
	want(t, "instanceId", report["instanceId"], s.p.Client().InstanceID())
	want(t, "host present", report["host"] != nil, true)

	counters := report["counters"].([]any)
	total := 0.0
	var blocked, wouldChallenge bool
	for _, raw := range counters {
		c := raw.(map[string]any)
		total += c["count"].(float64)
		if c["ruleId"] == "r_checkout" && c["outcome"] == "blocked" && c["reason"] == "bot" {
			blocked = true
		}
		if c["ruleId"] == "r_account" && c["outcome"] == "would_challenge" {
			wouldChallenge = true
		}
		want(t, "counter minute", c["minute"], "2026-12-15T12:00:00.000Z")
	}
	want(t, "total", total, 3.0)
	want(t, "blocked counter", blocked, true)
	want(t, "would_challenge counter", wouldChallenge, true)
	samples := report["samples"].([]any)
	want(t, "samples", len(samples), 2)
	tokens := report["tokens"].(map[string]any)
	want(t, "valid tokens", tokens["valid"], 2.0)
	want(t, "missing tokens", tokens["missing"], 1.0)
	raw, _ := json.Marshal(report)
	if strings.Contains(string(raw), strings.Split(conf.Tokens["bot"], ".")[2]) {
		t.Error("the report carries the token")
	}

	// Close sends a last report.
	get(t, s.url+"/checkout/pay", call{})
	_, _, before := zl.counts()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.p.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if _, _, after := zl.counts(); after != before+1 {
		t.Fatalf("close posted %d reports", after-before)
	}
}

func TestMiddlewareReportIsRestoredAfterServerError(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)
	get(t, s.url+"/checkout/pay", call{})
	zl.mu.Lock()
	zl.reportStatus = http.StatusServiceUnavailable
	zl.mu.Unlock()
	if err := s.p.Client().Report(context.Background()); err == nil {
		t.Fatal("a 503 report should fail")
	}
	zl.mu.Lock()
	zl.reportStatus = http.StatusAccepted
	zl.mu.Unlock()
	get(t, s.url+"/checkout/pay", call{})
	if err := s.p.Client().Report(context.Background()); err != nil {
		t.Fatal(err)
	}
	counters := zl.lastReport(t)["counters"].([]any)
	want(t, "counters", len(counters), 1)
	want(t, "restored count", counters[0].(map[string]any)["count"], 2.0)
}

func TestMiddlewareUnreachableZipLoggerUsesFailMode(t *testing.T) {
	open := newSite(t, "http://127.0.0.1:9", func(o *Options) { o.FailModeWithoutPolicy = "open" })
	closed := newSite(t, "http://127.0.0.1:9", func(o *Options) { o.FailModeWithoutPolicy = "closed" })
	r, _ := get(t, open.url+"/checkout/pay", call{})
	want(t, "open", r.StatusCode, 200)
	r, body := get(t, closed.url+"/checkout/pay", call{})
	want(t, "closed", r.StatusCode, 503)
	want(t, "retry-after", r.Header.Get("Retry-After"), "30")
	want(t, "cache-control", r.Header.Get("Cache-Control"), "no-store")
	want(t, "body", body, `{"error":"verification_unavailable"}`)
	// Health checks and the other always-allowed paths are never evaluated.
	for _, path := range []string{"/healthz", "/health", "/favicon.ico", "/robots.txt", "/HEALTHZ/"} {
		r, _ = get(t, closed.url+path, call{})
		want(t, path, r.StatusCode, 200)
	}
	if errs := closed.p.Recorder().RecentErrors(); len(errs) == 0 || !strings.Contains(errs[len(errs)-1].Message, "failing closed") {
		t.Errorf("errors %v", errs)
	}
}

func TestMiddlewareCustomAlwaysAllowPaths(t *testing.T) {
	closed := newSite(t, "http://127.0.0.1:9", func(o *Options) {
		o.FailModeWithoutPolicy = "closed"
		o.AlwaysAllowPaths = []string{"/status/**"}
	})
	r, _ := get(t, closed.url+"/status/db", call{})
	want(t, "custom always-allow", r.StatusCode, 200)
	r, _ = get(t, closed.url+"/healthz", call{})
	want(t, "defaults replaced", r.StatusCode, 503)
}

func TestMiddlewareRejectedKeyIsReportedAndNothingEnforced(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, func(o *Options) { o.APIKey = "zk_wrong" })
	if s.p.Client().Policy() != nil {
		t.Fatal("policy loaded with a wrong key")
	}
	if !strings.Contains(s.p.Client().LastError(), "401") {
		t.Errorf("last error %q", s.p.Client().LastError())
	}
	r, _ := get(t, s.url+"/checkout/pay", call{})
	want(t, "status", r.StatusCode, 200)
}

func TestMiddlewareNotConfiguredEnforcesNothing(t *testing.T) {
	s := newSite(t, "", func(o *Options) { o.APIKey = ""; o.FailModeWithoutPolicy = "closed" })
	want(t, "configured", s.p.Client().Configured(), false)
	r, _ := get(t, s.url+"/checkout/pay", call{})
	want(t, "status", r.StatusCode, 200)
}

func TestMiddlewareCachedPolicySurvivesRestart(t *testing.T) {
	cache := filepath.Join(t.TempDir(), "policy.json")
	zl := newFakeZipLogger(t)
	first := newSite(t, zl.URL, func(o *Options) { o.PolicyCachePath = cache })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = first.p.Close(ctx)
	data, err := os.ReadFile(cache)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != string(conf.Policy) {
		t.Error("the cache is not the policy as served")
	}
	if _, err := os.Stat(cache + ".tmp"); !os.IsNotExist(err) {
		t.Error("the .tmp file was left behind")
	}

	second := newSite(t, "http://127.0.0.1:9", func(o *Options) { o.PolicyCachePath = cache })
	want(t, "cached site", second.p.Client().Policy().Site, "zbs_conformance")
	// Enforced, but verification counts as unavailable: the rule's fail mode applies to unverified visitors.
	want(t, "verification available", second.p.Client().VerificationAvailable(), false)
	r, _ := get(t, second.url+"/checkout/pay", call{})
	want(t, "fail open rule", r.StatusCode, 200)
	want(t, "fail open reason", r.Header.Get("X-ZipLogger-Protection"), "allowed; fail_open")
	r, body := get(t, second.url+"/login", call{method: "POST"})
	want(t, "fail closed rule", r.StatusCode, 503)
	want(t, "fail closed body", body, `{"error":"verification_unavailable"}`)
	want(t, "fail closed retry-after", r.Header.Get("Retry-After"), "30")
	r, _ = get(t, second.url+"/checkout/pay", call{token: conf.Tokens["bot"]})
	want(t, "bot still blocked", r.StatusCode, 403)
}

func TestMiddlewareHeaderTokenIsSessionBound(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)
	r, _ := get(t, s.url+"/checkout/pay", call{token: conf.Tokens["human"]})
	want(t, "own session", r.StatusCode, 200)
	r, _ = get(t, s.url+"/checkout/pay", call{token: conf.Tokens["human"], noSession: true})
	want(t, "no session", r.StatusCode, 302)
	want(t, "no session diagnostics", r.Header.Get("X-ZipLogger-Protection"), "challenged; invalid_token")
	r, _ = get(t, s.url+"/checkout/pay", call{token: conf.Tokens["human"], session: strp("someone-else")})
	want(t, "another session", r.StatusCode, 302)
	// The session can come from W3C baggage, and the token with a Bearer prefix.
	r, _ = get(t, s.url+"/checkout/pay", call{headers: map[string]string{
		"X-ZipLogger-Verification": "Bearer " + conf.Tokens["human"],
		"Baggage":                  "other=1, session.id=sess_conformance;prop=x",
	}})
	want(t, "baggage session", r.StatusCode, 200)
	// The cookie is not session-bound.
	r, _ = get(t, s.url+"/checkout/pay", call{cookie: "a=b; __zl_bv=" + conf.Tokens["human"]})
	want(t, "cookie", r.StatusCode, 200)
}

func TestMiddlewareTokenHandOverStaysLocalAndTakesOnlyHumanTokens(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)

	offsite, _ := get(t, s.url+"//evil.example/?__zlbv=x", call{})
	want(t, "offsite status", offsite.StatusCode, 302)
	want(t, "offsite location", offsite.Header.Get("Location"), "/evil.example/")
	backslash, _ := get(t, s.url+"/%5C/evil.example/?a=1&__zlbv=x", call{})
	if loc := backslash.Header.Get("Location"); regexp.MustCompile(`^/[/\\]`).MatchString(loc) {
		t.Errorf("backslash location %q", loc)
	}

	human, _ := get(t, s.url+"/checkout/pay?__zlbv="+conf.Tokens["human"]+"&x=1", call{})
	want(t, "human location", human.Header.Get("Location"), "/checkout/pay?x=1")
	if !regexp.MustCompile(`^__zl_bv=.+; HttpOnly; SameSite=Lax`).MatchString(strings.Replace(human.Header.Get("Set-Cookie"), "; Path=/", "", 1)) {
		t.Errorf("human cookie %q", human.Header.Get("Set-Cookie"))
	}
	// A bot token in a link would let anyone lock a visitor out: it is stripped, never stored.
	bot, _ := get(t, s.url+"/checkout/pay?__zlbv="+conf.Tokens["bot"], call{})
	want(t, "bot location", bot.Header.Get("Location"), "/checkout/pay")
	want(t, "bot cookie", bot.Header.Get("Set-Cookie"), "")
	// Any letter case of the parameter is removed, so the clean URL cannot loop.
	upper, _ := get(t, s.url+"/checkout/pay?__ZLBV=x", call{})
	want(t, "upper-case parameter", upper.Header.Get("Location"), "/checkout/pay")
	// The rest of the query is re-encoded the way URLSearchParams does it.
	enc, _ := get(t, s.url+"/a?q=a+b%20c&e=%E2%82%AC&__zlbv=x", call{})
	want(t, "re-encoded query", enc.Header.Get("Location"), "/a?q=a+b+c&e=%E2%82%AC")
	// Two values: not a hand-over; evaluated as usual (the site rule only monitors).
	two, _ := get(t, s.url+"/about?__zlbv=x&__zlbv=y", call{})
	want(t, "two values", two.StatusCode, 200)
}

func TestMiddlewareTrustProxyHopsReadsForwardedForFromTheRight(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, func(o *Options) { o.TrustProxyHops = 1 })
	// "Deploy probe" trusts 203.0.113.0/24 with a DeployCheck user agent.
	spoofed, _ := get(t, s.url+"/checkout/pay", call{ua: "DeployCheck/1", headers: map[string]string{"X-Forwarded-For": "203.0.113.9, 198.51.100.7"}})
	want(t, "client-supplied left-most entry", spoofed.StatusCode, 302)
	real, _ := get(t, s.url+"/checkout/pay", call{ua: "DeployCheck/1", headers: map[string]string{"X-Forwarded-For": "198.51.100.7, 203.0.113.9"}})
	want(t, "right-most entry", real.StatusCode, 200)
	want(t, "right-most diagnostics", real.Header.Get("X-ZipLogger-Protection"), "allowed; trusted_automation")

	// Without TrustProxyHops the header is ignored: the socket address (127.0.0.1) is the client.
	direct := newSite(t, zl.URL, nil)
	r, _ := get(t, direct.url+"/checkout/pay", call{ua: "DeployCheck/1", headers: map[string]string{"X-Forwarded-For": "203.0.113.9"}})
	want(t, "untrusted header", r.StatusCode, 302)
}

func TestMiddlewareTrustedAutomationSecret(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)
	r, _ := get(t, s.url+"/checkout/pay", call{ua: "curl/8.4.0", headers: map[string]string{"X-ZipLogger-Automation": "zla_conformance_secret_value"}})
	want(t, "secret", r.StatusCode, 200)
	want(t, "secret diagnostics", r.Header.Get("X-ZipLogger-Protection"), "allowed; trusted_automation")
	r, _ = get(t, s.url+"/checkout/pay", call{ua: "curl/8.4.0", headers: map[string]string{"X-ZipLogger-Automation": "zla_wrong"}})
	want(t, "wrong secret", r.StatusCode, 302)
}

func TestMiddlewareMonitorNeverBlocks(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)
	r, _ := get(t, s.url+"/account/orders", call{token: conf.Tokens["bot"]})
	want(t, "monitored bot", r.StatusCode, 200)
	want(t, "monitored bot diagnostics", r.Header.Get("X-ZipLogger-Protection"), "would_block; bot")
	r, _ = get(t, s.url+"/account/orders", call{accept: "application/json", ua: "python-requests/2.32"})
	want(t, "monitored unverified", r.StatusCode, 200)
	want(t, "monitored unverified diagnostics", r.Header.Get("X-ZipLogger-Protection"), "would_challenge; unverified")
}

func TestMiddlewareAPIScopeAnswersJSON(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil)
	// Accept: text/html, but the rule's scope is api: JSON, not the block page.
	r, body := get(t, s.url+"/api/orders", call{method: "POST", token: conf.Tokens["bot_weak"]})
	want(t, "api block", r.StatusCode, 403)
	want(t, "api block body", body, `{"error":"automated_traffic_blocked"}`)
	want(t, "api block content type", r.Header.Get("Content-Type"), "application/json; charset=utf-8")
	want(t, "api block cache-control", r.Header.Get("Cache-Control"), "no-store")
	r, _ = get(t, s.url+"/api/orders", call{method: "POST"})
	want(t, "api challenge", r.StatusCode, 401)
	// A page rule challenges a non-GET browser request with JSON too.
	r, _ = get(t, s.url+"/checkout/pay", call{method: "POST"})
	want(t, "page POST challenge", r.StatusCode, 401)
	// Sec-Fetch-Mode: navigate counts as a browser navigation.
	r, _ = get(t, s.url+"/checkout/pay", call{accept: "*/*", headers: map[string]string{"Sec-Fetch-Mode": "navigate"}})
	want(t, "navigate", r.StatusCode, 302)
}

func TestMiddlewarePanicInEvaluationLetsTheRequestThrough(t *testing.T) {
	zl := newFakeZipLogger(t)
	s := newSite(t, zl.URL, nil, func(p *Protection) {
		p.evaluate = func(*Policy, Request, time.Time, bool, string) Decision {
			var m map[string]int
			m["boom"]++ // a nil map write panics
			return Decision{}
		}
	})
	r, body := get(t, s.url+"/checkout/pay", call{token: conf.Tokens["bot"]})
	want(t, "status", r.StatusCode, 200)
	want(t, "body", body, "page /checkout/pay")
	want(t, "no diagnostics", r.Header.Get("X-ZipLogger-Protection"), "")
	errs := s.p.Recorder().RecentErrors()
	if len(errs) == 0 || !strings.HasPrefix(errs[len(errs)-1].Message, "evaluation failed: ") {
		t.Errorf("errors %v", errs)
	}
}

func TestMiddlewareAnotherSpellingOfAPathDoesNotGetAroundARule(t *testing.T) {
	s := newSite(t, newFakeZipLogger(t).URL, nil)
	// The request target goes out as written: http.Client tidies a URL before sending it.
	raw := func(method, target string, headers map[string]string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/", nil)
		r.RequestURI = target
		r.Header.Set("User-Agent", testUA)
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		s.p.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})).ServeHTTP(w, r)
		return w
	}
	for _, target := range []string{"/checkout%2Fpay", "/assets/..%2Fcheckout%2Fpay", "/checkout;x=1/pay", "/health/../checkout/pay",
		"/health/..%2fcheckout/pay", "/assets/" + strings.Repeat("a", 2100)} {
		if w := raw("GET", target, nil); w.Code != 401 && w.Code != 403 {
			t.Errorf("%.60s: %d", target, w.Code)
		}
	}
	want(t, "always allowed", raw("GET", "/health", nil).Header().Get("X-ZipLogger-Protection"), "")
	want(t, "excluded", raw("GET", "/assets/app.js", nil).Header().Get("X-ZipLogger-Protection"), "allowed; excluded")
	want(t, "file type by POST", raw("POST", "/checkout/pay.js", nil).Code, 401)
	want(t, "plain POST", raw("POST", "/reports/q4", nil).Code, 200)
	want(t, "method override", raw("POST", "/reports/q4", map[string]string{"X-HTTP-Method-Override": "GET"}).Code, 401)
}

func TestCrawlerDNSFailureIsAskedAgainAfterAMinute(t *testing.T) {
	now, calls, down := confNow(), 0, true
	v := &CrawlerVerifier{
		Now: func() time.Time { return now },
		Reverse: func(context.Context, string) ([]string, error) {
			calls++
			if down {
				return nil, errors.New("resolver down")
			}
			return []string{"crawl.googlebot.com."}, nil
		},
		Lookup: func(context.Context, string) ([]string, error) { return []string{"66.249.66.1"}, nil },
	}
	ua := "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
	want(t, "down", v.Verify(context.Background(), ua, "66.249.66.1"), "")
	down = false
	want(t, "remembered", v.Verify(context.Background(), ua, "66.249.66.1"), "")
	want(t, "lookups", calls, 1)
	now = now.Add(61 * time.Second)
	want(t, "asked again", v.Verify(context.Background(), ua, "66.249.66.1"), "search_engine")
}

func TestMiddlewareApplicationPanicIsNotSwallowed(t *testing.T) {
	p, err := New(Options{Logger: quietLogger()})
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	h := p.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		calls++
		panic("app")
	}))
	func() {
		defer func() {
			if recover() == nil {
				t.Error("the application's panic was swallowed")
			}
		}()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
	}()
	want(t, "handler calls", calls, 1)
}

func TestMiddlewareVerifiesCrawlersOnlyWhereARuleAllowsThem(t *testing.T) {
	zl := newFakeZipLogger(t)
	var lookups int
	var mu sync.Mutex
	verifier := &CrawlerVerifier{
		Now: confNow,
		Reverse: func(context.Context, string) ([]string, error) {
			mu.Lock()
			lookups++
			mu.Unlock()
			return []string{"crawl-127-0-0-1.googlebot.com."}, nil
		},
		Lookup: func(context.Context, string) ([]string, error) { return []string{"127.0.0.1"}, nil },
	}
	s := newSite(t, zl.URL, func(o *Options) {
		o.DisableCrawlerVerification = false
		o.CrawlerVerifier = verifier
	})
	googlebot := "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
	r, _ := get(t, s.url+"/account/orders", call{ua: googlebot})
	want(t, "verified crawler", r.Header.Get("X-ZipLogger-Protection"), "allowed; verified_crawler")
	// /checkout has no allowCategories: no DNS, and a claimed Googlebot is just unverified.
	r, _ = get(t, s.url+"/checkout/pay", call{ua: googlebot})
	want(t, "no allowCategories", r.StatusCode, 302)
	count := func() int { mu.Lock(); defer mu.Unlock(); return lookups }
	want(t, "dns lookups", count(), 1)
	// Cached.
	get(t, s.url+"/account/orders", call{ua: googlebot})
	want(t, "dns lookups after a cached answer", count(), 1)
}

func TestNewRejectsInvalidOptions(t *testing.T) {
	if _, err := New(Options{FailModeWithoutPolicy: "shut"}); err == nil {
		t.Error("FailModeWithoutPolicy shut accepted")
	}
	if _, err := New(Options{TrustProxyHops: -1}); err == nil {
		t.Error("negative TrustProxyHops accepted")
	}
}

func TestPolicyFreshnessCountsFromWhenTheFetchStarted(t *testing.T) {
	zl := newFakeZipLogger(t)
	var mu sync.Mutex
	clock := confNow()
	now := func() time.Time { mu.Lock(); defer mu.Unlock(); return clock }
	advance := func(d time.Duration) { mu.Lock(); clock = clock.Add(d); mu.Unlock() }
	slow := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		advance(170 * time.Second) // the answer arrives 170 s after it was asked for
		return http.DefaultTransport.RoundTrip(r)
	})}
	s := newSite(t, zl.URL, func(o *Options) { o.Now = now; o.HTTPClient = slow })
	// Asked at T, answered at T+170: 170 s old, inside the 180 s window ...
	want(t, "fresh", s.p.Client().VerificationAvailable(), true)
	// ... and 20 s later it is 190 s old, even though the answer only arrived 20 s ago.
	advance(20 * time.Second)
	want(t, "stale", s.p.Client().VerificationAvailable(), false)
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
