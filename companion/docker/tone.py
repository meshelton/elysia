#!/usr/bin/env python3
"""How loud two tones are in a recording, and whether that is as expected.

    tone.py FILE GAME_HZ ROOM_HZ game-only|both

ffmpeg decodes FILE to mono 48 kHz; the level of each tone is measured with
a single-frequency Fourier sum (Goertzel's idea) over everything after the
first second. Levels are in dB relative to full scale; a tone that is not
there measures around -90 or lower.

  game-only  the game's tone is there and the room's is at least 40 dB under it
  both       both tones are there (what the person's own speakers carry)
"""
import array
import cmath
import math
import subprocess
import sys

RATE = 48000
PRESENT = -40.0  # dBFS
APART = 40.0  # dB


def level(samples, hz):
    step = cmath.exp(-2j * math.pi * hz / RATE)
    turn, total = 1 + 0j, 0j
    for sample in samples:
        total += sample * turn
        turn *= step
    amplitude = 2 * abs(total) / len(samples) / 32768
    return 20 * math.log10(max(amplitude, 1e-9))


def main():
    path, game_hz, room_hz, expect = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
    decoded = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"], capture_output=True)
    samples = array.array("h", decoded.stdout[: len(decoded.stdout) // 2 * 2])[RATE:]
    # A few seconds are plenty, and keep this quick.
    samples = samples[: RATE * 6]
    if len(samples) < RATE:
        print(f"  {path}: less than two seconds of sound ({decoded.stderr.decode().strip()[:200]})")
        return 1
    game, room = level(samples, game_hz), level(samples, room_hz)
    print(f"  {len(samples) / RATE:.1f} s measured: game tone {game_hz:.0f} Hz at {game:.1f} dBFS, room tone {room_hz:.0f} Hz at {room:.1f} dBFS")
    if expect == "game-only":
        ok = game > PRESENT and game - room > APART
    else:
        ok = game > PRESENT and room > PRESENT
    return 0 if ok else 1


sys.exit(main())
