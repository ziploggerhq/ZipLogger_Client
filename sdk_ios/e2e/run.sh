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
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" >/dev/null
load() { echo "NOTE load $1: $(sysctl -n vm.loadavg)"; }
load "after the start"
if [ "${WARM:-}" = 1 ]; then
  t0=$(date +%s)
  xcrun simctl openurl "$UDID" "http://localhost:15961/was-followed" || true
  # The first minutes of a new simulator are its own: it indexes and moves its data.
  for i in $(seq 48); do
    awk '{exit !($2 < 4)}' <<< "$(sysctl -n vm.loadavg)" && [ "$i" -gt 6 ] && break
    [ $((i % 6)) = 1 ] && { load "$((i * 5)) s"; ps -Ao pcpu,comm -r | head -6 | tail -5 | sed 's#^#NOTE    #; s#/.*/##' || true; }
    sleep 5
  done
  xcrun simctl terminate "$UDID" com.apple.mobilesafari || true
  load "warm after $(( $(date +%s) - t0 )) s"
fi
only=()
case "${LOOK:-}" in
  native) for t in testAConversationAndTheBadge testAKilledAppSendsWhatWasNotSent testALinkOpensOutsideAndTheChatStays testBigText testDark; do only+=(-only-testing:UITests/NativeUITests/$t); done ;;
  web) only=(-only-testing:UITests/WebUITests) ;;
esac
[ -z "${ONLY:-}" ] || only=("-only-testing:UITests/$ONLY")
[ -z "${TIMES:-}" ] || only+=(-test-iterations "$TIMES")
status=0
from=$(date '+%Y-%m-%d %H:%M:%S')
xcodebuild test -project ../Example/ZipLoggerChatExample.xcodeproj -scheme Example -destination "id=$UDID" -derivedDataPath "$BUILD" \
  -resultBundlePath "$OUT/result.xcresult" ${only[@]+"${only[@]}"} > "$OUT/xcodebuild.log" 2>&1 || status=$?
load "at the end"
awk '/Test Case.*started/{p=0} /^ +t = /{x=$3;sub("s","",x);x+=0;if(x-p>3){c+=x-p;n++} if(x-p>m)m=x-p;p=x} END{printf "NOTE steps over 3 s: %d, together %.0f s, the longest %.0f s\n",n,c,m}' "$OUT/xcodebuild.log"
grep -E "error:|Test Case .*(passed|failed)|\*\* |^NOTE " "$OUT/xcodebuild.log" || true
# What the chat itself warned about.
xcrun simctl spawn "$UDID" log show --start "$from" --style compact --predicate 'subsystem == "dev.ziplogger.chat"' > "$OUT/app.log" 2>&1 || true
xcrun xcresulttool export attachments --path "$OUT/result.xcresult" --output-path "$OUT/shots" || echo "The screenshots are only in result.xcresult."
exit $status
