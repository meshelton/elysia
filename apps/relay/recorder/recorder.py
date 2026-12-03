#!/usr/bin/env python3
"""The live recorder: one process, one small GStreamer pipeline per track.

The relay tells mediasoup to send each track's RTP to a local UDP port and tells
this program to listen there. Each pipeline reorders packets, takes the H.264 or
Opus out of RTP, and writes fragmented MP4 into a directory: a file every couple
of seconds, each one the init boxes followed by one fragment, so each plays by
itself. The relay uploads every file as it is closed and deletes it. No media
passes through this Python code; it only builds pipelines, tears them down, and
reports what happened.

Commands, one JSON object per line on stdin:
  {"cmd":"add","id":"...","kind":"video"|"audio","port":47000,"payloadType":101,"dir":"/spool/room/track/1"}
      listens for RTP on `port` and RTCP on `port + 1`; files are <dir>/00000.m4s, 00001.m4s, ...
  {"cmd":"remove","id":"..."}
      finishes the track: the last file is written and closed, then the pipeline goes away

Events, one JSON object per line on stdout:
  {"event":"ready"}
  {"event":"piece","id","n","path","pts":ns,"duration":ns}    file n of the track's directory is closed and complete
  {"event":"ended","id","reason"}                              a pipeline finished or failed
  {"event":"stats","threads","rssKb","tracks"}                 every five seconds
  {"event":"error","message"}                                  a command could not be carried out

Time: every pipeline runs on the machine's wall clock with base time zero, so a
buffer's timestamp is the Unix time (in nanoseconds) at which its packet reached
this process, smoothed by the jitter buffer. The MP4 files carry those times
(tfdt), and the "piece" events repeat them, so "this track from 21:30:00 to
21:33:15" can be answered from names and a small index alone.
"""
import json
import os
import sys
import threading

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

Gst.init(None)

FRAGMENT_NS = int(float(os.environ.get("RECORDER_FRAGMENT_SECONDS", "2")) * 1e9)
# A whole second: a packet resent after a loss must still be in time. Nothing here is watched live.
JITTER_MS = int(os.environ.get("RECORDER_JITTER_MS", "1000"))
# The muxer stamps its output 1000 hours ahead of the pipeline's time (so that
# decode times can never be negative); the MP4 files themselves carry the true
# time. Taken off before a time is reported.
MUXER_OFFSET_NS = 1000 * 3600 * 10**9

# One wall clock for every pipeline, so timestamps of different tracks compare.
CLOCK = Gst.SystemClock(clock_type=Gst.ClockType.REALTIME)

tracks = {}  # id -> {"pipeline": Gst.Pipeline, "fragments": [(pts, duration)], ...}


def say(**event):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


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


def describe(kind, port, payload_type, directory):
    """The gst-launch description of one track's pipeline."""
    if kind == "video":
        caps = f"application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload={payload_type}"
        # avc3: parameter sets stay in the stream, so a resolution change does not end the file.
        depay = "rtph264depay ! h264parse name=parse config-interval=-1 ! video/x-h264,stream-format=avc3 ! h264timestamper"
    else:
        caps = f"application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload={payload_type}"
        depay = "rtpopusdepay ! opusparse"
    return (
        f'udpsrc name=rtp address=127.0.0.1 port={port} caps="{caps}" '
        f"! rtpjitterbuffer name=jitter latency={JITTER_MS} "
        f"! {depay} "
        f"! isofmp4mux name=mux fragment-duration={FRAGMENT_NS} "
        # A new file at every fragment (each starts on a keyframe); the init
        # boxes are written at the start of each, from the stream's headers.
        f"! multifilesink name=sink next-file=key-frame min-keyframe-distance=0 post-messages=true sync=false async=false "
        f'location="{directory}/%05d.m4s" '
        f"udpsrc address=127.0.0.1 port={port + 1} ! jitter.sink_rtcp"
    )


def add(command):
    track_id = command["id"]
    if track_id in tracks:
        finish(track_id, "replaced")
    os.makedirs(command["dir"], exist_ok=True)
    pipeline = Gst.parse_launch(describe(command["kind"], command["port"], command["payloadType"], command["dir"]))
    pipeline.get_by_name("rtp").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, without_header_extension)
    pipeline.use_clock(CLOCK)
    pipeline.set_start_time(Gst.CLOCK_TIME_NONE)
    pipeline.set_base_time(0)
    state = {"pipeline": pipeline, "fragments": [], "removing": False}
    tracks[track_id] = state

    def on_fragment(_pad, info):
        """Notes when each fragment starts and how long it is. Runs on the muxer's thread."""
        if info.type & Gst.PadProbeType.BUFFER_LIST:
            buffer_list = info.get_buffer_list()
            buffers = [buffer_list.get(i) for i in range(buffer_list.length())]
        else:
            buffers = [info.get_buffer()]
        # The init boxes come first, flagged as a header after a discontinuity; they are not a fragment.
        init_flags = Gst.BufferFlags.DISCONT | Gst.BufferFlags.HEADER
        media = [b for b in buffers if (int(b.get_flags()) & int(init_flags)) != int(init_flags)]
        if not media:
            return Gst.PadProbeReturn.OK
        first = media[0]
        pts = first.pts - MUXER_OFFSET_NS if first.pts != Gst.CLOCK_TIME_NONE else None
        # The fragment's header buffer carries the whole fragment's duration (and so do the buffers after it).
        duration = first.duration if first.duration != Gst.CLOCK_TIME_NONE else 0
        state["fragments"].append((pts, duration))
        return Gst.PadProbeReturn.OK

    pipeline.get_by_name("mux").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER | Gst.PadProbeType.BUFFER_LIST, on_fragment)

    def on_message(_bus, message):
        if tracks.get(track_id) is not state:
            return
        if message.type == Gst.MessageType.ELEMENT:
            structure = message.get_structure()
            if structure is not None and structure.get_name() == "GstMultiFileSink":
                # The sink has closed a file: it is whole and will not be touched again.
                path = structure.get_string("filename")
                n = int(os.path.basename(path).split(".")[0])
                pts, duration = state["fragments"][n] if n < len(state["fragments"]) else (None, 0)
                say(event="piece", id=track_id, n=n, path=path, pts=pts, duration=duration)
        elif message.type == Gst.MessageType.EOS:
            # End-of-stream that nobody asked for means an element gave up (the
            # muxer does on some changes of resolution); the relay starts a new part.
            finish(track_id, "finished" if state["removing"] else "error: the pipeline stopped by itself")
        elif message.type == Gst.MessageType.ERROR:
            error, debug = message.parse_error()
            finish(track_id, f"error: {error.message} ({(debug or '').splitlines()[0] if debug else ''})")

    bus = pipeline.get_bus()
    bus.add_signal_watch()
    bus.connect("message", on_message)
    pipeline.set_state(Gst.State.PLAYING)


def remove(track_id):
    """Ends a track cleanly: end-of-stream makes the muxer write its last fragment and the sink close its file."""
    state = tracks.get(track_id)
    if state and not state["removing"]:
        state["removing"] = True
        state["pipeline"].send_event(Gst.Event.new_eos())


def finish(track_id, reason):
    state = tracks.pop(track_id, None)
    if state:
        state["pipeline"].get_bus().remove_signal_watch()
        # Stopping a pipeline can block; do it off the main loop.
        threading.Thread(target=lambda: state["pipeline"].set_state(Gst.State.NULL), daemon=True).start()
        say(event="ended", id=track_id, reason=reason)


def on_stdin(channel, condition):
    if condition & GLib.IO_HUP and not condition & GLib.IO_IN:
        os._exit(0)  # the relay went away
    line = channel.readline()
    if not line:
        os._exit(0)
    try:
        command = json.loads(line)
        if command["cmd"] == "add":
            add(command)
        elif command["cmd"] == "remove":
            remove(command["id"])
    except Exception as error:  # a bad command must not stop the other tracks
        say(event="error", message=str(error))
    return True


def stats():
    with open("/proc/self/status") as status:
        rss = next(int(line.split()[1]) for line in status if line.startswith("VmRSS"))
    say(event="stats", threads=len(os.listdir("/proc/self/task")), rssKb=rss, tracks=len(tracks))
    return True


GLib.io_add_watch(GLib.IOChannel.unix_new(0), GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP, on_stdin)
GLib.timeout_add_seconds(5, stats)
say(event="ready")
GLib.MainLoop().run()
