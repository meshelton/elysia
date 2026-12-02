#!/usr/bin/env bash
# One person in Chromium publishing a camera and microphone through a bad
# network (scripts/bad-network.ts), recorded both ways. Starts and stops the
# relay itself.
#
#   scripts/lossy-night.sh <camera.mjpeg> <room> <seconds> <loss %> <delay ms> <jitter ms> <relay log>
#
# (ffmpeg's WHIP output cannot be the publisher here: behind even a loss-free
# 30 +/- 25 ms path it slows to a crawl, 0.04x real time. Not investigated.)
set -euo pipefail
cd "$(dirname "$0")/.."
CAMERA=$1
ROOM=$2
SECONDS_TO_SEND=$3
LOG=$7

scripts/relay.sh stop
sleep 1
RELAY_WHIP_CANDIDATE_PORT=44555 scripts/relay.sh start "$LOG"
node scripts/bad-network.ts 44555 44444 "$4" "$5" "$6" &
NETWORK=$!
sleep 6
node scripts/night.mjs --room "$ROOM" --people 1 --feeds 0 --seconds "$SECONDS_TO_SEND" --camera-file "$CAMERA" 2>&1 | grep -E "sends|closed" | cut -c1-420
kill -INT "$NETWORK"
wait "$NETWORK" 2>/dev/null || true
grep -E "^track" "$LOG" | cut -c1-160
scripts/relay.sh stop
