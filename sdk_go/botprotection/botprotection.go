// Package botprotection is ZipLogger Bot Protection for Go servers (net/http, chi, gorilla/mux, and
// anything else that takes a func(http.Handler) http.Handler middleware).
//
// The decision is local: a short-lived verification token (ES256 JWS) issued by ZipLogger is checked
// against the public keys in the site's protection policy, which this package downloads with a secret
// `botprotect` API key and keeps current. Nothing on the request path waits on ZipLogger.
//
// The rules (path normalisation, pattern matching, rule priority, token validation, the decision) are
// the same as the Node.js, ASP.NET Core and WordPress implementations;
// testdata/bot-protection-conformance.json pins them across all of them.
//
// Standard library only.
package botprotection

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"math/big"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Version is the library version sent with every report.
const Version = "0.5.0"

const (
	policyFormat     = 1
	tokenIssuer      = "ziplogger"
	tokenType        = "zlbv"
	skewSeconds      = 60
	maxTokenLength   = 2048
	sessionHeader    = "X-ZipLogger-Session"
	automationHeader = "X-ZipLogger-Automation"
)

// Token statuses returned by ValidateToken.
const (
	StatusMissing      = "missing"
	StatusValid        = "valid"
	StatusMalformed    = "malformed"
	StatusBadSignature = "bad_signature"
	StatusUnknownKey   = "unknown_key"
	StatusExpired      = "expired"
	StatusNotYetValid  = "not_yet_valid"
	StatusWrongTenant  = "wrong_tenant"
	StatusWrongSite    = "wrong_site"
	StatusWrongSession = "wrong_session"
	StatusWrongBrowser = "wrong_browser"
	StatusRevoked      = "revoked"
)

// ---------------------------------------------------------------------------------------------
// Policy

// Policy is a site's protection policy as ZipLogger publishes it at /bot/v1/policy.
// A Policy is never modified after it is loaded.
type Policy struct {
	Format            int                 `json:"format"`
	Version           int64               `json:"version"`
	GeneratedAt       string              `json:"generatedAt,omitempty"`
	Tenant            string              `json:"tenant"`
	Site              string              `json:"site"`
	Enabled           bool                `json:"enabled"`
	VerifyURL         string              `json:"verifyUrl"`
	CookieName        string              `json:"cookieName"`
	HeaderName        string              `json:"headerName"`
	TokenParam        string              `json:"tokenParam"`
	Keys              []PublicKey         `json:"keys"`
	RevokedBefore     string              `json:"revokedBefore,omitempty"`
	RevokedTokenIDs   []string            `json:"revokedTokenIds"`
	Exclusions        []string            `json:"exclusions"`
	TrustedAutomation []TrustedAutomation `json:"trustedAutomation"`
	Rules             []Rule              `json:"rules"`
	BlockPageHTML     string              `json:"blockPageHtml"`
	// Nil means "not in the policy": the defaults (30 s, 60 s) apply. Zero is a value and is clamped.
	RefreshSeconds *float64 `json:"refreshSeconds,omitempty"`
	ReportSeconds  *float64 `json:"reportSeconds,omitempty"`
	// Zero means the default, 180 s.
	UnavailableAfterSeconds float64 `json:"unavailableAfterSeconds,omitempty"`
}

// PublicKey is one ES256 (P-256) verification key, JWK coordinates base64url-encoded.
type PublicKey struct {
	Kid string `json:"kid"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

// TrustedAutomation lets the site's own automation through: by secret (X-ZipLogger-Automation, compared
// by SHA-256) or by network plus an optional user agent fragment.
type TrustedAutomation struct {
	Name              string   `json:"name"`
	SecretHash        string   `json:"secretHash"`
	CIDRs             []string `json:"cidrs"`
	UserAgentContains string   `json:"userAgentContains"`
}

// Rule is one protection rule.
type Rule struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	Scope           string   `json:"scope"` // page | api | website
	Patterns        []string `json:"patterns"`
	Exclusions      []string `json:"exclusions"`
	Methods         []string `json:"methods"`
	Mode            string   `json:"mode"` // disabled | monitor | enforce
	HumanThreshold  float64  `json:"humanThreshold"`
	BotThreshold    float64  `json:"botThreshold"`
	UnknownPolicy   string   `json:"unknownPolicy"` // allow | challenge | block
	FailMode        string   `json:"failMode"`      // open | closed
	AllowCategories []string `json:"allowCategories"`
	Priority        float64  `json:"priority"`
	Order           float64  `json:"order"`
}

// ParsePolicy decodes a policy document and checks it is a format this version understands.
func ParsePolicy(data []byte) (*Policy, error) {
	var p Policy
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, err
	}
	if p.Format != policyFormat || p.Site == "" {
		return nil, errors.New("not a policy this version understands")
	}
	return &p, nil
}

// ---------------------------------------------------------------------------------------------
// Paths and patterns

// MaxPathLength is how much of a path is read (query string not counted). A longer one is not matched against
// patterns: it is never excluded and every rule applies to it.
const MaxPathLength = 2048

const hexDigits = "0123456789abcdef"

func isHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func lowerASCII(c byte) byte {
	if c >= 'A' && c <= 'Z' {
		return c + ('a' - 'A')
	}
	return c
}

func isControl(c byte) bool { return c < 0x20 || c == 0x7f }

// escapeAt is the byte written as a percent-escape at s[i:].
func escapeAt(s string, i int) (byte, bool) {
	if i+2 >= len(s) || s[i] != '%' || !isHex(s[i+1]) || !isHex(s[i+2]) {
		return 0, false
	}
	v, _ := strconv.ParseUint(s[i+1:i+3], 16, 8)
	return byte(v), true
}

// decodePath percent-decodes and lower-cases ASCII letters. Stays an escape (lower-case hex): a byte sequence that is
// not valid UTF-8, `%2F %5C %25` when keepSeparators, and `%2A` (a star is the wildcard only when written bare in a
// pattern; in a path it is `%2a`). A control character becomes an escape, or is dropped.
func decodePath(s string, keepSeparators, keepControls, isPattern bool) string {
	var b strings.Builder
	b.Grow(len(s))
	escape := func(c byte) {
		b.WriteByte('%')
		b.WriteByte(hexDigits[c>>4])
		b.WriteByte(hexDigits[c&15])
	}
	for i := 0; i < len(s); {
		c, escaped := escapeAt(s, i)
		if !escaped {
			c = s[i]
			i++
			switch {
			case isControl(c):
				if keepControls {
					escape(c)
				}
			case c == '*' && !isPattern:
				escape(c)
			default:
				b.WriteByte(lowerASCII(c))
			}
			continue
		}
		if c < utf8.RuneSelf {
			i += 3
			switch {
			case isControl(c):
				if keepControls {
					escape(c)
				}
			case c == '*' || (keepSeparators && (c == '/' || c == '\\' || c == '%')):
				escape(c)
			default:
				b.WriteByte(lowerASCII(c))
			}
			continue
		}
		// A UTF-8 sequence written as consecutive escapes becomes its character; anything else stays as it is.
		seq := make([]byte, 0, utf8.UTFMax)
		for k := i; len(seq) < utf8.UTFMax; k += 3 {
			next, ok := escapeAt(s, k)
			if !ok {
				break
			}
			seq = append(seq, next)
		}
		if r, size := utf8.DecodeRune(seq); r != utf8.RuneError || size > 1 {
			b.WriteRune(r)
			i += 3 * size
			continue
		}
		escape(c)
		i += 3
	}
	return b.String()
}

// PathViews are the readings of one request's path.
type PathViews struct {
	// All is every distinct reading, the canonical one first. Never empty.
	All []string
	// Truncated: the path was longer than MaxPathLength. No exclusion applies to it and every rule does.
	Truncated bool
}

// stripOrigin removes scheme://authority from an absolute-form request target. What is left starts with a slash.
func stripOrigin(target string) string {
	isLetter := func(c byte) bool { c = lowerASCII(c); return c >= 'a' && c <= 'z' }
	if target != "" && isLetter(target[0]) {
		i := 1
		for i < len(target) && (isLetter(target[i]) || (target[i] >= '0' && target[i] <= '9') || strings.IndexByte("+-.", target[i]) >= 0) {
			i++
		}
		if strings.HasPrefix(target[i:], "://") {
			target = target[i+3:]
			if end := strings.IndexAny(target, "/?#\\"); end >= 0 {
				target = target[end:]
			} else {
				target = ""
			}
		}
	}
	if target == "" || (target[0] != '/' && target[0] != '\\') {
		return "/" + target
	}
	return target
}

func pathView(path string, cutFragment, keepParameters, backslashSeparates, resolveDots, keepSeparators, keepControls bool) string {
	if cutFragment {
		path, _, _ = strings.Cut(path, "#")
	}
	text := decodePath(path, keepSeparators, keepControls, false)
	if backslashSeparates {
		text = strings.ReplaceAll(text, "\\", "/")
	}
	segments := make([]string, 0, 8)
	for _, seg := range strings.Split(text, "/") {
		if !keepParameters {
			seg, _, _ = strings.Cut(seg, ";")
		}
		if seg == "" || (resolveDots && seg == ".") {
			continue
		}
		if resolveDots && seg == ".." {
			if len(segments) > 0 {
				segments = segments[:len(segments)-1]
			}
			continue
		}
		segments = append(segments, seg)
	}
	return "/" + strings.Join(segments, "/")
}

// ReadPath returns every distinct reading of a request's path, the canonical one first.
//
// The middleware cannot know how the application's router reads an unusual path: whether `%2F` separates segments,
// whether `..` is resolved, whether `;x=1` is dropped, whether `\` is a slash, whether `#` ends the path. Each choice is
// a reading. A rule applies when it matches any reading; an exclusion only when it covers every one, so writing a path
// differently can only bring a request under more protection. An ordinary path has one reading. Each target is the
// request target or path as some layer saw it; pass the raw target (r.RequestURI), not only the decoded r.URL.Path.
func ReadPath(targets ...string) PathViews {
	var out PathViews
	both, once := []bool{true, false}, []bool{true}
	for _, target := range targets {
		path, _, _ := strings.Cut(stripOrigin(target), "?")
		if len(path) > MaxPathLength {
			out.Truncated = true
			path = path[:MaxPathLength]
		}
		// A choice is only tried when the path has the character it is about: otherwise both give the same reading.
		when := func(present func(byte) bool) []bool {
			for i := 0; i < len(path); i++ {
				c, ok := escapeAt(path, i)
				if present(path[i]) || (ok && present(c)) {
					return both
				}
			}
			return once
		}
		is := func(want byte) []bool { return when(func(c byte) bool { return c == want }) }
		decoding := once
		for i := range path {
			if c, ok := escapeAt(path, i); ok && (c == '/' || c == '\\' || c == '%') {
				decoding = both
				break
			}
		}
		fragment := once
		if strings.Contains(path, "#") {
			fragment = both
		}
		parameters, backslash, dots, controls := is(';'), is('\\'), is('.'), when(isControl)
		for _, a := range fragment {
			for _, b := range parameters {
				for _, c := range backslash {
					for _, d := range dots {
						for _, e := range decoding {
							for _, f := range controls {
								if v := pathView(path, a, b, c, d, e, f); !containsString(out.All, v) {
									out.All = append(out.All, v)
								}
							}
						}
					}
				}
			}
		}
	}
	if len(out.All) == 0 {
		out.All = []string{"/"}
	}
	return out
}

// NormalizePath is the canonical reading of a path: what is recorded and reported. Never empty.
func NormalizePath(path string) string { return ReadPath(path).All[0] }

// IsFileType reports whether a pattern names a file type (`/**.js`, `/static/*.css`): its last segment is only wildcards
// and extensions. As an exclusion it covers fetching such a file (GET, HEAD) and nothing else.
func IsFileType(pattern string) bool {
	last := pattern[strings.LastIndexByte(pattern, '/')+1:]
	extensions := strings.TrimLeft(last, "*")
	if len(extensions) == len(last) || extensions == "" || extensions[0] != '.' {
		return false
	}
	for _, ext := range strings.Split(extensions[1:], ".") {
		if ext == "" {
			return false
		}
		for i := 0; i < len(ext); i++ {
			if c := lowerASCII(ext[i]); (c < 'a' || c > 'z') && (c < '0' || c > '9') {
				return false
			}
		}
	}
	return true
}

// excluded reports whether an exclusion covers one reading. methods: every method the request may be handled as.
func excluded(exclusions, methods []string, view string) bool {
	reads := true
	for _, m := range methods {
		reads = reads && (m == "GET" || m == "HEAD")
	}
	for _, x := range exclusions {
		if (reads || !IsFileType(x)) && MatchesPattern(x, view) {
			return true
		}
	}
	return false
}

const (
	tokAny  = -2 // **
	tokStar = -1 // *
)

func tokenize(pattern string) []int {
	tokens := make([]int, 0, len(pattern))
	for i := 0; i < len(pattern); i++ {
		if pattern[i] == '*' {
			if i+1 < len(pattern) && pattern[i+1] == '*' {
				tokens = append(tokens, tokAny)
				i++
			} else {
				tokens = append(tokens, tokStar)
			}
		} else {
			tokens = append(tokens, int(pattern[i]))
		}
	}
	return tokens
}

// globRow: `*` matches anything but `/`, `**` matches anything. Dynamic programming, no backtracking.
// Returns the final row: row[j] says whether the whole pattern matches text[:j].
func globRow(pattern, text string) []bool {
	n := len(text)
	prev := make([]bool, n+1)
	cur := make([]bool, n+1)
	prev[0] = true
	for _, t := range tokenize(pattern) {
		switch t {
		case tokAny:
			for j := 0; j <= n; j++ {
				cur[j] = prev[j] || (j > 0 && cur[j-1])
			}
		case tokStar:
			for j := 0; j <= n; j++ {
				cur[j] = prev[j] || (j > 0 && text[j-1] != '/' && cur[j-1])
			}
		default:
			cur[0] = false
			for j := 1; j <= n; j++ {
				cur[j] = prev[j-1] && int(text[j-1]) == t
			}
		}
		prev, cur = cur, prev
	}
	return prev
}

func glob(pattern, text string) bool { return globRow(pattern, text)[len(text)] }

// globPrefix: the prefix matches a leading run of whole segments. One pass, read at each '/'.
func globPrefix(prefix, path string) bool {
	row := globRow(prefix, path)
	for i := 1; i < len(path); i++ {
		if path[i] == '/' && row[i] {
			return true
		}
	}
	return row[len(path)]
}

// MatchesPattern reports whether one reading of a path (see ReadPath) matches a rule pattern.
// `/x/*` and `/x/**` cover `/x` too.
func MatchesPattern(pattern, normalizedPath string) bool {
	// Compared the way a path is read: escapes decoded, ASCII letters lower-cased.
	p := decodePath(pattern, true, true, true)
	if len(p) > 1 && strings.HasSuffix(p, "/") && !strings.HasSuffix(p, "*/") {
		p = strings.TrimRight(p, "/")
	}
	if strings.HasSuffix(p, "/**") || strings.HasSuffix(p, "/*") {
		prefix := p[:strings.LastIndex(p, "/")]
		if prefix == "" {
			return true
		}
		if !strings.Contains(prefix, "*") {
			return normalizedPath == prefix || strings.HasPrefix(normalizedPath, prefix+"/")
		}
		return glob(prefix, normalizedPath) || globPrefix(prefix, normalizedPath)
	}
	// No wildcard: the pattern is the path. Otherwise the text before the first wildcard and after the last one must be
	// there: most patterns are told apart here, without the full comparison.
	star := strings.IndexByte(p, '*')
	if star < 0 {
		return p == normalizedPath
	}
	tail := p[strings.LastIndexByte(p, '*')+1:]
	if len(normalizedPath) < star+len(tail) || !strings.HasPrefix(normalizedPath, p[:star]) || !strings.HasSuffix(normalizedPath, tail) {
		return false
	}
	return glob(p, normalizedPath)
}

func specificity(pattern string) int {
	n := 0
	for _, c := range pattern {
		if c != '*' {
			n++
		}
	}
	return n
}

// ---------------------------------------------------------------------------------------------
// Declared bots

// Bot is a declared bot: its name, the user agent token that names it, its category and, for
// crawlers that can be verified by DNS, the domains their reverse DNS names end in.
type Bot struct {
	Name          string
	Token         string
	Category      string
	VerifyDomains []string
	lower         string
}

var bots = func() []Bot {
	list := []Bot{
		// Not googleusercontent.com: every Google Cloud VM has a matching *.bc.googleusercontent.com PTR record.
		{"Googlebot", "Googlebot", "search_engine", []string{"googlebot.com", "google.com"}, ""},
		{"Google-InspectionTool", "Google-InspectionTool", "search_engine", []string{"google.com"}, ""},
		{"AdsBot-Google", "AdsBot-Google", "search_engine", []string{"google.com"}, ""},
		{"Bingbot", "bingbot", "search_engine", []string{"search.msn.com"}, ""},
		{"Applebot", "Applebot", "search_engine", []string{"applebot.apple.com"}, ""},
		{"YandexBot", "YandexBot", "search_engine", []string{"yandex.ru", "yandex.net", "yandex.com"}, ""},
		{"Baiduspider", "Baiduspider", "search_engine", []string{"baidu.com", "baidu.jp"}, ""},
		{"Yahoo Slurp", "Slurp", "search_engine", []string{"crawl.yahoo.net"}, ""},
		{"DuckDuckBot", "DuckDuckBot", "search_engine", nil, ""},
		{"PetalBot", "PetalBot", "search_engine", []string{"petalsearch.com"}, ""},
		{"SeznamBot", "SeznamBot", "search_engine", []string{"seznam.cz"}, ""},
		{"GPTBot", "GPTBot", "ai_crawler", nil, ""},
		{"OAI-SearchBot", "OAI-SearchBot", "ai_crawler", nil, ""},
		{"ChatGPT-User", "ChatGPT-User", "ai_crawler", nil, ""},
		{"ClaudeBot", "ClaudeBot", "ai_crawler", nil, ""},
		{"Claude-User", "Claude-User", "ai_crawler", nil, ""},
		{"Claude-SearchBot", "Claude-SearchBot", "ai_crawler", nil, ""},
		{"anthropic-ai", "anthropic-ai", "ai_crawler", nil, ""},
		{"PerplexityBot", "PerplexityBot", "ai_crawler", nil, ""},
		{"Perplexity-User", "Perplexity-User", "ai_crawler", nil, ""},
		{"Amazonbot", "Amazonbot", "ai_crawler", []string{"crawl.amazonbot.amazon"}, ""},
		{"CCBot", "CCBot", "ai_crawler", nil, ""},
		{"Bytespider", "Bytespider", "ai_crawler", nil, ""},
		{"Meta-ExternalAgent", "meta-externalagent", "ai_crawler", nil, ""},
		{"cohere-ai", "cohere-ai", "ai_crawler", nil, ""},
		{"Diffbot", "Diffbot", "ai_crawler", nil, ""},
		{"YouBot", "YouBot", "ai_crawler", nil, ""},
		{"UptimeRobot", "UptimeRobot", "monitoring", nil, ""},
		{"Pingdom", "Pingdom", "monitoring", nil, ""},
		{"StatusCake", "StatusCake", "monitoring", nil, ""},
		{"Site24x7", "Site24x7", "monitoring", nil, ""},
		{"Better Stack", "Better Uptime", "monitoring", nil, ""},
		{"Datadog Synthetics", "DatadogSynthetics", "monitoring", nil, ""},
		{"New Relic Synthetics", "NewRelicSynthetics", "monitoring", nil, ""},
		{"Checkly", "Checkly", "monitoring", nil, ""},
		{"ZipLogger Synthetics", "ZipLogger-Synthetics", "monitoring", nil, ""},
		{"Lighthouse", "Lighthouse", "monitoring", nil, ""},
		{"GTmetrix", "GTmetrix", "monitoring", nil, ""},
		{"Facebook preview", "facebookexternalhit", "link_preview", nil, ""},
		{"Twitterbot", "Twitterbot", "link_preview", nil, ""},
		{"LinkedInBot", "LinkedInBot", "link_preview", nil, ""},
		{"Slackbot", "Slackbot", "link_preview", nil, ""},
		{"Discordbot", "Discordbot", "link_preview", nil, ""},
		{"WhatsApp", "WhatsApp/", "link_preview", nil, ""},
		{"TelegramBot", "TelegramBot", "link_preview", nil, ""},
		{"Headless Chrome", "HeadlessChrome", "automated_browser", nil, ""},
		{"PhantomJS", "PhantomJS", "automated_browser", nil, ""},
		{"Scrapy", "Scrapy", "scraper", nil, ""},
		{"curl", "curl/", "scraper", nil, ""},
		{"Wget", "Wget/", "scraper", nil, ""},
		{"python-requests", "python-requests", "scraper", nil, ""},
		{"python-httpx", "python-httpx", "scraper", nil, ""},
		{"aiohttp", "aiohttp", "scraper", nil, ""},
		{"urllib", "Python-urllib", "scraper", nil, ""},
		{"Go http client", "Go-http-client", "scraper", nil, ""},
		{"Java http client", "Java/", "scraper", nil, ""},
		{"Apache HttpClient", "Apache-HttpClient", "scraper", nil, ""},
		{"OkHttp", "okhttp", "scraper", nil, ""},
		{"axios", "axios/", "scraper", nil, ""},
		{"node-fetch", "node-fetch", "scraper", nil, ""},
		{"undici", "undici", "scraper", nil, ""},
		{"libwww-perl", "libwww-perl", "scraper", nil, ""},
	}
	for i := range list {
		list[i].lower = strings.ToLower(list[i].Token)
		if list[i].VerifyDomains == nil {
			list[i].VerifyDomains = []string{}
		}
	}
	return list
}()

// IdentifyBot returns the bot a user agent names, or nil. A user agent is a label, never proof.
func IdentifyBot(userAgent string) *Bot {
	if strings.TrimSpace(userAgent) == "" {
		return nil
	}
	ua := strings.ToLower(userAgent)
	for i := range bots {
		if strings.Contains(ua, bots[i].lower) {
			b := bots[i]
			b.VerifyDomains = append([]string(nil), bots[i].VerifyDomains...)
			return &b
		}
	}
	return nil
}

// ---------------------------------------------------------------------------------------------
// IP networks

// parseIP returns 4 bytes for an IPv4 literal and 16 for an IPv6 one (IPv4-mapped included), or nil.
func parseIP(text string) []byte {
	s := strings.TrimSpace(text)
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") && len(s) >= 2 {
		s = s[1 : len(s)-1]
	}
	if zone := strings.IndexByte(s, '%'); zone >= 0 {
		s = s[:zone]
	}
	a, err := netip.ParseAddr(s)
	if err != nil {
		return nil
	}
	if a.Is4() {
		b := a.As4()
		return b[:]
	}
	b := a.As16()
	return b[:]
}

func toV4IfMapped(b []byte) []byte {
	if len(b) == 16 && b[10] == 0xff && b[11] == 0xff {
		for i := 0; i < 10; i++ {
			if b[i] != 0 {
				return b
			}
		}
		return b[12:]
	}
	return b
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// CIDRContains reports whether ip is inside cidr (IPv4 or IPv6; IPv4-mapped IPv6 compares as IPv4).
// A bare address is a single-address network.
func CIDRContains(cidr, ip string) bool {
	return cidrContainsBytes(cidr, parseIP(ip))
}

func cidrContainsBytes(cidr string, addr []byte) bool {
	if cidr == "" {
		return false
	}
	parts := strings.Split(strings.TrimSpace(cidr), "/")
	network := parseIP(parts[0])
	if network == nil || addr == nil {
		return false
	}
	max := len(network) * 8
	prefix := max
	if len(parts) == 2 {
		if !isDigits(parts[1]) {
			return false
		}
		n, err := strconv.Atoi(parts[1])
		if err != nil || n < 0 || n > max {
			return false
		}
		prefix = n
	} else if len(parts) != 1 {
		return false
	}
	addr = toV4IfMapped(addr)
	if len(network) == 16 && len(toV4IfMapped(network)) == 4 {
		network = toV4IfMapped(network)
		prefix -= 96
		if prefix < 0 {
			prefix = 0
		}
	}
	if len(addr) != len(network) {
		return false
	}
	full := prefix / 8
	for i := 0; i < full; i++ {
		if addr[i] != network[i] {
			return false
		}
	}
	rest := prefix % 8
	if rest == 0 {
		return true
	}
	mask := byte(0xff << (8 - rest))
	return addr[full]&mask == network[full]&mask
}

// ---------------------------------------------------------------------------------------------
// Verification tokens

func fromBase64URL(s string) ([]byte, error) {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return nil, errors.New("bad base64url")
		}
	}
	if len(s)%4 == 1 {
		return nil, errors.New("bad base64url")
	}
	return base64.RawURLEncoding.DecodeString(s)
}

// HashUserAgent is the token's browser binding: the first 16 bytes of SHA-256 of the User-Agent, base64url.
func HashUserAgent(userAgent string) string {
	sum := sha256.Sum256([]byte(userAgent))
	return base64.RawURLEncoding.EncodeToString(sum[:16])
}

// fixedEquals compares in constant time (for equal lengths).
func fixedEquals(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

var (
	keyCacheMu sync.Mutex
	keyCache   = map[string]*ecdsa.PublicKey{}
)

func publicKey(k PublicKey) (*ecdsa.PublicKey, error) {
	id := k.Kid + ":" + k.X + ":" + k.Y
	keyCacheMu.Lock()
	key := keyCache[id]
	keyCacheMu.Unlock()
	if key != nil {
		return key, nil
	}
	x, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(k.X, "="))
	if err != nil {
		return nil, err
	}
	y, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(k.Y, "="))
	if err != nil {
		return nil, err
	}
	if len(x) != 32 || len(y) != 32 {
		return nil, errors.New("not a P-256 key")
	}
	point := make([]byte, 0, 65)
	point = append(point, 4)
	point = append(point, x...)
	point = append(point, y...)
	// Rejects points that are not on the curve.
	if _, err := ecdh.P256().NewPublicKey(point); err != nil {
		return nil, err
	}
	key = &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(x), Y: new(big.Int).SetBytes(y)}
	keyCacheMu.Lock()
	if len(keyCache) > 64 {
		keyCache = map[string]*ecdsa.PublicKey{}
	}
	keyCache[id] = key
	keyCacheMu.Unlock()
	return key, nil
}

// Claims are a verification token's claims.
type Claims struct {
	Version        int64
	Issuer         string
	Tenant         string
	Site           string
	Session        string
	Classification string // human | bot | unknown
	HumanScore     float64
	Category       *string
	UserAgentHash  string
	IssuedAt       int64
	ExpiresAt      int64
	ID             string

	classificationNull bool
	issuedAt           float64
	expiresAt          float64
}

func clampInt64(f float64) int64 {
	if f >= math.MaxInt64 {
		return math.MaxInt64
	}
	if f <= math.MinInt64 {
		return math.MinInt64
	}
	return int64(f)
}

// readClaims checks JSON types the way the Node implementation does: a string claim must be a string
// or null, a numeric claim an integer (never null, never fractional), hs any number.
func readClaims(data []byte) (*Claims, error) {
	var raw any
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	m, ok := raw.(map[string]any)
	if !ok {
		return nil, errors.New("claims")
	}
	type str struct {
		val     string
		present bool
		null    bool
	}
	strs := map[string]str{}
	for _, f := range []string{"iss", "tid", "site", "sid", "cls", "cat", "uah", "jti"} {
		v, present := m[f]
		switch t := v.(type) {
		case nil:
			strs[f] = str{present: present, null: present}
		case string:
			strs[f] = str{val: t, present: true}
		default:
			return nil, errors.New(f)
		}
	}
	ints := map[string]float64{}
	intPresent := map[string]bool{}
	for _, f := range []string{"v", "iat", "exp"} {
		v, present := m[f]
		if !present {
			continue
		}
		n, ok := v.(float64)
		if !ok || math.IsInf(n, 0) || math.IsNaN(n) || n != math.Trunc(n) {
			return nil, errors.New("numbers")
		}
		ints[f] = n
		intPresent[f] = true
	}
	hs := 0.0
	if v, present := m["hs"]; present {
		n, ok := v.(float64)
		if !ok {
			return nil, errors.New("hs")
		}
		hs = n
	}
	c := &Claims{
		Version:        1,
		Issuer:         tokenIssuer,
		Tenant:         strs["tid"].val,
		Site:           strs["site"].val,
		Session:        strs["sid"].val,
		Classification: "unknown",
		HumanScore:     hs,
		UserAgentHash:  strs["uah"].val,
		ID:             strs["jti"].val,
		issuedAt:       ints["iat"],
		expiresAt:      ints["exp"],
	}
	if intPresent["v"] {
		c.Version = clampInt64(ints["v"])
	}
	if s := strs["iss"]; s.present {
		// null is present but not "ziplogger": the token is refused as malformed.
		c.Issuer = s.val
		if s.null {
			c.Issuer = ""
		}
	}
	if s := strs["cls"]; s.present {
		c.Classification = s.val
		c.classificationNull = s.null
	}
	if s := strs["cat"]; s.present && !s.null {
		v := s.val
		c.Category = &v
	}
	c.IssuedAt = clampInt64(c.issuedAt)
	c.ExpiresAt = clampInt64(c.expiresAt)
	return c, nil
}

// TokenResult is ValidateToken's answer. Claims are set once the signature checked out.
type TokenResult struct {
	Status string
	Claims *Claims
}

// parseInstant reads an ISO-8601 instant (RFC 3339; without an offset it is taken as UTC).
func parseInstant(s string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if (a%b != 0) && ((a < 0) != (b < 0)) {
		q--
	}
	return q
}

// ValidateToken validates a verification token against a policy and the request it came with. Never panics
// on any input. sessionID nil means the token is not session-bound (it came from the cookie); anything else,
// "" included, must be the token's own session.
func ValidateToken(token string, policy *Policy, userAgent string, sessionID *string, now time.Time) TokenResult {
	if strings.TrimSpace(token) == "" {
		return TokenResult{Status: StatusMissing}
	}
	if len(token) > maxTokenLength {
		return TokenResult{Status: StatusMalformed}
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return TokenResult{Status: StatusMalformed}
	}
	headerBytes, err := fromBase64URL(parts[0])
	if err != nil {
		return TokenResult{Status: StatusMalformed}
	}
	var rawHeader any
	if err := json.Unmarshal(headerBytes, &rawHeader); err != nil {
		return TokenResult{Status: StatusMalformed}
	}
	header, ok := rawHeader.(map[string]any)
	if !ok {
		return TokenResult{Status: StatusMalformed}
	}
	// Only ES256: "none", HS256 with the public key as a secret and every other confusion stop here.
	if alg, _ := header["alg"].(string); alg != "ES256" {
		return TokenResult{Status: StatusMalformed}
	}
	if typ, _ := header["typ"].(string); typ != tokenType {
		return TokenResult{Status: StatusMalformed}
	}
	kid, hasKid := "", false
	switch v := header["kid"].(type) {
	case nil:
	case string:
		kid, hasKid = v, true
	default:
		return TokenResult{Status: StatusMalformed}
	}

	var key *PublicKey
	if hasKid {
		for i := range policy.Keys {
			if policy.Keys[i].Kid == kid {
				key = &policy.Keys[i]
				break
			}
		}
	}
	if key == nil {
		return TokenResult{Status: StatusUnknownKey}
	}

	signature, err := fromBase64URL(parts[2])
	if err != nil {
		return TokenResult{Status: StatusMalformed}
	}
	if len(signature) != 64 {
		return TokenResult{Status: StatusBadSignature}
	}
	pub, err := publicKey(*key)
	if err != nil {
		return TokenResult{Status: StatusBadSignature}
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(signature[:32])
	s := new(big.Int).SetBytes(signature[32:])
	if !ecdsa.Verify(pub, digest[:], r, s) {
		return TokenResult{Status: StatusBadSignature}
	}

	payload, err := fromBase64URL(parts[1])
	if err != nil {
		return TokenResult{Status: StatusMalformed}
	}
	c, err := readClaims(payload)
	if err != nil {
		return TokenResult{Status: StatusMalformed}
	}
	if c.Issuer != tokenIssuer || c.Version != 1 {
		return TokenResult{Status: StatusMalformed}
	}

	nowSec := float64(floorDiv(now.UnixMilli(), 1000))
	if c.expiresAt+skewSeconds < nowSec {
		return TokenResult{Status: StatusExpired, Claims: c}
	}
	if c.issuedAt-skewSeconds > nowSec {
		return TokenResult{Status: StatusNotYetValid, Claims: c}
	}
	if !fixedEquals(c.Tenant, policy.Tenant) {
		return TokenResult{Status: StatusWrongTenant, Claims: c}
	}
	if !fixedEquals(c.Site, policy.Site) {
		return TokenResult{Status: StatusWrongSite, Claims: c}
	}
	if policy.RevokedBefore != "" {
		if t, ok := parseInstant(policy.RevokedBefore); ok && c.issuedAt < float64(floorDiv(t.UnixMilli(), 1000)) {
			return TokenResult{Status: StatusRevoked, Claims: c}
		}
	}
	for _, id := range policy.RevokedTokenIDs {
		if id == c.ID {
			return TokenResult{Status: StatusRevoked, Claims: c}
		}
	}
	if !fixedEquals(c.UserAgentHash, HashUserAgent(userAgent)) {
		return TokenResult{Status: StatusWrongBrowser, Claims: c}
	}
	if sessionID != nil && !fixedEquals(c.Session, *sessionID) {
		return TokenResult{Status: StatusWrongSession, Claims: c}
	}
	return TokenResult{Status: StatusValid, Claims: c}
}

// ---------------------------------------------------------------------------------------------
// The decision

// Request is what Evaluate looks at.
type Request struct {
	Method string
	Path   string // the raw request target (path and query), not yet decoded
	// OtherPaths are the same request's path as other layers see it. The application may route on any of them, so each
	// is judged too.
	OtherPaths []string
	// OtherMethods are other methods the application may handle the request as (a method override): a rule limited to
	// certain methods applies when it names any of them.
	OtherMethods []string
	UserAgent    string
	ClientIP     string
	Token        string
	// SessionID nil: the token is not session-bound (cookie). Non-nil: it must be the token's session.
	SessionID        *string
	AutomationSecret string
}

// Decision is the outcome for one request.
type Decision struct {
	Action         string // allow | challenge | block | unavailable
	Intended       string // what an enforced rule would have done
	Rule           *Rule  // nil when no rule applied
	Outcome        string // allowed | challenged | blocked | unavailable | would_challenge | would_block
	Reason         string
	TokenStatus    string
	Claims         *Claims
	NormalizedPath string
}

func isActive(r *Rule) bool { return r.Mode == "monitor" || r.Mode == "enforce" }

// methodList is the request's methods, upper-case, the real one first.
func methodList(method string, others []string) []string {
	if method == "" {
		method = "GET"
	}
	list := []string{strings.ToUpper(method)}
	for _, o := range others {
		if u := strings.ToUpper(o); u != "" && !containsString(list, u) {
			list = append(list, u)
		}
	}
	return list
}

// coversMethods reports whether the rule's method list is empty or names one of the request's methods. HEAD is a GET
// without the body (servers route it to GET handlers), so a GET rule covers it too.
func coversMethods(rule *Rule, methods []string) bool {
	for _, x := range rule.Methods {
		u := strings.ToUpper(x)
		if containsString(methods, u) || (u == "GET" && containsString(methods, "HEAD")) {
			return true
		}
	}
	return len(rule.Methods) == 0
}

// SelectRule returns the rule that covers one reading of a path (see ReadPath), or nil: lowest priority, then most
// specific pattern, then the older rule. A GET rule covers HEAD too.
func SelectRule(policy *Policy, method, normalizedPath string) *Rule {
	return selectRule(policy, methodList(method, nil), normalizedPath)
}

func selectRule(policy *Policy, methods []string, normalizedPath string) *Rule {
	var best *Rule
	bestSpecificity := -1
	for i := range policy.Rules {
		rule := &policy.Rules[i]
		if !isActive(rule) || !coversMethods(rule, methods) {
			continue
		}
		spec := -1
		patterns := rule.Patterns
		if rule.Scope == "website" && len(rule.Patterns) == 0 {
			patterns = []string{"/**"}
		}
		for _, p := range patterns {
			if MatchesPattern(p, normalizedPath) {
				if s := specificity(p); s > spec {
					spec = s
				}
			}
		}
		if spec < 0 {
			continue
		}
		if excluded(rule.Exclusions, methods, normalizedPath) {
			continue
		}
		if best == nil || rule.Priority < best.Priority ||
			(rule.Priority == best.Priority && spec > bestSpecificity) ||
			(rule.Priority == best.Priority && spec == bestSpecificity && rule.Order < best.Order) {
			best = rule
			bestSpecificity = spec
		}
	}
	return best
}

func isTrustedAutomation(policy *Policy, req *Request) bool {
	for _, t := range policy.TrustedAutomation {
		if t.SecretHash != "" && req.AutomationSecret != "" {
			sum := sha256.Sum256([]byte(req.AutomationSecret))
			if fixedEquals(hex.EncodeToString(sum[:]), strings.ToLower(t.SecretHash)) {
				return true
			}
		}
		if len(t.CIDRs) > 0 && req.ClientIP != "" {
			addr := parseIP(req.ClientIP)
			inside := false
			for _, c := range t.CIDRs {
				if cidrContainsBytes(c, addr) {
					inside = true
					break
				}
			}
			if inside && (t.UserAgentContains == "" ||
				strings.Contains(strings.ToLower(req.UserAgent), strings.ToLower(t.UserAgentContains))) {
				return true
			}
		}
	}
	return false
}

func unknownAction(r *Rule) string {
	switch r.UnknownPolicy {
	case "allow":
		return "allow"
	case "block":
		return "block"
	}
	return "challenge"
}

func allowDecision(path string, rule *Rule, reason string) Decision {
	return Decision{Action: "allow", Intended: "allow", Rule: rule, Outcome: "allowed", Reason: reason,
		TokenStatus: StatusMissing, NormalizedPath: path}
}

func finish(path string, rule *Rule, intended, reason, status string, claims *Claims) Decision {
	enforce := rule.Mode == "enforce"
	action := "allow"
	if enforce {
		action = intended
	}
	outcome := "allowed"
	switch intended {
	case "block":
		outcome = "would_block"
		if enforce {
			outcome = "blocked"
		}
	case "challenge":
		outcome = "would_challenge"
		if enforce {
			outcome = "challenged"
		}
	case "unavailable":
		outcome = "would_block"
		if enforce {
			outcome = "unavailable"
		}
	}
	return Decision{Action: action, Intended: intended, Rule: rule, Outcome: outcome, Reason: reason,
		TokenStatus: status, Claims: claims, NormalizedPath: path}
}

// reading is what one or more readings of the path come under: a rule, or no rule with the reason.
type reading struct {
	rule   *Rule
	reason string
}

// readings is what each reading of the path comes under, in order (each rule once). A path too long to read comes under
// every rule that covers its methods.
func readings(policy *Policy, methods []string, views PathViews) []reading {
	var list []reading
	if views.Truncated {
		for i := range policy.Rules {
			if rule := &policy.Rules[i]; isActive(rule) && coversMethods(rule, methods) {
				list = append(list, reading{rule: rule})
			}
		}
		if list == nil {
			list = []reading{{reason: "no_rule"}}
		}
		return list
	}
	for _, view := range views.All {
		var found reading
		if excluded(policy.Exclusions, methods, view) {
			found.reason = "excluded"
		} else if found.rule = selectRule(policy, methods, view); found.rule == nil {
			found.reason = "no_rule"
		}
		seen := false
		for _, r := range list {
			seen = seen || r == found
		}
		if !seen {
			list = append(list, found)
		}
	}
	return list
}

// applicableRules are the rules Evaluate would judge the request by (none while protection is off).
func applicableRules(policy *Policy, methods []string, views PathViews) []*Rule {
	if !policy.Enabled {
		return nil
	}
	var rules []*Rule
	for _, r := range readings(policy, methods, views) {
		if r.rule != nil {
			rules = append(rules, r.rule)
		}
	}
	return rules
}

// severity is how strict a verdict is: the higher one wins between two readings of the same path.
func severity(d *Decision) int {
	switch {
	case d.Action == "block" || d.Action == "unavailable":
		return 5
	case d.Action == "challenge":
		return 4
	case d.Outcome == "would_block":
		return 3
	case d.Outcome == "would_challenge":
		return 2
	case d.Rule != nil:
		return 1
	}
	return 0
}

func containsString(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Evaluate decides one request. Pure: the same policy, request, clock and availability always give the
// same answer. Every reading of the path (ReadPath) is judged on its own and the strictest verdict is the answer.
// verifiedCrawlerCategory is the category of a crawler verified by DNS, or "".
func Evaluate(policy *Policy, req Request, now time.Time, verificationAvailable bool, verifiedCrawlerCategory string) Decision {
	views := ReadPath(append([]string{req.Path}, req.OtherPaths...)...)
	path := views.All[0]
	if !policy.Enabled {
		return allowDecision(path, nil, "protection_off")
	}
	var strictest Decision
	for i, r := range readings(policy, methodList(req.Method, req.OtherMethods), views) {
		d := allowDecision(path, nil, r.reason)
		if r.rule != nil {
			d = judge(policy, &req, r.rule, path, now, verificationAvailable, verifiedCrawlerCategory)
		}
		if i == 0 || severity(&d) > severity(&strictest) {
			strictest = d
		}
	}
	return strictest
}

// judge is the verdict of one rule on the request.
func judge(policy *Policy, req *Request, rule *Rule, path string, now time.Time, verificationAvailable bool, verifiedCrawlerCategory string) Decision {
	if isTrustedAutomation(policy, req) {
		return allowDecision(path, rule, "trusted_automation")
	}
	if len(rule.AllowCategories) > 0 && verifiedCrawlerCategory != "" && containsString(rule.AllowCategories, verifiedCrawlerCategory) {
		return allowDecision(path, rule, "verified_crawler")
	}

	res := ValidateToken(req.Token, policy, req.UserAgent, req.SessionID, now)
	var intended, reason string
	if res.Status == StatusValid && res.Claims != nil {
		c := res.Claims
		if c.Classification == "human" && c.HumanScore >= rule.HumanThreshold {
			return finish(path, rule, "allow", "verified_human", res.Status, c)
		}
		if c.Classification == "bot" && 1-c.HumanScore >= rule.BotThreshold {
			return finish(path, rule, "block", "bot", res.Status, c)
		}
		intended = unknownAction(rule)
		reason = "below_threshold"
	} else {
		switch res.Status {
		case StatusMissing:
			reason = "unverified"
		case StatusExpired:
			reason = "expired_token"
		default:
			reason = "invalid_token"
		}
		intended = unknownAction(rule)
	}
	if intended != "allow" && !verificationAvailable {
		if rule.FailMode == "closed" {
			return finish(path, rule, "unavailable", "fail_closed", res.Status, res.Claims)
		}
		return finish(path, rule, "allow", "fail_open", res.Status, res.Claims)
	}
	return finish(path, rule, intended, reason, res.Status, res.Claims)
}
