# frozen_string_literal: true

require "json"
require "net/http"
require "securerandom"
require "socket"
require "uri"

module Ziplogger
  module BotProtection
    # Writes warnings and errors to $stderr when no logger is given.
    class StderrLogger
      def warn(message)
        $stderr.puts(message)
      end

      def error(message)
        $stderr.puts(message)
      end
    end

    # Downloads the protection policy with the +botprotect+ key, keeps it current (ETag, every
    # +refreshSeconds+), keeps the last good copy on disk, and posts the decision report. One background
    # thread per process: a forked worker (Puma cluster mode, Unicorn) starts its own on its first request.
    class PolicyClient
      HTTP_TIMEOUT = 10

      attr_reader :policy, :last_error, :instance_id, :etag, :recorder

      # Options (symbols): +api_key+, +endpoint+, +policy_cache_path+, +instance_id+, +kind+, +logger+,
      # +now+ (-> { ms since epoch }).
      def initialize(options, recorder)
        @options = options
        @recorder = recorder
        @now = options[:now] || -> { BotProtection.now_ms }
        @logger = options[:logger] || StderrLogger.new
        @instance_id = BotProtection.truthy?(options[:instance_id]) ? options[:instance_id].to_s : generate_instance_id
        @policy = nil
        @etag = nil
        @last_success = -Float::INFINITY
        @last_report = @now.call
        @last_error = nil
        @mutex = Mutex.new
        @cond = ConditionVariable.new
        @thread = nil
        @started = false
        @stopped = false
        @ready = false
        @pid = Process.pid
        load_cache
      end

      def configured?
        key = @options[:api_key]
        return false if key.nil? || key.to_s.empty? || key.to_s.start_with?("__SET_VIA")

        uri = URI.parse(@options[:endpoint].to_s)
        uri.absolute? && !uri.host.to_s.empty?
      rescue URI::Error
        false
      end

      # Verification is reachable: the policy was fetched or confirmed unchanged recently.
      def verification_available?
        p = @policy
        return false unless p

        after = p["unavailableAfterSeconds"]
        after = 180 unless after.is_a?(Numeric) && !after.zero?
        @now.call - @last_success <= [60, after].max * 1000
      end

      def url(path)
        @options[:endpoint].to_s.sub(%r{/+\z}, "") + path
      end

      # Replaces the policy (tests, or a policy obtained some other way). +fresh+ counts as a successful fetch.
      def set_policy(policy, fresh: true)
        @policy = policy
        @last_success = @now.call if fresh
      end

      # Fetches the policy once. Never raises; a failure keeps the last known policy in force.
      def refresh
        # Freshness counts from when the policy was asked for, not from when the answer arrived: a fetch that started
        # before an outage and completes during it must not make the policy look newer than what ZipLogger last said.
        asked_at = @now.call
        headers = { "X-Api-Key" => @options[:api_key].to_s, "X-ZipLogger-Instance" => @instance_id,
                    "Accept" => "application/json" }
        # Echo the server's ETag: it changes with every edit and whenever the published keys change.
        headers["If-None-Match"] = @etag if @policy && @etag
        res = request(Net::HTTP::Get, "/bot/v1/policy", headers, nil)
        status = res.code.to_i
        return success(asked_at) if status == 304
        return failed("policy fetch answered #{status}") unless status.between?(200, 299)

        body = res.body.to_s
        policy = JSON.parse(body)
        unless policy.is_a?(Hash) && policy["format"] == POLICY_FORMAT && BotProtection.truthy?(policy["site"])
          return failed("policy response was not a policy this version understands")
        end

        @policy = policy
        @etag = res["etag"]
        success(asked_at)
        save_cache(body)
      rescue StandardError => e
        failed("policy fetch failed: #{e.message}")
      end

      # Posts the counters, samples, token statuses and errors recorded since the last report. Never raises;
      # an undelivered report (network error or 5xx) is put back for the next one.
      def report
        report = @recorder.drain
        @last_report = @now.call
        p = @policy
        report.merge!(
          "instanceId" => @instance_id, "kind" => (@options[:kind] || "ruby-rack").to_s, "version" => Ziplogger::VERSION,
          "host" => hostname, "policyVersion" => (p && p["version"]) || 0
        )
        begin
          res = request(Net::HTTP::Post, "/bot/v1/report",
                        { "X-Api-Key" => @options[:api_key].to_s, "Content-Type" => "application/json" },
                        JSON.generate(report))
          @recorder.restore(report) if res.code.to_i >= 500
        rescue StandardError
          @recorder.restore(report)
        end
        nil
      end

      # Starts the background thread: first poll after +first_delay+ seconds, then every +refreshSeconds+
      # (5..600, default 30), reporting every +reportSeconds+ (at least 15, default 60).
      def start(first_delay = 0)
        @mutex.synchronize do
          return if @started || @stopped || !configured?

          @started = true
          @thread = spawn(first_delay)
        end
        nil
      end

      # Called on the request path: restarts the thread in a forked child (threads do not survive a fork) or
      # after it died. Cheap when nothing changed.
      def ensure_running
        return unless @started
        return if @pid == Process.pid && @thread&.alive?

        @mutex.synchronize do
          return if @stopped
          return if @pid == Process.pid && @thread&.alive?

          if @pid != Process.pid
            @pid = Process.pid
            # The parent reports what it recorded; this worker is an instance of its own.
            @recorder.reset_after_fork
            @instance_id = generate_instance_id unless BotProtection.truthy?(@options[:instance_id])
            @cond = ConditionVariable.new
            @ready = false
          end
          @thread = spawn(0)
        end
      end

      # Waits until the first poll after #start has finished (successfully or not). True if it did in time.
      def wait_ready(timeout = 15)
        deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + timeout
        @mutex.synchronize do
          until @ready
            left = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
            return false if left <= 0 || !@started

            @cond.wait(@mutex, left)
          end
        end
        true
      end

      # Stops the thread and sends a last report. Idempotent.
      def stop(timeout: 5)
        thread = nil
        @mutex.synchronize do
          @stopped = true
          thread = @thread
          @cond.broadcast
        end
        thread.join(timeout) if thread && thread != Thread.current
        report if configured?
        nil
      end

      private

      def spawn(first_delay)
        thread = Thread.new { run(first_delay) }
        thread.name = "ziplogger-bot-protection"
        thread.report_on_exception = false
        thread
      end

      def run(first_delay)
        delay = first_delay
        loop do
          break if sleep_or_stop(delay)

          refresh
          mark_ready
          p = @policy
          report_every = number(p && p["reportSeconds"]) || 60
          report if @now.call - @last_report >= [15, report_every].max * 1000
          delay = [600, [5, number(p && p["refreshSeconds"]) || 30].max].min
        end
      rescue StandardError => e
        log(:error, "ZipLogger Bot Protection: the policy thread stopped: #{e.class}: #{e.message}")
      ensure
        mark_ready
      end

      # True when stopped.
      def sleep_or_stop(seconds)
        deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + seconds
        @mutex.synchronize do
          until @stopped
            left = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
            break if left <= 0

            @cond.wait(@mutex, left)
          end
          @stopped
        end
      end

      def mark_ready
        @mutex.synchronize do
          @ready = true
          @cond.broadcast
        end
      end

      def number(value)
        value.is_a?(Numeric) ? value : nil
      end

      def request(klass, path, headers, body)
        uri = URI.parse(url(path))
        raise ArgumentError, "endpoint must be an http(s) URL" unless uri.is_a?(URI::HTTP)

        http = Net::HTTP.new(uri.host, uri.port)
        http.use_ssl = uri.scheme == "https"
        http.open_timeout = HTTP_TIMEOUT
        http.read_timeout = HTTP_TIMEOUT
        http.write_timeout = HTTP_TIMEOUT
        req = klass.new(uri.request_uri)
        headers.each { |k, v| req[k] = v }
        req.body = body if body
        http.start { |h| h.request(req) }
      end

      def success(asked_at)
        # Two fetches can overlap (the poller and a manual refresh): keep the later one.
        @mutex.synchronize { @last_success = [@last_success, asked_at].max }
        @last_error = nil
        nil
      end

      def failed(message)
        @last_error = message
        @recorder.error(message, @now.call)
        log(:warn, "ZipLogger Bot Protection: #{message}. The last known policy stays in force.")
        nil
      end

      def log(level, message)
        @logger.public_send(level, message)
      rescue StandardError
        nil
      end

      def load_cache
        path = @options[:policy_cache_path]
        return if path.nil? || path.to_s.empty? || !File.exist?(path)

        policy = JSON.parse(File.read(path, mode: "rb"))
        # Enforced, but not proof that ZipLogger is reachable: the last success stays unset.
        @policy = policy if policy.is_a?(Hash) && policy["format"] == POLICY_FORMAT
      rescue StandardError => e
        log(:warn, "ZipLogger Bot Protection: the policy cache #{path} could not be read: #{e.message}")
      end

      def save_cache(body)
        path = @options[:policy_cache_path]
        return if path.nil? || path.to_s.empty?

        tmp = "#{path}.tmp"
        File.binwrite(tmp, body)
        File.rename(tmp, path)
      rescue StandardError => e
        log(:warn, "ZipLogger Bot Protection: the policy cache #{path} could not be written: #{e.message}")
      end

      def generate_instance_id
        "#{hostname}-#{SecureRandom.hex(3)}"
      end

      def hostname
        Socket.gethostname
      rescue StandardError
        "unknown"
      end
    end
  end
end
