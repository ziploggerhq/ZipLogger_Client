# frozen_string_literal: true

# ZipLogger Bot Protection: Rack middleware that challenges or blocks automated traffic on the paths you
# choose, using the rules you configure in ZipLogger. Opt in explicitly (it is not loaded by
# `require "ziplogger"`):
#
#   require "ziplogger/bot_protection"
#
#   use Ziplogger::BotProtection::Middleware,
#       api_key: ENV["ZIPLOGGER_BOTPROTECT_KEY"],          # "botprotect" scope: secret, server only
#       policy_cache_path: "/var/cache/myapp/zl-policy.json"
#
# The decision is made locally from a signed, short-lived verification token and the site's policy; nothing on
# the request path waits on ZipLogger. Standard library only.
require_relative "version"
require_relative "bot_protection/core"
require_relative "bot_protection/crawler_verifier"
require_relative "bot_protection/decision_recorder"
require_relative "bot_protection/policy_client"
require_relative "bot_protection/middleware"
