#!/usr/bin/env bash
# Runs inside the container (see run.sh): a screen, a sound server, a game
# with a tone, another program with another tone, a fake site, and then the
# companion's command line against the real OBS.
#
# WHIP_URL and WHIP_KEY, when set, are a real media server's WHIP address and
# stream key; the feed then has to go properly live. Without them OBS is
# pointed at the fake site's own WHIP endpoint, which takes the offer and
# never connects.
#
# WHIP_KEY_CRASH, when set, is a second stream key: a feed is first started
# on it and the companion killed while live, to see that the next start
# puts the sound right.
#
# SOUND=plugin installs obs-pipewire-audio-capture into OBS first, so the
# companion takes its other route to the game's sound.
set -u

BIN=/companion
PORT=18080
SOUND=${SOUND:-sink}
CONFIG=$HOME/.config/obs-studio
say() { printf '\n=== %s\n' "$*"; }

source "$HOME/sound.sh"

if [ "$SOUND" = plugin ]; then
  # Where the plugin's README says to put it for OBS 33 and newer.
  mkdir -p "$HOME/.local/share/obs-studio/plugins"
  tar -xzf /opt/obs-pipewire-audio-capture.tar.gz -C "$HOME/.local/share/obs-studio/plugins"
fi

say "sound before anything: the game and the room both play to the speakers"
streams

# Starts a fake site on a port for a stream key, and prints its link.
site() { # port key log
  mkfifo "/tmp/site-in-$1"
  sleep infinity >"/tmp/site-in-$1" &
  if [ -n "${WHIP_URL:-}" ]; then
    "$BIN/fake_site" "$1" --whip "$WHIP_URL" --key "$2" <"/tmp/site-in-$1" >"$3" 2>&1 &
  else
    "$BIN/fake_site" "$1" <"/tmp/site-in-$1" >"$3" 2>&1 &
  fi
  for _ in $(seq 50); do grep -q '^link: ' "$3" && break; sleep 0.1; done
  sed -n 's/^link: //p' "$3"
}
wait_for_line() { # pattern file seconds
  for _ in $(seq $(($3 * 4))); do grep -q -- "$1" "$2" && return 0; sleep 0.25; done
  return 1
}
obs_gone() { for _ in $(seq 60); do pgrep -x obs >/dev/null || return 0; sleep 0.25; done; return 1; }

FAILED=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
need() { if grep -q -- "$2" "$1"; then ok "$3"; else bad "$3"; fi; }
: >/tmp/verdict

if [ -n "${WHIP_KEY_CRASH:-}" ] && [ "$SOUND" = sink ]; then
  say "a feed whose companion is killed while live"
  CRASH_LINK=$(site 18081 "$WHIP_KEY_CRASH" /tmp/site-crash.log)
  "$BIN/companion-cli" go-live --link "$CRASH_LINK" --yes --window "Test Game" --for 600 </dev/null >/tmp/cli-crash.log 2>&1 &
  CRASH_PID=$!
  wait_for_line '^LIVE:' /tmp/cli-crash.log 90
  sleep 3
  cat /tmp/cli-crash.log
  kill -9 $CRASH_PID
  wait $CRASH_PID 2>/dev/null
  echo "companion-cli killed (SIGKILL)"
  sleep 1
  echo "what it left behind:"
  streams | tee /tmp/crash-streams
  our_modules | tee /tmp/crash-modules
  {
    check "after the crash the game is still on the feed's sink, which still plays to the speakers" "grep -q 'ffplay.*smashclips_game' /tmp/crash-streams && grep -q module-loopback /tmp/crash-modules"
  } >>/tmp/verdict

  say "the next start of the companion (companion-cli sound)"
  "$BIN/companion-cli" sound 2>&1 | tee /tmp/cli-recover.log
  streams | tee /tmp/recovered-streams
  our_modules | tee /tmp/recovered-modules
  {
    need /tmp/cli-recover.log '^put right: 1 application' "the next start moved the game back to the speakers"
    check "and unloaded the sink and the loopback it had left" "grep -q 'ffplay.*-> speakers' /tmp/recovered-streams && grep -q '(none)' /tmp/recovered-modules"
  } >>/tmp/verdict
  # The OBS the dead companion left running goes too. It is killed, not
  # asked: an OBS that is sending asks "are you sure?" before it closes,
  # and nobody is here to answer. Its crash marker is removed so that its
  # next start does not open on a question either.
  pkill -KILL -x obs
  obs_gone || echo "OBS did not close"
  rm -rf "$CONFIG/.sentinel"
fi

say "fake site"
LINK=$(site $PORT "${WHIP_KEY:-}" /tmp/site.log)
echo "link: ${LINK%%code=*}code=…"

say "companion-cli find-obs"
"$BIN/companion-cli" find-obs

say "companion-cli sound"
"$BIN/companion-cli" sound

say "companion-cli go-live"
if [ -n "${WHIP_URL:-}" ]; then
  # Live for 30 seconds, then stop as if the person pressed Stop.
  "$BIN/companion-cli" go-live --link "$LINK" --yes --window "Test Game" --for 30 </dev/null >/tmp/cli.log 2>&1 &
  CLI_PID=$!
  wait_for_line '^LIVE:' /tmp/cli.log 90
  sleep 5
  streams >/tmp/live-streams
  our_modules >/tmp/live-modules
  # What the person hears meanwhile: four seconds of their speakers.
  ffmpeg -loglevel error -f pulse -i speakers.monitor -t 4 -y /tmp/speakers.wav
  wait $CLI_PID
  STATUS=$?
  cat /tmp/cli.log
  echo "companion-cli exit code: $STATUS"

  say "sound while live"
  cat /tmp/live-streams
  cat /tmp/live-modules
  echo "the person's speakers while live:"
  python3 "$HOME/tone.py" /tmp/speakers.wav $GAME_HZ $ROOM_HZ both | tee /tmp/speakers.txt
  [ "${PIPESTATUS[0]}" = 0 ] && echo heard >>/tmp/speakers.txt
else
  # Expected to end in "failed: … No connection … in time": nobody is there.
  "$BIN/companion-cli" go-live --link "$LINK" --yes --window "Test Game" --live-timeout 12 </dev/null 2>&1 | tee /tmp/cli.log
  echo "companion-cli exit code: ${PIPESTATUS[0]}"
fi

say "sound afterwards"
streams | tee /tmp/after-streams
our_modules | tee /tmp/after-modules

say "what the fake site saw"
sleep 1 # it prints a moment after things happen
sed 's/code=.*/code=…/' /tmp/site.log

say "files the companion wrote (stream key hidden)"
ls "$CONFIG/basic/profiles" "$CONFIG/basic/scenes"
sed 's/"bearer_token": *"[^"]*"/"bearer_token": "…"/' "$CONFIG/basic/profiles/SmashClips/service.json"
sed 's/"server_password": *"[^"]*"/"server_password": "…"/' "$CONFIG/plugin_config/obs-websocket/config.json"; echo

say "OBS afterwards"
obs_gone
if pgrep -x obs >/dev/null; then echo "OBS is STILL RUNNING"; else echo "OBS has closed"; fi
echo "crash markers left: $(ls "$CONFIG/.sentinel" 2>/dev/null | wc -l)"

say "OBS's own log, the lines that matter"
LOG=$(ls -t "$CONFIG"/logs/*.txt 2>/dev/null | head -1)
grep -E 'OBS [0-9]+\.[0-9]+|obs-websocket\] \[(obs_module_post_load|WebSocketServer::(Start|onOpen|onClose))|Switched to scene|added source|xcomposite|whip|WHIP|PeerConnection|x264 encoder|rate_control|bitrate:|keyint|fps_num|[^_]width|height|libopus|Streaming|Total frames|[Ee]rror|Shutting down|Freeing OBS|pulse-input|[Pp]ipe[Ww]ire|Smash Clips game audio' "$LOG" \
  | grep -v 'Profiler\|portals' | sed -E 's/^[0-9:.]+ //' | cut -c1-200 | head -70

say "verdict"
cat /tmp/verdict
need /tmp/cli.log '1 window(s)' "OBS was started, answered on its WebSocket and listed the window"
need /tmp/site.log 'code traded in' "the code was traded in at the site"
if [ -n "${WHIP_URL:-}" ]; then
  need /tmp/cli.log '^LIVE:' "the feed went live into the media server"
  need /tmp/cli.log 'connected · [1-9][0-9]* kbit/s' "data was flowing"
  # What OBS is sending, from the companion's own look at OBS's scene every
  # two seconds: a black or frozen picture fails here. OBS's window capture
  # has no picture in this container ("Cannot create EGLImage" in its log),
  # so the picture must have come by way of the screen.
  need /tmp/cli.log '^picture: showing, and it moves' "OBS was sending a picture of the game, and it moved"
  check "the picture was never black and never missing" "! grep -q '^picture: \(black\|none\)' /tmp/cli.log"
  if grep -q 'Cannot create EGLImage' "$LOG"; then
    need /tmp/cli.log '^picture: OBS cannot capture this window by itself' "OBS could not draw the window here, and the companion sent its part of the screen instead"
  fi
  need /tmp/cli.log '^ended: The feed is stopped' "Stop ended it"
  need /tmp/cli.log "with the game's sound\|^sound: the game's sound is being sent" "the companion found the game's sound by itself"
  if [ "$SOUND" = sink ]; then
    check "while live the game played into the feed's own sink" "grep -q 'ffplay.*-> smashclips_game' /tmp/live-streams"
    check "while live the room's sound stayed on the speakers" "grep -q 'ffmpeg.*-> speakers' /tmp/live-streams && ! grep -q 'ffmpeg.*smashclips' /tmp/live-streams"
    check "the sink and the loopback were loaded while live" "grep -q module-null-sink /tmp/live-modules && grep -q module-loopback /tmp/live-modules"
    need "$LOG" "Started recording from 'smashclips_game.monitor'" "OBS recorded the feed's sink, by name"
    check "OBS never recorded the default device" "! grep -q \"Started recording from 'speakers.monitor'\" '$LOG'"
  else
    check "while live nothing was moved: both still played to the speakers" "grep -q 'ffplay.*-> speakers' /tmp/live-streams && grep -q 'ffmpeg.*-> speakers' /tmp/live-streams"
    check "no sink or loopback was loaded" "grep -q '(none)' /tmp/live-modules"
    need "$LOG" "'Smash Clips game audio' (pipewire_audio_application_capture)" "OBS recorded the application through the plugin"
    check "OBS recorded no sound device at all" "! grep -q 'pulse-input: Started recording' '$LOG'"
  fi
  need /tmp/speakers.txt heard "the person still heard both the game and the room on their speakers"
else
  need /tmp/site.log 'bearer token is the stream key, H.264 offered, Opus offered' "OBS sent its SDP offer with the stream key as bearer token"
  need /tmp/site.log 'whip: OBS closed the session' "stopping made OBS close the WHIP session"
fi
check "afterwards the game and the room both play to the speakers again" "grep -q 'ffplay.*-> speakers' /tmp/after-streams && grep -q 'ffmpeg.*-> speakers' /tmp/after-streams"
check "afterwards none of the feed's sound modules are loaded" "grep -q '(none)' /tmp/after-modules"
need /tmp/site.log 'the companion ended the feed' "the site was told the feed is over"
need "$LOG" 'Smash Clips game' "the capture was added to our scene"
if pgrep -x obs >/dev/null || [ -n "$(ls "$CONFIG/.sentinel" 2>/dev/null)" ]; then bad "OBS closed cleanly"; else ok "OBS closed cleanly"; fi
exit $FAILED
