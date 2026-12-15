package dev.ziplogger.botprotection;

import jakarta.servlet.ServletOutputStream;
import jakarta.servlet.WriteListener;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.ByteArrayOutputStream;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/** Tiny hand-written HttpServletRequest/Response fakes (dynamic proxies): only what the filter uses. */
final class ServletFakes {
    private ServletFakes() {}

    static final class FakeRequest {
        String method = "GET";
        String uri = "/";
        String query;
        /** The decoded path the container routes on; null: the same as the URI. */
        String servletPath;
        String remoteAddr = "127.0.0.1";
        boolean secure;
        String throwOnHeader;
        final Map<String, List<String>> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        final Map<String, Object> attributes = new HashMap<>();

        FakeRequest target(String target) {
            int q = target.indexOf('?');
            uri = q >= 0 ? target.substring(0, q) : target;
            query = q >= 0 ? target.substring(q + 1) : null;
            return this;
        }

        FakeRequest header(String name, String value) {
            headers.computeIfAbsent(name, k -> new ArrayList<>()).add(value);
            return this;
        }

        HttpServletRequest proxy() {
            return (HttpServletRequest) Proxy.newProxyInstance(ServletFakes.class.getClassLoader(), new Class<?>[] {HttpServletRequest.class},
                    (self, m, args) -> {
                        switch (m.getName()) {
                            case "getMethod": return method;
                            case "getRequestURI": return uri;
                            case "getQueryString": return query;
                            case "getContextPath": return "";
                            case "getServletPath": return servletPath != null ? servletPath : uri;
                            case "getPathInfo": return null;
                            case "getRemoteAddr": return remoteAddr;
                            case "isSecure": return secure;
                            case "getHeader": {
                                String name = (String) args[0];
                                if (name.equalsIgnoreCase(throwOnHeader)) throw new IllegalStateException("boom");
                                List<String> v = headers.get(name);
                                return v == null || v.isEmpty() ? null : v.get(0);
                            }
                            case "getHeaders": {
                                String name = (String) args[0];
                                if (name.equalsIgnoreCase(throwOnHeader)) throw new IllegalStateException("boom");
                                return Collections.enumeration(headers.getOrDefault(name, List.of()));
                            }
                            case "setAttribute": attributes.put((String) args[0], args[1]); return null;
                            case "getAttribute": return attributes.get((String) args[0]);
                            case "toString": return "FakeRequest(" + method + " " + uri + ")";
                            case "hashCode": return System.identityHashCode(self);
                            case "equals": return self == args[0];
                            default: throw new UnsupportedOperationException(m.getName());
                        }
                    });
        }
    }

    static final class FakeResponse {
        int status = 200;
        boolean committed;
        final Map<String, List<String>> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        final ByteArrayOutputStream body = new ByteArrayOutputStream();

        String header(String name) {
            List<String> v = headers.get(name);
            return v == null || v.isEmpty() ? null : v.get(0);
        }

        String text() { return body.toString(StandardCharsets.UTF_8); }

        HttpServletResponse proxy() {
            ServletOutputStream out = new ServletOutputStream() {
                @Override public boolean isReady() { return true; }
                @Override public void setWriteListener(WriteListener writeListener) { }
                @Override public void write(int b) { committed = true; body.write(b); }
            };
            return (HttpServletResponse) Proxy.newProxyInstance(ServletFakes.class.getClassLoader(), new Class<?>[] {HttpServletResponse.class},
                    (self, m, args) -> {
                        switch (m.getName()) {
                            case "setStatus": status = (Integer) args[0]; return null;
                            case "getStatus": return status;
                            case "setHeader": headers.put((String) args[0], new ArrayList<>(List.of((String) args[1]))); return null;
                            case "addHeader": headers.computeIfAbsent((String) args[0], k -> new ArrayList<>()).add((String) args[1]); return null;
                            case "getHeader": return header((String) args[0]);
                            case "getHeaders": return headers.getOrDefault((String) args[0], List.of());
                            case "containsHeader": return headers.containsKey((String) args[0]);
                            case "setContentType": headers.put("Content-Type", new ArrayList<>(List.of((String) args[0]))); return null;
                            case "setCharacterEncoding": return null;
                            case "setContentLength": headers.put("Content-Length", new ArrayList<>(List.of(String.valueOf(args[0])))); return null;
                            case "getOutputStream": return out;
                            case "getWriter": return new PrintWriter(new OutputStreamWriter(out, StandardCharsets.UTF_8), true);
                            case "flushBuffer": committed = true; return null;
                            case "isCommitted": return committed;
                            case "toString": return "FakeResponse(" + status + ")";
                            case "hashCode": return System.identityHashCode(self);
                            case "equals": return self == args[0];
                            default: throw new UnsupportedOperationException(m.getName());
                        }
                    });
        }
    }
}
