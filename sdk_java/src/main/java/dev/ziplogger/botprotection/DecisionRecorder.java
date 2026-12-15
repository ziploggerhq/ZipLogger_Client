package dev.ziplogger.botprotection;

import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Decision counters (rule, minute, outcome, reason; at most 5,000 keys), up to 200 samples of non-allowed
 * decisions, token-status buckets and the last 20 errors, drained into each report. Thread-safe. Tokens are
 * never recorded.
 */
public final class DecisionRecorder {
    static final int MAX_COUNTERS = 5000;
    static final int MAX_SAMPLES = 200;
    static final int MAX_ERRORS = 20;

    private static final DateTimeFormatter ISO = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

    static String iso(long ms) { return ISO.format(Instant.ofEpochMilli(ms)); }

    record CounterKey(String ruleId, long minute, String outcome, String reason) {}

    /** One drained report: what {@code POST /bot/v1/report} carries besides the instance fields. */
    public static final class Report {
        final LinkedHashMap<CounterKey, Long> counters;
        final List<Map<String, Object>> samples;
        final LinkedHashMap<String, Long> tokens;
        final List<Map<String, Object>> errors;

        Report(LinkedHashMap<CounterKey, Long> counters, List<Map<String, Object>> samples, LinkedHashMap<String, Long> tokens,
               List<Map<String, Object>> errors) {
            this.counters = counters; this.samples = samples; this.tokens = tokens; this.errors = errors;
        }

        /** The total of every counter. */
        public long totalCount() {
            long n = 0;
            for (long c : counters.values()) n += c;
            return n;
        }

        Map<String, Object> toJson() {
            List<Object> cs = new ArrayList<>();
            for (Map.Entry<CounterKey, Long> e : counters.entrySet()) {
                Map<String, Object> c = new LinkedHashMap<>();
                c.put("ruleId", e.getKey().ruleId());
                c.put("minute", iso(e.getKey().minute() * 60000));
                c.put("outcome", e.getKey().outcome());
                c.put("reason", e.getKey().reason());
                c.put("count", e.getValue());
                cs.add(c);
            }
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("counters", cs);
            out.put("samples", samples);
            out.put("tokens", tokens);
            out.put("errors", errors);
            return out;
        }
    }

    private LinkedHashMap<CounterKey, Long> counters = new LinkedHashMap<>();
    private List<Map<String, Object>> samples = new ArrayList<>();
    private LinkedHashMap<String, Long> tokens = new LinkedHashMap<>();
    private final List<Map<String, Object>> errors = new ArrayList<>();
    private List<Map<String, Object>> unsentErrors = new ArrayList<>();

    private void reset() {
        counters = new LinkedHashMap<>();
        samples = new ArrayList<>();
        tokens = new LinkedHashMap<>();
    }

    private void count(CounterKey key, long n) {
        if (counters.size() < MAX_COUNTERS || counters.containsKey(key)) counters.merge(key, n, Long::sum);
    }

    public synchronized void record(PolicyEvaluator.Decision d, String method, long nowMs) {
        long minute = Math.floorDiv(nowMs, 60000L);
        String ruleId = d.rule == null ? "" : Js.strOr(d.rule.id, "");
        count(new CounterKey(ruleId, minute, d.outcome, d.reason), 1);
        if (d.rule != null) {
            String s = d.tokenStatus;
            String bucket = s.equals("valid") ? "valid" : s.equals("missing") ? "missing" : s.equals("expired") ? "expired" : "invalid";
            tokens.merge(bucket, 1L, Long::sum);
        }
        if (!d.outcome.equals("allowed") && samples.size() < MAX_SAMPLES) {
            String m = method == null ? "null" : method;
            Map<String, Object> s = new LinkedHashMap<>();
            s.put("ruleId", ruleId);
            s.put("at", iso(nowMs));
            s.put("method", m.length() > 8 ? m.substring(0, 8) : m);
            s.put("path", samplePath(d.normalizedPath));
            s.put("outcome", d.outcome);
            s.put("reason", d.reason);
            s.put("sessionId", d.claims == null ? null : d.claims.session);
            s.put("classification", d.claims == null ? null : d.claims.classification);
            s.put("humanScore", d.claims == null ? null : (Object) d.claims.humanScore);
            samples.add(s);
        }
    }

    public synchronized void error(String message, long nowMs) {
        String text = String.valueOf(message);
        Map<String, Object> e = new LinkedHashMap<>();
        e.put("at", iso(nowMs));
        e.put("message", text.length() > 300 ? text.substring(0, 300) : text);
        errors.add(e);
        if (errors.size() > MAX_ERRORS) errors.remove(0);
        unsentErrors.add(e);
        if (unsentErrors.size() > MAX_ERRORS) unsentErrors.remove(0);
    }

    /** The most recent errors (sent or not), oldest first. */
    public synchronized List<Map<String, Object>> recentErrors() { return new ArrayList<>(errors); }

    /** Takes everything recorded since the last drain. */
    public synchronized Report drain() {
        Report report = new Report(counters, samples, tokens, unsentErrors);
        reset();
        unsentErrors = new ArrayList<>();
        return report;
    }

    /** Puts a report that could not be delivered back, within the caps. */
    public synchronized void restore(Report report) {
        for (Map.Entry<CounterKey, Long> c : report.counters.entrySet()) count(c.getKey(), c.getValue());
        int room = Math.max(0, MAX_SAMPLES - samples.size());
        samples.addAll(report.samples.subList(0, Math.min(room, report.samples.size())));
        for (Map.Entry<String, Long> t : report.tokens.entrySet()) tokens.merge(t.getKey(), t.getValue(), Long::sum);
        int errorRoom = Math.max(0, MAX_ERRORS - unsentErrors.size());
        unsentErrors.addAll(report.errors.subList(0, Math.min(errorRoom, report.errors.size())));
    }

    /** At most 256 characters, never ending in half of a surrogate pair (the server could not read such a report). */
    private static String samplePath(String path) {
        if (path.length() <= 256) return path;
        return path.substring(0, Character.isHighSurrogate(path.charAt(255)) ? 255 : 256);
    }
}
