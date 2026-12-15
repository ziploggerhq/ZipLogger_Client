# frozen_string_literal: true

require "time"

module Ziplogger
  module BotProtection
    # Aggregates decisions between reports: counters per rule / minute / outcome / reason (at most 5,000 keys),
    # up to 200 samples of non-allowed requests, token-status buckets and the last 20 errors. Thread-safe.
    class DecisionRecorder
      MAX_COUNTERS = 5000
      MAX_SAMPLES = 200
      MAX_ERRORS = 20

      # The last 20 errors (sent or not), newest last.
      def errors
        @mutex.synchronize { @errors.dup }
      end

      def initialize
        @mutex = Mutex.new
        reset
        @errors = []
        @unsent_errors = []
      end

      def record(decision, method, now_ms)
        @mutex.synchronize do
          minute = (now_ms / 60_000).floor
          rule_id = decision.rule ? decision.rule["id"].to_s : ""
          add_count([rule_id, minute, decision.outcome, decision.reason], 1)
          if decision.rule
            bucket = case decision.token_status
                     when "valid", "missing", "expired" then decision.token_status
                     else "invalid"
                     end
            @tokens[bucket] = (@tokens[bucket] || 0) + 1
          end
          if decision.outcome != "allowed" && @samples.length < MAX_SAMPLES
            claims = decision.claims
            @samples << {
              "ruleId" => rule_id, "at" => iso(now_ms), "method" => method.to_s[0, 8],
              "path" => decision.normalized_path[0, 256], "outcome" => decision.outcome, "reason" => decision.reason,
              "sessionId" => claims&.session, "classification" => claims&.classification,
              "humanScore" => claims&.human_score
            }
          end
        end
      end

      def error(message, now_ms)
        e = { "at" => iso(now_ms), "message" => message.to_s[0, 300] }
        @mutex.synchronize do
          @errors << e
          @errors.shift if @errors.length > MAX_ERRORS
          @unsent_errors << e
          @unsent_errors.shift if @unsent_errors.length > MAX_ERRORS
        end
      end

      # Everything recorded since the last drain, as the report body's counters/samples/tokens/errors.
      def drain
        @mutex.synchronize do
          report = {
            "counters" => @counters.map do |(rule_id, minute, outcome, reason), count|
              { "ruleId" => rule_id, "minute" => iso(minute * 60_000), "outcome" => outcome, "reason" => reason,
                "count" => count }
            end,
            "samples" => @samples, "tokens" => @tokens, "errors" => @unsent_errors
          }
          reset
          @unsent_errors = []
          report
        end
      end

      # Puts a report that could not be delivered back, within the same limits.
      def restore(report)
        @mutex.synchronize do
          Array(report["counters"]).each do |c|
            minute = (Time.iso8601(c["minute"]).to_f / 60).floor
            add_count([c["ruleId"], minute, c["outcome"], c["reason"]], c["count"])
          end
          @samples.concat(Array(report["samples"]).first([0, MAX_SAMPLES - @samples.length].max))
          (report["tokens"] || {}).each { |k, v| @tokens[k] = (@tokens[k] || 0) + v }
          @unsent_errors.concat(Array(report["errors"]).first([0, MAX_ERRORS - @unsent_errors.length].max))
        end
      end

      # In a forked child: the parent reports what it recorded. (Ruby releases a lock that a parent thread held
      # at the moment of the fork, so the same mutex keeps guarding the child's request threads.)
      def reset_after_fork
        @mutex.synchronize do
          reset
          @unsent_errors = []
        end
      end

      private

      def reset
        @counters = {}
        @samples = []
        @tokens = {}
      end

      def add_count(key, count)
        @counters[key] = (@counters[key] || 0) + count if @counters.size < MAX_COUNTERS || @counters.key?(key)
      end

      def iso(ms)
        Time.at(0, ms.to_r * 1000, :usec).utc.iso8601(3)
      end
    end
  end
end
