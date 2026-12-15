# frozen_string_literal: true

require "minitest/autorun"
require "json"
require "openssl"
require "socket"
require "time"
require "tmpdir"
require "rack"
require "rack/lint"
require "rack/mock"
require "ziplogger/bot_protection"

module BotProtectionFixtures
  VECTORS = JSON.parse(File.read(File.join(__dir__, "fixtures", "bot-protection-conformance.json"), mode: "rb"))
  NOW = Time.iso8601(VECTORS["now"]).to_r * 1000
  POLICY = VECTORS["policy"]
  TOKENS = VECTORS["tokens"]
  UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  QUIET = Class.new do
    def warn(_message); end
    def error(_message); end
  end.new

  def self.tok(name)
    name.nil? ? nil : TOKENS.fetch(name, name)
  end
end

# A fake ZipLogger: GET /bot/v1/policy (ETag + 304) and POST /bot/v1/report, on a raw TCPServer
# (WEBrick is no longer a default gem). One request per connection.
class FakeZipLogger
  attr_reader :port, :policy_calls, :policy_statuses, :reports, :keys, :instances, :if_none_match
  attr_accessor :report_status

  def initialize(policy: BotProtectionFixtures::POLICY, policy_status: 200)
    @policy = policy
    @policy_status = policy_status
    @report_status = 202
    @policy_calls = 0
    @policy_statuses = []
    @reports = []
    @keys = []
    @instances = []
    @if_none_match = []
    @mutex = Mutex.new
    @server = TCPServer.new("127.0.0.1", 0)
    @port = @server.addr[1]
    @acceptor = Thread.new { accept_loop }
    @acceptor.report_on_exception = false
  end

  def url
    "http://127.0.0.1:#{@port}"
  end

  def stop
    @server.close
    @acceptor.join(1)
  end

  private

  def accept_loop
    loop do
      socket = @server.accept
      Thread.new(socket) { |s| serve(s) }.report_on_exception = false
    end
  rescue IOError, SystemCallError
    nil
  end

  def serve(socket)
    request_line = socket.gets or return
    method, path, = request_line.split(" ")
    headers = {}
    while (line = socket.gets) && line != "\r\n"
      name, value = line.split(":", 2)
      headers[name.downcase] = value.to_s.strip
    end
    body = socket.read(headers["content-length"].to_i).to_s
    status, out_headers, out_body = route(method, path, headers, body)
    response = +"HTTP/1.1 #{status} X\r\nContent-Length: #{out_body.bytesize}\r\nConnection: close\r\n"
    out_headers.each { |k, v| response << "#{k}: #{v}\r\n" }
    socket.write("#{response}\r\n#{out_body}")
  rescue IOError, SystemCallError
    nil
  ensure
    socket.close unless socket.closed?
  end

  def route(method, path, headers, body)
    @mutex.synchronize do
      @keys << headers["x-api-key"]
      return [401, {}, "{}"] unless headers["x-api-key"] == "zk_botprotect"

      if method == "GET" && path == "/bot/v1/policy"
        @policy_calls += 1
        @instances << headers["x-ziplogger-instance"]
        @if_none_match << headers["if-none-match"]
        etag = "\"v#{@policy['version']}\""
        if headers["if-none-match"] == etag
          @policy_statuses << 304
          return [304, {}, ""]
        end
        @policy_statuses << @policy_status
        return [@policy_status, { "ETag" => etag, "Content-Type" => "application/json" },
                @policy_status == 200 ? JSON.generate(@policy) : "{}"]
      end
      if method == "POST" && path == "/bot/v1/report"
        @reports << { body: JSON.parse(body), content_type: headers["content-type"], key: headers["x-api-key"] }
        return [@report_status, {}, "{}"]
      end
      [404, {}, ""]
    end
  end
end

module BotProtectionHelpers
  include BotProtectionFixtures

  def setup
    @closers = []
  end

  def teardown
    @closers.reverse_each(&:call)
  end

  def fake_ziplogger(**options)
    zl = FakeZipLogger.new(**options)
    @closers << -> { zl.stop }
    zl
  end

  # The app behind the middleware: a page for everything, JSON for POST /api/orders.
  def inner_app
    lambda do |env|
      if env["PATH_INFO"].start_with?("/api/orders") && env["REQUEST_METHOD"] == "POST"
        [200, { "content-type" => "application/json" }, ['{"ordered":true}']]
      else
        [200, { "content-type" => "text/plain" }, ["page #{env['PATH_INFO']}"]]
      end
    end
  end

  def site(**options)
    defaults = { api_key: "zk_botprotect", now: -> { NOW }, diagnostic_headers: true, verify_crawlers: false,
                 logger: QUIET }
    mw = Ziplogger::BotProtection::Middleware.new(inner_app, **defaults.merge(options))
    mw.wait_ready(10) if mw.client.configured?
    @closers << -> { mw.close }
    mw
  end

  # Drives the middleware through Rack::Lint, the way a Rack 3 server would.
  def get(mw, path, token: nil, cookie: nil, ua: UA, accept: "text/html", method: "GET", headers: {},
          session: "sess_conformance", env: {})
    opts = { "HTTP_USER_AGENT" => ua, "REMOTE_ADDR" => "127.0.0.1", "HTTP_HOST" => "127.0.0.1:9292" }
    opts["HTTP_ACCEPT"] = accept if accept
    if token
      opts["HTTP_X_ZIPLOGGER_VERIFICATION"] = token
      opts["HTTP_X_ZIPLOGGER_SESSION"] = session if session
    end
    opts["HTTP_COOKIE"] = cookie if cookie
    headers.each { |k, v| opts["HTTP_#{k.upcase.tr('-', '_')}"] = v }
    Rack::MockRequest.new(Rack::Lint.new(mw)).request(method, path, opts.merge(env))
  end

  def protection(response)
    response.headers["x-ziplogger-protection"]
  end
end
