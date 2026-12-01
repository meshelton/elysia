#!/usr/bin/env bash
# Local services for running the site on your own machine: Postgres and an
# S3-compatible bucket, as Docker containers on the local engine.
#
#   scripts/dev-services.sh up     start both and write .env.dev
#   scripts/dev-services.sh down   stop both and delete their data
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
  down)
    docker rm -f "$PG" "$S3" >/dev/null 2>&1 || true
    rm -f .env.dev
    echo "Stopped and removed."
    ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 2
    ;;
esac
