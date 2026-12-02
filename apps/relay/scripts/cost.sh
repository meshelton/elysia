#!/usr/bin/env bash
# Measures the five-person night four ways, to separate what forwarding costs
# from what each recorder costs. Starts and stops the relay itself.
#   scripts/cost.sh <game.mkv> <camera.mjpeg> <log directory> [seconds]
set -euo pipefail
cd "$(dirname "$0")/.."
GAME=$1
CAMERA=$2
LOGS=$3
SECONDS_EACH=${4:-45}
mkdir -p "$LOGS"

run() { # name, RELAY_RECORD, extra night.mjs switches...
  local name=$1 record=$2
  shift 2
  scripts/relay.sh stop
  sleep 1
  RELAY_RECORD=$record scripts/relay.sh start "$LOGS/relay-$name.log"
  sleep 6
  echo "=== $name (recording: $record) $*"
  timeout 300 node scripts/night.mjs --room "cost-$name-$$" --people 5 --feeds 2 --seconds "$SECONDS_EACH" --game "$GAME" --camera-file "$CAMERA" "$@" 2>&1 |
    sed -n '/steady state/,/load average/p'
}

run forward-only none
run packet-log pcap
run live live
run both live,pcap
run both-nobody-watching live,pcap --no-watch
scripts/relay.sh stop
