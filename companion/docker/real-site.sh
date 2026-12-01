#!/usr/bin/env bash
# Runs inside the container (see run.sh): the companion's command line and a
# real OBS against a real site, from a link the site's room page handed out.
# LINK is that link; FOR is how many seconds to stay live.
set -u
Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
export DISPLAY=:99
for _ in $(seq 50); do xprop -root >/dev/null 2>&1 && break; sleep 0.1; done
openbox >/tmp/openbox.log 2>&1 &
sleep 1
xterm -T "Test Game" -geometry 100x30 -e sh -c 'while :; do date +%T.%N; sleep 0.1; done' &
sleep 1
/companion/companion-cli go-live --link "$LINK" --yes --window "Test Game" --for "${FOR:-40}" </dev/null 2>&1
echo "cli exit: $?"
CONFIG=$HOME/.config/obs-studio
for _ in $(seq 40); do pgrep -x obs >/dev/null || break; sleep 0.25; done
pgrep -x obs >/dev/null && echo "OBS STILL RUNNING" || echo "OBS closed"
LOG=$(ls -t "$CONFIG"/logs/*.txt 2>/dev/null | head -1)
grep -E 'PeerConnection|WHIP|whip|Total frames|[Ee]rror' "$LOG" | sed -E 's/^[0-9:.]+ //' | cut -c1-200 | head -20
