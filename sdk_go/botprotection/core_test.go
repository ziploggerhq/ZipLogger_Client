package botprotection

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestIPv4MappedNetworkNotation(t *testing.T) {
	want(t, "mapped network contains", CIDRContains("::ffff:203.0.113.0/120", "203.0.113.7"), true)
	want(t, "mapped network excludes", CIDRContains("::ffff:203.0.113.0/120", "203.0.114.7"), false)
	want(t, "prefix too long", CIDRContains("10.0.0.0/33", "10.0.0.1"), false)
	want(t, "not an ip", CIDRContains("not-an-ip/8", "10.0.0.1"), false)
	want(t, "mapped address", CIDRContains("10.0.0.0/8", "::ffff:10.1.2.3"), true)
	want(t, "bare address", CIDRContains("10.0.0.1", "10.0.0.1"), true)
	want(t, "ipv6", CIDRContains("2001:db8::/32", "[2001:db8::1]"), true)
	want(t, "zone", CIDRContains("fe80::/10", "fe80::1%eth0"), true)
	want(t, "families differ", CIDRContains("2001:db8::/32", "10.0.0.1"), false)
	want(t, "signed prefix", CIDRContains("10.0.0.0/+8", "10.0.0.1"), false)
	want(t, "three parts", CIDRContains("10.0.0.0/8/1", "10.0.0.1"), false)
}

func TestCrawlerVerificationNeedsReverseAndForwardDNSToAgree(t *testing.T) {
	googlebot := "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
	ctx := context.Background()
	good := &CrawlerVerifier{
		Reverse: func(context.Context, string) ([]string, error) {
			return []string{"crawl-66-249-66-1.googlebot.com."}, nil
		},
		Lookup: func(context.Context, string) ([]string, error) { return []string{"66.249.66.1"}, nil },
	}
	want(t, "good", good.Verify(ctx, googlebot, "66.249.66.1"), "search_engine")
	spoofedPtr := &CrawlerVerifier{
		Reverse: func(context.Context, string) ([]string, error) { return []string{"crawl.googlebot.com.evil.net"}, nil },
		Lookup:  func(context.Context, string) ([]string, error) { return []string{"1.2.3.4"}, nil },
	}
	want(t, "spoofed ptr", spoofedPtr.Verify(ctx, googlebot, "1.2.3.4"), "")
	noForward := &CrawlerVerifier{
		Reverse: func(context.Context, string) ([]string, error) { return []string{"x.googlebot.com"}, nil },
		Lookup:  func(context.Context, string) ([]string, error) { return []string{"9.9.9.9"}, nil },
	}
	want(t, "no forward", noForward.Verify(ctx, googlebot, "1.2.3.4"), "")
	unverifiable := &CrawlerVerifier{
		Reverse: func(context.Context, string) ([]string, error) { t.Error("should not be called"); return nil, nil },
	}
	want(t, "unverifiable", unverifiable.Verify(ctx, "GPTBot/1.0", "1.2.3.4"), "")

	// An IPv4-mapped client address is looked up as IPv4.
	var asked string
	mapped := &CrawlerVerifier{
		Reverse: func(_ context.Context, a string) ([]string, error) {
			asked = a
			return []string{"x.googlebot.com"}, nil
		},
		Lookup: func(context.Context, string) ([]string, error) { return []string{"::ffff:66.249.66.1"}, nil },
	}
	want(t, "mapped", mapped.Verify(ctx, googlebot, "::ffff:66.249.66.1"), "search_engine")
	want(t, "mapped reverse query", asked, "66.249.66.1")

	// A slow resolver times out and the answer is "not verified", cached for 30 minutes.
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	calls := 0
	slow := &CrawlerVerifier{
		Now:     func() time.Time { return now },
		Timeout: 20 * time.Millisecond,
		Reverse: func(c context.Context, _ string) ([]string, error) {
			calls++
			<-c.Done()
			return nil, c.Err()
		},
	}
	want(t, "slow", slow.Verify(ctx, googlebot, "66.249.66.1"), "")
	want(t, "slow cached", slow.Verify(ctx, googlebot, "66.249.66.1"), "")
	want(t, "slow calls", calls, 1)
	now = now.Add(31 * time.Minute)
	slow.Verify(ctx, googlebot, "66.249.66.1")
	want(t, "slow calls after expiry", calls, 2)

	failing := &CrawlerVerifier{
		Reverse: func(context.Context, string) ([]string, error) { return nil, errors.New("nxdomain") },
	}
	want(t, "dns error", failing.Verify(ctx, googlebot, "66.249.66.1"), "")
}

func TestTokenBindingHashMatchesDotNet(t *testing.T) {
	sum := sha256.Sum256(nil)
	want(t, "empty", HashUserAgent(""), base64.RawURLEncoding.EncodeToString(sum[:16]))
}

func TestGetRuleCoversHead(t *testing.T) {
	policy := &Policy{Enabled: true, Rules: []Rule{{ID: "g", Scope: "page", Patterns: []string{"/x/**"}, Methods: []string{"GET"}, Mode: "enforce", Priority: 1}}}
	if r := SelectRule(policy, "HEAD", "/x/1"); r == nil || r.ID != "g" {
		t.Errorf("HEAD: %v", r)
	}
	if r := SelectRule(policy, "POST", "/x/1"); r != nil {
		t.Errorf("POST: %v", r.ID)
	}
	website := &Policy{Enabled: true, Rules: []Rule{{ID: "w", Scope: "website", Mode: "monitor"}}}
	if r := SelectRule(website, "", "/anything"); r == nil || r.ID != "w" {
		t.Error("a website rule without patterns covers /**")
	}
}

func TestWildcardPrefixesMatchLongPathsInLinearTime(t *testing.T) {
	longPath := strings.Repeat("/a", 4000)
	started := time.Now()
	want(t, "api admin", MatchesPattern("/api/*/admin/**", longPath), false)
	want(t, "a a", MatchesPattern("/a/*/a/**", longPath), true)
	want(t, "x y", MatchesPattern("/x*/y/**", "/xa/y"), true)
	want(t, "x y deep", MatchesPattern("/x*/y/**", "/xa/y/z/w"), true)
	want(t, "x yz", MatchesPattern("/x*/y/**", "/xa/yz"), false)
	if d := time.Since(started); d > 500*time.Millisecond {
		t.Errorf("took %v", d)
	}
}

func TestGooglebotIsVerifiedOnlyThroughGooglebotAndGoogle(t *testing.T) {
	g := IdentifyBot("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")
	if g == nil || !reflect.DeepEqual(g.VerifyDomains, []string{"googlebot.com", "google.com"}) {
		t.Errorf("googlebot: %+v", g)
	}
	want(t, "catalogue size", len(bots), 62)
	want(t, "first", bots[0].Name, "Googlebot")
	want(t, "last", bots[len(bots)-1].Name, "libwww-perl")
	want(t, "blank", IdentifyBot("   ") == nil, true)
}

// ---- claim types: Node rejects wrong JSON types, so must we ------------------------------------

type signer struct {
	key    *ecdsa.PrivateKey
	policy *Policy
}

func newSigner(t *testing.T) *signer {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	enc := base64.RawURLEncoding
	x := make([]byte, 32)
	y := make([]byte, 32)
	key.X.FillBytes(x)
	key.Y.FillBytes(y)
	return &signer{key: key, policy: &Policy{
		Tenant: "acme", Site: "zbs_test", Enabled: true,
		Keys: []PublicKey{{Kid: "t-1", X: enc.EncodeToString(x), Y: enc.EncodeToString(y)}},
	}}
}

func (s *signer) sign(t *testing.T, header, claims string) string {
	t.Helper()
	enc := base64.RawURLEncoding
	input := enc.EncodeToString([]byte(header)) + "." + enc.EncodeToString([]byte(claims))
	digest := sha256.Sum256([]byte(input))
	r, sv, err := ecdsa.Sign(rand.Reader, s.key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	sv.FillBytes(sig[32:])
	return input + "." + enc.EncodeToString(sig)
}

func TestClaimTypesAreCheckedLikeNode(t *testing.T) {
	s := newSigner(t)
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	iat, exp := now.Unix()-10, now.Unix()+300
	header := `{"alg":"ES256","typ":"zlbv","kid":"t-1"}`
	base := map[string]any{
		"v": 1, "iss": "ziplogger", "tid": "acme", "site": "zbs_test", "sid": "s1", "cls": "human", "hs": 0.97,
		"uah": HashUserAgent(testUA), "iat": iat, "exp": exp, "jti": "j1",
	}
	claims := func(change func(map[string]any)) string {
		m := map[string]any{}
		for k, v := range base {
			m[k] = v
		}
		change(m)
		b, _ := json.Marshal(m)
		return string(b)
	}
	check := func(name, token, status string) *Claims {
		t.Helper()
		res := ValidateToken(token, s.policy, testUA, strp("s1"), now)
		if res.Status != status {
			t.Errorf("%s: %s, want %s", name, res.Status, status)
		}
		return res.Claims
	}

	c := check("valid", s.sign(t, header, claims(func(map[string]any) {})), StatusValid)
	if c == nil || c.Classification != "human" || c.HumanScore != 0.97 || c.ExpiresAt != exp || c.Category != nil {
		t.Errorf("claims %+v", c)
	}
	check("numeric sid", s.sign(t, header, claims(func(m map[string]any) { m["sid"] = 5 })), StatusMalformed)
	check("fractional iat", s.sign(t, header, claims(func(m map[string]any) { m["iat"] = float64(iat) + 0.5 })), StatusMalformed)
	check("string exp", s.sign(t, header, claims(func(m map[string]any) { m["exp"] = "9999999999" })), StatusMalformed)
	check("null exp", s.sign(t, header, claims(func(m map[string]any) { m["exp"] = nil })), StatusMalformed)
	check("null hs", s.sign(t, header, claims(func(m map[string]any) { m["hs"] = nil })), StatusMalformed)
	check("string hs", s.sign(t, header, claims(func(m map[string]any) { m["hs"] = "1" })), StatusMalformed)
	check("version 2", s.sign(t, header, claims(func(m map[string]any) { m["v"] = 2 })), StatusMalformed)
	check("null issuer", s.sign(t, header, claims(func(m map[string]any) { m["iss"] = nil })), StatusMalformed)
	check("array claims", s.sign(t, header, `[1,2]`), StatusMalformed)
	check("absent v and iss default", s.sign(t, header, claims(func(m map[string]any) { delete(m, "v"); delete(m, "iss") })), StatusValid)
	check("null jti is fine", s.sign(t, header, claims(func(m map[string]any) { m["jti"] = nil })), StatusValid)
	c = check("absent cls is unknown", s.sign(t, header, claims(func(m map[string]any) { delete(m, "cls") })), StatusValid)
	if c == nil || c.Classification != "unknown" {
		t.Errorf("absent cls: %+v", c)
	}
	c = check("category", s.sign(t, header, claims(func(m map[string]any) { m["cat"] = "scraper" })), StatusValid)
	if c == nil || c.Category == nil || *c.Category != "scraper" {
		t.Errorf("category: %+v", c)
	}
	withFloatV := strings.Replace(claims(func(map[string]any) {}), `"v":1`, `"v":1.0`, 1)
	if !strings.Contains(withFloatV, `"v":1.0`) {
		t.Fatal(withFloatV)
	}
	check("integral float is an integer", s.sign(t, header, withFloatV), StatusValid)

	check("numeric kid", s.sign(t, `{"alg":"ES256","typ":"zlbv","kid":7}`, claims(func(map[string]any) {})), StatusMalformed)
	check("no kid", s.sign(t, `{"alg":"ES256","typ":"zlbv"}`, claims(func(map[string]any) {})), StatusUnknownKey)
	check("header array", s.sign(t, `["ES256"]`, claims(func(map[string]any) {})), StatusMalformed)
	check("too long", strings.Repeat("a", 2049), StatusMalformed)
	check("blank", "   ", StatusMissing)
	// A cookie token (no session binding) passes whatever session the claims carry.
	if res := ValidateToken(s.sign(t, header, claims(func(map[string]any) {})), s.policy, testUA, nil, now); res.Status != StatusValid {
		t.Errorf("unbound: %s", res.Status)
	}
	// A key that is not on the curve is a bad signature, never a panic.
	bad := *s.policy
	bad.Keys = []PublicKey{{Kid: "t-1", X: base64.RawURLEncoding.EncodeToString(make([]byte, 32)), Y: base64.RawURLEncoding.EncodeToString(make([]byte, 32))}}
	if res := ValidateToken(s.sign(t, header, claims(func(map[string]any) {})), &bad, testUA, nil, now); res.Status != StatusBadSignature {
		t.Errorf("off-curve key: %s", res.Status)
	}
}

func TestRecorderLimitsDrainAndRestore(t *testing.T) {
	r := NewDecisionRecorder()
	now := time.Date(2026, 12, 15, 12, 0, 30, 0, time.UTC)
	rule := &Rule{ID: "r"}
	for i := 0; i < 250; i++ {
		r.Record(Decision{Rule: rule, Outcome: "challenged", Reason: "unverified", TokenStatus: StatusMissing, NormalizedPath: "/x"}, "GET", now)
	}
	for i := 0; i < 5100; i++ {
		r.Record(Decision{Outcome: "allowed", Reason: "no_rule", TokenStatus: StatusMissing, NormalizedPath: "/"}, "GET", now.Add(time.Duration(i)*time.Minute))
	}
	for i := 0; i < 25; i++ {
		r.Error(strings.Repeat("e", 400), now)
	}
	want(t, "recent errors", len(r.RecentErrors()), 20)
	want(t, "error length", len(r.RecentErrors()[0].Message), 300)
	rep := r.Drain()
	want(t, "counters capped", len(rep.Counters), 5000)
	want(t, "first counter", rep.Counters[0], Counter{RuleID: "r", Minute: "2026-12-15T12:00:00.000Z", Outcome: "challenged", Reason: "unverified", Count: 250})
	want(t, "samples capped", len(rep.Samples), 200)
	want(t, "missing bucket", rep.Tokens["missing"], int64(250))
	want(t, "unsent errors", len(rep.Errors), 20)
	want(t, "sample at", rep.Samples[0].At, "2026-12-15T12:00:30.000Z")
	if rep.Samples[0].SessionID != nil || rep.Samples[0].HumanScore != nil {
		t.Error("a sample without claims carries claim values")
	}
	empty := r.Drain()
	want(t, "drained", len(empty.Counters)+len(empty.Samples)+len(empty.Errors), 0)
	b, _ := json.Marshal(empty)
	want(t, "empty report json", string(b), `{"counters":[],"samples":[],"tokens":{},"errors":[],"instanceId":"","kind":"","version":"","host":"","policyVersion":0}`)

	r.Record(Decision{Rule: rule, Outcome: "challenged", Reason: "unverified", TokenStatus: StatusMissing, NormalizedPath: "/x"}, "GET", now)
	r.Restore(rep)
	again := r.Drain()
	want(t, "restored counters", len(again.Counters), 5000)
	want(t, "merged count", again.Counters[0].Count, int64(251))
	want(t, "restored samples", len(again.Samples), 200)
	want(t, "restored errors", len(again.Errors), 20)
}
