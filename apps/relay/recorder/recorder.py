#!/usr/bin/env python3
"""The live recorder: one process, one small GStreamer pipeline per track.

The relay tells mediasoup to send each track's RTP to a local UDP port and tells
this program to listen there. Each pipeline reorders packets, takes the H.264 or
Opus out of RTP, and writes fragmented MP4: one init piece, then a piece every
couple of seconds, each put in the bucket as its own object by GStreamer's own
S3 sink. No media passes through this Python code; it only builds pipelines,
tears them down, and reports what happened.

Commands, one JSON object per line on stdin:
  {"cmd":"add","id":"...","kind":"video"|"audio","port":47000,"payloadType":101,"prefix":"live/room/track/1"}
      listens for RTP on `port` and RTCP on `port + 1`; objects are <prefix>/00000.mp4 (init), 00001.m4s, ...
      optional "endpoint" overrides the S3 endpoint for this one track (used to test a stalled upload)
  {"cmd":"remove","id":"..."}
      finishes the track: the last piece is written and uploaded, then the pipeline goes away

Events, one JSON object per line on stdout:
  {"event":"ready"}
  {"event":"piece","id","n","init":bool,"pts":ns,"duration":ns,"bytes"}   a piece left the muxer
  {"event":"ended","id","reason"}                                          a pipeline finished or failed
  {"event":"stats","threads","rssKb","tracks"}                             every five seconds

Time: every pipeline runs on the machine's wall clock with base time zero, so a
buffer's timestamp is the Unix time (in nanoseconds) at which its packet reached
this process, smoothed by the jitter buffer. The MP4 pieces carry those times
(tfdt), and the "piece" events repeat them, so "this track from 21:30:00 to
21:33:15" can be answered from names and a small index alone.
"""
import json
import os
import sys

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

Gst.init(None)

FRAGMENT_NS = int(float(os.environ.get("RECORDER_FRAGMENT_SECONDS", "2")) * 1e9)
# A whole second: a packet resent after a loss must still be in time. Nothing here is watched live.
JITTER_MS = int(os.environ.get("RECORDER_JITTER_MS", "1000"))
S3 = {
    "endpoint": os.environ.get("RELAY_S3_ENDPOINT", "http://127.0.0.1:9100"),
    "region": os.environ.get("RELAY_S3_REGION", "us-east-1"),
    "bucket": os.environ.get("RELAY_S3_BUCKET", "relay"),
    "access": os.environ.get("RELAY_S3_ACCESS_KEY", "relaydev"),
    "secret": os.environ.get("RELAY_S3_SECRET_KEY", "relaydev-secret"),
}

# One wall clock for every pipeline, so timestamps of different tracks compare.
CLOCK = Gst.SystemClock(clock_type=Gst.ClockType.REALTIME)

tracks = {}  # id -> {"pipeline": Gst.Pipeline, "pieces": int}


def say(**event):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def describe(kind, port, payload_type, prefix, endpoint):
    """The gst-launch description of one track's pipeline."""
    if kind == "video":
        caps = f"application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload={payload_type}"
        # avc3: parameter sets stay in the stream, so a resolution change does not end the file.
        depay = "rtph264depay ! h264parse name=parse config-interval=-1 ! video/x-h264,stream-format=avc3 ! h264timestamper"
    else:
        caps = f"application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload={payload_type}"
        depay = "rtpopusdepay ! opusparse"
    return (
        f'udpsrc address=127.0.0.1 port={port} caps="{caps}" '
        f"! rtpjitterbuffer name=jitter latency={JITTER_MS} "
        f"! {depay} "
        f"! isofmp4mux name=mux fragment-duration={FRAGMENT_NS} "
        f"! awss3putobjectsink name=sink next-file=next-key-frame min-keyframe-distance=0 sync=false async=false "
        f'endpoint-uri="{endpoint}" force-path-style=true region={S3["region"]} bucket={S3["bucket"]} '
        f'access-key={S3["access"]} secret-access-key={S3["secret"]} key="{prefix}/%05d.m4s" '
        f"request-timeout=10000 retry-attempts=3 "
        f"udpsrc address=127.0.0.1 port={port + 1} ! jitter.sink_rtcp"
    )


def stamp_decode_time(_pad, info):
    buffer = info.get_buffer()
    buffer.dts = buffer.pts
    return Gst.PadProbeReturn.OK


def add(command):
    track_id = command["id"]
    if track_id in tracks:
        remove(track_id, "replaced")
    pipeline = Gst.parse_launch(
        describe(command["kind"], command["port"], command["payloadType"], command["prefix"], command.get("endpoint", S3["endpoint"]))
    )
    pipeline.use_clock(CLOCK)
    pipeline.set_start_time(Gst.CLOCK_TIME_NONE)
    pipeline.set_base_time(0)
    state = {"pipeline": pipeline, "pieces": 0}
    tracks[track_id] = state

    def on_piece(_pad, info):
        buffers = []
        if info.type & Gst.PadProbeType.BUFFER_LIST:
            buffer_list = info.get_buffer_list()
            buffers = [buffer_list.get(i) for i in range(buffer_list.length())]
        else:
            buffers = [info.get_buffer()]
        first = buffers[0]
        say(
            event="piece",
            id=track_id,
            n=state["pieces"],
            init=bool(first.get_flags() & Gst.BufferFlags.DISCONT) and bool(first.get_flags() & Gst.BufferFlags.HEADER),
            pts=first.pts if first.pts != Gst.CLOCK_TIME_NONE else None,
            duration=sum(b.duration for b in buffers if b.duration != Gst.CLOCK_TIME_NONE),
            bytes=sum(b.get_size() for b in buffers),
            buffers=len(buffers),
        )
        state["pieces"] += 1
        return Gst.PadProbeReturn.OK

    # The muxer needs a decode time on every frame and the parser gives none.
    # WebRTC video has no B-frames, so decode time is presentation time.
    # (GStreamer's h264timestamper does this too, but in 1.28.9 it jumps 1000
    # hours ahead when the resolution changes, and the muxer then stops.)

    pipeline.get_by_name("mux").get_static_pad("src").add_probe(
        Gst.PadProbeType.BUFFER | Gst.PadProbeType.BUFFER_LIST, on_piece
    )

    def on_message(_bus, message):
        if tracks.get(track_id) is not state:
            return
        if message.type == Gst.MessageType.EOS:
            # End-of-stream that nobody asked for means an element gave up (the
            # muxer does on a change of resolution); the relay starts a new part.
            finish(track_id, "finished" if state.get("removing") else "error: the pipeline stopped by itself")
        elif message.type == Gst.MessageType.ERROR:
            error, debug = message.parse_error()
            finish(track_id, f"error: {error.message} ({(debug or '').splitlines()[0] if debug else ''})")

    bus = pipeline.get_bus()
    bus.add_signal_watch()
    bus.connect("message", on_message)
    pipeline.set_state(Gst.State.PLAYING)


def remove(track_id, _reason="removed"):
    """Ends a track cleanly: end-of-stream makes the muxer write its last piece."""
    state = tracks.get(track_id)
    if state:
        state["removing"] = True
        state["pipeline"].send_event(Gst.Event.new_eos())


def finish(track_id, reason):
    state = tracks.pop(track_id, None)
    if state:
        state["pipeline"].get_bus().remove_signal_watch()
        # Stopping a pipeline whose upload hangs can block; do it off the main loop.
        import threading

        threading.Thread(target=lambda: state["pipeline"].set_state(Gst.State.NULL), daemon=True).start()
        say(event="ended", id=track_id, reason=reason, pieces=state["pieces"])


def on_stdin(channel, condition):
    if condition & GLib.IO_HUP:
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
        say(event="error", message=str(error), line=line.strip())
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
