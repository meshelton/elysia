#!/usr/bin/env bash
# Runs a command with the settings the real-run tests use: their own container
# names and ports, away from a relay started with plain `dev.sh up` and from
# the other local stacks.
#
#   scripts/test-env.sh scripts/dev.sh up
#   scripts/test-env.sh node scripts/stories.ts night
#   scripts/test-env.sh scripts/dev.sh down
set -euo pipefail
export RELAY_DEV_NAME=${RELAY_DEV_NAME:-sc-relay-test}
export RELAY_HTTP_PORT=${RELAY_HTTP_PORT:-18787}
export RELAY_MEDIA_PORT=${RELAY_MEDIA_PORT:-45444}
export RELAY_MINIO_PORT=${RELAY_MINIO_PORT:-19100}
export RELAY_RECORDER_BASE_PORT=${RELAY_RECORDER_BASE_PORT:-48200}
# The stand-in API of the test scripts listens here.
export RELAY_API_URL=${RELAY_API_URL:-http://127.0.0.1:18790}
export RELAY_DEBUG=1
exec "$@"
