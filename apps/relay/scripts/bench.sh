#!/usr/bin/env bash
# Runs the DirectTransport tap benchmark three ways and prints one line each:
# Node counting packets, Node copying each packet into a log buffer, and Rust.
#   apps/relay/scripts/bench.sh [seconds]
set -euo pipefail
cd "$(dirname "$0")/.."
SECONDS_TO_MEASURE=${1:-20}
PORT=46000

run() {
  local out
  out=$(mktemp)
  "$@" >"$out" 2>&1 &
  local pid=$!
  sleep 2
  node scripts/rtp-blast.ts "$PORT" $((SECONDS_TO_MEASURE + 4))
  wait "$pid" || true
  grep -v '^ready$' "$out"
  rm -f "$out"
}

run node scripts/bench-direct.ts "$PORT" "$SECONDS_TO_MEASURE"
run node scripts/bench-direct.ts "$PORT" "$SECONDS_TO_MEASURE" copy
if [ -x bench-rust/target/release/sc-relay-bench ]; then
  run bench-rust/target/release/sc-relay-bench 12 "$PORT" "$SECONDS_TO_MEASURE"
fi
