#!/usr/bin/env bash
# Runs the live recorder in the tools image, on the host's network so that it can
# listen on the local UDP ports mediasoup sends to and reach the bucket.
# The relay starts this and talks to it over stdin/stdout; `docker kill
# sc-relay-recorder` is how the tests kill the recorder.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
docker --context default rm -f sc-relay-recorder >/dev/null 2>&1 || true
exec docker --context default run --rm -i --name sc-relay-recorder --network host \
  -e RELAY_S3_ENDPOINT -e RELAY_S3_REGION -e RELAY_S3_BUCKET -e RELAY_S3_ACCESS_KEY -e RELAY_S3_SECRET_KEY \
  -e RECORDER_FRAGMENT_SECONDS -e RECORDER_JITTER_MS -e GST_DEBUG \
  -v "$HERE:/recorder:ro" sc-relay-tools python3 -u /recorder/recorder.py
