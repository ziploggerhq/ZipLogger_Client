# frozen_string_literal: true

require "resolv"
require "timeout"

module Ziplogger
  module BotProtection
    # Confirms a declared crawler by reverse DNS plus forward confirmation: the address's PTR name must be in
    # the bot's own domain, and that name must resolve back to the same address. Thread-safe.
    class CrawlerVerifier
      VERIFIED_TTL_MS = 12 * 3600 * 1000
      UNVERIFIED_TTL_MS = 30 * 60 * 1000
      # No answer (a timeout, a resolver error, no name) says nothing about the address: ask again soon.
      UNANSWERED_TTL_MS = 60 * 1000

      # +reverse+: ->(ip) { [ptr names] }; +lookup+: ->(host) { [addresses] }; +now+: ->() { ms since epoch }.
      # The defaults use Resolv with +timeout+ seconds per lookup.
      def initialize(reverse: nil, lookup: nil, now: nil, timeout: 1.5)
        @timeout = timeout.to_f
        @reverse = reverse || ->(ip) { dns { |d| d.getnames(ip).map(&:to_s) } }
        @lookup = lookup || ->(host) { dns { |d| d.getaddresses(host).map(&:to_s) } }
        @now = now || -> { BotProtection.now_ms }
        @cache = {}
        @mutex = Mutex.new
      end

      # The category of a crawler whose claimed identity checks out by DNS, or nil.
      # Cached (12 h verified, 30 min not, 1 min when DNS gave no answer).
      def verify(user_agent, ip)
        bot = BotProtection.identify_bot(user_agent)
        return nil if bot.nil? || bot.verify_domains.empty? || !BotProtection.truthy?(ip)

        parsed = BotProtection.parse_ip(ip)
        return nil unless parsed

        addr = BotProtection.to_v4_if_mapped(parsed)
        key = "#{bot.name}|#{addr.unpack1('H*')}"
        hit = @mutex.synchronize { @cache[key] }
        return hit[:category] if hit && hit[:until] > @now.call

        category = nil
        answered = false
        begin
          plain = addr.bytesize == 4 ? addr.bytes.join(".") : ip
          names = with_timeout { @reverse.call(plain) }
          host = Array(names).first.to_s.sub(/\.\z/, "").downcase
          answered = !host.empty?
          if answered && bot.verify_domains.any? { |d| host == d || host.end_with?(".#{d}") }
            found = Array(with_timeout { @lookup.call(host) })
            answered = !found.empty?
            category = bot.category if found.any? { |a| same_address?(a, addr) }
          end
        rescue StandardError, Timeout::Error
          category = nil
          answered = false
        end
        ttl = answered ? UNVERIFIED_TTL_MS : UNANSWERED_TTL_MS
        @mutex.synchronize do
          @cache.clear if @cache.size > 10_000
          @cache[key] = { category: category, until: @now.call + (category ? VERIFIED_TTL_MS : ttl) }
        end
        category
      end

      private

      def same_address?(answer, addr)
        text = answer.is_a?(Hash) ? (answer[:address] || answer["address"]) : answer
        bytes = BotProtection.parse_ip(text.to_s)
        bytes && BotProtection.to_v4_if_mapped(bytes) == addr
      end

      def with_timeout(&block)
        Timeout.timeout(@timeout, &block)
      end

      def dns
        resolver = Resolv::DNS.new
        resolver.timeouts = @timeout
        yield resolver
      ensure
        resolver&.close
      end
    end
  end
end
