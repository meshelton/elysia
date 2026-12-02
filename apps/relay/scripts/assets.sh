#!/usr/bin/env bash
# Makes the media the test scripts publish, into apps/relay/.tools/media (git-ignored):
#
#   game.mkv      30 s of a real night's game recording as OBS would send it: 1080p60 H.264 Main,
#                 7 Mbit/s CBR, a keyframe every second, no B-frames, Opus stereo
#   voice.wav     a steady tone, as a microphone that never stops talking
#   camera.mjpeg  15 s of the same as a webcam's picture (Chromium's fake camera plays it in a loop)
#
#   scripts/assets.sh [footage.mp4]
#
# The footage defaults to the recording kept outside the repository; it is only read.
set -euo pipefail
cd "$(dirname "$0")/.."
FOOTAGE=${1:-$HOME/.local/share/smash-clips-footage/2026-11-30-3s/game-preview.mp4}
OUT=.tools/media
mkdir -p "$OUT"
if [ ! -f "$OUT/game.mkv" ]; then
  ffmpeg -v error -y -ss 600 -t 30 -i "$FOOTAGE" \
    -vf "scale=1920:1080,fps=60" -c:v libx264 -profile:v main -preset veryfast -tune zerolatency -bf 0 \
    -x264-params "keyint=60:min-keyint=60:scenecut=0:nal-hrd=cbr" -b:v 7M -minrate 7M -maxrate 7M -bufsize 7M -pix_fmt yuv420p \
    -c:a libopus -b:a 128k -ac 2 "$OUT/game.mkv"
fi
if [ ! -f "$OUT/camera.mjpeg" ]; then
  ffmpeg -v error -y -ss 900 -t 15 -i "$FOOTAGE" -an -vf "scale=1280:720,fps=30" -c:v mjpeg -q:v 5 "$OUT/camera.mjpeg"
fi
if [ ! -f "$OUT/voice.wav" ]; then
  # A steady tone as a microphone, so that "speaking" has something to hear (Chromium's own fake microphone only beeps).
  ffmpeg -v error -y -f lavfi -i "sine=frequency=330:sample_rate=48000:duration=10" -ac 1 "$OUT/voice.wav"
fi
ls -la "$OUT"
