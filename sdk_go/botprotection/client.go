package botprotection

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	requestTimeout = 10 * time.Second
	maxPolicyBytes = 16 << 20
)

// PolicyClient downloads the protection policy (ETag, If-None-Match), keeps the last good one (in memory
// and, optionally, in a cache file) and posts decision reports. Safe for concurrent use.
type PolicyClient struct {
	apiKey     string
	endpoint   string
	instanceID string
	kind       string
	cachePath  string
	httpClient *http.Client
	logger     *slog.Logger
	recorder   *DecisionRecorder
	now        func() time.Time

	mu          sync.RWMutex
	policy      *Policy
	etag        string
	lastSuccess time.Time
	hasSuccess  bool
	lastReport  time.Time
	lastError   string

	startOnce sync.Once
	closeOnce sync.Once
	stop      chan struct{}
	done      chan struct{}
	ready     chan struct{}
	bgCtx     context.Context
	bgCancel  context.CancelFunc
}

func newPolicyClient(o *Options, recorder *DecisionRecorder, logger *slog.Logger, now func() time.Time) *PolicyClient {
	httpClient := o.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{}
	}
	instanceID := o.InstanceID
	if instanceID == "" {
		host, _ := os.Hostname()
		b := make([]byte, 3)
		_, _ = rand.Read(b)
		instanceID = host + "-" + hex.EncodeToString(b)
	}
	c := &PolicyClient{
		apiKey: o.APIKey, endpoint: o.Endpoint, instanceID: instanceID, kind: o.Kind, cachePath: o.PolicyCachePath,
		httpClient: httpClient, logger: logger, recorder: recorder, now: now,
		stop: make(chan struct{}), done: make(chan struct{}), ready: make(chan struct{}),
	}
	c.lastReport = now()
	c.bgCtx, c.bgCancel = context.WithCancel(context.Background())
	c.loadCache()
	return c
}

// Configured reports whether there is an API key and a usable endpoint.
func (c *PolicyClient) Configured() bool {
	if c.apiKey == "" || strings.HasPrefix(c.apiKey, "__SET_VIA") {
		return false
	}
	u, err := url.Parse(c.endpoint)
	return err == nil && u.Scheme != ""
}

// Policy returns the policy in force, or nil if none was ever loaded.
func (c *PolicyClient) Policy() *Policy {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.policy
}

// SetPolicy replaces the policy in force. fresh marks ZipLogger as reachable now.
func (c *PolicyClient) SetPolicy(p *Policy, fresh bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.policy = p
	if fresh {
		c.lastSuccess = c.now()
		c.hasSuccess = true
	}
}

// LastError is the last policy fetch problem, or "" after a success.
func (c *PolicyClient) LastError() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.lastError
}

// InstanceID identifies this process in reports and policy requests.
func (c *PolicyClient) InstanceID() string { return c.instanceID }

// VerificationAvailable reports whether verification is reachable: the policy was fetched or confirmed
// unchanged within max(60, unavailableAfterSeconds or 180) seconds. A policy loaded from the cache file
// alone does not count.
func (c *PolicyClient) VerificationAvailable() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.policy == nil || !c.hasSuccess {
		return false
	}
	window := c.policy.UnavailableAfterSeconds
	if window == 0 {
		window = 180
	}
	window = math.Max(60, window)
	return float64(c.now().Sub(c.lastSuccess).Milliseconds()) <= window*1000
}

func (c *PolicyClient) url(path string) string { return strings.TrimRight(c.endpoint, "/") + path }

// Refresh fetches the policy once. A failure keeps the last known policy in force and is returned,
// logged and recorded.
func (c *PolicyClient) Refresh(ctx context.Context) error {
	// Freshness counts from when the policy was asked for, not from when the answer arrived: a fetch that started
	// before an outage and completes during it must not make the policy look newer than what ZipLogger last said.
	askedAt := c.now()
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url("/bot/v1/policy"), nil)
	if err != nil {
		return c.fail("policy fetch failed: " + err.Error())
	}
	req.Header.Set("X-Api-Key", c.apiKey)
	req.Header.Set("X-ZipLogger-Instance", c.instanceID)
	req.Header.Set("Accept", "application/json")
	c.mu.RLock()
	// Echo the server's ETag: it changes with every edit and whenever the published keys change.
	if c.policy != nil && c.etag != "" {
		req.Header.Set("If-None-Match", c.etag)
	}
	c.mu.RUnlock()
	res, err := c.httpClient.Do(req)
	if err != nil {
		return c.fail("policy fetch failed: " + err.Error())
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotModified {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
		c.success(askedAt)
		return nil
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
		return c.fail(fmt.Sprintf("policy fetch answered %d", res.StatusCode))
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxPolicyBytes+1))
	if err != nil {
		return c.fail("policy fetch failed: " + err.Error())
	}
	if len(body) > maxPolicyBytes {
		return c.fail("policy fetch failed: the policy is larger than 16 MiB")
	}
	var probe any
	if err := json.Unmarshal(body, &probe); err != nil {
		return c.fail("policy fetch failed: " + err.Error())
	}
	policy, err := ParsePolicy(body)
	if err != nil {
		return c.fail("policy response was not a policy this version understands")
	}
	c.mu.Lock()
	c.policy = policy
	c.etag = res.Header.Get("ETag")
	c.mu.Unlock()
	c.success(askedAt)
	c.saveCache(body)
	return nil
}

// Report drains the recorder and posts the report. On a network error or a 5xx answer the report is put
// back for the next attempt; a 4xx answer drops it.
func (c *PolicyClient) Report(ctx context.Context) error {
	report := c.recorder.Drain()
	c.mu.Lock()
	c.lastReport = c.now()
	if c.policy != nil {
		report.PolicyVersion = c.policy.Version
	}
	c.mu.Unlock()
	host, _ := os.Hostname()
	report.InstanceID, report.Kind, report.Version, report.Host = c.instanceID, c.kind, Version, host

	body, err := json.Marshal(report)
	if err != nil {
		c.recorder.Restore(report)
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url("/bot/v1/report"), bytes.NewReader(body))
	if err != nil {
		c.recorder.Restore(report)
		return err
	}
	req.Header.Set("X-Api-Key", c.apiKey)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.httpClient.Do(req)
	if err != nil {
		c.recorder.Restore(report)
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		if res.StatusCode >= 500 {
			c.recorder.Restore(report)
		}
		return fmt.Errorf("report answered %d", res.StatusCode)
	}
	return nil
}

func (c *PolicyClient) refreshDelay() time.Duration {
	s := 30.0
	if p := c.Policy(); p != nil && p.RefreshSeconds != nil {
		s = *p.RefreshSeconds
	}
	s = math.Min(600, math.Max(5, s))
	return time.Duration(s * float64(time.Second))
}

func (c *PolicyClient) reportDue() bool {
	s := 60.0
	if p := c.Policy(); p != nil && p.ReportSeconds != nil {
		s = *p.ReportSeconds
	}
	s = math.Max(15, s)
	c.mu.RLock()
	last := c.lastReport
	c.mu.RUnlock()
	return float64(c.now().Sub(last).Milliseconds()) >= s*1000
}

// start fetches the policy at once, then polls (refreshSeconds, clamped to 5..600 s, default 30) and
// reports (every max(15, reportSeconds or 60) s) until Close. Does nothing when not configured.
func (c *PolicyClient) start() {
	c.startOnce.Do(func() {
		if !c.Configured() {
			close(c.ready)
			close(c.done)
			return
		}
		go c.run()
	})
}

func (c *PolicyClient) run() {
	defer close(c.done)
	_ = c.Refresh(c.bgCtx)
	close(c.ready)
	for {
		t := time.NewTimer(c.refreshDelay())
		select {
		case <-c.stop:
			t.Stop()
			return
		case <-t.C:
		}
		_ = c.Refresh(c.bgCtx)
		if c.reportDue() {
			_ = c.Report(c.bgCtx)
		}
	}
}

// Ready is closed once the first policy fetch has finished (successfully or not), or at once when the
// client is not configured.
func (c *PolicyClient) Ready() <-chan struct{} { return c.ready }

// Close stops polling and sends a last report (when configured), bounded by ctx. Idempotent.
func (c *PolicyClient) Close(ctx context.Context) error {
	var err error
	c.closeOnce.Do(func() {
		// A client that was never started has nothing running: mark it finished without starting it.
		c.startOnce.Do(func() {
			close(c.ready)
			close(c.done)
		})
		close(c.stop)
		c.bgCancel()
		select {
		case <-c.done:
		case <-ctx.Done():
			err = ctx.Err()
			return
		}
		if c.Configured() {
			err = c.Report(ctx)
		}
	})
	return err
}

// success records a fetch that started at askedAt. Two fetches can overlap (the poller and a manual
// refresh): the later one is kept.
func (c *PolicyClient) success(askedAt time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.hasSuccess || askedAt.After(c.lastSuccess) {
		c.lastSuccess = askedAt
		c.hasSuccess = true
	}
	c.lastError = ""
}

func (c *PolicyClient) fail(message string) error {
	c.mu.Lock()
	c.lastError = message
	c.mu.Unlock()
	c.recorder.Error(message, c.now())
	c.logger.Warn("ZipLogger Bot Protection: " + message + ". The last known policy stays in force.")
	return errors.New(message)
}

func (c *PolicyClient) loadCache() {
	if c.cachePath == "" {
		return
	}
	data, err := os.ReadFile(c.cachePath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			c.logger.Warn(fmt.Sprintf("ZipLogger Bot Protection: the policy cache %s could not be read: %v", c.cachePath, err))
		}
		return
	}
	var p Policy
	if err := json.Unmarshal(data, &p); err != nil {
		c.logger.Warn(fmt.Sprintf("ZipLogger Bot Protection: the policy cache %s could not be read: %v", c.cachePath, err))
		return
	}
	// Enforced, but not proof that ZipLogger is reachable: lastSuccess stays unset.
	if p.Format == policyFormat {
		c.policy = &p
	}
}

func (c *PolicyClient) saveCache(body []byte) {
	if c.cachePath == "" {
		return
	}
	tmp := c.cachePath + ".tmp"
	err := os.WriteFile(tmp, body, 0o600)
	if err == nil {
		err = os.Rename(tmp, c.cachePath)
	}
	if err != nil {
		c.logger.Warn(fmt.Sprintf("ZipLogger Bot Protection: the policy cache %s could not be written: %v", c.cachePath, err))
	}
}
