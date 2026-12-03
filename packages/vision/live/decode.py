#!/usr/bin/env python3
"""Decodes one live game feed for a detector (DECISIONS.md D47).

The relay sends a copy of the feed's picture and, if there is one, its sound
as RTP to two local ports (`relayReaderPath` in packages/core/src/relay.ts).
This decodes the sound continuously, and of the picture only the keyframes
(the relay asks the publisher for one every second), and writes both to
standard output as a stream of records, for a detector reading its standard
input (`smash-detect live`, crates/smash-detect/src/live.rs):

    1 byte    'V' (a picture) or 'A' (sound)
    8 bytes   when, in seconds on the feed's own timeline (f64, little-endian)
    4 bytes   the payload's length (u32, little-endian)
    payload   'V': width and height (u32 each, little-endian), then RGB24 rows
              'A': mono 16 kHz samples, signed 16-bit little-endian;
                   "when" is the first sample's time

Time: the pipeline runs on the machine's wall clock with base time zero, as
the relay's recorder does, so a buffer's time is when its packets reached
this machine, in Unix time: the relay's clock (it is on the same machine).
`--zero` (Unix seconds) is taken off, so that times are on the feed's own
timeline: the feed's track started at `--zero`.

Nothing here knows any game. It ends when its input stops for good: on
SIGTERM or SIGINT, when standard output is closed (the detector died), or
after `--idle` seconds with neither picture nor sound.

  decode.py --video-port P --video-pt N [--audio-port P --audio-pt N]
            --zero S [--width 1280 --height 720] [--idle 120]

It prints one line to standard error when it starts and one every minute
with what it has decoded.
"""
import argparse
import os
import signal
import struct
import sys
import threading
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

parser = argparse.ArgumentParser()
parser.add_argument("--video-port", type=int, required=True)
parser.add_argument("--video-pt", type=int, required=True)
parser.add_argument("--audio-port", type=int)
parser.add_argument("--audio-pt", type=int)
parser.add_argument("--zero", type=float, required=True, help="the feed's start, Unix seconds")
parser.add_argument("--width", type=int, default=1280)
parser.add_argument("--height", type=int, default=720)
parser.add_argument("--idle", type=float, default=120.0)
args = parser.parse_args()

Gst.init(None)


def without_header_extension(pad, info):
    """
    A pad probe that passes on each RTP packet without its header extension.

    GStreamer 1.26's depayloaders keep a copy of every header extension they
    see, and rtph264depay aborts the whole process (an assertion in
    rtpbasedepayload.c) when a frame that never finished is followed by a
    packet of parameter sets. Chrome's tab and screen shares do that, and
    mediasoup sends their extensions even to a consumer that asked for none
    (D50). Nothing downstream reads extensions, so they are cut out here, as
    the converter does (`withoutHeaderExtension` in apps/relay/src/pcap.ts).
    The packet is copied: a buffer from udpsrc cannot be changed in place.
    """
    buffer = info.get_buffer()
    size = buffer.get_size()
    head = buffer.extract_dup(0, min(size, 16))
    if len(head) < 12 or not head[0] & 0x10:
        return Gst.PadProbeReturn.OK
    at = 12 + 4 * (head[0] & 0x0F)
    if at + 4 > size:
        return Gst.PadProbeReturn.OK
    extension = buffer.extract_dup(at, 4)
    payload_at = at + 4 + 4 * ((extension[2] << 8) | extension[3])
    if payload_at > size:
        return Gst.PadProbeReturn.OK
    data = bytearray(buffer.extract_dup(0, at))
    data[0] &= ~0x10
    data += buffer.extract_dup(payload_at, size - payload_at)
    stripped = Gst.Buffer.new_wrapped(bytes(data))
    stripped.pts, stripped.dts, stripped.duration = buffer.pts, buffer.dts, buffer.duration
    stripped.set_flags(buffer.get_flags())
    # Passes this probe again, now without an extension.
    pad.push(stripped)
    return Gst.PadProbeReturn.DROP


CLOCK = Gst.SystemClock(clock_type=Gst.ClockType.REALTIME)
# Late packets of a loopback copy are rare; a fifth of a second is plenty.
JITTER_MS = 200

parts = [
    f'udpsrc name=video_rtp address=127.0.0.1 port={args.video_port} caps="application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload={args.video_pt}" '
    f"! rtpjitterbuffer latency={JITTER_MS} ! rtph264depay ! video/x-h264,alignment=au "
    # Only keyframes are decoded: about one a second, and 3% of a core for a 1080p60 feed (measured in the relay spike).
    f"! avdec_h264 skip-frame=non-key ! videoconvert ! videoscale "
    f"! video/x-raw,format=RGB,width={args.width},height={args.height} "
    f"! appsink name=pictures emit-signals=true sync=false max-buffers=4 drop=true"
]
if args.audio_port is not None:
    parts.append(
        f'udpsrc name=audio_rtp address=127.0.0.1 port={args.audio_port} caps="application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload={args.audio_pt}" '
        f"! rtpjitterbuffer latency={JITTER_MS} ! rtpopusdepay ! opusdec plc=true ! audioconvert ! audioresample "
        f"! audio/x-raw,format=S16LE,rate=16000,channels=1 "
        f"! appsink name=sound emit-signals=true sync=false max-buffers=200 drop=false"
    )
pipeline = Gst.parse_launch(" ".join(parts))
for name in ("video_rtp", "audio_rtp"):
    source = pipeline.get_by_name(name)
    if source is not None:
        source.get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, without_header_extension)
pipeline.use_clock(CLOCK)
pipeline.set_start_time(Gst.CLOCK_TIME_NONE)
pipeline.set_base_time(0)

out = sys.stdout.buffer
lock = threading.Lock()
loop = GLib.MainLoop()
counts = {"pictures": 0, "sound": 0.0, "last": time.monotonic()}
stopping = {"why": None}


def stop(why):
    if stopping["why"] is None:
        stopping["why"] = why
        GLib.idle_add(loop.quit)


def write(kind, at, payload):
    try:
        with lock:
            out.write(kind + struct.pack("<dI", at, len(payload)))
            out.write(payload)
            out.flush()
    except (BrokenPipeError, OSError):
        stop("its reader went away")
        return False
    counts["last"] = time.monotonic()
    return True


def when(buffer):
    return buffer.pts / 1e9 - args.zero if buffer.pts != Gst.CLOCK_TIME_NONE else None


def on_picture(sink):
    sample = sink.emit("pull-sample")
    buffer = sample.get_buffer()
    at = when(buffer)
    ok, info = buffer.map(Gst.MapFlags.READ)
    if ok and at is not None:
        try:
            # Rows are padded to four bytes by GStreamer's RGB; 1280 * 3 needs none, other widths might.
            stride = args.width * 3
            data = bytes(info.data)
            caps = sample.get_caps().get_structure(0)
            if len(data) != stride * args.height:
                padded = len(data) // args.height
                data = b"".join(data[row * padded : row * padded + stride] for row in range(args.height))
            if write(b"V", at, struct.pack("<II", caps.get_value("width"), caps.get_value("height")) + data):
                counts["pictures"] += 1
        finally:
            buffer.unmap(info)
    return Gst.FlowReturn.OK


def on_sound(sink):
    sample = sink.emit("pull-sample")
    buffer = sample.get_buffer()
    at = when(buffer)
    ok, info = buffer.map(Gst.MapFlags.READ)
    if ok and at is not None:
        try:
            data = bytes(info.data)
            if write(b"A", at, data):
                counts["sound"] += len(data) / 2 / 16000
        finally:
            buffer.unmap(info)
    return Gst.FlowReturn.OK


pipeline.get_by_name("pictures").connect("new-sample", on_picture)
if args.audio_port is not None:
    pipeline.get_by_name("sound").connect("new-sample", on_sound)


def on_message(_bus, message):
    if message.type == Gst.MessageType.ERROR:
        error, detail = message.parse_error()
        print(f"decode: error: {error.message} ({detail})", file=sys.stderr, flush=True)
        stop("an error")
    elif message.type == Gst.MessageType.EOS:
        stop("the end of the stream")


bus = pipeline.get_bus()
bus.add_signal_watch()
bus.connect("message", on_message)


def tick():
    print(f"decode: alive pictures={counts['pictures']} sound={counts['sound']:.0f}s", file=sys.stderr, flush=True)
    return True


def watch_idle():
    if time.monotonic() - counts["last"] > args.idle:
        stop(f"nothing for {args.idle:.0f} s")
        return False
    return True


GLib.timeout_add_seconds(60, tick)
GLib.timeout_add_seconds(5, watch_idle)
for sig in (signal.SIGTERM, signal.SIGINT):
    GLib.unix_signal_add(GLib.PRIORITY_HIGH, sig, lambda: (stop("asked to"), False)[1])

pipeline.set_state(Gst.State.PLAYING)
print(
    f"decode: listening: picture on {args.video_port}"
    + (f", sound on {args.audio_port}" if args.audio_port is not None else ", no sound")
    + f"; {args.width}x{args.height}, keyframes only",
    file=sys.stderr,
    flush=True,
)
loop.run()
pipeline.set_state(Gst.State.NULL)
print(f"decode: stopped ({stopping['why']}): {counts['pictures']} pictures, {counts['sound']:.0f} s of sound", file=sys.stderr, flush=True)
try:
    out.flush()
except OSError:
    pass
os._exit(0)
