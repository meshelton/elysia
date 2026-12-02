#!/usr/bin/env bash
# Sourced inside the container: a screen, a sound server, a "game" with a
# window and a tone, and a second sound from another program.
#
#   game   ffplay: one process that owns the window "Test Game" and plays a
#          440 Hz tone, as a game does.
#   room   ffmpeg playing 1000 Hz: stands in for the browser with the room's
#          voices in it. It must never reach the feed.
GAME_HZ=440
ROOM_HZ=1000

Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for _ in $(seq 50); do xprop -root >/dev/null 2>&1 && break; sleep 0.1; done
openbox >/tmp/openbox.log 2>&1 &

# PipeWire, its session manager and its PulseAudio server, by hand: there is
# no systemd here. WirePlumber wants a session bus.
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
eval "$(dbus-launch --sh-syntax)"
export DBUS_SESSION_BUS_ADDRESS
pipewire >/tmp/pipewire.log 2>&1 &
sleep 0.5
wireplumber >/tmp/wireplumber.log 2>&1 &
pipewire-pulse >/tmp/pipewire-pulse.log 2>&1 &
for _ in $(seq 50); do pactl info >/dev/null 2>&1 && break; sleep 0.2; done
# No sound card in a container: this sink is the person's speakers.
pactl load-module module-null-sink sink_name=speakers sink_properties=device.description=Speakers >/dev/null
# WirePlumber takes a moment before it accepts a default ("Not supported").
for _ in $(seq 50); do pactl set-default-sink speakers 2>/dev/null && break; sleep 0.2; done
sleep 1

# The game stays in front of every other window, OBS's included, as a game
# being played is. It matters here: OBS cannot draw a window by itself with
# this container's software graphics (its window capture needs
# EGL_KHR_image_pixmap, D46), so the companion sends the part of the screen
# the window is on, and that shows whatever is in front.
ffplay -loglevel error -alwaysontop -window_title "Test Game" -x 640 -y 360 -f lavfi \
  "testsrc2=size=640x360:rate=30[out0];sine=frequency=$GAME_HZ:sample_rate=48000,volume=4[out1]" >/tmp/game.log 2>&1 &
GAME_PID=$!
ffmpeg -loglevel error -re -f lavfi -i "sine=frequency=$ROOM_HZ:sample_rate=48000,volume=4" -f pulse -name "Room voices" room >/tmp/room.log 2>&1 &
ROOM_PID=$!
sleep 2

# One line per playing stream: who it is and which sink it is on. A program
# that talks to PipeWire itself (ffplay, through SDL) has its process id on
# its client, not on the stream.
streams() {
  pactl -f json list sinks >/tmp/sinks.json
  pactl -f json list clients >/tmp/clients.json
  pactl -f json list sink-inputs | python3 -c '
import json, sys
sinks = {s["index"]: s["name"] for s in json.load(open("/tmp/sinks.json"))}
clients = {str(c["index"]): c["properties"] for c in json.load(open("/tmp/clients.json"))}
for s in json.load(sys.stdin):
    p = dict(clients.get(s["client"], {}), **s["properties"])
    who = p.get("application.process.binary") or p.get("media.name") or "?"
    print("  %-22s pid %-4s -> %s" % (who, p.get("application.process.id", "-"), sinks.get(s["sink"], s["sink"])))
'
}
# Modules a feed loads, as pactl lists them.
our_modules() { pactl list short modules | grep smashclips || echo "  (none)"; }
