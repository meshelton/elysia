#!/usr/bin/env bash
# Every real run, one after the other, against a relay started from the image:
# the stories, the long file, a real OBS (when its image and the companion's
# binaries are there) and the measurement. Logs go to .tools/out/full/.
#
#   scripts/full-run.sh            (about twenty minutes)
#
# Uses the test ports and container names (scripts/test-env.sh) and removes
# its containers at the end.
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=.tools/out/full
mkdir -p "$OUT"
scripts/assets.sh >/dev/null
pnpm bundle-page >/dev/null
scripts/test-env.sh scripts/dev.sh up >"$OUT/up.log" 2>&1 || { cat "$OUT/up.log"; exit 1; }
FAILED=0
story() { # name, log
  scripts/test-env.sh node scripts/stories.ts "$1" >"$OUT/$1.log" 2>&1
  local status=$?
  echo "$1: $(tail -1 "$OUT/$1.log") (exit $status)"
  [ "$status" = 0 ] || FAILED=1
}
for name in night reload replace feed recorder-kill relay-restart sigterm api-down seek; do story "$name"; done
if docker --context default image inspect sc-companion-obs >/dev/null 2>&1 && [ -x "${COMPANION_BIN:-../../companion/target/release}/companion-cli" ]; then
  story obs
else
  echo "obs: skipped (no sc-companion-obs image, or no companion binaries in COMPANION_BIN)"
fi
scripts/test-env.sh node scripts/measure.ts >"$OUT/measure.log" 2>&1 || FAILED=1
echo "measure: $(grep -c . "$OUT/measure.log") lines in $OUT/measure.log"
docker --context default logs "${RELAY_DEV_NAME:-sc-relay-test}" >"$OUT/relay.log" 2>&1
scripts/test-env.sh scripts/dev.sh down
exit $FAILED
