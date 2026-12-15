# frozen_string_literal: true

require_relative "bot_protection_helper"

# The middleware against a fake ZipLogger, driven through Rack::Lint.
class BotProtectionMiddlewareTest < Minitest::Test
  include BotProtectionHelpers

  def test_fetches_the_policy_with_the_botprotect_key_and_enforces_it_locally
    zl = fake_ziplogger
    mw = site(endpoint: zl.url)

    assert_equal 1, zl.policy_calls
    assert_equal ["zk_botprotect"], zl.keys
    assert_equal mw.client.instance_id, zl.instances.first
    assert_equal "zbs_conformance", mw.client.policy["site"]

    challenged = get(mw, "/checkout/pay")
    assert_equal 302, challenged.status
    assert_match %r{\Ahttps://app\.ziplogger\.ai/verify\?site=zbs_conformance&return=http%3A%2F%2F127\.0\.0\.1%3A9292%2Fcheckout%2Fpay\z},
                 challenged.headers["location"]
    assert_equal "no-store", challenged.headers["cache-control"]

    human = get(mw, "/checkout/pay", token: TOKENS["human"])
    assert_equal 200, human.status
    assert_equal "allowed; verified_human", protection(human)
    assert_equal "page /checkout/pay", human.body

    bot = get(mw, "/checkout/pay", token: TOKENS["bot"])
    assert_equal 403, bot.status
    assert_equal "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; " \
                 "frame-ancestors 'none'; base-uri 'none'", bot.headers["content-security-policy"]
    assert_equal "nosniff", bot.headers["x-content-type-options"]
    assert_equal "no-store", bot.headers["cache-control"]
    assert_match %r{href="https://app\.ziplogger\.ai/verify\?site=zbs_conformance&amp;return=http%3A%2F%2F}, bot.body
    refute_match(/<script/i, bot.body)
    refute_includes bot.body, "{{verifyUrl}}"

    api = get(mw, "/api/orders/1", method: "POST", accept: "application/json", ua: "python-requests/2.32")
    assert_equal 401, api.status
    assert_equal "ZipLogger-Verification", api.headers["www-authenticate"]
    assert_equal "no-store", api.headers["cache-control"]
    body = JSON.parse(api.body)
    assert_equal "bot_verification_required", body["error"]
    assert_match %r{\Ahttps://app\.ziplogger\.ai/verify\?site=zbs_conformance&return=}, body["verifyUrl"]

    assert_equal 200, get(mw, "/assets/app.js", ua: "curl/8.4.0").status

    # ETag: an unchanged policy costs a 304.
    mw.client.refresh
    assert_equal 2, zl.policy_calls
    assert_equal [200, 304], zl.policy_statuses
    assert_equal [nil, "\"v7\""], zl.if_none_match
    assert_equal 7, mw.client.policy["version"]
    assert mw.client.verification_available?
  end

  def test_an_html_challenge_is_a_redirect_only_for_get
    mw = site(endpoint: fake_ziplogger.url)
    post = get(mw, "/checkout/pay", method: "POST")
    assert_equal 401, post.status
    assert_equal "challenged; unverified", protection(post)
    navigate = get(mw, "/checkout/pay", accept: "*/*", headers: { "sec-fetch-mode" => "navigate" })
    assert_equal 302, navigate.status
    json = get(mw, "/checkout/pay", accept: "application/json")
    assert_equal 401, json.status
  end

  def test_the_api_scope_blocks_with_json_even_for_a_browser
    mw = site(endpoint: fake_ziplogger.url)
    blocked = get(mw, "/api/orders/1", method: "POST", token: TOKENS["bot"])
    assert_equal 403, blocked.status
    assert_equal({ "error" => "automated_traffic_blocked" }, JSON.parse(blocked.body))
    assert_equal "application/json; charset=utf-8", blocked.headers["content-type"]
    assert_nil blocked.headers["content-security-policy"]
    # A page rule blocks with JSON when the client does not want HTML.
    page_json = get(mw, "/checkout/pay", token: TOKENS["bot"], accept: "application/json")
    assert_equal 403, page_json.status
    assert_equal "automated_traffic_blocked", JSON.parse(page_json.body)["error"]
  end

  def test_monitor_mode_never_blocks
    mw = site(endpoint: fake_ziplogger.url)
    bot = get(mw, "/account/orders", token: TOKENS["bot"])
    assert_equal 200, bot.status
    assert_equal "would_block; bot", protection(bot)
    unverified = get(mw, "/account/orders", ua: "curl/8.4.0")
    assert_equal 200, unverified.status
    assert_equal "would_challenge; unverified", protection(unverified)
  end

  def test_the_verification_return_moves_the_token_into_an_http_only_cookie
    mw = site(endpoint: fake_ziplogger.url)

    back = get(mw, "/checkout/pay?step=2&__zlbv=#{TOKENS['human']}")
    assert_equal 302, back.status
    assert_equal "/checkout/pay?step=2", back.headers["location"]
    assert_equal "no-store", back.headers["cache-control"]
    cookie = back.headers["set-cookie"]
    assert_match(/\A__zl_bv=#{Regexp.escape(TOKENS['human'])}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax\z/, cookie)

    page = get(mw, "/checkout/pay?step=2", cookie: cookie.split(";").first)
    assert_equal 200, page.status
    assert_equal "allowed; verified_human", protection(page)

    # A forged token in the URL sets no cookie.
    forged = get(mw, "/checkout/pay?__zlbv=#{TOKENS['tampered']}")
    assert_equal 302, forged.status
    assert_nil forged.headers["set-cookie"]

    # Over https the cookie is Secure.
    secure = get(mw, "/checkout/pay?__zlbv=#{TOKENS['human']}", env: { "rack.url_scheme" => "https", "HTTPS" => "on" })
    assert_match(/; Secure\z/, secure.headers["set-cookie"])

    # Two values of the parameter are not a hand-over: the request is evaluated as usual.
    two = get(mw, "/checkout/pay?__zlbv=a&__zlbv=b")
    assert_equal 302, two.status
    assert_match %r{\Ahttps://app\.ziplogger\.ai/verify}, two.headers["location"]
    # Only GET hands over.
    assert_equal 401, get(mw, "/checkout/pay?__zlbv=#{TOKENS['human']}", method: "POST").status
  end

  def test_the_token_hand_over_never_redirects_off_site_and_takes_only_human_tokens
    mw = site(endpoint: fake_ziplogger.url)

    offsite = get(mw, "/", env: { "REQUEST_URI" => "//evil.example/?__zlbv=x" })
    assert_equal 302, offsite.status
    assert_equal "/evil.example/", offsite.headers["location"]
    backslash = get(mw, "/%5C/evil.example/?a=1&__zlbv=x")
    refute_match(%r{\A/[/\\]}, backslash.headers["location"])
    assert_equal "/%5C/evil.example/?a=1", backslash.headers["location"]
    raw_backslash = get(mw, "/", env: { "REQUEST_URI" => "/\\evil.example/?__zlbv=x" })
    assert_equal "/evil.example/", raw_backslash.headers["location"]

    human = get(mw, "/checkout/pay?__zlbv=#{TOKENS['human']}&x=1")
    assert_equal "/checkout/pay?x=1", human.headers["location"]
    assert_match(/\A__zl_bv=.+; HttpOnly; SameSite=Lax/, human.headers["set-cookie"])
    # A bot token in a link would let anyone lock a visitor out: it is stripped, never stored.
    bot = get(mw, "/checkout/pay?__zlbv=#{TOKENS['bot']}")
    assert_equal "/checkout/pay", bot.headers["location"]
    assert_nil bot.headers["set-cookie"]
    # Any letter case of the parameter is removed, so the clean URL cannot loop.
    assert_equal "/checkout/pay", get(mw, "/checkout/pay?__ZLBV=x").headers["location"]
    # The rest of the query is re-encoded the way URLSearchParams does it.
    assert_equal "/checkout/pay?q=a+b&r=%C3%A9", get(mw, "/checkout/pay?q=a%20b&__zlbv=x&r=%C3%A9").headers["location"]
  end

  def test_reports_counters_and_samples_never_the_token
    zl = fake_ziplogger
    mw = site(endpoint: zl.url)
    get(mw, "/checkout/pay", token: TOKENS["bot"])
    get(mw, "/account/orders")
    get(mw, "/checkout/pay", token: TOKENS["human"])
    mw.client.report

    sent = zl.reports.last
    assert_equal "zk_botprotect", sent[:key]
    assert_equal "application/json", sent[:content_type]
    report = sent[:body]
    assert_equal "ruby-rack", report["kind"]
    assert_equal Ziplogger::VERSION, report["version"]
    assert_equal mw.client.instance_id, report["instanceId"]
    assert_equal 7, report["policyVersion"]
    refute_empty report["host"]
    assert_equal 3, report["counters"].sum { |c| c["count"] }
    assert(report["counters"].any? { |c| c["ruleId"] == "r_checkout" && c["outcome"] == "blocked" && c["reason"] == "bot" })
    assert(report["counters"].any? { |c| c["ruleId"] == "r_account" && c["outcome"] == "would_challenge" })
    assert_equal "2026-12-15T12:00:00.000Z", report["counters"].first["minute"]
    assert_equal 2, report["samples"].length
    sample = report["samples"].find { |s| s["outcome"] == "blocked" }
    assert_equal({ "ruleId" => "r_checkout", "at" => "2026-12-15T12:00:00.000Z", "method" => "GET",
                   "path" => "/checkout/pay", "outcome" => "blocked", "reason" => "bot",
                   "sessionId" => "sess_conformance", "classification" => "bot", "humanScore" => 0.05 }, sample)
    assert_equal({ "valid" => 2, "missing" => 1 }, report["tokens"])
    refute_includes JSON.generate(report), TOKENS["bot"].split(".")[2]

    # Drained: the next report is empty.
    mw.client.report
    assert_empty zl.reports.last[:body]["counters"]
  end

  def test_an_undelivered_report_is_kept_for_the_next_one
    zl = fake_ziplogger
    mw = site(endpoint: zl.url)
    get(mw, "/checkout/pay")
    zl.report_status = 503
    mw.client.report
    zl.report_status = 202
    mw.client.report
    assert_equal 2, zl.reports.length
    assert_equal 1, zl.reports.last[:body]["counters"].sum { |c| c["count"] }

    # A 4xx is not retried.
    get(mw, "/checkout/pay")
    zl.report_status = 400
    mw.client.report
    zl.report_status = 202
    mw.client.report
    assert_empty zl.reports.last[:body]["counters"]
  end

  def test_unreachable_ziplogger_uses_the_configured_fail_mode
    open = site(endpoint: "http://127.0.0.1:9", fail_mode_without_policy: :open)
    closed = site(endpoint: "http://127.0.0.1:9", fail_mode_without_policy: "closed")
    assert_equal 200, get(open, "/checkout/pay").status
    r = get(closed, "/checkout/pay")
    assert_equal 503, r.status
    assert_equal "30", r.headers["retry-after"]
    assert_equal "no-store", r.headers["cache-control"]
    assert_equal({ "error" => "verification_unavailable" }, JSON.parse(r.body))
    assert(closed.recorder.errors.any? { |e| e["message"].include?("failing closed") })
    # Health checks are never evaluated.
    assert_equal 200, get(closed, "/healthz").status
    assert_equal 200, get(closed, "/health").status
    assert_equal 200, get(closed, "/robots.txt").status
  end

  def test_always_allow_paths_are_never_evaluated
    mw = site(endpoint: fake_ziplogger.url, always_allow_paths: ["/status/**"])
    ok = get(mw, "/status/deep/check", ua: "curl/8.4.0")
    assert_equal 200, ok.status
    assert_nil protection(ok)
    # Replacing the list replaces the defaults.
    assert_equal "allowed; unverified", protection(get(mw, "/robots.txt", ua: "curl/8.4.0"))
  end

  def test_a_rejected_key_is_reported_and_nothing_is_enforced
    zl = fake_ziplogger
    mw = site(endpoint: zl.url, api_key: "zk_wrong")
    assert_nil mw.client.policy
    assert_match(/401/, mw.client.last_error)
    assert_equal 200, get(mw, "/checkout/pay").status
  end

  def test_without_a_key_nothing_starts_and_nothing_is_enforced
    warnings = []
    logger = Object.new
    logger.define_singleton_method(:warn) { |m| warnings << m }
    logger.define_singleton_method(:error) { |m| warnings << m }
    mw = site(api_key: nil, logger: logger, fail_mode_without_policy: :closed)
    refute mw.client.configured?
    assert_equal 200, get(mw, "/checkout/pay").status
    assert(warnings.any? { |w| w.include?("not configured") })
  end

  def test_the_cached_policy_survives_a_restart_while_ziplogger_is_down
    Dir.mktmpdir("zl-bp-") do |dir|
      cache = File.join(dir, "policy.json")
      zl = fake_ziplogger
      first = site(endpoint: zl.url, policy_cache_path: cache)
      first.close
      assert File.exist?(cache)
      refute File.exist?("#{cache}.tmp")
      assert_equal "zbs_conformance", JSON.parse(File.read(cache))["site"]

      second = site(endpoint: "http://127.0.0.1:9", policy_cache_path: cache)
      assert_equal "zbs_conformance", second.client.policy["site"]
      # Enforced, but verification counts as unavailable: the rule's fail mode applies to unverified visitors.
      refute second.client.verification_available?
      assert_equal 200, get(second, "/checkout/pay").status
      assert_equal "allowed; fail_open", protection(get(second, "/checkout/pay"))
      assert_equal 503, get(second, "/login", method: "POST").status
      assert_equal 403, get(second, "/checkout/pay", token: TOKENS["bot"]).status
    end
  end

  def test_a_header_token_is_only_accepted_with_its_own_session
    mw = site(endpoint: fake_ziplogger.url)
    assert_equal 200, get(mw, "/checkout/pay", token: TOKENS["human"]).status
    none = get(mw, "/checkout/pay", token: TOKENS["human"], session: nil)
    assert_equal 302, none.status
    assert_equal "challenged; invalid_token", protection(none)
    assert_equal 302, get(mw, "/checkout/pay", token: TOKENS["human"], session: "someone-else").status
    # The W3C baggage entry carries the session too.
    baggage = get(mw, "/checkout/pay", token: TOKENS["human"], session: nil,
                                       headers: { "baggage" => "other=1, session.id=sess_conformance;prop=x" })
    assert_equal 200, baggage.status
    # "Bearer " is accepted in the header.
    bearer = get(mw, "/checkout/pay", token: "Bearer #{TOKENS['human']}")
    assert_equal 200, bearer.status
    # A cookie token is not session-bound.
    cookie = get(mw, "/checkout/pay", cookie: "a=1; __zl_bv=#{TOKENS['human']}")
    assert_equal "allowed; verified_human", protection(cookie)
  end

  def test_behind_a_proxy_the_client_ip_is_the_right_most_forwarded_address
    mw = site(endpoint: fake_ziplogger.url, trust_proxy: true)
    # "Deploy probe" trusts 203.0.113.0/24 with a DeployCheck user agent.
    spoofed = get(mw, "/checkout/pay", ua: "DeployCheck/1", headers: { "x-forwarded-for" => "203.0.113.9, 198.51.100.7" })
    assert_equal 302, spoofed.status, "a client-supplied left-most entry is not trusted"
    real = get(mw, "/checkout/pay", ua: "DeployCheck/1", headers: { "x-forwarded-for" => "198.51.100.7, 203.0.113.9" })
    assert_equal 200, real.status
    assert_equal "allowed; trusted_automation", protection(real)

    two_hops = site(endpoint: fake_ziplogger.url, trust_proxy: 2)
    hop = get(two_hops, "/checkout/pay", ua: "DeployCheck/1", headers: { "x-forwarded-for" => "1.1.1.1, 203.0.113.9, 10.0.0.2" })
    assert_equal "allowed; trusted_automation", protection(hop)

    # Without trust_proxy the forwarded header is ignored: REMOTE_ADDR counts.
    direct = site(endpoint: fake_ziplogger.url)
    ignored = get(direct, "/checkout/pay", ua: "DeployCheck/1", headers: { "x-forwarded-for" => "203.0.113.9" })
    assert_equal 302, ignored.status
    socket = get(direct, "/checkout/pay", ua: "DeployCheck/1", env: { "REMOTE_ADDR" => "203.0.113.50" })
    assert_equal 200, socket.status

    # With trust_proxy the return URL uses the forwarded scheme and host.
    forwarded = get(mw, "/checkout/pay", headers: { "x-forwarded-proto" => "https", "x-forwarded-host" => "shop.example" })
    assert_match(/return=https%3A%2F%2Fshop\.example%2Fcheckout%2Fpay\z/, forwarded.headers["location"])
  end

  def test_another_spelling_of_a_path_does_not_get_around_a_rule
    mw = site(endpoint: fake_ziplogger.url)
    json = { accept: "application/json" }
    ["/checkout%2Fpay", "/assets/..%2Fcheckout%2Fpay", "/checkout;x=1/pay", "/health/../checkout/pay",
     "/health/..%2fcheckout/pay", "http://shop.example/checkout/pay", "/assets/#{'a' * 2100}"].each do |target|
      r = get(mw, "/", **json, env: { "REQUEST_URI" => target, "PATH_INFO" => target.sub("http://shop.example", "") })
      assert_includes [401, 403], r.status, target
    end
    rewritten = get(mw, "/checkout/pay", **json, env: { "REQUEST_URI" => "/assets/x" })
    assert_equal 401, rewritten.status, "the path the application routes on counts too"
    assert_equal "allowed; excluded", protection(get(mw, "/assets/app.js", **json))
    assert_equal 401, get(mw, "/checkout/pay.js", **json, method: "POST").status
  end

  def test_a_method_override_is_judged_as_the_method_it_asks_for
    mw = site(endpoint: fake_ziplogger.url)
    post = { accept: "application/json", method: "POST" }
    assert_equal 200, get(mw, "/reports/q4", **post).status
    assert_equal 401, get(mw, "/reports/q4", **post, headers: { "x-http-method-override" => "get" }).status

    rule = POLICY["rules"].find { |r| r["mode"] == "enforce" && r["scope"] == "api" }
    mw.client.set_policy(POLICY.merge("rules" => [rule.merge("patterns" => ["/posts/**"], "methods" => ["DELETE"])]))
    form = { "CONTENT_TYPE" => "application/x-www-form-urlencoded" }
    refute_equal 200, get(mw, "/posts/1", **post, env: form).status, "the form may carry _method=delete"
    assert_equal 200, get(mw, "/posts/1", **post, env: { "CONTENT_TYPE" => "application/json" }).status
  end

  def test_freshness_counts_from_when_the_policy_was_asked_for
    zl = fake_ziplogger
    later = 0
    # The answer arrives 170 s after the question.
    client = Ziplogger::BotProtection::PolicyClient.new(
      { api_key: "zk_botprotect", endpoint: zl.url, logger: QUIET, now: -> { NOW + (zl.policy_calls.zero? ? 0 : 170_000 + later) } },
      Ziplogger::BotProtection::DecisionRecorder.new
    )
    client.refresh
    assert client.verification_available?
    later = 11_000
    refute client.verification_available?
  end

  def test_the_automation_secret_lets_ci_through
    mw = site(endpoint: fake_ziplogger.url)
    ok = get(mw, "/checkout/pay", ua: "curl/8.4.0", headers: { "x-ziplogger-automation" => "zla_conformance_secret_value" })
    assert_equal 200, ok.status
    assert_equal "allowed; trusted_automation", protection(ok)
    wrong = get(mw, "/checkout/pay", ua: "curl/8.4.0", headers: { "x-ziplogger-automation" => "zla_wrong" })
    assert_equal 302, wrong.status
  end

  def test_an_exception_while_evaluating_lets_the_request_through
    recorder = Ziplogger::BotProtection::DecisionRecorder.new
    recorder.define_singleton_method(:record) { |*| raise "boom" }
    errors = []
    logger = Object.new
    logger.define_singleton_method(:warn) { |_m| nil }
    logger.define_singleton_method(:error) { |m| errors << m }
    mw = site(endpoint: fake_ziplogger.url, recorder: recorder, logger: logger)
    r = get(mw, "/checkout/pay", token: TOKENS["bot"])
    assert_equal 200, r.status
    assert_equal "page /checkout/pay", r.body
    assert(errors.any? { |e| e.include?("could not evaluate /checkout/pay") })
    assert(recorder.errors.any? { |e| e["message"] == "evaluation failed: RuntimeError" })
  end

  def test_an_exception_in_the_app_is_not_swallowed
    mw = Ziplogger::BotProtection::Middleware.new(->(_env) { raise ArgumentError, "app bug" },
                                                  api_key: "zk_botprotect", endpoint: fake_ziplogger.url,
                                                  now: -> { NOW }, logger: QUIET)
    mw.wait_ready(10)
    @closers << -> { mw.close }
    assert_raises(ArgumentError) { mw.call(Rack::MockRequest.env_for("/healthz")) }
    env = Rack::MockRequest.env_for("/checkout/pay", "HTTP_X_ZIPLOGGER_VERIFICATION" => TOKENS["human"],
                                                     "HTTP_X_ZIPLOGGER_SESSION" => "sess_conformance",
                                                     "HTTP_USER_AGENT" => UA)
    assert_raises(ArgumentError) { mw.call(env) }
  end

  def test_the_raw_request_target_is_decoded_exactly_once
    mw = site(endpoint: fake_ziplogger.url)
    # %6C is "l": /login is the enforced Login rule (unknown visitors are blocked).
    assert_equal 403, get(mw, "/%6Cogin", accept: "application/json").status
    # %256C is a literal "%6C" in the path, not "l": the whole-site monitor rule applies.
    assert_equal 200, get(mw, "/%256Cogin", accept: "application/json").status
    assert_equal 403, get(mw, "/", accept: "application/json", env: { "REQUEST_URI" => "/%6Cogin" }).status
    assert_equal 200, get(mw, "/", accept: "application/json", env: { "REQUEST_URI" => "/%256Cogin" }).status
    # An absolute-form target is read by its path.
    assert_equal 403, get(mw, "/", accept: "application/json", env: { "REQUEST_URI" => "http://other.example/login?x=1" }).status
    # Mounted under a SCRIPT_NAME, the full path counts.
    assert_equal 403, get(mw, "/", accept: "application/json", env: { "SCRIPT_NAME" => "/login", "PATH_INFO" => "" }).status
  end

  def test_verified_crawlers_are_checked_only_where_a_rule_allows_their_category
    calls = []
    verifier = Object.new
    verifier.define_singleton_method(:verify) do |ua, ip|
      calls << [ua, ip]
      "search_engine"
    end
    mw = site(endpoint: fake_ziplogger.url, verify_crawlers: true, crawler_verifier: verifier)
    googlebot = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
    allowed = get(mw, "/account/orders", ua: googlebot)
    assert_equal "allowed; verified_crawler", protection(allowed)
    assert_equal [[googlebot, "127.0.0.1"]], calls
    # /checkout has no allowCategories: no DNS.
    get(mw, "/checkout/pay", ua: googlebot)
    assert_equal 1, calls.length
    # A bot that cannot be verified by DNS: no DNS either.
    get(mw, "/account/orders", ua: "GPTBot/1.0")
    assert_equal 1, calls.length
  end

  def test_rack2_style_mutable_headers_get_the_diagnostic_header
    app = ->(_env) { [200, { "Content-Type" => "text/plain" }.freeze, ["ok"]] }
    mw = Ziplogger::BotProtection::Middleware.new(app, api_key: "zk_botprotect", endpoint: fake_ziplogger.url,
                                                       now: -> { NOW }, logger: QUIET, diagnostic_headers: true)
    mw.wait_ready(10)
    @closers << -> { mw.close }
    status, headers, = mw.call(Rack::MockRequest.env_for("/checkout/pay", "HTTP_X_ZIPLOGGER_VERIFICATION" => TOKENS["human"],
                                                                          "HTTP_X_ZIPLOGGER_SESSION" => "sess_conformance",
                                                                          "HTTP_USER_AGENT" => UA))
    assert_equal 200, status
    assert_equal "allowed; verified_human", headers["x-ziplogger-protection"]
    assert_equal "text/plain", headers["Content-Type"]
  end

  def test_the_decision_is_available_to_the_app
    seen = nil
    app = lambda do |env|
      seen = env["ziplogger.bot_protection"]
      [200, {}, []]
    end
    mw = Ziplogger::BotProtection::Middleware.new(app, api_key: "zk_botprotect", endpoint: fake_ziplogger.url,
                                                       now: -> { NOW }, logger: QUIET)
    mw.wait_ready(10)
    @closers << -> { mw.close }
    mw.call(Rack::MockRequest.env_for("/account/orders", "HTTP_USER_AGENT" => UA))
    assert_equal "would_challenge", seen.outcome
    assert_equal "r_account", seen.rule["id"]
  end

  def test_a_forked_worker_starts_its_own_policy_thread
    skip "fork is not available" unless Process.respond_to?(:fork)

    zl = fake_ziplogger
    mw = site(endpoint: zl.url)
    parent_instance = mw.client.instance_id
    reader, writer = IO.pipe
    pid = fork do
      reader.close
      response = mw.call(Rack::MockRequest.env_for("/checkout/pay", "HTTP_USER_AGENT" => UA, "HTTP_ACCEPT" => "text/html"))
      ready = mw.wait_ready(10)
      writer.write(JSON.generate("status" => response[0], "ready" => ready, "instance" => mw.client.instance_id))
      writer.close
      exit!(0)
    end
    writer.close
    result = JSON.parse(reader.read)
    Process.wait(pid)
    assert_equal 302, result["status"]
    assert result["ready"]
    refute_equal parent_instance, result["instance"]
    assert_includes zl.instances, result["instance"], "the child polled the policy itself"
  end
end
