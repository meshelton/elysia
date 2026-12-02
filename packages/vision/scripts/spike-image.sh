#!/bin/sh
# Builds the vision image locally, runs its self-check in a container, shows
# the image's size and removes both again. Nothing leaves this machine. The
# base images it pulled (rust:1.94.0-slim-bookworm, node:26-slim) are kept.
#
#   pnpm --filter @smash-clips/vision spike:image
#
# Pass a number of CPUs to try a smaller machine: spike-image.sh 2
set -eu
root="$(cd "$(dirname "$0")/../../.." && pwd)"
image=sc-vision-spike
docker="docker --context default"
cpus="${1:-}"

cleanup() {
  $docker rm -f sc-vision-spike-run >/dev/null 2>&1 || true
  $docker rmi -f "$image" >/dev/null 2>&1 || true
  # The Rust build stage's image, which has no name of its own.
  $docker image prune -f --filter label=sc-vision.stage=addon >/dev/null 2>&1 || true
}
trap cleanup EXIT

$docker build -f "$root/packages/vision/Dockerfile" -t "$image" "$root"
echo
echo "image size: $($docker image inspect "$image" --format '{{.Size}}' | awk '{printf "%.0f MB", $1/1000000}')"
echo "addon size: $($docker run --rm "$image" sh -c 'ls -l /app/native/sc-vision.node' | awk '{printf "%.1f MB", $5/1000000}')"
echo
$docker run --name sc-vision-spike-run --rm ${cpus:+--cpus "$cpus"} "$image"
