package botprotection

import (
	"sync"
	"time"
)

const (
	maxCounters = 5000
	maxSamples  = 200
	maxErrors   = 20
)

// Counter is one aggregated decision count: rule, minute, outcome and reason.
type Counter struct {
	RuleID  string `json:"ruleId"`
	Minute  string `json:"minute"`
	Outcome string `json:"outcome"`
	Reason  string `json:"reason"`
	Count   int64  `json:"count"`
}

// Sample is one recorded decision that was not a plain allow. It never carries the token.
type Sample struct {
	RuleID         string   `json:"ruleId"`
	At             string   `json:"at"`
	Method         string   `json:"method"`
	Path           string   `json:"path"`
	Outcome        string   `json:"outcome"`
	Reason         string   `json:"reason"`
	SessionID      *string  `json:"sessionId"`
	Classification *string  `json:"classification"`
	HumanScore     *float64 `json:"humanScore"`
}

// ErrorEntry is one problem the middleware ran into, reported so it is visible in ZipLogger.
type ErrorEntry struct {
	At      string `json:"at"`
	Message string `json:"message"`
}

// Report is what the middleware posts to /bot/v1/report.
type Report struct {
	Counters      []Counter        `json:"counters"`
	Samples       []Sample         `json:"samples"`
	Tokens        map[string]int64 `json:"tokens"`
	Errors        []ErrorEntry     `json:"errors"`
	InstanceID    string           `json:"instanceId"`
	Kind          string           `json:"kind"`
	Version       string           `json:"version"`
	Host          string           `json:"host"`
	PolicyVersion int64            `json:"policyVersion"`
}

type counterKey struct {
	ruleID  string
	minute  int64
	outcome string
	reason  string
}

// DecisionRecorder aggregates decisions between reports: counters keyed by rule, minute, outcome and
// reason (at most 5000 keys), up to 200 samples, token status buckets and the last 20 errors.
// Safe for concurrent use.
type DecisionRecorder struct {
	mu           sync.Mutex
	counters     map[counterKey]int64
	order        []counterKey
	samples      []Sample
	tokens       map[string]int64
	errors       []ErrorEntry
	unsentErrors []ErrorEntry
}

// NewDecisionRecorder returns an empty recorder.
func NewDecisionRecorder() *DecisionRecorder {
	r := &DecisionRecorder{errors: []ErrorEntry{}, unsentErrors: []ErrorEntry{}}
	r.reset()
	return r
}

func (r *DecisionRecorder) reset() {
	r.counters = map[counterKey]int64{}
	r.order = nil
	r.samples = []Sample{}
	r.tokens = map[string]int64{}
}

func isoMillis(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func truncateRunes(s string, n int) string {
	i := 0
	for pos := range s {
		if i == n {
			return s[:pos]
		}
		i++
	}
	return s
}

func (r *DecisionRecorder) add(k counterKey, n int64) {
	if _, ok := r.counters[k]; ok {
		r.counters[k] += n
		return
	}
	if len(r.counters) < maxCounters {
		r.counters[k] = n
		r.order = append(r.order, k)
	}
}

// Record counts one decision.
func (r *DecisionRecorder) Record(d Decision, method string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	ruleID := ""
	if d.Rule != nil {
		ruleID = d.Rule.ID
	}
	r.add(counterKey{ruleID, floorDiv(now.UnixMilli(), 60000), d.Outcome, d.Reason}, 1)
	if d.Rule != nil {
		bucket := "invalid"
		switch d.TokenStatus {
		case StatusValid:
			bucket = "valid"
		case StatusMissing:
			bucket = "missing"
		case StatusExpired:
			bucket = "expired"
		}
		r.tokens[bucket]++
	}
	if d.Outcome != "allowed" && len(r.samples) < maxSamples {
		s := Sample{
			RuleID: ruleID, At: isoMillis(now), Method: truncateRunes(method, 8), Path: truncateRunes(d.NormalizedPath, 256),
			Outcome: d.Outcome, Reason: d.Reason,
		}
		if c := d.Claims; c != nil {
			session := c.Session
			s.SessionID = &session
			if !c.classificationNull {
				cls := c.Classification
				s.Classification = &cls
			}
			score := c.HumanScore
			s.HumanScore = &score
		}
		r.samples = append(r.samples, s)
	}
}

// Error records a problem (kept: the last 20; reported: up to 20 not yet sent).
func (r *DecisionRecorder) Error(message string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e := ErrorEntry{At: isoMillis(now), Message: truncateRunes(message, 300)}
	r.errors = append(r.errors, e)
	if len(r.errors) > maxErrors {
		r.errors = r.errors[1:]
	}
	r.unsentErrors = append(r.unsentErrors, e)
	if len(r.unsentErrors) > maxErrors {
		r.unsentErrors = r.unsentErrors[1:]
	}
}

// RecentErrors returns the last 20 errors, oldest first.
func (r *DecisionRecorder) RecentErrors() []ErrorEntry {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]ErrorEntry(nil), r.errors...)
}

// Drain returns everything recorded since the last drain and starts over.
func (r *DecisionRecorder) Drain() Report {
	r.mu.Lock()
	defer r.mu.Unlock()
	counters := make([]Counter, 0, len(r.order))
	for _, k := range r.order {
		counters = append(counters, Counter{
			RuleID: k.ruleID, Minute: isoMillis(time.UnixMilli(k.minute * 60000)), Outcome: k.outcome, Reason: k.reason,
			Count: r.counters[k],
		})
	}
	report := Report{Counters: counters, Samples: r.samples, Tokens: r.tokens, Errors: r.unsentErrors}
	r.reset()
	r.unsentErrors = []ErrorEntry{}
	return report
}

// Restore puts a report that could not be delivered back, within the same limits.
func (r *DecisionRecorder) Restore(report Report) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range report.Counters {
		t, err := time.Parse(time.RFC3339Nano, c.Minute)
		if err != nil {
			continue
		}
		r.add(counterKey{c.RuleID, floorDiv(t.UnixMilli(), 60000), c.Outcome, c.Reason}, c.Count)
	}
	room := maxSamples - len(r.samples)
	if room > len(report.Samples) {
		room = len(report.Samples)
	}
	if room > 0 {
		r.samples = append(r.samples, report.Samples[:room]...)
	}
	for k, v := range report.Tokens {
		r.tokens[k] += v
	}
	room = maxErrors - len(r.unsentErrors)
	if room > len(report.Errors) {
		room = len(report.Errors)
	}
	if room > 0 {
		r.unsentErrors = append(r.unsentErrors, report.Errors[:room]...)
	}
}
