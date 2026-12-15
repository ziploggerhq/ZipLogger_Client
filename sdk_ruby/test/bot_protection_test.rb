# frozen_string_literal: true

require_relative "bot_protection_helper"

BP = Ziplogger::BotProtection

# ---- the shared conformance vectors (same file as the Node, .NET and WordPress tests) -----------------------

class BotProtectionConformanceTest < Minitest::Test
  include BotProtectionFixtures

  def test_path_normalisation
    VECTORS["normalize"].each do |c|
      assert_equal c["expected"], BP.normalize_path(c["input"]), "normalize #{c['input'].inspect}"
    end
  end

  def test_pattern_matching
    VECTORS["matches"].each do |c|
      assert_equal c["matches"], BP.matches_pattern?(c["pattern"], c["path"]), "#{c['pattern']} ~ #{c['path']}"
    end
  end

  def test_readings_of_a_path
    VECTORS["views"].each do |c|
      views = BP.path_views(*c["targets"])
      assert_equal c["views"], views.all, c["targets"].inspect
      assert_equal c["truncated"], views.truncated, c["targets"].inspect
    end
  end

  def test_file_type_patterns
    VECTORS["fileTypes"].each { |c| assert_equal c["fileType"], BP.file_type?(c["pattern"]), c["pattern"] }
  end

  def test_declared_bot_identification
    VECTORS["identify"].each do |c|
      bot = BP.identify_bot(c["userAgent"])
      if c["category"].nil?
        assert_nil bot&.category, c["userAgent"].inspect
      else
        assert_equal c["category"], bot&.category, c["userAgent"].inspect
      end
    end
  end

  def test_token_validation
    VECTORS["tokenStatus"].each do |v|
      check = BP.validate_token(BotProtectionFixtures.tok(v["token"]), POLICY, v["userAgent"], v["sessionId"], NOW)
      assert_equal v["expected"], check.status, v["name"]
    end
  end

  def test_decisions
    VECTORS["decisions"].each do |v|
      r = v["request"]
      request = { method: r["method"], path: r["path"], user_agent: r["userAgent"], client_ip: r["clientIp"],
                  token: BotProtectionFixtures.tok(r["token"]), session_id: r["sessionId"],
                  automation_secret: r["automationSecret"],
                  other_paths: r["otherPaths"], other_methods: r["otherMethods"] }
      available = v.key?("verificationAvailable") && !v["verificationAvailable"].nil? ? v["verificationAvailable"] : true
      d = BP.evaluate(POLICY, request, NOW, available, v["verifiedCrawlerCategory"])
      got = "#{d.action} #{d.outcome} #{d.reason} #{d.rule ? d.rule['id'] : '-'}"
      want = "#{v['expect']['action']} #{v['expect']['outcome']} #{v['expect']['reason']} #{v['expect']['rule'] || '-'}"
      assert_equal want, got, v["name"]
    end
  end

  def test_vector_counts
    # Every section is present and non-empty, so a truncated fixture cannot pass silently.
    %w[normalize matches views fileTypes identify tokenStatus decisions].each { |k| refute_empty VECTORS[k], k }
  end
end

# ---- the pure functions ---------------------------------------------------------------------------------

class BotProtectionUnitTest < Minitest::Test
  include BotProtectionFixtures

  def test_ipv4_mapped_network_notation
    assert BP.cidr_contains?("::ffff:203.0.113.0/120", "203.0.113.7")
    refute BP.cidr_contains?("::ffff:203.0.113.0/120", "203.0.114.7")
    refute BP.cidr_contains?("10.0.0.0/33", "10.0.0.1")
    refute BP.cidr_contains?("not-an-ip/8", "10.0.0.1")
    refute BP.cidr_contains?("10.0.0.0/", "10.0.0.1")
    refute BP.cidr_contains?("10.0.0.0/8/8", "10.0.0.1")
    assert BP.cidr_contains?("10.0.0.0/8", "10.200.0.1")
    assert BP.cidr_contains?("2001:db8::/32", "[2001:db8::1]")
    refute BP.cidr_contains?("10.0.0.0/8", "010.0.0.1")
  end

  def test_token_binding_hash_matches_the_other_implementations
    assert_equal BP.base64url(Digest::SHA256.digest("")[0, 16]), BP.hash_user_agent("")
    assert_equal BP.hash_user_agent(""), BP.hash_user_agent(nil)
    assert_equal "6C8uW-MhtvnBz065m8pgUg", BP.hash_user_agent(UA)
  end

  def test_a_get_rule_covers_head_requests
    policy = { "enabled" => true, "rules" => [{ "id" => "g", "scope" => "page", "patterns" => ["/x/**"],
                                                "methods" => ["GET"], "mode" => "enforce", "priority" => 1,
                                                "order" => 0 }] }
    assert_equal "g", BP.select_rule(policy, "HEAD", "/x/1")["id"]
    assert_nil BP.select_rule(policy, "POST", "/x/1")
  end

  def test_website_scope_without_patterns_covers_every_path
    policy = { "enabled" => true, "rules" => [{ "id" => "w", "scope" => "website", "patterns" => [],
                                                "mode" => "monitor", "priority" => 1, "order" => 0 }] }
    assert_equal "w", BP.select_rule(policy, "GET", "/anything/at/all")["id"]
  end

  def test_wildcard_prefixes_match_long_paths_in_linear_time
    long_path = "/a" * 4000
    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    refute BP.matches_pattern?("/api/*/admin/**", long_path)
    assert BP.matches_pattern?("/a/*/a/**", long_path)
    assert BP.matches_pattern?("/x*/y/**", "/xa/y")
    assert BP.matches_pattern?("/x*/y/**", "/xa/y/z/w")
    refute BP.matches_pattern?("/x*/y/**", "/xa/yz")
    assert_operator Process.clock_gettime(Process::CLOCK_MONOTONIC) - started, :<, 2.0, "took too long"
  end

  # The integer matcher against the textbook one, on random patterns and paths.
  def test_the_matcher_agrees_with_a_reference_implementation
    reference = lambda do |p, t|
      next t.empty? if p.empty?
      next t[0] == p[0] && reference.call(p[1..], t[1..]) unless p[0] == "*"

      any = p.start_with?("**")
      rest = p[(any ? 2 : 1)..]
      (0..t.length).any? { |i| (any || !t[0, i].include?("/")) && reference.call(rest, t[i..]) }
    end
    random = Random.new(7)
    text = ->(alphabet, max) { "/#{Array.new(random.rand(max + 1)) { alphabet[random.rand(alphabet.length)] }.join}" }
    10_000.times do
      # Ends in a letter: the "/x/**" and trailing-slash forms have their own vectors.
      p = "#{text.call('a-/**', 8)}a"
      t = BP.normalize_path(text.call("a-/", 10))
      assert_equal reference.call(p, t), BP.matches_pattern?(p, t), "#{p} ~ #{t}"
    end
    ["^", "]", "[", "\\", "-", "&", "0", "1", "é"].each do |c|
      assert BP.matches_pattern?("/x*#{c}y", "/xa#{c == '\\' ? '\\' : c}y"), c
      refute BP.matches_pattern?("/x*#{c}y", "/xazy"), c
    end
  end

  def test_a_dns_failure_is_asked_again_after_a_minute
    now = NOW
    down = true
    verifier = BP::CrawlerVerifier.new(reverse: lambda { |_|
      raise "resolver down" if down

      ["crawl.googlebot.com"]
    }, lookup: ->(_) { ["66.249.66.1"] }, now: -> { now })
    assert_nil verifier.verify("Googlebot/2.1", "66.249.66.1")
    down = false
    assert_nil verifier.verify("Googlebot/2.1", "66.249.66.1"), "remembered for a minute"
    now += 61_000
    assert_equal "search_engine", verifier.verify("Googlebot/2.1", "66.249.66.1")
  end

  def test_googlebot_is_verified_only_through_googlebot_com_and_google_com
    g = BP.identify_bot("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")
    assert_equal ["googlebot.com", "google.com"], g.verify_domains
    assert_equal 62, BP::BOTS.length
  end

  def test_crawler_verification_needs_reverse_and_forward_dns_to_agree
    googlebot = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
    good = BP::CrawlerVerifier.new(reverse: ->(_) { ["crawl-66-249-66-1.googlebot.com."] },
                                   lookup: ->(_) { ["66.249.66.1"] })
    assert_equal "search_engine", good.verify(googlebot, "66.249.66.1")
    spoofed = BP::CrawlerVerifier.new(reverse: ->(_) { ["crawl.googlebot.com.evil.net"] }, lookup: ->(_) { ["1.2.3.4"] })
    assert_nil spoofed.verify(googlebot, "1.2.3.4")
    no_forward = BP::CrawlerVerifier.new(reverse: ->(_) { ["x.googlebot.com"] }, lookup: ->(_) { ["9.9.9.9"] })
    assert_nil no_forward.verify(googlebot, "1.2.3.4")
    unverifiable = BP::CrawlerVerifier.new(reverse: ->(_) { raise "should not be called" })
    assert_nil unverifiable.verify("GPTBot/1.0", "1.2.3.4")
    slow = BP::CrawlerVerifier.new(reverse: lambda { |_|
      sleep 2
      ["x.googlebot.com"]
    }, lookup: ->(_) { ["1.2.3.4"] }, timeout: 0.1)
    assert_nil slow.verify(googlebot, "1.2.3.4")
  end

  def test_crawler_verification_is_cached
    calls = 0
    verifier = BP::CrawlerVerifier.new(reverse: lambda { |_|
      calls += 1
      ["crawl.googlebot.com"]
    }, lookup: ->(_) { ["::ffff:66.249.66.1"] }, now: -> { NOW })
    2.times { assert_equal "search_engine", verifier.verify("Googlebot/2.1", "66.249.66.1") }
    assert_equal 1, calls
  end

  # Tokens signed here with a throwaway key: the claim type checks Node makes.
  def test_claim_types_follow_javascript_numbers
    key = OpenSSL::PKey::EC.generate("prime256v1")
    point = key.public_key.to_bn.to_s(2)
    policy = POLICY.merge("keys" => [{ "kid" => "t", "x" => BP.base64url(point[1, 32]), "y" => BP.base64url(point[33, 32]) }])
    now_s = (NOW / 1000).floor
    base = { "v" => 1, "iss" => "ziplogger", "tid" => "acme", "site" => "zbs_conformance", "sid" => "s",
             "cls" => "human", "hs" => 0.9, "uah" => BP.hash_user_agent(UA), "iat" => now_s - 10,
             "exp" => now_s + 600, "jti" => "j" }
    status = ->(claims) { BP.validate_token(sign(key, claims), policy, UA, nil, NOW).status }

    assert_equal "valid", status.call(base)
    assert_equal "valid", status.call(base.merge("iat" => (now_s - 10).to_f)), "a whole-number float is an integer"
    assert_equal "malformed", status.call(base.merge("iat" => now_s - 10.5)), "a fractional iat"
    assert_equal "malformed", status.call(base.merge("exp" => nil)), "a null exp"
    assert_equal "malformed", status.call(base.merge("hs" => "0.9")), "a string score"
    assert_equal "malformed", status.call(base.merge("tid" => 5)), "a numeric tenant"
    assert_equal "malformed", status.call(base.merge("iss" => nil)), "a null issuer"
    assert_equal "malformed", status.call(base.merge("v" => 2)), "another version"
    assert_equal "valid", status.call(base.reject { |k, _| k == "v" }), "v defaults to 1"
    assert_equal "valid", status.call(base.merge("hs" => 1)), "an integer score"
    check = BP.validate_token(sign(key, base.reject { |k, _| k == "cls" }), policy, UA, nil, NOW)
    assert_equal "unknown", check.claims.classification
  end

  def test_signature_tampering_and_bad_keys
    key = OpenSSL::PKey::EC.generate("prime256v1")
    point = key.public_key.to_bn.to_s(2)
    policy = POLICY.merge("keys" => [{ "kid" => "t", "x" => BP.base64url(point[1, 32]), "y" => "AAAA" }])
    claims = { "tid" => "acme", "site" => "zbs_conformance", "cls" => "human", "hs" => 1, "uah" => BP.hash_user_agent(UA),
               "iat" => (NOW / 1000).floor, "exp" => (NOW / 1000).floor + 60 }
    assert_equal "bad_signature", BP.validate_token(sign(key, claims), policy, UA, nil, NOW).status
    zero = "#{sign(key, claims).split('.')[0, 2].join('.')}.#{BP.base64url("\0".b * 64)}"
    assert_equal "bad_signature", BP.validate_token(zero, POLICY.merge("keys" => [{ "kid" => "t", "x" => "", "y" => "" }]), UA, nil, NOW).status
  end

  private

  def sign(key, claims)
    header = BP.base64url(JSON.generate({ "alg" => "ES256", "typ" => "zlbv", "kid" => "t" }))
    payload = BP.base64url(JSON.generate(claims))
    der = key.sign("SHA256", "#{header}.#{payload}")
    r, s = OpenSSL::ASN1.decode(der).value.map { |i| i.value.to_s(2).rjust(32, "\0".b) }
    "#{header}.#{payload}.#{BP.base64url(r + s)}"
  end
end

class BotProtectionLoadingTest < Minitest::Test
  def test_require_ziplogger_does_not_load_bot_protection
    lib = File.expand_path("../lib", __dir__)
    script = 'require "ziplogger"; exit(defined?(Ziplogger::BotProtection) ? 1 : 0)'
    assert system(RbConfig.ruby, "-I", lib, "-e", script), "require \"ziplogger\" loaded Bot Protection"
  end
end
