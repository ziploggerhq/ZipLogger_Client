# frozen_string_literal: true

require "digest"
require "ipaddr"
require "json"
require "openssl"
require "resolv"
require "time"

module Ziplogger
  # ZipLogger Bot Protection for Rack applications (Rails, Sinatra, Hanami, Roda, plain config.ru).
  #
  # The decision is local: a short-lived verification token (ES256 JWS) issued by ZipLogger is checked
  # against the public keys in the site's protection policy, which this library downloads with a secret
  # +botprotect+ API key and keeps current. Nothing on the request path waits on ZipLogger.
  #
  # The rules (path normalisation, pattern matching, rule priority, token validation, the decision) are the
  # same as the Node.js, ASP.NET Core and WordPress implementations; the shared conformance vectors in
  # test/fixtures/bot-protection-conformance.json pin them across all of them.
  #
  # Policies, rules and keys are the parsed JSON of the policy (Hashes with String keys).
  module BotProtection
    POLICY_FORMAT = 1
    ISSUER = "ziplogger"
    TOKEN_TYPE = "zlbv"
    SKEW_SECONDS = 60
    MAX_TOKEN_LENGTH = 2048

    # The outcome of validating a verification token. +status+ is one of: missing, valid, malformed,
    # bad_signature, unknown_key, expired, not_yet_valid, wrong_tenant, wrong_site, wrong_session,
    # wrong_browser, revoked. +claims+ is nil until the signature has been checked.
    TokenCheck = Struct.new(:status, :claims)

    # The verified claims of a token.
    Claims = Struct.new(:version, :issuer, :tenant, :site, :session, :classification, :human_score, :category,
                        :user_agent_hash, :issued_at, :expires_at, :id, keyword_init: true)

    # One request's decision. +action+: allow | challenge | block | unavailable. +intended+ is what an enforcing
    # rule would do; +outcome+ is what gets counted (allowed, challenged, would_challenge, blocked, would_block,
    # unavailable). +rule+ is the policy's rule Hash, or nil.
    Decision = Struct.new(:action, :intended, :rule, :outcome, :reason, :token_status, :claims, :normalized_path,
                          keyword_init: true)

    # The readings of one request's path. +all+: every distinct one, the canonical one first, never empty.
    # +truncated+: the path was longer than MAX_PATH_LENGTH, so no exclusion applies to it and every rule does.
    PathViews = Struct.new(:all, :truncated)

    # A declared bot from the catalogue.
    Bot = Struct.new(:name, :token, :lower, :category, :verify_domains)

    class << self
      # -------------------------------------------------------------------------------- paths and patterns

      # How much of a path is read (query string not counted). A longer one is not matched against patterns: it is
      # never excluded and every rule applies to it.
      MAX_PATH_LENGTH = 2048

      # One well-formed UTF-8 sequence of two to four bytes.
      UTF8_SEQUENCE = /\G(?:[\xC2-\xDF][\x80-\xBF]|\xE0[\xA0-\xBF][\x80-\xBF]|[\xE1-\xEC\xEE\xEF][\x80-\xBF]{2}|
                        \xED[\x80-\x9F][\x80-\xBF]|\xF0[\x90-\xBF][\x80-\xBF]{2}|[\xF1-\xF3][\x80-\xBF]{3}|
                        \xF4[\x80-\x8F][\x80-\xBF]{2})/nx.freeze
      private_constant :UTF8_SEQUENCE

      # The canonical reading of a path: what is recorded and reported. Never empty.
      def normalize_path(path)
        path_views(path).all.first
      end

      # Every distinct reading of a request's path (PathViews), the canonical one first.
      #
      # The middleware cannot know how the application's router reads an unusual path: whether +%2F+ separates
      # segments, whether +..+ is resolved, whether +;x=1+ is dropped, whether +\+ is a slash, whether +#+ ends the
      # path. Each choice is a reading. A rule applies when it matches any reading; an exclusion only when it covers
      # every one, so writing a path differently can only bring a request under more protection. An ordinary path has
      # one reading. +targets+: the raw request target, and the same path as other layers saw it.
      def path_views(*targets)
        all = []
        truncated = false
        targets.compact.each do |target|
          # A target may be written with scheme and host ("GET http://host/path", what a proxy is sent).
          path = utf8(target.to_s).sub(%r{\A[A-Za-z][A-Za-z0-9+.-]*://[^/?#\\]*}, "")
          path = "/#{path}" unless path.start_with?("/", "\\")
          path = path[0, path.index("?") || path.length]
          if path.length > MAX_PATH_LENGTH
            truncated = true
            path = path[0, MAX_PATH_LENGTH]
          end
          # A choice is only tried when the path has the character it is about: otherwise both give the same reading.
          both = ->(pattern) { path.match?(pattern) ? [true, false] : [true] }
          choices = [both.call(/#/), both.call(/;|%3b/i), both.call(/\\|%5c/i), both.call(/\.|%2e/i),
                     both.call(/%(?:2f|5c|25)/i), both.call(/[\x00-\x1F\x7F]|%(?:[01][0-9a-f]|7f)/i)]
          all.concat(choices[0].product(*choices[1..]).map { |choice| path_view(path, *choice) })
        end
        all.uniq!
        PathViews.new(all.empty? ? ["/"] : all, truncated)
      end

      # Whether a pattern names a file type (+/**.js+, +/static/*.css+): its last segment is only wildcards and
      # extensions. As an exclusion it covers fetching such a file (GET, HEAD) and nothing else.
      def file_type?(pattern)
        pattern.to_s.split("/", -1).last.to_s.match?(/\A\*+(?:\.[A-Za-z0-9]+)+\z/)
      end

      # Whether one of the exclusions covers one reading. +methods+: every method the request may be handled as.
      def excluded?(exclusions, methods, view)
        reads = methods.all? { |m| m == "GET" || m == "HEAD" }
        Array(exclusions).any? { |x| (reads || !file_type?(x)) && matches_pattern?(x, view) }
      end

      # Whether one reading of a path (path_views) matches a rule pattern. +/x/*+ and +/x/**+ cover +/x+ too.
      def matches_pattern?(pattern, normalized_path)
        p = canonical_pattern(pattern.to_s)
        if p.end_with?("/**") || p.end_with?("/*")
          prefix = p[0, p.rindex("/")]
          return true if prefix.empty?
          return normalized_path == prefix || normalized_path.start_with?("#{prefix}/") unless prefix.include?("*")

          return glob_prefix(prefix.b, normalized_path.b)
        end
        # No wildcard: the pattern is the path. Otherwise the text before the first wildcard and after the last one
        # must be there: most patterns are told apart here, without the full comparison.
        star = p.index("*")
        return p == normalized_path unless star

        tail = p[(p.rindex("*") + 1)..]
        return false if normalized_path.length < star + tail.length
        return false unless normalized_path.start_with?(p[0, star]) && normalized_path.end_with?(tail)

        glob_row(p.b, normalized_path.b)[normalized_path.bytesize] == 1
      end

      def specificity(pattern)
        pattern.to_s.each_char.count { |c| c != "*" }
      end

      # -------------------------------------------------------------------------------- declared bots

      # The bot a user agent names, if any. A user agent is a label, never proof.
      def identify_bot(user_agent)
        return nil if user_agent.nil? || user_agent.to_s.strip.empty?

        ua = utf8(user_agent.to_s).downcase
        BOTS.find { |bot| ua.include?(bot.lower) }
      end

      # -------------------------------------------------------------------------------- IP networks

      # The address as network-order bytes (4 or 16, binary String), or nil.
      def parse_ip(text)
        return nil unless text.is_a?(String)

        s = text.strip
        s = s[1..-2] if s.start_with?("[") && s.end_with?("]")
        zone = s.index("%")
        s = s[0, zone] if zone
        return nil unless s.match?(Resolv::IPv4::Regex) || s.match?(Resolv::IPv6::Regex)

        IPAddr.new(s).hton
      rescue IPAddr::Error, ArgumentError
        nil
      end

      def to_v4_if_mapped(bytes)
        if bytes && bytes.bytesize == 16 && bytes.byteslice(0, 10).bytes.all?(&:zero?) &&
           bytes.getbyte(10) == 0xff && bytes.getbyte(11) == 0xff
          return bytes.byteslice(12, 4)
        end

        bytes
      end

      # Whether +ip+ is inside +cidr+ (IPv4 or IPv6; IPv4-mapped IPv6 compares as IPv4).
      def cidr_contains?(cidr, ip)
        return false unless cidr.is_a?(String) && !cidr.empty?

        parts = cidr.strip.split("/", -1)
        network = parse_ip(parts[0])
        addr = parse_ip(ip)
        return false if network.nil? || addr.nil?

        max = network.bytesize * 8
        prefix = max
        if parts.length == 2
          return false unless parts[1].match?(/\A\d+\z/)

          prefix = parts[1].to_i
          return false if prefix.negative? || prefix > max
        elsif parts.length != 1
          return false
        end
        addr = to_v4_if_mapped(addr)
        if network.bytesize == 16 && to_v4_if_mapped(network).bytesize == 4
          network = to_v4_if_mapped(network)
          prefix = [0, prefix - 96].max
        end
        return false if addr.bytesize != network.bytesize

        full = prefix / 8
        return false if addr.byteslice(0, full) != network.byteslice(0, full)

        rest = prefix % 8
        return true if rest.zero?

        mask = (0xff << (8 - rest)) & 0xff
        (addr.getbyte(full) & mask) == (network.getbyte(full) & mask)
      end

      # -------------------------------------------------------------------------------- verification tokens

      # The token's browser binding: first 16 bytes of SHA-256 of the User-Agent, base64url.
      def hash_user_agent(user_agent)
        base64url(Digest::SHA256.digest(user_agent.nil? ? "" : user_agent.to_s.b).byteslice(0, 16))
      end

      # Constant-time comparison of two strings (nil compares as "").
      def fixed_equals?(a, b)
        x = a.nil? ? "".b : a.to_s.b
        y = b.nil? ? "".b : b.to_s.b
        x.bytesize == y.bytesize && OpenSSL.fixed_length_secure_compare(x, y)
      end

      # Validates a verification token against a policy and the request it came with. Never raises.
      # +session_id+ nil means "not session-bound" (a cookie token); anything else, "" included, must be the
      # token's own session. +now_ms+ is milliseconds since the epoch.
      def validate_token(token, policy, user_agent, session_id, now_ms)
        return TokenCheck.new("missing", nil) if !token.is_a?(String) || token.strip.empty?
        return TokenCheck.new("malformed", nil) if token.length > MAX_TOKEN_LENGTH

        parts = token.split(".", -1)
        return TokenCheck.new("malformed", nil) if parts.length != 3

        kid = nil
        begin
          header = JSON.parse(utf8(from_base64url(parts[0])))
          return TokenCheck.new("malformed", nil) unless header.is_a?(Hash)
          # Only ES256: "none", HS256 with the public key as a secret and every other confusion stop here.
          return TokenCheck.new("malformed", nil) if header["alg"] != "ES256" || header["typ"] != TOKEN_TYPE
          return TokenCheck.new("malformed", nil) if !header["kid"].nil? && !header["kid"].is_a?(String)

          kid = header["kid"]
        rescue StandardError
          return TokenCheck.new("malformed", nil)
        end

        key = kid.nil? ? nil : Array(policy["keys"]).find { |k| k.is_a?(Hash) && k["kid"] == kid }
        return TokenCheck.new("unknown_key", nil) unless key

        signature = begin
          from_base64url(parts[2])
        rescue StandardError
          return TokenCheck.new("malformed", nil)
        end
        return TokenCheck.new("bad_signature", nil) if signature.bytesize != 64
        return TokenCheck.new("bad_signature", nil) unless es256_verify(key, "#{parts[0]}.#{parts[1]}".b, signature)

        c = begin
          read_claims(utf8(from_base64url(parts[1])))
        rescue StandardError
          return TokenCheck.new("malformed", nil)
        end
        return TokenCheck.new("malformed", nil) if c.issuer != ISSUER || c.version != 1

        now = (now_ms / 1000.0).floor
        return TokenCheck.new("expired", c) if c.expires_at + SKEW_SECONDS < now
        return TokenCheck.new("not_yet_valid", c) if c.issued_at - SKEW_SECONDS > now
        return TokenCheck.new("wrong_tenant", c) unless fixed_equals?(c.tenant, policy["tenant"])
        return TokenCheck.new("wrong_site", c) unless fixed_equals?(c.site, policy["site"])

        revoked_before = epoch_seconds(policy["revokedBefore"])
        return TokenCheck.new("revoked", c) if revoked_before && c.issued_at < revoked_before
        return TokenCheck.new("revoked", c) if Array(policy["revokedTokenIds"]).include?(c.id)
        return TokenCheck.new("wrong_browser", c) unless fixed_equals?(c.user_agent_hash, hash_user_agent(user_agent))
        return TokenCheck.new("wrong_session", c) if !session_id.nil? && !fixed_equals?(c.session, session_id)

        TokenCheck.new("valid", c)
      end

      # -------------------------------------------------------------------------------- the decision

      # The request's methods, upper-case, the real one first.
      def method_list(method, others = nil)
        first = method.nil? || method.to_s.empty? ? "GET" : method.to_s
        [first, *Array(others).map(&:to_s).reject(&:empty?)].map(&:upcase).uniq
      end

      # The rule that covers one reading of a path (path_views), or nil: lowest priority, then most specific
      # pattern, then the older rule. +methods+: one method, or every method the request may be handled as.
      def select_rule(policy, methods, normalized_path)
        methods = method_list(methods) unless methods.is_a?(Array)
        best = nil
        best_specificity = -1
        Array(policy["rules"]).each do |rule|
          next unless active?(rule) && covers?(rule, methods)

          spec = -1
          patterns = rule["scope"] == "website" && Array(rule["patterns"]).empty? ? ["/**"] : Array(rule["patterns"])
          patterns.each { |p| spec = [spec, specificity(p)].max if matches_pattern?(p, normalized_path) }
          next if spec.negative?
          next if excluded?(rule["exclusions"], methods, normalized_path)

          if best.nil? || lt?(rule["priority"], best["priority"]) ||
             (rule["priority"] == best["priority"] && spec > best_specificity) ||
             (rule["priority"] == best["priority"] && spec == best_specificity && lt?(rule["order"], best["order"]))
            best = rule
            best_specificity = spec
          end
        end
        best
      end

      # +request+: { automation_secret:, client_ip:, user_agent: }.
      def trusted_automation?(policy, request)
        Array(policy["trustedAutomation"]).each do |t|
          next unless t.is_a?(Hash)

          secret = request[:automation_secret]
          if truthy?(t["secretHash"]) && truthy?(secret)
            hash = Digest::SHA256.hexdigest(secret.to_s.b)
            return true if fixed_equals?(hash, t["secretHash"].to_s.downcase)
          end
          cidrs = Array(t["cidrs"])
          ip = request[:client_ip]
          next unless !cidrs.empty? && truthy?(ip) && cidrs.any? { |c| cidr_contains?(c, ip) }

          contains = t["userAgentContains"]
          return true if !truthy?(contains) || utf8(request[:user_agent].to_s).downcase.include?(utf8(contains.to_s).downcase)
        end
        false
      end

      # The rules +evaluate+ would judge the request by (none while protection is off).
      def applicable_rules(policy, methods, views)
        policy["enabled"] ? readings(policy, methods, views).map(&:first).compact : []
      end

      # Decides one request. Pure: the same policy, request, clock and availability always give the same answer.
      # Every reading of the path (path_views) is judged on its own and the strictest verdict is the answer.
      # +request+: { method:, path:, user_agent:, client_ip:, token:, session_id:, automation_secret:,
      # other_paths: the same path as other layers see it, other_methods: what else the application may handle the
      # request as (a method override) }.
      # +verified_crawler_category+: the category of a crawler verified by DNS, or nil.
      def evaluate(policy, request, now_ms, verification_available = true, verified_crawler_category = nil)
        views = path_views(request[:path], *Array(request[:other_paths]))
        path = views.all.first
        return allow_decision(path, nil, "protection_off") unless policy["enabled"]

        methods = method_list(request[:method], request[:other_methods])
        decisions = readings(policy, methods, views).map do |rule, reason|
          next allow_decision(path, nil, reason) unless rule

          judge(policy, request, rule, path, now_ms, verification_available, verified_crawler_category)
        end
        decisions.max_by.with_index { |d, i| [severity(d), -i] } # the earlier one between two equals
      end

      # The verdict of one rule on the request.
      def judge(policy, request, rule, path, now_ms, verification_available, verified_crawler_category)
        return allow_decision(path, rule, "trusted_automation") if trusted_automation?(policy, request)

        categories = Array(rule["allowCategories"])
        if !categories.empty? && truthy?(verified_crawler_category) && categories.include?(verified_crawler_category)
          return allow_decision(path, rule, "verified_crawler")
        end

        check = validate_token(request[:token], policy, request[:user_agent], request[:session_id], now_ms)
        status = check.status
        claims = check.claims
        if status == "valid" && claims
          if claims.classification == "human" && ge?(claims.human_score, rule["humanThreshold"])
            return finish(path, rule, "allow", "verified_human", status, claims)
          end
          if claims.classification == "bot" && claims.human_score.is_a?(Numeric) && ge?(1 - claims.human_score, rule["botThreshold"])
            return finish(path, rule, "block", "bot", status, claims)
          end

          intended = unknown_action(rule)
          reason = "below_threshold"
        else
          reason = case status
                   when "missing" then "unverified"
                   when "expired" then "expired_token"
                   else "invalid_token"
                   end
          intended = unknown_action(rule)
        end
        if intended != "allow" && !verification_available
          return rule["failMode"] == "closed" ? finish(path, rule, "unavailable", "fail_closed", status, claims)
                                               : finish(path, rule, "allow", "fail_open", status, claims)
        end
        finish(path, rule, intended, reason, status, claims)
      end

      # -------------------------------------------------------------------------------- shared helpers

      def base64url(bytes)
        [bytes].pack("m0").tr("+/", "-_").delete("=")
      end

      # Strict alphabet, lenient trailing bits (like Node's Buffer.from(s, 'base64url')).
      def from_base64url(text)
        raise ArgumentError, "bad base64url" if !text.is_a?(String) || !text.match?(/\A[A-Za-z0-9_-]*\z/) || text.length % 4 == 1

        padded = text.tr("-_", "+/")
        padded += "=" * ((4 - (padded.length % 4)) % 4)
        padded.unpack1("m")
      end

      # Milliseconds since the epoch, as a Float (the unit the decision functions take).
      def now_ms
        Process.clock_gettime(Process::CLOCK_REALTIME, :float_millisecond)
      end

      # Text as valid UTF-8 (invalid bytes replaced), never raising on odd request bytes.
      def utf8(text)
        s = text.to_s
        return s if s.encoding == Encoding::UTF_8 && s.valid_encoding?

        s.dup.force_encoding(Encoding::UTF_8).scrub
      end

      def truthy?(value)
        !(value.nil? || value == false || value == "" || (value.is_a?(Numeric) && value.zero?))
      end

      private

      def path_view(path, cut_fragment, keep_parameters, backslash_separates, resolve_dots, keep_separators, keep_controls)
        path = path[0, path.index("#") || path.length] if cut_fragment
        text = decode_path(path, keep_separators, keep_controls, false)
        text = text.tr("\\", "/") if backslash_separates
        segments = []
        text.split("/").each do |seg|
          seg = seg[0, seg.index(";") || seg.length] unless keep_parameters
          next if seg.empty? || (resolve_dots && seg == ".")

          if resolve_dots && seg == ".."
            segments.pop
            next
          end
          segments << seg
        end
        "/#{segments.join('/')}"
      end

      # Percent-decodes and lower-cases ASCII letters. Stays an escape (lower-case hex): a byte sequence that is not
      # valid UTF-8, +%2F %5C %25+ with +keep_separators+, and +%2A+ (a star is the wildcard only when written bare in
      # a pattern; in a path it is +%2a+). A control character becomes an escape, or is dropped.
      def decode_path(text, keep_separators, keep_controls, is_pattern)
        out = text.b.gsub(/(?:%[0-9A-Fa-f]{2})++|[\x00-\x1F\x7F]|\*/n) do |run|
          next (is_pattern ? "*" : "%2a") if run == "*"

          bytes = run.start_with?("%") ? [run.delete("%")].pack("H*") : run
          decoded = "".b
          i = 0
          while i < bytes.bytesize
            o = bytes.getbyte(i)
            c = bytes.byteslice(i, 1)
            if o >= 0x80 && (m = UTF8_SEQUENCE.match(bytes, i))
              decoded << m[0]
              i += m[0].bytesize
              next
            end
            if o < 0x20 || o == 0x7F
              decoded << format("%%%02x", o) if keep_controls
            elsif o >= 0x80 || c == "*" || (keep_separators && ["/", "\\", "%"].include?(c))
              decoded << format("%%%02x", o)
            else
              decoded << c
            end
            i += 1
          end
          decoded
        end
        out.tr("A-Z", "a-z").force_encoding(Encoding::UTF_8)
      end

      PATTERN_CACHE = {} # guarded by PATTERN_MUTEX
      PATTERN_MUTEX = Mutex.new
      private_constant :PATTERN_CACHE, :PATTERN_MUTEX

      # A pattern in the form paths are compared in, without a trailing slash.
      def canonical_pattern(pattern)
        PATTERN_MUTEX.synchronize do
          PATTERN_CACHE.clear if PATTERN_CACHE.size >= 4096
          PATTERN_CACHE[pattern] ||= begin
            p = decode_path(utf8(pattern), true, true, true)
            p = p.sub(%r{/+\z}, "") if p.length > 1 && p.end_with?("/") && !p.end_with?("*/")
            p.freeze
          end
        end
      end

      # The rule's method list is empty or names one of the request's methods. HEAD is a GET without the body
      # (servers route it to GET handlers), so a GET rule covers it too.
      def covers?(rule, methods)
        listed = Array(rule["methods"]).map { |x| x.to_s.upcase }
        listed.empty? || listed.any? { |u| methods.include?(u) || (u == "GET" && methods.include?("HEAD")) }
      end

      # What each reading of the path comes under, in order: [rule, nil] (each rule once), or [nil, reason]. A path
      # too long to read comes under every rule that covers its methods.
      def readings(policy, methods, views)
        if views.truncated
          rules = Array(policy["rules"]).select { |r| active?(r) && covers?(r, methods) }.map { |r| [r, nil] }
          return rules.empty? ? [[nil, "no_rule"]] : rules
        end
        list = views.all.map do |view|
          next [nil, "excluded"] if excluded?(policy["exclusions"], methods, view)

          rule = select_rule(policy, methods, view)
          [rule, rule ? nil : "no_rule"]
        end
        list.uniq { |rule, reason| [rule.object_id, reason] }
      end

      # How strict a verdict is: the higher one wins between two readings of the same path.
      def severity(decision)
        return decision.action == "challenge" ? 4 : 5 unless decision.action == "allow"
        return 3 if decision.outcome == "would_block"
        return 2 if decision.outcome == "would_challenge"

        decision.rule ? 1 : 0
      end

      # +*+ matches anything but +/+, +**+ matches anything. Bit j of the answer says whether the whole pattern matches
      # the first j bytes. One integer operation per pattern character over the whole text: no backtracking, and fast
      # enough in Ruby for the longest path. Both arguments are binary strings.
      def glob_row(pattern, text)
        full = (1 << (text.bytesize + 1)) - 1
        masks = {}
        # Bit j: byte j - 1 of the text is this character.
        at = lambda do |char|
          masks[char] ||= begin
            set = char.match?(/[a-z0-9\/]/n) ? char : "\\#{char}".b
            flags = text.tr("^#{set}".b, "\0").tr("^\0", "1").tr("\0", "0")
            flags.reverse.to_i(2) << 1
          end
        end
        row = 1
        i = 0
        while i < pattern.bytesize && row != 0
          char = pattern.byteslice(i, 1)
          if char == "*" && pattern.getbyte(i + 1) == 42
            row = full & ~((row & -row) - 1) # every position from the first match on
            i += 2
            next
          end
          if char == "*"
            inside = full & ~1 & ~at.call("/")
            start = (row << 1) & inside
            row |= start | (((start + inside) ^ inside) & inside) # the carry runs to the end of each segment
          else
            row = (row << 1) & at.call(char)
          end
          i += 1
        end
        row
      end

      # The prefix matches the path, or a leading run of its whole segments.
      def glob_prefix(prefix, path)
        row = glob_row(prefix, path)
        return true if row[path.bytesize] == 1

        i = 0
        while (i = path.index("/", i + 1))
          return true if row[i] == 1
        end
        false
      end

      # A raw 64-byte r||s ES256 signature checked against a JWK's x/y.
      def es256_verify(jwk, data, signature)
        key = public_key(jwk)
        return false unless key

        r = OpenSSL::BN.new(signature.byteslice(0, 32), 2)
        s = OpenSSL::BN.new(signature.byteslice(32, 32), 2)
        der = OpenSSL::ASN1::Sequence.new([OpenSSL::ASN1::Integer.new(r), OpenSSL::ASN1::Integer.new(s)]).to_der
        key.verify("SHA256", der, data)
      rescue StandardError
        false
      end

      KEY_CACHE = {} # guarded by KEY_MUTEX
      KEY_MUTEX = Mutex.new
      private_constant :KEY_CACHE, :KEY_MUTEX

      # The P-256 public key for a JWK, built from a DER SubjectPublicKeyInfo (OpenSSL 3 keys are immutable).
      def public_key(jwk)
        id = "#{jwk['kid']}:#{jwk['x']}:#{jwk['y']}"
        KEY_MUTEX.synchronize do
          return KEY_CACHE[id] if KEY_CACHE.key?(id)
        end
        x = from_base64url(jwk["x"])
        y = from_base64url(jwk["y"])
        return nil unless x.bytesize == 32 && y.bytesize == 32

        spki = OpenSSL::ASN1::Sequence.new([
                                             OpenSSL::ASN1::Sequence.new([
                                                                           OpenSSL::ASN1::ObjectId.new("id-ecPublicKey"),
                                                                           OpenSSL::ASN1::ObjectId.new("prime256v1")
                                                                         ]),
                                             OpenSSL::ASN1::BitString.new("\x04".b + x + y)
                                           ])
        key = OpenSSL::PKey::EC.new(spki.to_der)
        KEY_MUTEX.synchronize do
          KEY_CACHE.clear if KEY_CACHE.size > 64
          KEY_CACHE[id] = key
        end
        key
      rescue StandardError
        nil
      end

      STRING_CLAIMS = %w[iss tid site sid cls cat uah jti].freeze
      NUMBER_CLAIMS = %w[v iat exp].freeze
      private_constant :STRING_CLAIMS, :NUMBER_CLAIMS

      # Type checks match Node: string claims may be absent or null; v/iat/exp must be absent or a whole
      # number (1.0 is whole, 1.5 and null are not); hs must be absent or a number.
      def read_claims(json)
        c = JSON.parse(json)
        raise ArgumentError, "claims" unless c.is_a?(Hash)

        STRING_CLAIMS.each { |f| raise ArgumentError, f unless c[f].nil? || c[f].is_a?(String) }
        NUMBER_CLAIMS.each { |f| raise ArgumentError, f if c.key?(f) && !whole_number?(c[f]) }
        raise ArgumentError, "hs" if c.key?("hs") && !(c["hs"].is_a?(Integer) || c["hs"].is_a?(Float))

        Claims.new(
          version: c.key?("v") ? whole(c["v"]) : 1,
          issuer: c.key?("iss") ? c["iss"] : ISSUER,
          tenant: c["tid"] || "",
          site: c["site"] || "",
          session: c["sid"] || "",
          classification: c.key?("cls") ? c["cls"] : "unknown",
          human_score: c["hs"] || 0,
          category: c["cat"],
          user_agent_hash: c["uah"] || "",
          issued_at: c.key?("iat") ? whole(c["iat"]) : 0,
          expires_at: c.key?("exp") ? whole(c["exp"]) : 0,
          id: c["jti"] || ""
        )
      end

      def whole_number?(value)
        value.is_a?(Integer) || (value.is_a?(Float) && value.finite? && value == value.floor)
      end

      def whole(value)
        value.is_a?(Float) ? value.to_i : value
      end

      def epoch_seconds(value)
        return nil unless value.is_a?(String) && !value.empty?

        time = begin
          Time.iso8601(value)
        rescue ArgumentError
          begin
            Time.parse(value)
          rescue ArgumentError
            nil
          end
        end
        time&.to_i
      end

      def active?(rule)
        rule.is_a?(Hash) && %w[monitor enforce].include?(rule["mode"])
      end

      # JavaScript's < on numbers: anything that is not a number compares false.
      def lt?(a, b)
        a.is_a?(Numeric) && b.is_a?(Numeric) && a < b
      end

      def ge?(a, b)
        a.is_a?(Numeric) && b.is_a?(Numeric) && a >= b
      end

      def unknown_action(rule)
        case rule["unknownPolicy"]
        when "allow" then "allow"
        when "block" then "block"
        else "challenge"
        end
      end

      def allow_decision(path, rule, reason)
        Decision.new(action: "allow", intended: "allow", rule: rule, outcome: "allowed", reason: reason,
                     token_status: "missing", claims: nil, normalized_path: path)
      end

      def finish(path, rule, intended, reason, status, claims)
        enforce = rule["mode"] == "enforce"
        action = enforce ? intended : "allow"
        outcome = case intended
                  when "block" then enforce ? "blocked" : "would_block"
                  when "challenge" then enforce ? "challenged" : "would_challenge"
                  when "unavailable" then enforce ? "unavailable" : "would_block"
                  else "allowed"
                  end
        Decision.new(action: action, intended: intended, rule: rule, outcome: outcome, reason: reason,
                     token_status: status, claims: claims, normalized_path: path)
      end
    end

    # Not googleusercontent.com: every Google Cloud VM has a matching *.bc.googleusercontent.com PTR record.
    BOTS = [
      ["Googlebot", "Googlebot", "search_engine", ["googlebot.com", "google.com"]],
      ["Google-InspectionTool", "Google-InspectionTool", "search_engine", ["google.com"]],
      ["AdsBot-Google", "AdsBot-Google", "search_engine", ["google.com"]],
      ["Bingbot", "bingbot", "search_engine", ["search.msn.com"]],
      ["Applebot", "Applebot", "search_engine", ["applebot.apple.com"]],
      ["YandexBot", "YandexBot", "search_engine", ["yandex.ru", "yandex.net", "yandex.com"]],
      ["Baiduspider", "Baiduspider", "search_engine", ["baidu.com", "baidu.jp"]],
      ["Yahoo Slurp", "Slurp", "search_engine", ["crawl.yahoo.net"]],
      ["DuckDuckBot", "DuckDuckBot", "search_engine", []],
      ["PetalBot", "PetalBot", "search_engine", ["petalsearch.com"]],
      ["SeznamBot", "SeznamBot", "search_engine", ["seznam.cz"]],
      ["GPTBot", "GPTBot", "ai_crawler", []],
      ["OAI-SearchBot", "OAI-SearchBot", "ai_crawler", []],
      ["ChatGPT-User", "ChatGPT-User", "ai_crawler", []],
      ["ClaudeBot", "ClaudeBot", "ai_crawler", []],
      ["Claude-User", "Claude-User", "ai_crawler", []],
      ["Claude-SearchBot", "Claude-SearchBot", "ai_crawler", []],
      ["anthropic-ai", "anthropic-ai", "ai_crawler", []],
      ["PerplexityBot", "PerplexityBot", "ai_crawler", []],
      ["Perplexity-User", "Perplexity-User", "ai_crawler", []],
      ["Amazonbot", "Amazonbot", "ai_crawler", ["crawl.amazonbot.amazon"]],
      ["CCBot", "CCBot", "ai_crawler", []],
      ["Bytespider", "Bytespider", "ai_crawler", []],
      ["Meta-ExternalAgent", "meta-externalagent", "ai_crawler", []],
      ["cohere-ai", "cohere-ai", "ai_crawler", []],
      ["Diffbot", "Diffbot", "ai_crawler", []],
      ["YouBot", "YouBot", "ai_crawler", []],
      ["UptimeRobot", "UptimeRobot", "monitoring", []],
      ["Pingdom", "Pingdom", "monitoring", []],
      ["StatusCake", "StatusCake", "monitoring", []],
      ["Site24x7", "Site24x7", "monitoring", []],
      ["Better Stack", "Better Uptime", "monitoring", []],
      ["Datadog Synthetics", "DatadogSynthetics", "monitoring", []],
      ["New Relic Synthetics", "NewRelicSynthetics", "monitoring", []],
      ["Checkly", "Checkly", "monitoring", []],
      ["ZipLogger Synthetics", "ZipLogger-Synthetics", "monitoring", []],
      ["Lighthouse", "Lighthouse", "monitoring", []],
      ["GTmetrix", "GTmetrix", "monitoring", []],
      ["Facebook preview", "facebookexternalhit", "link_preview", []],
      ["Twitterbot", "Twitterbot", "link_preview", []],
      ["LinkedInBot", "LinkedInBot", "link_preview", []],
      ["Slackbot", "Slackbot", "link_preview", []],
      ["Discordbot", "Discordbot", "link_preview", []],
      ["WhatsApp", "WhatsApp/", "link_preview", []],
      ["TelegramBot", "TelegramBot", "link_preview", []],
      ["Headless Chrome", "HeadlessChrome", "automated_browser", []],
      ["PhantomJS", "PhantomJS", "automated_browser", []],
      ["Scrapy", "Scrapy", "scraper", []],
      ["curl", "curl/", "scraper", []],
      ["Wget", "Wget/", "scraper", []],
      ["python-requests", "python-requests", "scraper", []],
      ["python-httpx", "python-httpx", "scraper", []],
      ["aiohttp", "aiohttp", "scraper", []],
      ["urllib", "Python-urllib", "scraper", []],
      ["Go http client", "Go-http-client", "scraper", []],
      ["Java http client", "Java/", "scraper", []],
      ["Apache HttpClient", "Apache-HttpClient", "scraper", []],
      ["OkHttp", "okhttp", "scraper", []],
      ["axios", "axios/", "scraper", []],
      ["node-fetch", "node-fetch", "scraper", []],
      ["undici", "undici", "scraper", []],
      ["libwww-perl", "libwww-perl", "scraper", []]
    ].map { |name, token, category, domains| Bot.new(name, token, token.downcase, category, domains.freeze).freeze }.freeze
  end
end
