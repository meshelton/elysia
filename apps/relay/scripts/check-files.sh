#!/usr/bin/env bash
# For every MP4 given: what ffprobe sees (codec, size, frames, start, length)
# and every error ffmpeg reports when it decodes the whole file.
#   scripts/check-files.sh file.mp4 ...
for f in "$@"; do
  info=$(ffprobe -v error -count_frames -show_entries format=start_time,duration:stream=codec_name,nb_read_frames,width,height -of compact=p=0 "$f" 2>&1 | tr '\n' ' ')
  # -fps_mode passthrough: keep every frame's own timestamp (cameras are not at a fixed rate).
  errors=$(ffmpeg -v error -i "$f" -fps_mode passthrough -f null - 2>&1 | grep -c "^\[h264\|^\[opus\|^\[mov" || true)
  echo "$(basename "$f"): $info decode-errors=$errors"
done
