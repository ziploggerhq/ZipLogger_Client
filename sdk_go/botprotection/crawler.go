package botprotection

import (
	"context"
	"encoding/hex"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
)

// CrawlerVerifier confirms a declared crawler by reverse DNS plus forward confirmation: the address's
// PTR name must end in one of the bot's domains, and that name must resolve back to the address.
// Answers are cached: 12 hours for a verified crawler, 30 minutes for a name that is not the crawler's. No answer
// (a timeout, a resolver error, no name) says nothing about the address and is asked again after a minute.
type CrawlerVerifier struct {
	// Reverse returns the PTR names of an address. Default: net.DefaultResolver.LookupAddr.
	Reverse func(ctx context.Context, addr string) ([]string, error)
	// Lookup returns the addresses of a host name. Default: net.DefaultResolver.LookupHost.
	Lookup func(ctx context.Context, host string) ([]string, error)
	// Now is the clock. Default: time.Now.
	Now func() time.Time
	// Timeout bounds each DNS query. Default: 1.5 s.
	Timeout time.Duration

	mu    sync.Mutex
	cache map[string]crawlerEntry
}

type crawlerEntry struct {
	category string
	until    time.Time
}

// NewCrawlerVerifier returns a verifier that uses the system resolver.
func NewCrawlerVerifier() *CrawlerVerifier { return &CrawlerVerifier{} }

func (v *CrawlerVerifier) now() time.Time {
	if v.Now != nil {
		return v.Now()
	}
	return time.Now()
}

func (v *CrawlerVerifier) timeout() time.Duration {
	if v.Timeout > 0 {
		return v.Timeout
	}
	return 1500 * time.Millisecond
}

// Verify returns the category of a crawler whose claimed identity checks out by DNS, or "".
func (v *CrawlerVerifier) Verify(ctx context.Context, userAgent, ip string) string {
	bot := IdentifyBot(userAgent)
	if bot == nil || len(bot.VerifyDomains) == 0 || ip == "" {
		return ""
	}
	addr := toV4IfMapped(parseIP(ip))
	if addr == nil {
		return ""
	}
	key := bot.Name + "|" + hex.EncodeToString(addr)
	v.mu.Lock()
	hit, ok := v.cache[key]
	v.mu.Unlock()
	if ok && hit.until.After(v.now()) {
		return hit.category
	}

	category, answered := v.lookup(ctx, bot, ip, addr)

	ttl := time.Minute
	if answered {
		ttl = 30 * time.Minute
	}
	if category != "" {
		ttl = 12 * time.Hour
	}
	v.mu.Lock()
	if v.cache == nil || len(v.cache) > 10000 {
		v.cache = map[string]crawlerEntry{}
	}
	v.cache[key] = crawlerEntry{category: category, until: v.now().Add(ttl)}
	v.mu.Unlock()
	return category
}

func (v *CrawlerVerifier) lookup(ctx context.Context, bot *Bot, ip string, addr []byte) (category string, answered bool) {
	defer func() {
		if recover() != nil {
			category, answered = "", false
		}
	}()
	reverse := v.Reverse
	if reverse == nil {
		reverse = net.DefaultResolver.LookupAddr
	}
	forward := v.Lookup
	if forward == nil {
		forward = net.DefaultResolver.LookupHost
	}
	plain := ip
	if len(addr) == 4 {
		plain = strconv.Itoa(int(addr[0])) + "." + strconv.Itoa(int(addr[1])) + "." + strconv.Itoa(int(addr[2])) + "." + strconv.Itoa(int(addr[3]))
	}

	rctx, cancel := context.WithTimeout(ctx, v.timeout())
	names, err := reverse(rctx, plain)
	cancel()
	if err != nil || len(names) == 0 {
		return "", false
	}
	host := strings.ToLower(strings.TrimSuffix(names[0], "."))
	if host == "" {
		return "", false
	}
	matched := false
	for _, d := range bot.VerifyDomains {
		if host == d || strings.HasSuffix(host, "."+d) {
			matched = true
			break
		}
	}
	if !matched {
		return "", true
	}
	fctx, cancel := context.WithTimeout(ctx, v.timeout())
	found, err := forward(fctx, host)
	cancel()
	if err != nil || len(found) == 0 {
		return "", false
	}
	for _, a := range found {
		b := toV4IfMapped(parseIP(a))
		if b != nil && string(b) == string(addr) {
			return bot.Category, true
		}
	}
	return "", true
}
