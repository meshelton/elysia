#!/usr/bin/env python3
"""Finds the flashes in video files and the beeps in audio files, on each
file's own timestamps plus an offset, to measure how well tracks line up.

The test source (see docs/spikes/mediasoup-relay.md) is black with one white
frame at the start of every second, and silent with a 30 ms beep at the same
instant. Every flash and every beep should therefore land on the same times in
every track recorded from it.

  sync-times.py <file>[@<offset seconds>] ...

The live recorder's files carry Unix time, so they need no offset. A file from
the packet-log converter starts at zero; give it its start time from tracks.json.
Prints, per file, the events' times modulo one second (their phase), and the
spread between files.
"""
import re
import statistics
import subprocess
import sys


def events(path):
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", path], capture_output=True, text=True).stdout
    if "video" in probe:
        # Mean brightness per frame; a flash is the first bright frame after dark ones.
        out = subprocess.run(
            ["ffmpeg", "-v", "error", "-copyts", "-i", path, "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-fps_mode", "passthrough", "-f", "null", "-"],
            capture_output=True, text=True,
        ).stdout
        times, bright = [], False
        for pts, value in re.findall(r"pts_time:([\d.]+)\s*\nlavfi\.signalstats\.YAVG=([\d.]+)", out):
            now = float(value) > 100
            if now and not bright:
                times.append(float(pts))
            bright = now
        return "video", times
    out = subprocess.run(["ffmpeg", "-v", "info", "-copyts", "-i", path, "-af", "silencedetect=noise=-30dB:d=0.2", "-f", "null", "-"], capture_output=True, text=True).stderr
    return "audio", [float(t) for t in re.findall(r"silence_end: ([\d.]+)", out)]


phases = {}
for argument in sys.argv[1:]:
    path, _, offset = argument.partition("@")
    kind, times = events(path)
    times = [t + float(offset or 0) for t in times]
    # Drop the first and last events: a file may start or end inside one.
    times = times[1:-1]
    if not times:
        print(f"{path}: no events found")
        continue
    # Phase within the second, unwrapped around the first event's phase.
    base = times[0] % 1
    phase = [((t % 1) - base + 0.5) % 1 - 0.5 + base for t in times]
    phases[argument] = statistics.median(phase)
    print(f"{kind} {path.split('/')[-1]}: {len(times)} events, phase median {statistics.median(phase) * 1000:.1f} ms, spread {(max(phase) - min(phase)) * 1000:.1f} ms")

if len(phases) > 1:
    reference = next(iter(phases.values()))
    print("\noffset of each file from the first (ms):")
    for name, phase in phases.items():
        print(f"  {((phase - reference + 0.5) % 1 - 0.5) * 1000:+7.1f}  {name.split('/')[-1]}")
