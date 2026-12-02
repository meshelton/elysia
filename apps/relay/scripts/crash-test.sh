#!/usr/bin/env bash
# Three failures in one small night (two people, a game feed, and a second feed
# whose upload is stalled from the start):
#   1. one track's storage endpoint accepts connections and never answers
#   2. the recorder process is killed (docker kill) 30 s in
#   3. the relay itself is killed (SIGKILL) 60 s in
# Prints the times of each, then what is in the bucket.
#   scripts/crash-test.sh <game.mkv> <room> <log directory>
set -uo pipefail
cd "$(dirname "$0")/.."
GAME=$1
ROOM=$2
LOGS=$3
mkdir -p "$LOGS"
now() { date +%s.%3N; }

# A "storage endpoint" that hangs: accepts, reads, never replies.
node -e 'require("node:net").createServer((s) => s.on("data", () => {}).on("error", () => {})).listen(9199, "127.0.0.1")' &
HANG=$!

scripts/relay.sh stop
sleep 1
RELAY_STALL_ENDPOINT=http://127.0.0.1:9199 scripts/relay.sh start "$LOGS/relay-crash.log"
sleep 6
node scripts/night.mjs --room "$ROOM" --people 2 --feeds 1 --seconds 600 --game "$GAME" --keep-open >"$LOGS/night-crash.log" 2>&1 &
NIGHT=$!
sleep 12
ffmpeg -v error -re -readrate_initial_burst 0.01 -stream_loop -1 -i "$GAME" -c copy -f whip -authorization dev-token \
  "http://127.0.0.1:8787/whip/$ROOM?peer=stalled&label=%5Bstall%5D" &
STALLED=$!
echo "started at $(now)"
sleep 30
echo "recorder before the kill: $(curl -s 'http://127.0.0.1:8787/stats?token=dev-token' | python3 -c 'import json,sys; print(json.load(sys.stdin)["recorder"]["stats"])')"
echo "killing the recorder at $(now)"
docker --context default kill sc-relay-recorder >/dev/null
sleep 30
curl -s 'http://127.0.0.1:8787/stats?token=dev-token' | python3 -c '
import json, sys
s = json.load(sys.stdin)
print("recorder after its restart:", s["recorder"]["restarts"], "restart(s);", s["recorder"]["stats"])
for line in s["recorder"]["log"]: print("  ", line["at"] / 1000, line["text"][:150])
for t in s["rooms"][0]["tracks"]: print("  still live in the room:", t["peer"], t["source"], t["packets"], "packets")
'
echo "killing the relay at $(now)"
scripts/relay.sh kill
sleep 2
kill "$NIGHT" "$STALLED" "$HANG" 2>/dev/null
docker --context default rm -f sc-relay-recorder >/dev/null 2>&1
wait 2>/dev/null
echo "done at $(now)"
