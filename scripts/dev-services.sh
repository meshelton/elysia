#!/usr/bin/env bash
# Local services for running the site on your own machine: Postgres and an
# S3-compatible bucket, as Docker containers on the local engine.
#
#   scripts/dev-services.sh up     start both and write .env.dev
#   scripts/dev-services.sh live   also start LiveKit, Egress, Ingress and Redis (run after "up")
#   scripts/dev-services.sh relay [address]
#                                  instead of "live": run the live room on the media relay
#                                  (D40, D43). Writes the API's settings for a relay at
#                                  <address> (default http://127.0.0.1:8787) into .env.dev.
#                                  and starts the relay there from its image, with the API's
#                                  secret and bucket (RELAY_START=0: settings only).
#   scripts/dev-services.sh down   stop everything and delete its data
#
# Then:  set -a; source .env.dev; set +a
#        node apps/server/src/app/main.ts          (the API, port 3000)
#        pnpm --filter @smash-clips/web dev        (the site, http://localhost:5173)
#        node apps/server/src/app/seed.ts --title "Test night"
set -euo pipefail
cd "$(dirname "$0")/.."

# Always the local engine, never a server a deploy may have left selected.
docker() { command docker --context default "$@"; }

PG=smash-clips-dev-postgres
S3=smash-clips-dev-minio
BUCKET=smash-clips-dev
LK=smash-clips-dev-livekit
EG=smash-clips-dev-egress
IN=smash-clips-dev-ingress
RD=smash-clips-dev-redis
# Where OBS (or ffmpeg) sends a feed locally: Ingress's WHIP endpoint. In
# production Caddy serves it as https://<media host>/w.
WHIP_PORT=8085
# Development-only values. Nothing here is a real secret.
LK_KEY=devkey
LK_SECRET=dev-only-livekit-secret-dev-only-0000
# The secret the API and the relay share locally (RELAY_SECRET, 32 characters or more).
RELAY_DEV_SECRET=dev-only-relay-secret-dev-only-relay-0000

case "${1:-}" in
  up)
    docker rm -f "$PG" "$S3" >/dev/null 2>&1 || true
    docker run -d --name "$PG" -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=smash_clips \
      -p 127.0.0.1:54329:5432 postgres:17-alpine >/dev/null
    # A directory under /data is a bucket, so the bucket exists from the start.
    docker run -d --name "$S3" -e MINIO_ROOT_USER=devaccess -e MINIO_ROOT_PASSWORD=devsecret123 \
      -p 127.0.0.1:9009:9000 --entrypoint sh pgsty/minio:RELEASE.2026-08-04T00-00-00Z \
      -c "mkdir -p /data/$BUCKET && exec minio server /data" >/dev/null
    for _ in $(seq 1 60); do
      docker exec "$PG" psql -U postgres -h 127.0.0.1 -d smash_clips -c "select 1" >/dev/null 2>&1 && break
      sleep 0.5
    done
    for _ in $(seq 1 60); do
      curl -sf http://127.0.0.1:9009/minio/health/live >/dev/null && break
      sleep 0.5
    done
    # Development-only values. Nothing here is a real secret.
    cat > .env.dev <<ENV
PORT=3000
DATABASE_URL=postgres://postgres:dev@127.0.0.1:54329/smash_clips
BASE_URL=http://localhost:5173
AUTH_SECRET=dev-only-secret-dev-only-secret-dev-only
S3_ENDPOINT=http://127.0.0.1:9009
S3_REGION=us-east-1
S3_BUCKET=$BUCKET
S3_ACCESS_KEY=devaccess
S3_SECRET_KEY=devsecret123
BOOTSTRAP_ADMIN_EMAIL=admin@example.com
BOOTSTRAP_ADMIN_PASSWORD=dev-admin-password
BOOTSTRAP_ADMIN_NAME=Admin
ENV
    echo "Postgres on 127.0.0.1:54329, bucket '$BUCKET' on http://127.0.0.1:9009. Settings written to .env.dev."
    ;;
  live)
    # The live room, on the host's network as on the media server: WebRTC
    # needs real ports, and Egress must reach LiveKit, Redis and the bucket.
    [ -f .env.dev ] || { echo "run '$0 up' first" >&2; exit 1; }
    docker rm -f "$LK" "$EG" "$IN" "$RD" >/dev/null 2>&1 || true
    docker run -d --name "$RD" --network host redis:8.8.4 \
      redis-server --bind 127.0.0.1 --port 6399 --save "" >/dev/null
    # node_ip and the loopback candidate: without a node address LiveKit asks
    # public STUN servers from every network interface before it answers a
    # WHIP request, and an interface that cannot reach them (a Docker bridge,
    # a VPN) holds the answer back until OBS has given up (D29).
    docker run -d --name "$LK" --network host \
      -e LIVEKIT_CONFIG="{\"port\":7880,\"rtc\":{\"tcp_port\":7881,\"udp_port\":7882,\"use_external_ip\":false,\"node_ip\":\"127.0.0.1\",\"enable_loopback_candidate\":true},\"redis\":{\"address\":\"127.0.0.1:6399\"},\"keys\":{\"$LK_KEY\":\"$LK_SECRET\"},\"ingress\":{\"whip_base_url\":\"http://127.0.0.1:$WHIP_PORT/w\"},\"webhook\":{\"api_key\":\"$LK_KEY\",\"urls\":[\"http://127.0.0.1:3000/api/webhooks/livekit\"]}}" \
      livekit/livekit-server:v1.13.11 >/dev/null
    docker run -d --name "$EG" --network host --cap-add SYS_ADMIN \
      -e EGRESS_CONFIG_BODY="{\"api_key\":\"$LK_KEY\",\"api_secret\":\"$LK_SECRET\",\"ws_url\":\"ws://127.0.0.1:7880\",\"redis\":{\"address\":\"127.0.0.1:6399\"},\"cpu_cost\":{\"track_cpu_cost\":0.2}}" \
      livekit/egress:v1.15.0 >/dev/null
    # Ingress takes a feed from OBS over WHIP and publishes it into the room.
    # Same settings as infra/src/media/config.ts, on local ports.
    docker run -d --name "$IN" --network host \
      -e INGRESS_CONFIG_BODY="{\"api_key\":\"$LK_KEY\",\"api_secret\":\"$LK_SECRET\",\"ws_url\":\"ws://127.0.0.1:7880\",\"redis\":{\"address\":\"127.0.0.1:6399\"},\"whip_port\":$WHIP_PORT,\"rtc_config\":{\"udp_port\":7885,\"use_external_ip\":false},\"cpu_cost\":{\"rtmp_cpu_cost\":2,\"whip_cpu_cost\":2,\"whip_bypass_transcoding_cpu_cost\":0.1,\"url_cpu_cost\":2}}" \
      livekit/ingress:v1.6.0 >/dev/null
    for _ in $(seq 1 60); do
      curl -sf http://127.0.0.1:7880 >/dev/null && break
      sleep 0.5
    done
    # Also drops the relay's settings, so "live" after "relay" is LiveKit again.
    grep -v -e '^LIVEKIT_' -e '^LIVE_BACKEND=' -e '^RELAY_' .env.dev > .env.dev.tmp && mv .env.dev.tmp .env.dev
    cat >> .env.dev <<ENV
LIVEKIT_API_KEY=$LK_KEY
LIVEKIT_API_SECRET=$LK_SECRET
LIVEKIT_HOST=http://127.0.0.1:7880
LIVEKIT_URL=ws://localhost:7880
ENV
    echo "LiveKit on ws://localhost:7880, recording to the dev bucket; WHIP ingest on http://127.0.0.1:$WHIP_PORT/w. Settings added to .env.dev; restart the API."
    ;;
  relay)
    # The live room on the relay instead of LiveKit. Only the API's side is
    # here: which backend, where the relay is, and the shared secret.
    [ -f .env.dev ] || { echo "run '$0 up' first" >&2; exit 1; }
    RELAY_ADDRESS="${2:-http://127.0.0.1:8787}"
    RELAY_ADDRESS="${RELAY_ADDRESS%/}"
    case "$RELAY_ADDRESS" in
      http://*|https://*) ;;
      *) echo "the relay's address must start with http:// or https://, e.g. http://127.0.0.1:8787" >&2; exit 2 ;;
    esac
    grep -v -e '^LIVE_BACKEND=' -e '^RELAY_' .env.dev > .env.dev.tmp && mv .env.dev.tmp .env.dev
    cat >> .env.dev <<ENV
LIVE_BACKEND=relay
RELAY_PUBLIC_URL=$RELAY_ADDRESS
RELAY_INTERNAL_URL=$RELAY_ADDRESS
RELAY_SECRET=$RELAY_DEV_SECRET
ENV
    # ---- RELAY START HOOK ------------------------------------------------
    # The relay itself, from its image, when the address is on this machine:
    # the API's secret, the API's address for its callbacks, and the API's
    # own bucket. RELAY_START=0 only writes the settings (a relay that is
    # run some other way). Everything else apps/relay/scripts/dev.sh reads
    # from the environment passes through (RELAY_MEDIA_PORT, RELAY_DEV_MOUNT,
    # RELAY_DEBUG, ...).
    # ----------------------------------------------------------------------
    setting() { grep "^$1=" .env.dev | head -1 | cut -d= -f2-; }
    RELAY_HOSTPORT="${RELAY_ADDRESS#*://}"
    RELAY_HOST="${RELAY_HOSTPORT%%:*}"
    case "$RELAY_HOSTPORT" in *:*) RELAY_PORT="${RELAY_HOSTPORT##*:}" ;; *) RELAY_PORT=80 ;; esac
    if [ "${RELAY_START:-1}" != 0 ] && { [ "$RELAY_HOST" = 127.0.0.1 ] || [ "$RELAY_HOST" = localhost ]; }; then
      RELAY_SECRET=$RELAY_DEV_SECRET RELAY_API_URL="http://127.0.0.1:$(setting PORT)" RELAY_HTTP_PORT=$RELAY_PORT \
        RELAY_S3_ENDPOINT="$(setting S3_ENDPOINT)" RELAY_S3_REGION="$(setting S3_REGION)" RELAY_S3_BUCKET="$(setting S3_BUCKET)" \
        RELAY_S3_ACCESS_KEY="$(setting S3_ACCESS_KEY)" RELAY_S3_SECRET_KEY="$(setting S3_SECRET_KEY)" \
        apps/relay/scripts/dev.sh up >/dev/null
      echo "The relay is running at $RELAY_ADDRESS (container ${RELAY_DEV_NAME:-sc-relay-dev}; 'apps/relay/scripts/dev.sh logs' follows it), on the API's bucket and secret."
    else
      echo "This did not start the relay. Start it with RELAY_SECRET=$RELAY_DEV_SECRET, RELAY_API_URL=http://127.0.0.1:$(setting PORT) and the bucket in .env.dev."
    fi
    echo "The API will run the live room on the relay at $RELAY_ADDRESS. Settings added to .env.dev; restart the API."
    ;;
  down)
    docker rm -f "$LK" "$EG" "$IN" "$RD" >/dev/null 2>&1 || true
    apps/relay/scripts/dev.sh down
    docker rm -f "$PG" "$S3" >/dev/null 2>&1 || true
    rm -f .env.dev
    echo "Stopped and removed."
    ;;
  *)
    echo "usage: $0 up|live|relay [address]|down" >&2
    exit 2
    ;;
esac
