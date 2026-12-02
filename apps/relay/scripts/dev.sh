#!/usr/bin/env bash
# Runs the relay on this machine, in Docker, from the production image.
#
#   apps/relay/scripts/dev.sh up       build the image if needed, start the relay (and a MinIO unless a bucket is given)
#   apps/relay/scripts/dev.sh down     stop and remove what `up` started
#   apps/relay/scripts/dev.sh build    build the image only
#   apps/relay/scripts/dev.sh logs     follow the relay's log
#   apps/relay/scripts/dev.sh env      print the settings the API needs, again
#
# Settings, all optional, from the environment:
#   RELAY_API_URL       where the relay sends its callbacks   (default http://127.0.0.1:3000)
#   RELAY_SECRET        the secret shared with the API        (default: a fixed development secret)
#   RELAY_HTTP_PORT     signalling, WHIP and commands         (default 8787)
#   RELAY_MEDIA_PORT    the one UDP and TCP port for media    (default 44444)
#   RELAY_LISTEN_IPS    addresses media is offered on         (default 127.0.0.1)
#   RELAY_S3_ENDPOINT, RELAY_S3_REGION, RELAY_S3_BUCKET, RELAY_S3_ACCESS_KEY, RELAY_S3_SECRET_KEY
#                       the media bucket the API reads. When RELAY_S3_ENDPOINT is not set, a MinIO is
#                       started on RELAY_MINIO_PORT (default 9100) with the bucket "relay".
#   RELAY_DEV_NAME      prefix of the container names         (default sc-relay-dev)
#   RELAY_IMAGE         the image to run                      (default sc-relay:dev)
#   RELAY_DEBUG=1       serve GET /v1/debug/stats (signed), for the test scripts
#   RELAY_DEV_MOUNT=1   run this checkout's src/ and recorder/ instead of the image's (no rebuild after an edit)
#
# The containers use the host's network, so 127.0.0.1 means this machine on
# both sides (Linux only). Nothing is published beyond the ports above.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
DOCKER=(docker --context default)
NAME=${RELAY_DEV_NAME:-sc-relay-dev}
IMAGE=${RELAY_IMAGE:-sc-relay:dev}
MINIO_IMAGE=pgsty/minio:RELEASE.2026-08-04T00-00-00Z

export RELAY_API_URL=${RELAY_API_URL:-http://127.0.0.1:3000}
export RELAY_SECRET=${RELAY_SECRET:-development-relay-secret-0123456789abcdef}
export RELAY_HTTP_PORT=${RELAY_HTTP_PORT:-8787}
export RELAY_MEDIA_PORT=${RELAY_MEDIA_PORT:-44444}
export RELAY_LISTEN_IPS=${RELAY_LISTEN_IPS:-127.0.0.1}
MINIO_PORT=${RELAY_MINIO_PORT:-9100}
OWN_MINIO=0
if [ -z "${RELAY_S3_ENDPOINT:-}" ]; then
  OWN_MINIO=1
  export RELAY_S3_ENDPOINT=http://127.0.0.1:$MINIO_PORT
  export RELAY_S3_REGION=us-east-1
  export RELAY_S3_BUCKET=${RELAY_S3_BUCKET:-relay}
  export RELAY_S3_ACCESS_KEY=relaydev
  export RELAY_S3_SECRET_KEY=relaydev-secret
fi
export RELAY_S3_REGION=${RELAY_S3_REGION:-us-east-1}

port_free() { # tcp|udp port
  local flag=-ltn
  [ "$1" = udp ] && flag=-lun
  ! ss -H "$flag" "sport = :$2" | grep -q .
}

need_free() { # tcp|udp port what
  if ! port_free "$1" "$2"; then
    echo "port $2/$1 ($3) is in use; set another one and try again" >&2
    exit 1
  fi
}

build() {
  "${DOCKER[@]}" build -t "$IMAGE" -f "$ROOT/apps/relay/Dockerfile" "$ROOT"
}

print_env() {
  cat <<EOF

The relay is at http://127.0.0.1:$RELAY_HTTP_PORT (run it with \`$0 logs\` to watch it).
Give the API these settings:

  LIVE_BACKEND=relay
  RELAY_PUBLIC_URL=http://127.0.0.1:$RELAY_HTTP_PORT
  RELAY_INTERNAL_URL=http://127.0.0.1:$RELAY_HTTP_PORT
  RELAY_SECRET=$RELAY_SECRET

and the same media bucket the relay writes to:

  endpoint    $RELAY_S3_ENDPOINT
  region      $RELAY_S3_REGION
  bucket      $RELAY_S3_BUCKET
  access key  $RELAY_S3_ACCESS_KEY
  secret key  $RELAY_S3_SECRET_KEY

The relay sends its callbacks to $RELAY_API_URL/api/webhooks/relay.
EOF
}

case "${1:-}" in
  build)
    build
    ;;
  up)
    "${DOCKER[@]}" image inspect "$IMAGE" >/dev/null 2>&1 || build
    "${DOCKER[@]}" rm -f "$NAME" >/dev/null 2>&1 || true
    need_free tcp "$RELAY_HTTP_PORT" "RELAY_HTTP_PORT"
    need_free tcp "$RELAY_MEDIA_PORT" "RELAY_MEDIA_PORT"
    need_free udp "$RELAY_MEDIA_PORT" "RELAY_MEDIA_PORT"
    if [ "$OWN_MINIO" = 1 ]; then
      if ! "${DOCKER[@]}" ps --format '{{.Names}}' | grep -qx "$NAME-minio"; then
        "${DOCKER[@]}" rm -f "$NAME-minio" >/dev/null 2>&1 || true
        need_free tcp "$MINIO_PORT" "RELAY_MINIO_PORT"
        "${DOCKER[@]}" run -d --name "$NAME-minio" -p "127.0.0.1:$MINIO_PORT:9000" \
          -e MINIO_ROOT_USER="$RELAY_S3_ACCESS_KEY" -e MINIO_ROOT_PASSWORD="$RELAY_S3_SECRET_KEY" \
          "$MINIO_IMAGE" server /data >/dev/null
      fi
      # Make the bucket, with MinIO's own client inside its container, once it answers.
      for _ in $(seq 1 30); do
        if "${DOCKER[@]}" exec "$NAME-minio" sh -c "mc alias set local http://127.0.0.1:9000 '$RELAY_S3_ACCESS_KEY' '$RELAY_S3_SECRET_KEY' >/dev/null 2>&1 && mc mb --ignore-existing 'local/$RELAY_S3_BUCKET' >/dev/null 2>&1"; then
          break
        fi
        sleep 1
      done
    fi
    MOUNTS=()
    if [ "${RELAY_DEV_MOUNT:-}" = 1 ]; then
      MOUNTS=(-v "$ROOT/apps/relay/src:/app/apps/relay/src:ro" -v "$ROOT/apps/relay/recorder:/app/apps/relay/recorder:ro" -v "$ROOT/packages/core/src:/app/packages/core/src:ro")
    fi
    "${DOCKER[@]}" run -d --init --name "$NAME" --network host "${MOUNTS[@]}" \
      -e RELAY_SECRET -e RELAY_API_URL -e RELAY_HTTP_PORT -e RELAY_MEDIA_PORT -e RELAY_LISTEN_IPS -e RELAY_ANNOUNCED_ADDRESS \
      -e RELAY_S3_ENDPOINT -e RELAY_S3_REGION -e RELAY_S3_BUCKET -e RELAY_S3_ACCESS_KEY -e RELAY_S3_SECRET_KEY \
      -e RELAY_DEBUG -e RELAY_RECORDER -e RELAY_RECORDER_BASE_PORT \
      "$IMAGE" >/dev/null
    for _ in $(seq 1 30); do
      if curl -fs "http://127.0.0.1:$RELAY_HTTP_PORT/v1/health" >/dev/null 2>&1; then
        echo "relay: $(curl -fs "http://127.0.0.1:$RELAY_HTTP_PORT/v1/health")"
        print_env
        exit 0
      fi
      sleep 0.5
    done
    echo "the relay did not come up; its log:" >&2
    "${DOCKER[@]}" logs "$NAME" >&2 || true
    exit 1
    ;;
  down)
    "${DOCKER[@]}" rm -f "$NAME" "$NAME-minio" >/dev/null 2>&1 || true
    ;;
  logs)
    exec "${DOCKER[@]}" logs -f "$NAME"
    ;;
  env)
    print_env
    ;;
  *)
    sed -n '2,25p' "$0" >&2
    exit 1
    ;;
esac
