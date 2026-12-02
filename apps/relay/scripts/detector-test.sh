#!/usr/bin/env bash
# Runs the detector stand-in (recorder/detector-standin.py) against the first
# video track and first audio track of a peer in a room: asks the relay for a
# copy of each on local UDP ports, then decodes for a while in its own container.
#
#   scripts/detector-test.sh <room> <peer> <seconds> [keyframe every ms, 0 = never ask] [drop]
set -euo pipefail
ROOM=$1
PEER=$2
SECONDS_TO_RUN=$3
KEYFRAME_MS=${4:-0}
MODE=${5:-}
RELAY=http://127.0.0.1:8787
PORT=$((48000 + RANDOM % 500 * 4))
HERE=$(cd "$(dirname "$0")/.." && pwd)

track() { # kind
  curl -s "$RELAY/rooms/$ROOM/tracks?token=dev-token" | python3 -c "
import json, sys
print(next(t['id'] for t in json.load(sys.stdin) if t['peer'] == '$PEER' and t['kind'] == '$1'))"
}
tap() { # producer id, port, keyframe every ms
  curl -s -X POST "$RELAY/rooms/$ROOM/taps?token=dev-token" -d "{\"producerId\":\"$1\",\"port\":$2,\"keyframeEveryMs\":$3}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["payloadType"])'
}
docker --context default rm -f sc-relay-detector >/dev/null 2>&1 || true
VIDEO_PT=$(tap "$(track video)" "$PORT" "$KEYFRAME_MS")
AUDIO_PT=$(tap "$(track audio)" $((PORT + 2)) 0)
docker --context default run --rm --name sc-relay-detector --network host -v "$HERE/recorder:/recorder:ro" sc-relay-tools \
  python3 -u /recorder/detector-standin.py "$PORT" "$VIDEO_PT" $((PORT + 2)) "$AUDIO_PT" "$SECONDS_TO_RUN" $MODE
