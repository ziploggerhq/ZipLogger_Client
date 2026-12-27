#!/usr/bin/env bash
# Builds the sample app and runs its UI tests in a simulator against server.mjs. macOS with Xcode 16 or later, Node and XcodeGen.
# LOOK=native or LOOK=web runs the tests of one look only.
# ONLY=WebUITests/testDark runs one test, and TIMES=20 as often as that.
# Leaves in $OUT: result.xcresult, shots/ (the screenshots), the logs (app.log is the chat's own).
set -euo pipefail
cd "$(dirname "$0")"
OUT="${OUT:-$PWD/out}"; rm -rf "$OUT/result.xcresult" "$OUT/shots"; mkdir -p "$OUT"
command -v xcodegen >/dev/null || brew install --quiet xcodegen
(cd ../Example && xcodegen --quiet)
UDID=$(xcrun simctl list devices available -j | node -e '
  const all = JSON.parse(require("fs").readFileSync(0, "utf8")).devices
  const version = (k) => k.split("iOS-")[1].split("-").map(Number)
  const newest = Object.keys(all).filter((k) => k.includes(".iOS-") && all[k].some((d) => d.name.startsWith("iPhone"))).sort((a, b) => version(b)[0] - version(a)[0] || version(b)[1] - version(a)[1])[0]
  console.log(all[newest].find((d) => d.name.startsWith("iPhone")).udid)')
ZL_SIMULATOR="$UDID" node server.mjs > "$OUT/server.log" 2>&1 & SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT
# The tests type on the keyboard of the screen.
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
fresh=0
xcrun simctl boot "$UDID" 2>/dev/null && fresh=1
xcrun simctl bootstatus "$UDID" >/dev/null
# In its first minutes a simulator starts every widget and service of iOS at once. On a Mac with few cores it then hangs for up to half a
# minute at a time and loses taps. Safari is opened here for its slow first time: a test goes there and back.
if [ $fresh = 1 ]; then
  began=$SECONDS
  xcrun simctl openurl "$UDID" http://localhost:15961/was-followed || true
  sleep 20
  until [ $((SECONDS - began)) -ge 300 ] || awk -v most="$(($(sysctl -n hw.ncpu) * 2))" '{exit !($2 < most)}' <<< "$(sysctl -n vm.loadavg)"; do sleep 5; done
  xcrun simctl terminate "$UDID" com.apple.mobilesafari || true
  echo "The simulator had $((SECONDS - began)) s to come to rest, the load is $(sysctl -n vm.loadavg)"
fi
only=()
case "${LOOK:-}" in
  native) only=(-only-testing:UITests/NativeUITests) ;;
  web) only=(-only-testing:UITests/WebUITests) ;;
esac
[ -z "${ONLY:-}" ] || only=("-only-testing:UITests/$ONLY")
[ -z "${TIMES:-}" ] || only+=(-test-iterations "$TIMES")
status=0
from=$(date '+%Y-%m-%d %H:%M:%S')
xcodebuild test -project ../Example/ZipLoggerChatExample.xcodeproj -scheme Example -destination "id=$UDID" -derivedDataPath "$OUT/build" \
  -resultBundlePath "$OUT/result.xcresult" ${only[@]+"${only[@]}"} > "$OUT/xcodebuild.log" 2>&1 || status=$?
grep -E "error:|Test Case .*(passed|failed)|\*\* |^NOTE " "$OUT/xcodebuild.log" || true
# What the chat itself warned about.
xcrun simctl spawn "$UDID" log show --start "$from" --style compact --predicate 'subsystem == "dev.ziplogger.chat"' > "$OUT/app.log" 2>&1 || true
xcrun xcresulttool export attachments --path "$OUT/result.xcresult" --output-path "$OUT/shots" || echo "The screenshots are only in result.xcresult."
exit $status
