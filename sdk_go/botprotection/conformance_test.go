package botprotection

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// The shared conformance vectors (the same file as the Node, .NET and WordPress tests), copied byte for byte
// from sdk_node/test/bot-protection-conformance.json.
type vectors struct {
	Now       string            `json:"now"`
	Policy    json.RawMessage   `json:"policy"`
	Tokens    map[string]string `json:"tokens"`
	Normalize []struct {
		Input    string `json:"input"`
		Expected string `json:"expected"`
	} `json:"normalize"`
	Matches []struct {
		Pattern string `json:"pattern"`
		Path    string `json:"path"`
		Matches bool   `json:"matches"`
	} `json:"matches"`
	Views []struct {
		Targets   []*string `json:"targets"`
		Views     []string  `json:"views"`
		Truncated bool      `json:"truncated"`
	} `json:"views"`
	FileTypes []struct {
		Pattern  string `json:"pattern"`
		FileType bool   `json:"fileType"`
	} `json:"fileTypes"`
	Identify []struct {
		UserAgent string  `json:"userAgent"`
		Category  *string `json:"category"`
	} `json:"identify"`
	TokenStatus []struct {
		Name      string  `json:"name"`
		Token     *string `json:"token"`
		UserAgent *string `json:"userAgent"`
		SessionID *string `json:"sessionId"`
		Expected  string  `json:"expected"`
	} `json:"tokenStatus"`
	Decisions []struct {
		Name    string `json:"name"`
		Request struct {
			Method           *string  `json:"method"`
			Path             *string  `json:"path"`
			OtherPaths       []string `json:"otherPaths"`
			OtherMethods     []string `json:"otherMethods"`
			UserAgent        *string  `json:"userAgent"`
			Token            *string  `json:"token"`
			ClientIP         *string  `json:"clientIp"`
			SessionID        *string  `json:"sessionId"`
			AutomationSecret *string  `json:"automationSecret"`
		} `json:"request"`
		VerificationAvailable   *bool   `json:"verificationAvailable"`
		VerifiedCrawlerCategory *string `json:"verifiedCrawlerCategory"`
		Expect                  struct {
			Action  string  `json:"action"`
			Outcome string  `json:"outcome"`
			Reason  string  `json:"reason"`
			Rule    *string `json:"rule"`
		} `json:"expect"`
	} `json:"decisions"`
}

const testUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

var conf = loadVectors()

func loadVectors() *vectors {
	data, err := os.ReadFile(filepath.Join("testdata", "bot-protection-conformance.json"))
	if err != nil {
		panic(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		panic(err)
	}
	return &v
}

func confNow() time.Time {
	t, err := time.Parse(time.RFC3339Nano, conf.Now)
	if err != nil {
		panic(err)
	}
	return t
}

func confPolicy(t *testing.T) *Policy {
	t.Helper()
	p, err := ParsePolicy(conf.Policy)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// tok resolves a token name: a name in the tokens map, else the literal value.
func tok(name *string) string {
	if name == nil {
		return ""
	}
	if v, ok := conf.Tokens[*name]; ok {
		return v
	}
	return *name
}

func str(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func TestConformanceNormalize(t *testing.T) {
	if len(conf.Normalize) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range conf.Normalize {
		if got := NormalizePath(c.Input); got != c.Expected {
			t.Errorf("normalize %q = %q, want %q", c.Input, got, c.Expected)
		}
	}
}

func TestConformanceMatches(t *testing.T) {
	if len(conf.Matches) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range conf.Matches {
		if got := MatchesPattern(c.Pattern, c.Path); got != c.Matches {
			t.Errorf("%s ~ %s = %v, want %v", c.Pattern, c.Path, got, c.Matches)
		}
	}
}

func TestConformanceViews(t *testing.T) {
	if len(conf.Views) == 0 || len(conf.FileTypes) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range conf.Views {
		var targets []string
		for _, x := range c.Targets {
			if x != nil {
				targets = append(targets, *x)
			}
		}
		got := ReadPath(targets...)
		if !reflect.DeepEqual(got.All, c.Views) || got.Truncated != c.Truncated {
			t.Errorf("views %q = %q %v, want %q %v", targets, got.All, got.Truncated, c.Views, c.Truncated)
		}
	}
	for _, c := range conf.FileTypes {
		if got := IsFileType(c.Pattern); got != c.FileType {
			t.Errorf("file type %s = %v, want %v", c.Pattern, got, c.FileType)
		}
	}
}

func TestConformanceIdentify(t *testing.T) {
	if len(conf.Identify) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range conf.Identify {
		got := ""
		if b := IdentifyBot(c.UserAgent); b != nil {
			got = b.Category
		}
		if got != str(c.Category) {
			t.Errorf("identify %q = %q, want %q", c.UserAgent, got, str(c.Category))
		}
	}
}

func TestConformanceTokenStatus(t *testing.T) {
	policy := confPolicy(t)
	if len(conf.TokenStatus) == 0 {
		t.Fatal("no vectors")
	}
	for _, v := range conf.TokenStatus {
		res := ValidateToken(tok(v.Token), policy, str(v.UserAgent), v.SessionID, confNow())
		if res.Status != v.Expected {
			t.Errorf("%s: status %s, want %s", v.Name, res.Status, v.Expected)
		}
	}
}

func TestConformanceDecisions(t *testing.T) {
	policy := confPolicy(t)
	if len(conf.Decisions) == 0 {
		t.Fatal("no vectors")
	}
	for _, v := range conf.Decisions {
		r := v.Request
		available := true
		if v.VerificationAvailable != nil {
			available = *v.VerificationAvailable
		}
		d := Evaluate(policy, Request{
			Method: str(r.Method), Path: str(r.Path), OtherPaths: r.OtherPaths, OtherMethods: r.OtherMethods, UserAgent: str(r.UserAgent), ClientIP: str(r.ClientIP),
			Token: tok(r.Token), SessionID: r.SessionID, AutomationSecret: str(r.AutomationSecret),
		}, confNow(), available, str(v.VerifiedCrawlerCategory))
		ruleID := "-"
		if d.Rule != nil {
			ruleID = d.Rule.ID
		}
		wantRule := "-"
		if v.Expect.Rule != nil {
			wantRule = *v.Expect.Rule
		}
		got := d.Action + " " + d.Outcome + " " + d.Reason + " " + ruleID
		want := v.Expect.Action + " " + v.Expect.Outcome + " " + v.Expect.Reason + " " + wantRule
		if got != want {
			t.Errorf("%s: got %q, want %q", v.Name, got, want)
		}
	}
}
