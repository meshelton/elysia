#!/usr/bin/env bash
# Runs inside the container (see run.sh): the companion's command line and a
# real OBS against a real site, from a link the site's room page handed out.
# LINK is that link; FOR is how many seconds to stay live. The game is a
# window with a 440 Hz tone, and a 1000 Hz tone plays beside it that must
# not be heard in the room (sound.sh).
set -u
export DISPLAY=:99
source "$HOME/sound.sh"
/companion/companion-cli go-live --link "$LINK" --yes --window "Test Game" --for "${FOR:-40}" </dev/null 2>&1
echo "cli exit: $?"
echo "sound afterwards:"
streams
our_modules
CONFIG=$HOME/.config/obs-studio
for _ in $(seq 40); do pgrep -x obs >/dev/null || break; sleep 0.25; done
pgrep -x obs >/dev/null && echo "OBS STILL RUNNING" || echo "OBS closed"
LOG=$(ls -t "$CONFIG"/logs/*.txt 2>/dev/null | head -1)
grep -E 'PeerConnection|WHIP|whip|Total frames|[Ee]rror' "$LOG" | sed -E 's/^[0-9:.]+ //' | cut -c1-200 | head -20
