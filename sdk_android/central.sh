#!/usr/bin/env bash
# Publishes what `./gradlew :chat:centralBundle` packed on Maven Central, and waits until it is there or refused. A version that is there
# can never be changed or taken back. Only .github/workflows/publish.yml runs this.
#   MAVEN_USERNAME, MAVEN_PASSWORD: a token of the portal, https://central.sonatype.com/account
set -euo pipefail
bundle=$1
api=${CENTRAL_API:-https://central.sonatype.com/api/v1/publisher}
[ -s "$bundle" ] || { echo "$bundle is not there"; exit 1; }
# Central refuses unsigned files, but only after the upload. Not grep -q: it leaves early, and unzip fails for that.
unzip -l "$bundle" | grep '\.aar\.asc$' > /dev/null || { echo "$bundle is not signed: MAVEN_GPG_KEY was not set"; exit 1; }

token=$(printf '%s:%s' "$MAVEN_USERNAME" "$MAVEN_PASSWORD" | base64 | tr -d '\n')
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$token"; fi
# The header comes from the input, and so is not in the list of processes.
call() { printf 'Authorization: Bearer %s' "$token" | curl -sS --fail-with-body --max-time 300 -H @- "$@"; }

id=$(call -F "bundle=@$bundle" "$api/upload?publishingType=AUTOMATIC&name=$(basename "$bundle" .zip)") || { echo "The upload failed: $id"; exit 1; }
echo "Uploaded as $id"
state=
for _ in $(seq "${CENTRAL_TRIES:-120}"); do
  # One lost answer is no reason to stop: it goes on at Central anyway.
  answer=$(call -X POST "$api/status?id=$id") || answer='{}'
  now=$(jq -r '.deploymentState // empty' <<< "$answer" 2> /dev/null || true)
  if [ -n "$now" ] && [ "$now" != "$state" ]; then state=$now; echo "$state"; fi
  case $state in
    PUBLISHED) exit 0 ;;
    FAILED) jq . <<< "$answer"; exit 1 ;;
  esac
  sleep "${CENTRAL_WAIT:-15}"
done
echo "Still ${state:-unknown} after the wait. Nothing is lost: look at https://central.sonatype.com/publishing/deployments"
exit 1
