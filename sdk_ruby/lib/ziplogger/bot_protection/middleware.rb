# frozen_string_literal: true

require "json"
require "uri"

module Ziplogger
  module BotProtection
    # Rack middleware. Works with Rack 2 and Rack 3 (response header names are lower case) and has no
    # dependency on the rack gem.
    #
    #   use Ziplogger::BotProtection::Middleware,
    #       api_key: ENV["ZIPLOGGER_BOTPROTECT_KEY"],          # a key with the "botprotect" scope; server secret
    #       policy_cache_path: "/var/cache/myapp/zl-policy.json"
    #
    # Options:
    # - +api_key+ (required): a workspace key with the +botprotect+ scope. Secret; server-side only.
    # - +endpoint+: ZipLogger base URL (default https://app.ziplogger.ai).
    # - +policy_cache_path+: file for the last good policy, so a restart while ZipLogger is unreachable still
    #   enforces it.
    # - +fail_mode_without_policy+: +:open+ (default) or +:closed+ before any policy was ever loaded.
    # - +always_allow_paths+: never evaluated (default /health, /healthz, /favicon.ico, /robots.txt).
    # - +verify_crawlers+ (default true), +diagnostic_headers+ (default false), +trust_proxy+ (default false: the
    #   client IP is REMOTE_ADDR; +true+ behind one proxy you control, or the number of proxy hops, reads
    #   X-Forwarded-For from the right).
    # - +logger+: anything with +warn+ and +error+ (default: $stderr).
    #
    # The decision for a request is in <tt>env["ziplogger.bot_protection"]</tt> (a Decision) when it was evaluated.
    class Middleware
      DEFAULT_ENDPOINT = "https://app.ziplogger.ai"
      DEFAULT_ALWAYS_ALLOW_PATHS = ["/health", "/healthz", "/favicon.ico", "/robots.txt"].freeze
      ENV_KEY = "ziplogger.bot_protection"
      # The block page carries no script; this makes sure nothing injected into it could run.
      BLOCK_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; " \
                       "frame-ancestors 'none'; base-uri 'none'"
      SESSION_HEADER = "HTTP_X_ZIPLOGGER_SESSION"
      OVERRIDE_HEADERS = %w[HTTP_X_HTTP_METHOD_OVERRIDE HTTP_X_HTTP_METHOD HTTP_X_METHOD_OVERRIDE].freeze
      FORM_METHODS = %w[PUT PATCH DELETE].freeze
      AUTOMATION_HEADER = "HTTP_X_ZIPLOGGER_AUTOMATION"

      attr_reader :client, :recorder

      def initialize(app, api_key: nil, endpoint: DEFAULT_ENDPOINT, policy_cache_path: nil,
                     fail_mode_without_policy: :open, always_allow_paths: DEFAULT_ALWAYS_ALLOW_PATHS,
                     verify_crawlers: true, diagnostic_headers: false, trust_proxy: false, instance_id: nil,
                     logger: nil, auto_start: true, now: nil, kind: "ruby-rack", recorder: nil, client: nil,
                     crawler_verifier: nil)
        @app = app
        @now = now || -> { BotProtection.now_ms }
        @logger = logger || StderrLogger.new
        @fail_closed = fail_mode_without_policy.to_s == "closed"
        @always_allow_paths = Array(always_allow_paths).map(&:to_s).freeze
        @verify_crawlers = verify_crawlers
        @diagnostic_headers = diagnostic_headers
        @trust_proxy = trust_proxy
        @recorder = recorder || DecisionRecorder.new
        @client = client || PolicyClient.new(
          { api_key: api_key, endpoint: endpoint, policy_cache_path: policy_cache_path, instance_id: instance_id,
            kind: kind, logger: @logger, now: @now }, @recorder
        )
        @crawlers = crawler_verifier || CrawlerVerifier.new(now: @now)
        return unless auto_start

        if @client.configured?
          @client.start(0)
        else
          log(:warn, "ZipLogger Bot Protection is not configured (api_key); no rule is enforced.")
        end
      end

      def call(env)
        result = begin
          @client.ensure_running
          handle(env)
        rescue StandardError => e
          log(:error, "ZipLogger Bot Protection failed; the request was allowed. #{e.class}: #{e.message}")
          nil
        end
        return result if result.is_a?(Array)

        status, headers, body = @app.call(env)
        if result.is_a?(Hash) && !result.empty?
          headers = headers.dup if headers.frozen?
          result.each { |k, v| headers[k] = v }
        end
        [status, headers, body]
      end

      # Waits for the first policy fetch after start. True if it finished (successfully or not) in time.
      def wait_ready(timeout = 15)
        @client.wait_ready(timeout)
      end

      # Stops polling and sends a last report.
      def close
        @client.stop
      end

      private

      # A Rack response to send instead of calling the app, or a Hash of headers to add to the app's response.
      def handle(env)
        policy = @client.policy
        raw_path = original_url(env)
        views = BotProtection.path_views(raw_path, routed_path(env))
        return nil if always_allowed?(views)

        unless policy
          if @client.configured? && @fail_closed
            @recorder.error("no protection policy loaded; failing closed", @now.call)
            return json(503, { "error" => "verification_unavailable" }, "retry-after" => "30")
          end
          return nil
        end

        method = (env["REQUEST_METHOD"] || "GET").to_s.upcase
        q_index = raw_path.index("?")
        if method == "GET" && q_index
          back = return_from_verification(env, policy, raw_path, q_index)
          return back if back
        end

        decision = begin
          decide(env, policy, method, raw_path, views)
        rescue StandardError => e
          # A bug here must not take the site down: let the request through and make the error visible.
          log(:error, "ZipLogger Bot Protection could not evaluate #{raw_path}; the request was allowed. " \
                      "#{e.class}: #{e.message}")
          @recorder.error("evaluation failed: #{e.class.name}", @now.call)
          return nil
        end

        extra = @diagnostic_headers ? { "x-ziplogger-protection" => "#{decision.outcome}; #{decision.reason}" } : {}
        env[ENV_KEY] = decision
        page_scope = decision.rule.nil? || decision.rule["scope"] != "api"

        case decision.action
        when "allow"
          extra
        when "challenge"
          url = verify_url(policy, env)
          return redirect(url, extra) if page_scope && wants_html?(env) && method == "GET"

          json(401, { "error" => "bot_verification_required", "verifyUrl" => url },
               extra.merge("www-authenticate" => "ZipLogger-Verification"))
        when "block"
          html = policy["blockPageHtml"]
          if page_scope && wants_html?(env) && html.is_a?(String) && !html.empty?
            encoded = html_encode(verify_url(policy, env))
            headers = extra.merge("content-type" => "text/html; charset=utf-8", "cache-control" => "no-store",
                                  "content-security-policy" => BLOCK_PAGE_CSP, "x-content-type-options" => "nosniff")
            return [403, headers, [html.gsub("{{verifyUrl}}") { encoded }]]
          end
          json(403, { "error" => "automated_traffic_blocked" }, extra)
        else
          json(503, { "error" => "verification_unavailable" }, extra.merge("retry-after" => "30"))
        end
      end

      # Never evaluated: only when every reading of the path is on the list.
      def always_allowed?(views)
        !views.truncated && views.all.all? do |view|
          @always_allow_paths.any? { |p| BotProtection.matches_pattern?(p, view) }
        end
      end

      # The path the application routes on, which a server or an earlier middleware may have rewritten.
      def routed_path(env)
        path = "#{env['SCRIPT_NAME']}#{env['PATH_INFO']}"
        path.empty? ? nil : path
      end

      # The methods a POST asks to be handled as, so a rule for PUT or DELETE covers it as well. Rack::MethodOverride
      # (on in Rails) reads the X-HTTP-Method-Override header and a form's _method field. This middleware runs before
      # it and leaves the body alone, so a form POST counts as each method such a field can ask for.
      def other_methods(env, method)
        return [] unless method == "POST"

        named = OVERRIDE_HEADERS.flat_map { |h| env[h].to_s.split(",") }.map(&:strip).grep(/\A[A-Za-z]{1,16}\z/)
        type = env["CONTENT_TYPE"].to_s.strip.downcase
        form = type.empty? || type.start_with?("application/x-www-form-urlencoded", "multipart/")
        form ? named + FORM_METHODS : named
      end

      def decide(env, policy, method, raw_path, views)
        authz = header(env, policy["headerName"]).to_s.strip
        from_header = authz.match?(/\Abearer /i) ? authz[7..].strip : authz
        token = from_header.empty? ? nil : from_header
        token ||= cookies(env)[policy["cookieName"].to_s]
        token = nil if token == ""
        user_agent = env["HTTP_USER_AGENT"].to_s
        request = {
          method: method, path: raw_path, user_agent: user_agent, client_ip: client_ip(env),
          # Session binding applies to a token the SDK sends with its own session (header); a cookie may come
          # from the hosted verification page, whose session is not the one the site's own fetches name in
          # baggage. A header token without a session is refused: the SDK always sends both.
          token: token, session_id: from_header.empty? ? nil : (session_from(env) || ""),
          automation_secret: env[AUTOMATION_HEADER].to_s,
          other_paths: [routed_path(env)].compact, other_methods: other_methods(env, method)
        }
        # DNS only when it can change the outcome: a rule applies here and lets some crawler category through.
        crawler_category = nil
        claimed = BotProtection.identify_bot(user_agent)
        if @verify_crawlers && claimed && !claimed.verify_domains.empty?
          methods = BotProtection.method_list(method, request[:other_methods])
          if BotProtection.applicable_rules(policy, methods, views).any? { |r| !Array(r["allowCategories"]).empty? }
            crawler_category = @crawlers.verify(user_agent, request[:client_ip])
          end
        end
        decision = BotProtection.evaluate(policy, request, @now.call, @client.verification_available?, crawler_category)
        @recorder.record(decision, method, @now.call)
        decision
      end

      # Returning from the verification page: move the token from the URL into an HttpOnly cookie, reload clean.
      def return_from_verification(env, policy, raw_path, q_index)
        params = parse_query(raw_path[(q_index + 1)..])
        param = policy["tokenParam"].to_s.downcase
        values = params.select { |name, _| name.downcase == param }.map(&:last)
        return nil unless values.length == 1

        headers = { "cache-control" => "no-store" }
        check = BotProtection.validate_token(values[0], policy, env["HTTP_USER_AGENT"], nil, @now.call)
        # Only a human token is handed over in a link (the verification page issues nothing else); accepting a
        # bot token here would let anyone lock a visitor out by sending them a link carrying one.
        if check.status == "valid" && check.claims && check.claims.classification == "human"
          max_age = [1, check.claims.expires_at - (@now.call / 1000.0).floor].max
          secure = secure?(env) ? "; Secure" : ""
          headers["set-cookie"] = "#{policy['cookieName']}=#{values[0]}; Path=/; Max-Age=#{max_age}; HttpOnly; " \
                                  "SameSite=Lax#{secure}"
        end
        rest = params.reject { |name, _| name.downcase == param }
                     .map { |n, v| "#{URI.encode_www_form_component(n)}=#{URI.encode_www_form_component(v)}" }
                     .join("&")
        headers["location"] = safe_local_path(raw_path[0, q_index]) + (rest.empty? ? "" : "?#{rest}")
        [302, headers, []]
      end

      # ------------------------------------------------------------------------------ request details

      # The raw request target, as the client sent it: REQUEST_URI when the server provides it (Puma, Unicorn,
      # WEBrick, Passenger), else SCRIPT_NAME + PATH_INFO + QUERY_STRING, which Rack servers leave
      # percent-encoded. The path is normalised (decoded) exactly once, later.
      def original_url(env)
        uri = env["REQUEST_URI"]
        if uri.is_a?(String) && !uri.empty?
          # An absolute-form target (GET http://host/path) routes by its path; read the path the same way.
          uri = uri.sub(%r{\A[a-z][a-z0-9+.-]*://[^/?#]*}i, "")
          return uri.empty? ? "/" : uri
        end
        path = "#{env['SCRIPT_NAME']}#{env['PATH_INFO']}"
        path = "/" if path.empty?
        qs = env["QUERY_STRING"].to_s
        qs.empty? ? path : "#{path}?#{qs}"
      end

      def header(env, name)
        return nil if name.nil? || name.to_s.empty?

        env["HTTP_#{name.to_s.upcase.tr('-', '_')}"]
      end

      def cookies(env)
        out = {}
        env["HTTP_COOKIE"].to_s.split(";", -1).each do |part|
          i = part.index("=")
          next if i.nil? || i <= 0

          k = part[0, i].strip
          next if out.key?(k)

          raw = part[(i + 1)..].strip
          out[k] = begin
            decode_uri_component(raw)
          rescue ArgumentError
            raw
          end
        end
        out
      end

      def wants_html?(env)
        env["HTTP_ACCEPT"].to_s.downcase.include?("text/html") || env["HTTP_SEC_FETCH_MODE"] == "navigate"
      end

      # The browser session, from the SDK's header or its W3C baggage entry.
      def session_from(env)
        direct = env[SESSION_HEADER].to_s.strip
        return direct if !direct.empty? && direct.length <= 128

        env["HTTP_BAGGAGE"].to_s.split(",", -1).each do |entry|
          kv = entry.split(";", -1).first.to_s.split("=", -1)
          next unless kv.length >= 2 && kv[0].strip == "session.id"

          v = begin
            decode_uri_component(kv[1..].join("=").strip)
          rescue ArgumentError
            return nil
          end
          return !v.empty? && v.length <= 128 ? v : nil
        end
        nil
      end

      def secure?(env)
        return true if env["HTTPS"].to_s.downcase == "on" || env["rack.url_scheme"] == "https"

        BotProtection.truthy?(@trust_proxy) &&
          env["HTTP_X_FORWARDED_PROTO"].to_s.split(",", -1).first.to_s.strip == "https"
      end

      # The client address. Without trust_proxy it is REMOTE_ADDR. With it, X-Forwarded-For is read from the
      # RIGHT: each proxy appends the address it received the request from, so the left-most entries are
      # whatever the client sent. true trusts one proxy hop; an Integer n trusts n hops.
      def client_ip(env)
        remote = env["REMOTE_ADDR"]
        remote = nil if remote.is_a?(String) && remote.empty?
        hops = if @trust_proxy == true then 1
               elsif @trust_proxy.is_a?(Integer) && @trust_proxy.positive? then @trust_proxy
               else 0
               end
        return remote if hops.zero?

        list = env["HTTP_X_FORWARDED_FOR"].to_s.split(",").map(&:strip).reject(&:empty?)
        return remote if list.empty?

        list[[0, list.length - hops].max]
      end

      def absolute_url(env)
        forwarded = BotProtection.truthy?(@trust_proxy) ? env["HTTP_X_FORWARDED_HOST"] : nil
        host = [forwarded, env["HTTP_HOST"]].find { |h| h.is_a?(String) && !h.empty? } || server_host(env)
        "#{secure?(env) ? 'https' : 'http'}://#{host.split(',', -1).first.to_s.strip}#{original_url(env)}"
      end

      # No Host header (HTTP/1.0): Rack's SERVER_NAME / SERVER_PORT, else localhost.
      def server_host(env)
        name = env["SERVER_NAME"].to_s
        return "localhost" if name.empty?

        port = env["SERVER_PORT"].to_s
        default = secure?(env) ? "443" : "80"
        port.empty? || port == default ? name : "#{name}:#{port}"
      end

      def verify_url(policy, env)
        base = policy["verifyUrl"].to_s
        sep = base.include?("?") ? "&" : "?"
        "#{base}#{sep}return=#{encode_uri_component(absolute_url(env))}"
      end

      # A path on this site: leading slashes and backslashes collapse to one, so //evil.example cannot
      # redirect off-site.
      def safe_local_path(path)
        "/#{path.to_s.sub(%r{\A[/\\]+}, '')}"
      end

      # ------------------------------------------------------------------------------ encoding

      # JavaScript's encodeURIComponent.
      def encode_uri_component(text)
        text.to_s.b.gsub(/[^A-Za-z0-9\-_.!~*'()]/n) { |c| format("%%%02X", c.ord) }
      end

      # JavaScript's decodeURIComponent: '+' stays, a bad escape or invalid UTF-8 raises ArgumentError.
      def decode_uri_component(text)
        raise ArgumentError, "bad escape" if text.match?(/%(?![0-9A-Fa-f]{2})/)

        decoded = text.b.gsub(/%([0-9A-Fa-f]{2})/n) { Regexp.last_match(1).to_i(16).chr }
        decoded.force_encoding(Encoding::UTF_8)
        raise ArgumentError, "invalid UTF-8" unless decoded.valid_encoding?

        decoded
      end

      # URLSearchParams parsing: '+' is a space, bad escapes stay literal, invalid UTF-8 is replaced.
      def parse_query(query)
        query = query[1..] if query.start_with?("?")
        query.split("&").reject(&:empty?).map do |piece|
          name, value = piece.split("=", 2)
          [form_decode(name), form_decode(value.to_s)]
        end
      end

      def form_decode(text)
        text.b.tr("+", " ").gsub(/%([0-9A-Fa-f]{2})/n) { Regexp.last_match(1).to_i(16).chr }
            .force_encoding(Encoding::UTF_8).scrub
      end

      def html_encode(text)
        text.to_s.gsub("&", "&amp;").gsub("<", "&lt;").gsub(">", "&gt;").gsub('"', "&quot;").gsub("'", "&#39;")
      end

      # ------------------------------------------------------------------------------ responses

      def json(status, body, extra = {})
        headers = { "content-type" => "application/json; charset=utf-8", "cache-control" => "no-store" }
        [status, headers.merge(extra), [JSON.generate(body)]]
      end

      def redirect(location, extra = {})
        [302, extra.merge("location" => location, "cache-control" => "no-store"), []]
      end

      def log(level, message)
        @logger.public_send(level, message)
      rescue StandardError
        nil
      end
    end
  end
end
