package botprotection

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// DefaultEndpoint is the ZipLogger origin used when Options.Endpoint is empty.
const DefaultEndpoint = "https://app.ziplogger.ai"

// DefaultAlwaysAllowPaths are never evaluated unless Options.AlwaysAllowPaths says otherwise.
var DefaultAlwaysAllowPaths = []string{"/health", "/healthz", "/favicon.ico", "/robots.txt"}

const blockPageCSP = "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"

// Options configures New. Only APIKey is needed in production.
type Options struct {
	// APIKey is a workspace key with the `botprotect` scope. Secret: server-side only. Without it the
	// middleware logs a warning and enforces nothing.
	APIKey string
	// Endpoint is the ZipLogger base URL. Default https://app.ziplogger.ai.
	Endpoint string
	// PolicyCachePath is a file for the last good policy, so a restart while ZipLogger is unreachable
	// still enforces it. Written atomically (.tmp + rename).
	PolicyCachePath string
	// FailModeWithoutPolicy is "open" (default) or "closed": what happens before any policy was ever
	// loaded. Closed answers 503 {"error":"verification_unavailable"} with Retry-After: 30.
	FailModeWithoutPolicy string
	// AlwaysAllowPaths are never evaluated. Nil means DefaultAlwaysAllowPaths; an empty, non-nil slice
	// means none.
	AlwaysAllowPaths []string
	// DisableCrawlerVerification turns off the reverse + forward DNS check of declared crawlers
	// (on by default; it only runs when a rule that applies lets some crawler category through).
	DisableCrawlerVerification bool
	// DiagnosticHeaders adds X-ZipLogger-Protection: "<outcome>; <reason>" to responses.
	DiagnosticHeaders bool
	// TrustProxyHops is the number of reverse proxies you control in front of the app. 0 (default): the
	// client IP is the socket address. n > 0: the client IP is read from X-Forwarded-For counting n entries
	// from the RIGHT, and the scheme and host come from X-Forwarded-Proto / X-Forwarded-Host.
	TrustProxyHops int
	// Logger receives warnings and errors. Default slog.Default().
	Logger *slog.Logger

	// HTTPClient is used to talk to ZipLogger (proxies, custom TLS, tests). Each request is bounded at 10 s.
	HTTPClient *http.Client
	// InstanceID identifies this process. Default "<hostname>-<6 hex>".
	InstanceID string
	// Kind is the integration name in reports. Default "go-nethttp".
	Kind string
	// CrawlerVerifier replaces the DNS crawler verifier (tests).
	CrawlerVerifier *CrawlerVerifier
	// Now is the clock (tests). Default time.Now.
	Now func() time.Time
}

// Protection is the Bot Protection middleware and the background policy client behind it.
type Protection struct {
	client      *PolicyClient
	recorder    *DecisionRecorder
	crawlers    *CrawlerVerifier
	logger      *slog.Logger
	now         func() time.Time
	alwaysAllow []string
	failClosed  bool
	verifyBots  bool
	diagnostics bool
	proxyHops   int

	evaluate func(*Policy, Request, time.Time, bool, string) Decision
}

// New creates the middleware and starts fetching the policy in the background (see Ready). It returns an
// error only for an invalid option value; a missing APIKey is logged and the middleware then lets
// everything through, the same as the other ZipLogger integrations.
func New(opts Options) (*Protection, error) {
	switch opts.FailModeWithoutPolicy {
	case "", "open", "closed":
	default:
		return nil, fmt.Errorf("botprotection: FailModeWithoutPolicy must be \"open\" or \"closed\", not %q", opts.FailModeWithoutPolicy)
	}
	if opts.TrustProxyHops < 0 {
		return nil, fmt.Errorf("botprotection: TrustProxyHops must not be negative")
	}
	if opts.Endpoint == "" {
		opts.Endpoint = DefaultEndpoint
	}
	if opts.Kind == "" {
		opts.Kind = "go-nethttp"
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	always := opts.AlwaysAllowPaths
	if always == nil {
		always = DefaultAlwaysAllowPaths
	}
	crawlers := opts.CrawlerVerifier
	if crawlers == nil {
		crawlers = &CrawlerVerifier{Now: now}
	}
	recorder := NewDecisionRecorder()
	p := &Protection{
		client:      newPolicyClient(&opts, recorder, logger, now),
		recorder:    recorder,
		crawlers:    crawlers,
		logger:      logger,
		now:         now,
		alwaysAllow: append([]string(nil), always...),
		failClosed:  opts.FailModeWithoutPolicy == "closed",
		verifyBots:  !opts.DisableCrawlerVerification,
		diagnostics: opts.DiagnosticHeaders,
		proxyHops:   opts.TrustProxyHops,
		evaluate:    Evaluate,
	}
	if !p.client.Configured() {
		logger.Warn("ZipLogger Bot Protection is not configured (APIKey); no rule is enforced.")
	}
	p.client.start()
	return p, nil
}

// Client is the policy client (policy in force, reachability, manual refresh and report).
func (p *Protection) Client() *PolicyClient { return p.client }

// Recorder is the decision recorder (counters and samples waiting for the next report).
func (p *Protection) Recorder() *DecisionRecorder { return p.recorder }

// Ready is closed once the first policy fetch has finished, successfully or not. Waiting on it before
// serving is optional: until then the FailModeWithoutPolicy (or a cached policy) applies.
func (p *Protection) Ready() <-chan struct{} { return p.client.Ready() }

// Close stops the background polling and sends a last report, bounded by ctx. Idempotent.
func (p *Protection) Close(ctx context.Context) error { return p.client.Close(ctx) }

type decisionKey struct{}

// DecisionFromContext returns the decision the middleware made for this request, if it made one.
func DecisionFromContext(ctx context.Context) (*Decision, bool) {
	d, ok := ctx.Value(decisionKey{}).(*Decision)
	return d, ok
}

// ---------------------------------------------------------------------------------------------
// The middleware

const (
	verdictNext = iota
	verdictWrite
)

type verdict struct {
	kind     int
	status   int
	headers  [][2]string
	body     []byte
	decision *Decision
}

// Middleware wraps a handler. It works with net/http, chi (r.Use(p.Middleware)), gorilla/mux
// (r.Use(p.Middleware)) and anything else that accepts func(http.Handler) http.Handler.
func (p *Protection) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v := p.decide(r)
		if v.decision != nil {
			if p.diagnostics {
				w.Header().Set("X-ZipLogger-Protection", v.decision.Outcome+"; "+v.decision.Reason)
			}
			r = r.WithContext(context.WithValue(r.Context(), decisionKey{}, v.decision))
		}
		if v.kind == verdictNext {
			// Outside every recover: a panic in the application's own handler is not ours to swallow.
			next.ServeHTTP(w, r)
			return
		}
		h := w.Header()
		for _, kv := range v.headers {
			if kv[0] == "Set-Cookie" {
				h.Add(kv[0], kv[1])
			} else {
				h.Set(kv[0], kv[1])
			}
		}
		w.WriteHeader(v.status)
		if len(v.body) > 0 {
			_, _ = w.Write(v.body)
		}
	})
}

func jsonVerdict(status int, body map[string]string, extra ...[2]string) verdict {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(body)
	headers := [][2]string{{"Content-Type", "application/json; charset=utf-8"}, {"Cache-Control", "no-store"}}
	headers = append(headers, extra...)
	return verdict{kind: verdictWrite, status: status, headers: headers, body: bytes.TrimRight(buf.Bytes(), "\n")}
}

func redirectVerdict(location string, extra ...[2]string) verdict {
	headers := append([][2]string{{"Location", location}, {"Cache-Control", "no-store"}}, extra...)
	return verdict{kind: verdictWrite, status: http.StatusFound, headers: headers}
}

func (p *Protection) decide(r *http.Request) (v verdict) {
	defer func() {
		if e := recover(); e != nil {
			p.logger.Error("ZipLogger Bot Protection failed; the request was allowed.", "panic", fmt.Sprint(e))
			v = verdict{}
		}
	}()
	policy := p.client.Policy()
	raw := rawTarget(r)
	views := ReadPath(raw)
	if p.alwaysAllowed(views) {
		return verdict{}
	}

	if policy == nil {
		if p.client.Configured() && p.failClosed {
			p.recorder.Error("no protection policy loaded; failing closed", p.now())
			return jsonVerdict(http.StatusServiceUnavailable, map[string]string{"error": "verification_unavailable"}, [2]string{"Retry-After", "30"})
		}
		return verdict{}
	}

	method := strings.ToUpper(r.Method)
	if method == "" {
		method = "GET"
	}

	// Returning from the verification page: move the token from the URL into an HttpOnly cookie, reload clean.
	if q := strings.IndexByte(raw, '?'); method == "GET" && q >= 0 {
		params := parseQuery(raw[q+1:])
		want := strings.ToLower(policy.TokenParam)
		var values []string
		rest := params[:0:0]
		for _, kv := range params {
			if strings.ToLower(kv[0]) == want {
				values = append(values, kv[1])
			} else {
				rest = append(rest, kv)
			}
		}
		if len(values) == 1 {
			var headers [][2]string
			res := ValidateToken(values[0], policy, r.Header.Get("User-Agent"), nil, p.now())
			// Only a human token is handed over in a link (the verification page issues nothing else); accepting a bot
			// token here would let anyone lock a visitor out by sending them a link carrying one.
			if res.Status == StatusValid && res.Claims != nil && res.Claims.Classification == "human" {
				maxAge := float64(res.Claims.ExpiresAt) - float64(floorDiv(p.now().UnixMilli(), 1000))
				if maxAge < 1 {
					maxAge = 1
				}
				secure := ""
				if p.isSecure(r) {
					secure = "; Secure"
				}
				headers = append(headers, [2]string{"Set-Cookie", policy.CookieName + "=" + values[0] +
					"; Path=/; Max-Age=" + strconv.FormatFloat(maxAge, 'f', 0, 64) + "; HttpOnly; SameSite=Lax" + secure})
			}
			location := safeLocalPath(raw[:q])
			if s := serializeQuery(rest); s != "" {
				location += "?" + s
			}
			return redirectVerdict(location, headers...)
		}
	}

	decision, ok := p.evaluateRequest(r, policy, raw, views, method)
	if !ok {
		return verdict{}
	}
	v = verdict{decision: &decision}

	switch decision.Action {
	case "allow":
		return v
	case "challenge":
		url := p.verifyURL(policy, r)
		if (decision.Rule == nil || decision.Rule.Scope != "api") && wantsHTML(r) && method == "GET" {
			out := redirectVerdict(url)
			out.decision = &decision
			return out
		}
		out := jsonVerdict(http.StatusUnauthorized, map[string]string{"error": "bot_verification_required", "verifyUrl": url},
			[2]string{"WWW-Authenticate", "ZipLogger-Verification"})
		out.decision = &decision
		return out
	case "block":
		if (decision.Rule == nil || decision.Rule.Scope != "api") && wantsHTML(r) && policy.BlockPageHTML != "" {
			page := strings.ReplaceAll(policy.BlockPageHTML, "{{verifyUrl}}", htmlEncode(p.verifyURL(policy, r)))
			return verdict{kind: verdictWrite, status: http.StatusForbidden, decision: &decision, body: []byte(page), headers: [][2]string{
				{"Content-Type", "text/html; charset=utf-8"},
				{"Cache-Control", "no-store"},
				// The block page carries no script; this makes sure nothing injected into it could run.
				{"Content-Security-Policy", blockPageCSP},
				{"X-Content-Type-Options", "nosniff"},
			}}
		}
		out := jsonVerdict(http.StatusForbidden, map[string]string{"error": "automated_traffic_blocked"})
		out.decision = &decision
		return out
	}
	out := jsonVerdict(http.StatusServiceUnavailable, map[string]string{"error": "verification_unavailable"}, [2]string{"Retry-After", "30"})
	out.decision = &decision
	return out
}

func (p *Protection) evaluateRequest(r *http.Request, policy *Policy, raw string, views PathViews, method string) (d Decision, ok bool) {
	defer func() {
		if e := recover(); e != nil {
			// A bug here must not take the site down: let the request through and make the error visible.
			p.logger.Error(fmt.Sprintf("ZipLogger Bot Protection could not evaluate %s; the request was allowed.", raw), "panic", fmt.Sprint(e))
			p.recorder.Error(fmt.Sprintf("evaluation failed: %T", e), p.now())
			ok = false
		}
	}()
	authz := strings.TrimSpace(r.Header.Get(policy.HeaderName))
	fromHeader := authz
	if len(authz) >= 7 && strings.EqualFold(authz[:7], "bearer ") {
		fromHeader = strings.TrimSpace(authz[7:])
	}
	token := fromHeader
	if token == "" {
		token = parseCookies(r)[policy.CookieName]
	}
	userAgent := r.Header.Get("User-Agent")
	req := Request{
		Method: method, Path: raw, UserAgent: userAgent, ClientIP: p.clientIP(r), Token: token,
		AutomationSecret: r.Header.Get(automationHeader), OtherMethods: overriddenMethods(r, method),
	}
	// Session binding applies to a token the SDK sends with its own session (header); a cookie may come from the
	// hosted verification page, whose session is not the one the site's own fetches name in baggage. A header
	// token without a session is refused: the SDK always sends both.
	if fromHeader != "" {
		s := sessionFrom(r)
		req.SessionID = &s
	}
	// DNS only when it can change the outcome: a rule applies here and lets some crawler category through.
	crawlerCategory := ""
	if p.verifyBots {
		if claimed := IdentifyBot(userAgent); claimed != nil && len(claimed.VerifyDomains) > 0 {
			for _, rule := range applicableRules(policy, methodList(method, req.OtherMethods), views) {
				if len(rule.AllowCategories) > 0 {
					// Not cancelled with the request: the answer is cached, so a client hanging up must not turn it negative.
					crawlerCategory = p.crawlers.Verify(context.WithoutCancel(r.Context()), userAgent, req.ClientIP)
					break
				}
			}
		}
	}
	d = p.evaluate(policy, req, p.now(), p.client.VerificationAvailable(), crawlerCategory)
	p.recorder.Record(d, method, p.now())
	return d, true
}

// ---------------------------------------------------------------------------------------------
// Request helpers

// rawTarget is the request target exactly as the client sent it (path and query, still encoded), the
// equivalent of Express's req.originalUrl. Unlike r.URL.Path it is not decoded and it is not changed by
// http.StripPrefix or a router's mount point.
func rawTarget(r *http.Request) string {
	if strings.HasPrefix(r.RequestURI, "/") {
		return r.RequestURI
	}
	if r.URL != nil {
		// Absolute-form targets (proxies) and requests built in code.
		if u := r.URL.RequestURI(); u != "" {
			return u
		}
	}
	return "/"
}

// alwaysAllowed: never evaluated, only when every reading of the path is on the list.
func (p *Protection) alwaysAllowed(views PathViews) bool {
	if views.Truncated {
		return false
	}
	for _, view := range views.All {
		listed := false
		for _, a := range p.alwaysAllow {
			listed = listed || MatchesPattern(a, view)
		}
		if !listed {
			return false
		}
	}
	return true
}

// overriddenMethods is the method a POST asks to be handled as (X-HTTP-Method-Override, read by method-override
// middleware and by many API gateways), so a rule for PUT or DELETE covers it as well.
func overriddenMethods(r *http.Request, method string) []string {
	if method != http.MethodPost {
		return nil
	}
	var out []string
	for _, name := range []string{"X-Http-Method-Override", "X-Http-Method", "X-Method-Override"} {
		for _, m := range strings.Split(strings.Join(r.Header.Values(name), ","), ",") {
			m = strings.TrimSpace(m)
			if m != "" && len(m) <= 16 && strings.Trim(strings.ToUpper(m), "ABCDEFGHIJKLMNOPQRSTUVWXYZ") == "" {
				out = append(out, m)
			}
		}
	}
	return out
}

func wantsHTML(r *http.Request) bool {
	return strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/html") || r.Header.Get("Sec-Fetch-Mode") == "navigate"
}

// sessionFrom is the browser session, from the SDK's header or its W3C baggage entry; "" when absent.
func sessionFrom(r *http.Request) string {
	if direct := strings.TrimSpace(r.Header.Get(sessionHeader)); direct != "" && len(direct) <= 128 {
		return direct
	}
	for _, entry := range strings.Split(strings.Join(r.Header.Values("Baggage"), ", "), ",") {
		kv := strings.Split(strings.SplitN(entry, ";", 2)[0], "=")
		if len(kv) >= 2 && strings.TrimSpace(kv[0]) == "session.id" {
			v, ok := decodeURIComponent(strings.TrimSpace(strings.Join(kv[1:], "=")))
			if !ok {
				return ""
			}
			if n := utf16Len(v); n > 0 && n <= 128 {
				return v
			}
			return ""
		}
	}
	return ""
}

func parseCookies(r *http.Request) map[string]string {
	out := map[string]string{}
	for _, part := range strings.Split(strings.Join(r.Header.Values("Cookie"), "; "), ";") {
		i := strings.IndexByte(part, '=')
		if i <= 0 {
			continue
		}
		k := strings.TrimSpace(part[:i])
		if _, seen := out[k]; seen {
			continue
		}
		v := strings.TrimSpace(part[i+1:])
		if d, ok := decodeURIComponent(v); ok {
			v = d
		}
		out[k] = v
	}
	return out
}

func (p *Protection) isSecure(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if p.proxyHops == 0 {
		return false
	}
	return strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0]) == "https"
}

// clientIP is the socket address unless TrustProxyHops > 0; then X-Forwarded-For is read from the RIGHT:
// each proxy appends the address it received the request from, so the left-most entries are whatever the
// client sent.
func (p *Protection) clientIP(r *http.Request) string {
	remote := r.RemoteAddr
	if host, _, err := net.SplitHostPort(remote); err == nil {
		remote = host
	}
	if p.proxyHops == 0 {
		return remote
	}
	var list []string
	for _, s := range strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",") {
		if s = strings.TrimSpace(s); s != "" {
			list = append(list, s)
		}
	}
	if len(list) == 0 {
		return remote
	}
	i := len(list) - p.proxyHops
	if i < 0 {
		i = 0
	}
	return list[i]
}

func (p *Protection) absoluteURL(r *http.Request) string {
	host := ""
	if p.proxyHops > 0 {
		host = r.Header.Get("X-Forwarded-Host")
	}
	if host == "" {
		host = r.Host
	}
	if host == "" {
		host = "localhost"
	}
	scheme := "http"
	if p.isSecure(r) {
		scheme = "https"
	}
	return scheme + "://" + strings.TrimSpace(strings.Split(host, ",")[0]) + rawTarget(r)
}

func (p *Protection) verifyURL(policy *Policy, r *http.Request) string {
	sep := "?"
	if strings.Contains(policy.VerifyURL, "?") {
		sep = "&"
	}
	return policy.VerifyURL + sep + "return=" + encodeURIComponent(p.absoluteURL(r))
}

// safeLocalPath is a path on this site: leading slashes and backslashes collapse to one, so
// //evil.example cannot redirect off-site.
func safeLocalPath(path string) string { return "/" + strings.TrimLeft(path, "/\\") }

func htmlEncode(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#39;").Replace(s)
}

// ---------------------------------------------------------------------------------------------
// URL encoding the way browsers (and Node) do it

const upperHex = "0123456789ABCDEF"

func fromHexChar(c byte) byte {
	switch {
	case c >= '0' && c <= '9':
		return c - '0'
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10
	default:
		return c - 'A' + 10
	}
}

// percentDecode decodes every valid %XX escape and keeps anything else as it is (URLSearchParams).
func percentDecode(s string) []byte {
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]) {
			out = append(out, fromHexChar(s[i+1])<<4|fromHexChar(s[i+2]))
			i += 2
			continue
		}
		out = append(out, s[i])
	}
	return out
}

// decodeURIComponent fails, like JavaScript's, on a malformed escape or bytes that are not UTF-8.
func decodeURIComponent(s string) (string, bool) {
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && (i+2 >= len(s) || !isHex(s[i+1]) || !isHex(s[i+2])) {
			return "", false
		}
	}
	b := percentDecode(s)
	if !utf8.Valid(b) {
		return "", false
	}
	return string(b), true
}

// parseQuery parses application/x-www-form-urlencoded the way URLSearchParams does: '&'-separated,
// '+' is a space, lenient percent-decoding.
func parseQuery(q string) [][2]string {
	var out [][2]string
	for _, part := range strings.Split(q, "&") {
		if part == "" {
			continue
		}
		name, value := part, ""
		if i := strings.IndexByte(part, '='); i >= 0 {
			name, value = part[:i], part[i+1:]
		}
		out = append(out, [2]string{formDecode(name), formDecode(value)})
	}
	return out
}

func formDecode(s string) string {
	return strings.ToValidUTF8(string(percentDecode(strings.ReplaceAll(s, "+", " "))), "�")
}

func formEncode(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == ' ':
			b.WriteByte('+')
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '*' || c == '-' || c == '.' || c == '_':
			b.WriteByte(c)
		default:
			b.WriteByte('%')
			b.WriteByte(upperHex[c>>4])
			b.WriteByte(upperHex[c&15])
		}
	}
	return b.String()
}

// serializeQuery is URLSearchParams.toString().
func serializeQuery(params [][2]string) string {
	parts := make([]string, 0, len(params))
	for _, kv := range params {
		parts = append(parts, formEncode(kv[0])+"="+formEncode(kv[1]))
	}
	return strings.Join(parts, "&")
}

// encodeURIComponent keeps A-Z a-z 0-9 - _ . ! ~ * ' ( ) and escapes every other byte.
func encodeURIComponent(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
			continue
		}
		b.WriteByte('%')
		b.WriteByte(upperHex[c>>4])
		b.WriteByte(upperHex[c&15])
	}
	return b.String()
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}
