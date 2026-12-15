package dev.ziplogger.botprotection;

import java.net.InetAddress;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.LongSupplier;

/**
 * Verifies a crawler's claimed identity: reverse DNS of the client address must end in one of the bot's
 * domains, and a forward lookup of that name must return the same address. Each lookup is bounded by a timeout
 * (default 1.5 s).
 *
 * <p>Only an answer is remembered: verified for 12 h, a name that is not the crawler's for 30 min. A lookup that
 * timed out, failed or gave no name says nothing about the address, so it is asked again after at most 60 s and can
 * never mark a real crawler as fake for longer. Lookups run in parallel on a small pool; one lookup is in flight per
 * address and bot (other requests for the same address wait for it), and when more than {@link #MAX_IN_FLIGHT}
 * addresses are being checked at once the rest count as unverified without being remembered. A full cache drops its
 * oldest entries; verified crawlers are kept apart, so addresses that fail verification cannot push them out.
 */
public class CrawlerVerifier {
    /** A DNS step that may throw; returns names (reverse) or address literals (forward). */
    @FunctionalInterface
    public interface Lookup {
        List<String> resolve(String input) throws Exception;
    }

    private static final long VERIFIED_MS = 12 * 3600_000L;
    private static final long NOT_VERIFIED_MS = 30 * 60_000L;
    /** How long "no answer" (timeout, resolver error, no name) is remembered. */
    private static final long NO_ANSWER_MS = 60_000L;

    /** Entries kept per kind (verified, not verified); the oldest go first. */
    static final int MAX_ENTRIES = 10_000;
    /** DNS lookups that run at the same time. */
    static final int THREADS = 8;
    /** Addresses being verified at the same time; beyond it a request counts as unverified (not remembered). */
    static final int MAX_IN_FLIGHT = 16;
    /** Requests waiting for another request's lookup of the same address; beyond it, unverified (not remembered). */
    static final int MAX_WAITING = 64;

    // Core = max: a ThreadPoolExecutor only adds threads beyond the core when its queue is full, so a smaller core
    // would run the lookups one at a time. Idle threads end after 30 s.
    private static final ThreadPoolExecutor DNS = new ThreadPoolExecutor(THREADS, THREADS, 30, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(2 * MAX_IN_FLIGHT), r -> {
                Thread t = new Thread(r, "ziplogger-bot-protection-dns");
                t.setDaemon(true);
                return t;
            });
    static { DNS.allowCoreThreadTimeOut(true); }

    private static final Semaphore IN_FLIGHT = new Semaphore(MAX_IN_FLIGHT);
    private static final Semaphore WAITING = new Semaphore(MAX_WAITING);

    private record Entry(String category, long until) {}

    /** What a verification found. {@code answered} false: DNS gave no usable answer (timeout, error, no name). */
    private record Outcome(String category, boolean answered) {
        static final Outcome NO_ANSWER = new Outcome(null, false);
    }

    private final Lookup reverse;
    private final Lookup lookup;
    private final LongSupplier now;
    private final long timeoutMs;
    private final Object lock = new Object();
    // Insertion order = age. Two maps, so a flood of addresses that fail verification never evicts a verified crawler.
    private final LinkedHashMap<String, Entry> verified = new LinkedHashMap<>();
    private final LinkedHashMap<String, Entry> unverified = new LinkedHashMap<>();
    private final Map<String, CompletableFuture<String>> inFlight = new ConcurrentHashMap<>();

    /** System DNS, the system clock, a 1.5 s timeout per lookup. */
    public CrawlerVerifier() { this(null, null, null, 1500); }

    /** Any argument may be null for the default (system DNS, system clock). */
    public CrawlerVerifier(Lookup reverse, Lookup lookup, LongSupplier now, long timeoutMs) {
        this.reverse = reverse != null ? reverse : CrawlerVerifier::systemReverse;
        this.lookup = lookup != null ? lookup : CrawlerVerifier::systemLookup;
        this.now = now != null ? now : System::currentTimeMillis;
        this.timeoutMs = timeoutMs > 0 ? timeoutMs : 1500;
    }

    static List<String> systemReverse(String ip) throws Exception {
        byte[] addr = CidrMatcher.parseIp(ip);
        if (addr == null) return List.of();
        InetAddress a = InetAddress.getByAddress(addr);
        String name = a.getCanonicalHostName();
        // The JDK answers with the address itself when there is no PTR record.
        if (name == null || name.equals(a.getHostAddress())) return List.of();
        return List.of(name);
    }

    static List<String> systemLookup(String host) throws Exception {
        List<String> out = new ArrayList<>();
        for (InetAddress a : InetAddress.getAllByName(host)) out.add(a.getHostAddress());
        return out;
    }

    private List<String> withTimeout(Lookup step, String input) throws Exception {
        FutureTask<List<String>> task = new FutureTask<>(() -> step.resolve(input));
        DNS.execute(task); // RejectedExecutionException when the queue is full: no answer
        try {
            return task.get(timeoutMs, TimeUnit.MILLISECONDS);
        } finally {
            if (!task.isDone()) {
                task.cancel(true);
                DNS.remove(task); // still queued: do not leave it there
            }
        }
    }

    private Entry cached(String key, long at) {
        synchronized (lock) {
            Entry hit = verified.get(key);
            if (hit == null) hit = unverified.get(key);
            return hit != null && hit.until > at ? hit : null;
        }
    }

    private void remember(String key, Outcome outcome, long at) {
        long ttl = outcome.category != null ? VERIFIED_MS : outcome.answered ? NOT_VERIFIED_MS : NO_ANSWER_MS;
        synchronized (lock) {
            verified.remove(key);
            unverified.remove(key);
            LinkedHashMap<String, Entry> map = outcome.category != null ? verified : unverified;
            map.put(key, new Entry(outcome.category, at + ttl)); // removed first, so it is the newest entry
            Iterator<String> oldest = map.keySet().iterator();
            while (map.size() > MAX_ENTRIES && oldest.hasNext()) {
                oldest.next();
                oldest.remove();
            }
        }
    }

    /** Entries remembered (both kinds). */
    int cacheSize() {
        synchronized (lock) { return verified.size() + unverified.size(); }
    }

    /** The category of a crawler whose claimed identity checks out by DNS, or {@code null}. */
    public String verify(String userAgent, String ip) {
        BotCatalog.Bot bot = BotCatalog.identifyBot(userAgent);
        if (bot == null || bot.verifyDomains().isEmpty() || ip == null || ip.isEmpty()) return null;
        byte[] addr = CidrMatcher.toV4IfMapped(CidrMatcher.parseIp(ip));
        if (addr == null) return null;
        String key = bot.name() + "|" + Js.hex(addr);
        Entry hit = cached(key, now.getAsLong());
        if (hit != null) return hit.category;

        CompletableFuture<String> mine = new CompletableFuture<>();
        CompletableFuture<String> other = inFlight.putIfAbsent(key, mine);
        if (other != null) {
            // This address is being looked up for another request: wait for that answer instead of asking again.
            if (!WAITING.tryAcquire()) return null;
            try {
                return other.get(2 * timeoutMs, TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return null;
            } catch (ExecutionException | TimeoutException | CancellationException e) {
                return null;
            } finally {
                WAITING.release();
            }
        }
        String category = null;
        try {
            hit = cached(key, now.getAsLong()); // answered between the first look and taking the lead
            if (hit != null) return category = hit.category;
            // Too many addresses being checked: unverified for this request, and nothing is remembered.
            if (!IN_FLIGHT.tryAcquire()) return null;
            try {
                Outcome outcome = resolve(bot, addr, ip);
                category = outcome.category;
                remember(key, outcome, now.getAsLong());
            } finally {
                IN_FLIGHT.release();
            }
            return category;
        } finally {
            inFlight.remove(key, mine);
            mine.complete(category);
        }
    }

    private Outcome resolve(BotCatalog.Bot bot, byte[] addr, String ip) {
        try {
            String plain = addr.length == 4 ? (addr[0] & 0xff) + "." + (addr[1] & 0xff) + "." + (addr[2] & 0xff) + "." + (addr[3] & 0xff) : ip;
            List<String> names = withTimeout(reverse, plain);
            String host = names == null || names.isEmpty() || names.get(0) == null ? "" : names.get(0);
            if (host.endsWith(".")) host = host.substring(0, host.length() - 1);
            host = Js.lower(host);
            // No name: the system resolver reports a failed lookup the same way as an address without a PTR record.
            if (host.isEmpty()) return Outcome.NO_ANSWER;
            boolean inDomain = false;
            for (String d : bot.verifyDomains()) if (host.equals(d) || host.endsWith("." + d)) { inDomain = true; break; }
            if (!inDomain) return new Outcome(null, true);
            List<String> found = withTimeout(lookup, host);
            if (found == null || found.isEmpty()) return Outcome.NO_ANSWER;
            for (String a : found) {
                byte[] b = CidrMatcher.toV4IfMapped(CidrMatcher.parseIp(a));
                if (b != null && Arrays.equals(b, addr)) return new Outcome(bot.category(), true);
            }
            return new Outcome(null, true);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Outcome.NO_ANSWER;
        } catch (Exception | LinkageError e) {
            // Timeout, resolver error, lookup queue full: not an answer about this address.
            return Outcome.NO_ANSWER;
        }
    }
}
