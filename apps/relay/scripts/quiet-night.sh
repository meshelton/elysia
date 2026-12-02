#!/usr/bin/env bash
# The five-person night with no browsers, so that the measuring machine is idle
# apart from the relay: ffmpeg publishes five pre-encoded camera+microphone
# streams and two game feeds over WHIP (stream copy, almost no CPU), and five
# stand-in viewers receive what five people would, SRTP-encrypted.
# Prints CPU (per cent of one core) and memory of the relay's three processes.
#
#   scripts/quiet-night.sh <camera.mkv> <game.mkv> <seconds> [RELAY_RECORD value] [viewers]
set -euo pipefail
cd "$(dirname "$0")/.."
CAMERA=$1
GAME=$2
SECONDS_TO_MEASURE=$3
RECORD=${4:-live,pcap}
VIEWERS=${5:-5}
ROOM=quiet-$$
LOG=$(mktemp)

scripts/relay.sh stop
sleep 1
RELAY_RECORD=$RECORD scripts/relay.sh start "$LOG"
sleep 6
PIDS=()
publish() { # file peer label
  ffmpeg -v error -re -readrate_initial_burst 0.01 -stream_loop -1 -i "$1" -c copy -f whip -authorization dev-token \
    "http://127.0.0.1:8787/whip/$ROOM?peer=$2&label=$3" &
  PIDS+=($!)
}
for i in 1 2 3 4 5; do publish "$CAMERA" "person$i" "Camera$i"; done
publish "$GAME" obs1 Switch1
publish "$GAME" obs2 Switch2
sleep 4
if [ "$VIEWERS" -gt 0 ]; then
  curl -s -X POST "http://127.0.0.1:8787/rooms/$ROOM/stand-in-viewers?token=dev-token" -d "{\"count\":$VIEWERS,\"game\":\"Switch2\"}"
  echo
fi
sleep 8

cpu() { awk '{print $14 + $15}' "/proc/$1/stat" 2>/dev/null || echo 0; }
rss() { awk '/VmRSS/ {printf "%d", $2 / 1024}' "/proc/$1/status" 2>/dev/null; }
threads() { awk '/Threads/ {print $2}' "/proc/$1/status" 2>/dev/null; }
STATS=$(curl -s "http://127.0.0.1:8787/stats?token=dev-token")
RELAY=$(echo "$STATS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["pid"])')
WORKER=$(echo "$STATS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["workerPid"])')
RECORDER=$(docker --context default inspect -f '{{.State.Pid}}' sc-relay-recorder 2>/dev/null || echo 0)
A=("$(cpu "$RELAY")" "$(cpu "$WORKER")" "$(cpu "$RECORDER")")
sleep "$SECONDS_TO_MEASURE"
B=("$(cpu "$RELAY")" "$(cpu "$WORKER")" "$(cpu "$RECORDER")")
echo "recording: $RECORD, stand-in viewers: $VIEWERS, over $SECONDS_TO_MEASURE s, load average $(cut -d' ' -f1-3 /proc/loadavg)"
NAMES=(relay worker recorder)
IDS=("$RELAY" "$WORKER" "$RECORDER")
TOTAL=0
for i in 0 1 2; do
  [ "${IDS[$i]}" = 0 ] && continue
  PERCENT=$(python3 -c "print(round((${B[$i]} - ${A[$i]}) / $SECONDS_TO_MEASURE, 1))")
  TOTAL=$(python3 -c "print(round($TOTAL + $PERCENT, 1))")
  echo "  ${NAMES[$i]}: cpu $PERCENT%  rss $(rss "${IDS[$i]}") MB  threads $(threads "${IDS[$i]}")"
done
echo "  total: cpu $TOTAL%"
curl -s "http://127.0.0.1:8787/stats?token=dev-token" | python3 -c '
import json, sys
s = json.load(sys.stdin)
room = s["rooms"][0]
print("  tracks", len(room["tracks"]), "packet log", room["log"], "recorder", s["recorder"] and s["recorder"]["stats"])'

kill "${PIDS[@]}" 2>/dev/null
wait 2>/dev/null
sleep 3
curl -s -X POST "http://127.0.0.1:8787/rooms/$ROOM/close?token=dev-token" >/dev/null
scripts/relay.sh stop
rm -f "$LOG"
