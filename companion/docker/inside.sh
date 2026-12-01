#!/usr/bin/env bash
# Runs inside the container (see run.sh): a screen, a window to capture, a
# fake site, and then the companion's command line against the real OBS.
#
# WHIP_URL and WHIP_KEY, when set, are a real media server's WHIP address and
# stream key; the feed then has to go properly live. Without them OBS is
# pointed at the fake site's own WHIP endpoint, which takes the offer and
# never connects.
set -u

BIN=/companion
PORT=18080
say() { printf '\n=== %s\n' "$*"; }

Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for _ in $(seq 50); do xprop -root >/dev/null 2>&1 && break; sleep 0.1; done
openbox >/tmp/openbox.log 2>&1 &
sleep 1
# The "game": a window whose picture changes.
xterm -T "Test Game" -geometry 100x30 -e sh -c 'while :; do date +%T.%N; sleep 0.1; done' &
sleep 1

say "fake site"
mkfifo /tmp/site-in
sleep infinity >/tmp/site-in &
if [ -n "${WHIP_URL:-}" ]; then
  "$BIN/fake_site" "$PORT" --whip "$WHIP_URL" --key "$WHIP_KEY" </tmp/site-in >/tmp/site.log 2>&1 &
else
  "$BIN/fake_site" "$PORT" </tmp/site-in >/tmp/site.log 2>&1 &
fi
for _ in $(seq 50); do grep -q '^link: ' /tmp/site.log && break; sleep 0.1; done
LINK=$(sed -n 's/^link: //p' /tmp/site.log)
echo "link: ${LINK%%code=*}code=…"

say "companion-cli find-obs (before OBS has ever run)"
"$BIN/companion-cli" find-obs

say "companion-cli go-live"
if [ -n "${WHIP_URL:-}" ]; then
  # Live for 15 seconds, then stop as if the person pressed Stop.
  "$BIN/companion-cli" go-live --link "$LINK" --yes --window "Test Game" --for 15 </dev/null 2>&1 | tee /tmp/cli.log
else
  # Expected to end in "failed: … No connection … in time": nobody is there.
  "$BIN/companion-cli" go-live --link "$LINK" --yes --window "Test Game" --live-timeout 12 </dev/null 2>&1 | tee /tmp/cli.log
fi
echo "companion-cli exit code: ${PIPESTATUS[0]}"

say "what the fake site saw"
sleep 1 # it prints a moment after things happen
sed 's/code=.*/code=…/' /tmp/site.log

say "files the companion wrote (stream key hidden)"
CONFIG=$HOME/.config/obs-studio
ls "$CONFIG/basic/profiles" "$CONFIG/basic/scenes"
sed 's/"bearer_token": *"[^"]*"/"bearer_token": "…"/' "$CONFIG/basic/profiles/SmashClips/service.json"
sed 's/"server_password": *"[^"]*"/"server_password": "…"/' "$CONFIG/plugin_config/obs-websocket/config.json"; echo

say "OBS afterwards"
for _ in $(seq 40); do pgrep -x obs >/dev/null || break; sleep 0.25; done
if pgrep -x obs >/dev/null; then echo "OBS is STILL RUNNING"; else echo "OBS has closed"; fi
echo "crash markers left: $(ls "$CONFIG/.sentinel" 2>/dev/null | wc -l)"

say "OBS's own log, the lines that matter"
LOG=$(ls -t "$CONFIG"/logs/*.txt 2>/dev/null | head -1)
grep -E 'OBS [0-9]+\.[0-9]+|obs-websocket\] \[(obs_module_post_load|WebSocketServer::(Start|onOpen|onClose))|Switched to scene|added source|xcomposite|whip|WHIP|PeerConnection|x264 encoder|rate_control|bitrate:|keyint|fps_num|[^_]width|height|libopus|Streaming|Total frames|[Ee]rror|Shutting down|Freeing OBS' "$LOG" \
  | grep -v 'Profiler\|portals' | sed -E 's/^[0-9:.]+ //' | cut -c1-200 | head -60

say "verdict"
FAILED=0
need() { if grep -q -- "$2" "$1"; then echo "ok    $3"; else echo "FAIL  $3"; FAILED=1; fi; }
need /tmp/cli.log '1 window(s)' "OBS was started, answered on its WebSocket and listed the window"
need /tmp/site.log 'code traded in' "the code was traded in at the site"
if [ -n "${WHIP_URL:-}" ]; then
  need /tmp/cli.log '^LIVE:' "the feed went live into the media server"
  need /tmp/cli.log 'connected · [1-9][0-9]* kbit/s' "data was flowing"
  need /tmp/cli.log '^ended: The feed is stopped' "Stop ended it"
else
  need /tmp/site.log 'bearer token is the stream key, H.264 offered, Opus offered' "OBS sent its SDP offer with the stream key as bearer token"
  need /tmp/site.log 'whip: OBS closed the session' "stopping made OBS close the WHIP session"
fi
need /tmp/site.log 'the companion ended the feed' "the site was told the feed is over"
need "$LOG" 'Smash Clips game' "the capture was added to our scene"
if pgrep -x obs >/dev/null || [ -n "$(ls "$CONFIG/.sentinel" 2>/dev/null)" ]; then echo "FAIL  OBS closed cleanly"; FAILED=1; else echo "ok    OBS closed cleanly"; fi
exit $FAILED
