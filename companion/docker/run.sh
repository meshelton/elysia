#!/usr/bin/env bash
# Tries the companion against a real OBS, with no screen, in Docker.
#
#   companion/docker/run.sh          OBS sends its offer to a fake WHIP endpoint
#   companion/docker/run.sh live     OBS goes properly live into a LiveKit
#                                    Ingress started here, on a private network,
#                                    and a LiveKit Egress records the sound that
#                                    arrives, to check it is the game's only
#   companion/docker/run.sh live plugin
#                                    the same with obs-pipewire-audio-capture
#                                    installed in OBS
#   companion/docker/run.sh site '<link>' [seconds]
#                                    the companion and OBS against a real site:
#                                    the link is what "Go live with OBS" on the
#                                    room page hands out (smashclips://feed?…).
#                                    For a site on this machine, put
#                                    SC_COMPANION_NETWORK=host in front: the
#                                    container then shares the host's network
#                                    (and so its ports, while it runs).
#
# Nothing is installed on this machine and no ports are opened on it. Images
# and containers are named sc-companion-*; containers and the network are
# removed afterwards, the OBS image is kept so the next run is quick.
set -euo pipefail

cd "$(dirname "$0")/.."
MODE=${1:-offer}
DOCKER="docker --context default"
# SC_COMPANION_IMAGE names the image, for a second checkout that must not
# replace the first one's.
IMAGE=${SC_COMPANION_IMAGE:-sc-companion-obs}
NET=sc-companion-net
LK_CLI=livekit/livekit-cli:v2.20.1

cleanup() {
  $DOCKER rm -f sc-companion-obs-run sc-companion-livekit sc-companion-ingress sc-companion-egress sc-companion-redis sc-companion-tone >/dev/null 2>&1 || true
  $DOCKER network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

echo "building the companion (release)"
cargo build --release -p smashclips-companion-core --bin companion-cli --example fake_site
BIN=$(mktemp -d)
cp target/release/companion-cli target/release/examples/fake_site "$BIN/"
chmod -R a+rX "$BIN"

echo "building the OBS image"
$DOCKER build -q -t "$IMAGE" docker >/dev/null

RUN_ARGS=(--rm --name sc-companion-obs-run -v "$BIN:/companion:ro")

if [ "$MODE" = site ]; then
  [ -n "${2:-}" ] || { echo "usage: $0 site '<link>' [seconds]" >&2; exit 1; }
  cp docker/real-site.sh "$BIN/" && chmod a+rx "$BIN/real-site.sh"
  # A site on this machine (scripts/dev-services.sh) listens on 127.0.0.1,
  # which a container only reaches on the host's network.
  [ "${SC_COMPANION_NETWORK:-}" = host ] && RUN_ARGS+=(--network host)
  set +e
  $DOCKER run "${RUN_ARGS[@]}" -e "LINK=$2" -e "FOR=${3:-40}" "$IMAGE" bash /companion/real-site.sh
  STATUS=$?
  rm -rf "$BIN"
  exit $STATUS
fi

if [ "$MODE" = live ]; then
  # A LiveKit server, Redis and Ingress of our own. Development keys only.
  KEY=devkey
  SECRET=sc-companion-test-secret-0123456789abcdef
  $DOCKER network create "$NET" >/dev/null
  $DOCKER run -d --name sc-companion-redis --network "$NET" redis:8.8.4 >/dev/null
  $DOCKER run -d --name sc-companion-livekit --network "$NET" \
    -e LIVEKIT_CONFIG="$(printf 'port: 7880\nrtc:\n  tcp_port: 7881\n  udp_port: 7882\n  use_external_ip: false\nredis:\n  address: sc-companion-redis:6379\nkeys:\n  %s: %s\ningress:\n  whip_base_url: http://sc-companion-ingress:8080/w\n' "$KEY" "$SECRET")" \
    livekit/livekit-server:v1.13.11 >/dev/null
  $DOCKER run -d --name sc-companion-ingress --network "$NET" \
    -e INGRESS_CONFIG_BODY="$(printf 'api_key: %s\napi_secret: %s\nws_url: ws://sc-companion-livekit:7880\nredis:\n  address: sc-companion-redis:6379\nwhip_port: 8080\nrtc_config:\n  udp_port: 7885\n  use_external_ip: false\nlogging:\n  level: info\n' "$KEY" "$SECRET")" \
    livekit/ingress:v1.6.0 >/dev/null
  # The Egress writes what it records to a folder of ours. It runs as its
  # own user, so the folder is open to all.
  OUT=$(mktemp -d)
  chmod 777 "$OUT"
  $DOCKER run -d --name sc-companion-egress --network "$NET" -v "$OUT:/out" \
    -e EGRESS_CONFIG_BODY="$(printf 'api_key: %s\napi_secret: %s\nws_url: ws://sc-companion-livekit:7880\nredis:\n  address: sc-companion-redis:6379\nlogging:\n  level: info\n' "$KEY" "$SECRET")" \
    livekit/egress:v1.15.0 >/dev/null
  sleep 5
  # Ask LiveKit for a WHIP ingress, as the site's server will: one for the
  # feed, and one for the feed whose companion gets killed.
  ingress() { # identity
    echo "{\"input_type\":\"WHIP_INPUT\",\"name\":\"companion-test\",\"room_name\":\"companion-test\",\"participant_identity\":\"$1\",\"participant_name\":\"Test Game\"}" >"$BIN/ingress.json"
    local created
    created=$($DOCKER run --rm --network "$NET" -v "$BIN:/request:ro" "$LK_CLI" ingress create \
      --url http://sc-companion-livekit:7880 --api-key "$KEY" --api-secret "$SECRET" /request/ingress.json 2>&1) || { echo "$created" >&2; exit 1; }
    echo "$created" | sed -n 's/.*[Ss]tream[ _]*[Kk]ey[": ]*\([A-Za-z0-9]*\).*/\1/p' | head -1
  }
  STREAM_KEY=$(ingress feed:test:game)
  CRASH_KEY=$(ingress feed:test:crash)
  [ -n "$STREAM_KEY" ] && [ -n "$CRASH_KEY" ] || { echo "could not read the stream keys"; exit 1; }
  RUN_ARGS+=(--network "$NET" -e "WHIP_URL=http://sc-companion-ingress:8080/w" -e "WHIP_KEY=$STREAM_KEY" -e "WHIP_KEY_CRASH=$CRASH_KEY" -e "SOUND=${2:-sink}")
fi

LK() { $DOCKER run --rm --network "$NET" "$LK_CLI" "$@" --url http://sc-companion-livekit:7880 --api-key "$KEY" --api-secret "$SECRET" 2>&1; }

set +e
if [ "$MODE" = live ]; then
  $DOCKER run "${RUN_ARGS[@]}" "$IMAGE" &
  # While OBS is live, ask LiveKit who is in the room and what they publish.
  SEEN=""
  for _ in $(seq 90); do
    sleep 2
    SEEN=$(LK room participants list companion-test)
    echo "$SEEN" | grep -q 'feed:test:game' && break
  done
  sleep 4
  SEEN=$(LK room participants get --room companion-test feed:test:game)
  # Record the feed's sound as it arrives in the room: its audio track as
  # published, with nothing mixed or re-encoded, until the feed stops.
  # (Audio track ids start with TR_A.)
  AUDIO_TRACK=$(echo "$SEEN" | grep -o 'TR_A[A-Za-z0-9]*' | head -1)
  echo "{\"room_name\":\"companion-test\",\"track_id\":\"$AUDIO_TRACK\",\"file\":{\"filepath\":\"/out/feed-sound.ogg\"}}" >"$BIN/egress.json"
  EGRESS=$($DOCKER run --rm --network "$NET" -v "$BIN:/request:ro" "$LK_CLI" egress start --type track \
    --url http://sc-companion-livekit:7880 --api-key "$KEY" --api-secret "$SECRET" /request/egress.json 2>&1)
  wait %1
  STATUS=$?
  echo
  echo "=== what LiveKit saw while OBS was live"
  echo "$SEEN" | cut -c1-200 | head -60
  echo
  echo "=== the sound that reached LiveKit (the feed's audio track $AUDIO_TRACK, recorded by a LiveKit Egress)"
  echo "$EGRESS" | cut -c1-200 | head -5
  # The recording is finished a moment after the track ends.
  for _ in $(seq 30); do
    LK egress list --room companion-test | grep -q 'EGRESS_COMPLETE\|EGRESS_FAILED\|EGRESS_ABORTED' && break
    sleep 1
  done
  LK egress list --room companion-test | cut -c1-200 | head -8
  ls -l "$OUT" | tail -n +2
  if $DOCKER run --rm --name sc-companion-tone -v "$OUT:/out:ro" "$IMAGE" python3 /home/player/tone.py /out/feed-sound.ogg 440 1000 game-only; then
    echo "ok    the sound in the room is the game's tone, and the room's own tone is not in it"
  else
    echo "FAIL  the sound in the room is the game's tone, and the room's own tone is not in it"
    STATUS=1
  fi
  $DOCKER run --rm -v "$OUT:/out" "$IMAGE" sh -c 'rm -f /out/* 2>/dev/null' || true
  rm -rf "$OUT" 2>/dev/null || true
  echo
  echo "=== the Ingress's log"
  $DOCKER logs sc-companion-ingress 2>&1 | grep -iE 'whip|track|publish|error|session' \
    | sed -E 's/("streamKey": ")[^"]*/\1…/; s/(stream_key:\\?")[^"\\]*/\1…/' | cut -c1-200 | tail -20
else
  $DOCKER run "${RUN_ARGS[@]}" "$IMAGE"
  STATUS=$?
fi
set -e
rm -rf "$BIN"
exit $STATUS
