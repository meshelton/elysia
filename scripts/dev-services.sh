#!/usr/bin/env bash
# Local services for running the site on your own machine: Postgres and an
# S3-compatible bucket, as Docker containers on the local engine.
#
#   scripts/dev-services.sh up     start both and write .env.dev
#   scripts/dev-services.sh live   also start LiveKit, Egress, Ingress and Redis (run after "up")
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
    grep -v '^LIVEKIT_' .env.dev > .env.dev.tmp && mv .env.dev.tmp .env.dev
    cat >> .env.dev <<ENV
LIVEKIT_API_KEY=$LK_KEY
LIVEKIT_API_SECRET=$LK_SECRET
LIVEKIT_HOST=http://127.0.0.1:7880
LIVEKIT_URL=ws://localhost:7880
ENV
    echo "LiveKit on ws://localhost:7880, recording to the dev bucket; WHIP ingest on http://127.0.0.1:$WHIP_PORT/w. Settings added to .env.dev; restart the API."
    ;;
  down)
    docker rm -f "$LK" "$EG" "$IN" "$RD" >/dev/null 2>&1 || true
    docker rm -f "$PG" "$S3" >/dev/null 2>&1 || true
    rm -f .env.dev
    echo "Stopped and removed."
    ;;
  *)
    echo "usage: $0 up|live|down" >&2
    exit 2
    ;;
esac
