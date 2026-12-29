# frozen_string_literal: true

require_relative "lib/ziplogger/version"

Gem::Specification.new do |spec|
  spec.name = "ziplogger"
  spec.version = Ziplogger::VERSION
  spec.authors = ["Vanraso"]
  spec.email = ["support@ziplogger.ai"]

  spec.summary = "Ruby SDK for Vanraso: batching, retries, backpressure, and automatic enrichment."
  spec.description = "Ruby client and ::Logger for Vanraso (https://vanraso.com). A logging call never " \
                     "blocks and never raises: entries buffer in a bounded queue and ship as NDJSON batches " \
                     "with retry and backoff (429-aware), drop-on-backpressure, and automatic enrichment " \
                     "(source, release, commit SHA, environment, hostname). Optional Rack middleware for " \
                     "Vanraso Bot Protection (require \"ziplogger/bot_protection\"). Standard library only."
  spec.homepage = "https://vanraso.com"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.0"

  spec.metadata = {
    "homepage_uri" => "https://vanraso.com",
    "source_code_uri" => "https://github.com/ziploggerhq/ZipLogger_Client/tree/main/sdk_ruby",
    "documentation_uri" => "https://github.com/ziploggerhq/ZipLogger_Client/blob/main/docs/ruby.md",
    "changelog_uri" => "https://github.com/ziploggerhq/ZipLogger_Client/blob/main/sdk_ruby/CHANGELOG.md",
    "bug_tracker_uri" => "https://github.com/ziploggerhq/ZipLogger_Client/issues",
    "rubygems_mfa_required" => "true"
  }

  spec.files = Dir["lib/**/*.rb"] + %w[README.md LICENSE CHANGELOG.md]
  spec.require_paths = ["lib"]

  # Standard library only: net/http, json, socket, logger (and openssl, resolv, ipaddr for Bot
  # Protection). No runtime dependencies; the Bot Protection middleware does not need the rack gem.
end
