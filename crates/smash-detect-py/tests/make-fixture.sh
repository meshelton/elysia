#!/usr/bin/env bash
# Builds tests/fixture.mp4: a 50-second stand-in for a recording with two
# games in it, put together from pictures already in the repository (the
# frame crops in crates/smash-detect/tests/fixtures and the "GAME!" splash in
# crates/smash-detect/data). No footage goes in: everything outside the
# crops is black and the sound is silence.
#
#   0-14 s   a two-player HUD (pprct. as Mr. Game & Watch, szunami as Little Mac)
#   12-14 s  the "GAME!" splash over it
#   17-23 s  a two-player results screen (port 1 first)
#   26-40 s  a three-player HUD (shelly as Incineroar, szunami as King K. Rool,
#            pprct. as Donkey Kong)
#   38-40 s  the "GAME!" splash
#   43-49 s  a three-player results screen
#
# The tests and the wheel's smoke test read it. Re-run this only if the crops
# or the splash change: run it from anywhere, it writes next to itself.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
crops="$here/../../smash-detect/tests/fixtures"
splash="$here/../../smash-detect/data/splash/game.png"

ffmpeg -v error -y \
  -f lavfi -i "color=black:s=1280x720:r=10:d=50" \
  -loop 1 -framerate 10 -i "$crops/hud-two~250,580.png" \
  -loop 1 -framerate 10 -i "$crops/results-two~430,10.png" \
  -loop 1 -framerate 10 -i "$crops/hud-three~100,580.png" \
  -loop 1 -framerate 10 -i "$crops/results-three~280,10.png" \
  -loop 1 -framerate 10 -i "$splash" \
  -f lavfi -i "anullsrc=r=48000:cl=mono" \
  -filter_complex "\
[0][1]overlay=250:580:enable='lt(t,14)'[a];\
[a][5]overlay=256:196:enable='between(t,12,14)'[b];\
[b][2]overlay=430:10:enable='between(t,17,23)'[c];\
[c][3]overlay=100:580:enable='between(t,26,40)'[d];\
[d][5]overlay=256:196:enable='between(t,38,40)'[e];\
[e][4]overlay=280:10:enable='between(t,43,49)'[v]" \
  -map "[v]" -map 6:a -t 50 \
  -c:v libx264 -preset veryslow -crf 14 -pix_fmt yuv444p -g 500 \
  -c:a aac -b:a 24k -movflags +faststart \
  "$here/fixture.mp4"
echo "wrote $here/fixture.mp4 ($(wc -c < "$here/fixture.mp4") bytes)"
