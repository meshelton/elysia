#!/bin/sh
# How do the readings hold up when the picture and sound are worse?
#
#   eval/feed-quality.sh <game-preview.mp4> [work dir]
#
# Three stretches of the night of 2026-11-30 are encoded again the way a
# WebRTC room would send them (H.264 baseline, no B-frames, low-latency
# settings, steady bitrate, Opus sound) at four qualities, the detector is
# run on each, and its readings are compared with those from the same
# stretch of the original file.
#
# This is a stand-in, not the real thing: a room also drops frames, changes
# resolution under load and loses packets, and the recording made from it is
# a third encode. See docs/spikes/smash-detector.md.
set -eu
REC=$1
WORK=${2:-$(dirname "$0")/../target/feed-quality}
BIN=$(dirname "$0")/../target/release
mkdir -p "$WORK"

# name  start  length   what is in it
STRETCHES="
a 4115 365
b 5920 480
c 1380 240
"
# a: games 18 and 19 (two players) with their results screens
# b: games 27 and 28 (three players) with their results screens
# c: game 6 (two players) with its results screen

# name  size      video bitrate  sound bitrate
VARIANTS="
720p-7m   1280:720 7000k 64k
720p-2m5  1280:720 2500k 64k
720p-1m2  1280:720 1200k 32k
540p-1m5  960:540  1500k 32k
"

echo "$STRETCHES" | while read -r name start length; do
  [ -n "$name" ] || continue
  end=$((start + length))
  base="$WORK/$name-original.readings.jsonl"
  [ -s "$base" ] || "$BIN/smash-detect" "$REC" --from "$start" --to "$end" --threads 3 --readings "$base" 2> /dev/null > /dev/null
  echo "$VARIANTS" | while read -r variant size video sound; do
    [ -n "$variant" ] || continue
    out="$WORK/$name-$variant"
    [ -s "$out.mkv" ] || ffmpeg -v error -nostdin -y -threads 3 -ss "$start" -t "$length" -i "$REC" \
      -vf "scale=$size" -c:v libx264 -profile:v baseline -preset veryfast -tune zerolatency \
      -b:v "$video" -maxrate "$video" -bufsize "$video" -g 60 -threads 3 \
      -c:a libopus -b:a "$sound" "$out.mkv"
    # The cut starts at $start of the recording: put its times back there, so
    # both runs look at names and numbers on the same frames.
    [ -s "$out.readings.jsonl" ] || "$BIN/smash-detect" "$out.mkv" --time-offset "$start" --threads 3 --readings "$out.readings.jsonl" 2> /dev/null > /dev/null
    echo "== stretch $name, $variant =="
    "$BIN/smash-eval" compare "$base" "$out.readings.jsonl"
  done
done
