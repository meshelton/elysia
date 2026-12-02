#!/usr/bin/env bash
# Publishes the sync test source to two separate WHIP connections from one
# ffmpeg process, so four tracks (two pictures, two sounds) show the same
# instant: black with a white frame at the start of every second, silence with
# a 30 ms beep at the same moment. scripts/sync-times.py reads the result.
#
#   scripts/sync-source.sh <room> <seconds> [relay address]
set -euo pipefail
ROOM=$1
SECONDS_TO_SEND=$2
RELAY=${3:-http://127.0.0.1:8787}
# A keyframe exactly every second and nowhere else, so pieces start on real keyframes.
ENCODE=(-map 0:v -map 1:a -t "$SECONDS_TO_SEND" -c:v libx264 -profile:v main -preset veryfast -tune zerolatency -bf 0
  -x264-params keyint=30:min-keyint=30:scenecut=0 -b:v 1M -pix_fmt yuv420p -c:a libopus -b:a 96k
  -f whip -authorization "${RELAY_TOKEN:-dev-token}")
exec ffmpeg -v error -re -readrate_initial_burst 0.01 \
  -f lavfi -i "color=black:s=1280x720:r=30,drawbox=enable='lt(mod(t\,1)\,0.03)':color=white:t=fill" \
  -f lavfi -i "aevalsrc='0.8*sin(2*PI*1000*t)*lt(mod(t\,1)\,0.03)':s=48000:c=stereo" \
  "${ENCODE[@]}" "$RELAY/whip/$ROOM?peer=sync1&label=Sync1" \
  "${ENCODE[@]}" "$RELAY/whip/$ROOM?peer=sync2&label=Sync2"
