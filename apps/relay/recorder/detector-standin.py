#!/usr/bin/env python3
"""A stand-in for the game detector, to measure what a second live reader of one
game feed costs. It is its own process: the relay sends it a copy of the feed's
RTP (POST /rooms/<room>/taps), so a crash here cannot touch the recorder.

It decodes the sound continuously to 16 kHz mono, and of the picture only the
keyframes, to small greyscale frames. It does nothing with them but count.

  detector-standin.py <video RTP port> <video payload type> <audio RTP port> <audio payload type> <seconds> [drop]

With "drop", frames that are not keyframes are thrown away before the decoder
sees them (a pad probe on the parser), instead of asking the decoder to skip them.
Prints one JSON line of totals at the end.
"""
import json
import os
import sys
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

Gst.init(None)
video_port, video_pt, audio_port, audio_pt, seconds = (int(a) for a in sys.argv[1:6])
drop_before_decoder = len(sys.argv) > 6 and sys.argv[6] == "drop"

pipeline = Gst.parse_launch(
    f'udpsrc address=127.0.0.1 port={video_port} caps="application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload={video_pt}" '
    f"! rtpjitterbuffer latency=100 ! rtph264depay ! h264parse name=parse "
    f"! avdec_h264 name=decoder {'' if drop_before_decoder else 'skip-frame=non-key'} "
    f"! videoscale ! videoconvert ! video/x-raw,format=GRAY8,width=320,height=180 "
    f"! appsink name=pictures emit-signals=true sync=false max-buffers=4 drop=true "
    f'udpsrc address=127.0.0.1 port={audio_port} caps="application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload={audio_pt}" '
    f"! rtpjitterbuffer latency=100 ! rtpopusdepay ! opusdec ! audioconvert ! audioresample "
    f"! audio/x-raw,format=S16LE,rate=16000,channels=1 "
    f"! appsink name=sound emit-signals=true sync=false max-buffers=50 drop=true"
)

counts = {"pictures": 0, "pictureBytes": 0, "samples": 0, "framesIntoDecoder": 0, "keyframesIntoParser": 0, "framesIntoParser": 0}
picture_times = []


def on_picture(sink):
    sample = sink.emit("pull-sample")
    counts["pictures"] += 1
    counts["pictureBytes"] = sample.get_buffer().get_size()
    picture_times.append(time.monotonic())
    return Gst.FlowReturn.OK


def on_sound(sink):
    sample = sink.emit("pull-sample")
    counts["samples"] += sample.get_buffer().get_size() // 2
    return Gst.FlowReturn.OK


def on_parsed(_pad, info):
    buffer = info.get_buffer()
    counts["framesIntoParser"] += 1
    is_key = not (buffer.get_flags() & Gst.BufferFlags.DELTA_UNIT)
    if is_key:
        counts["keyframesIntoParser"] += 1
    if drop_before_decoder and not is_key:
        return Gst.PadProbeReturn.DROP
    counts["framesIntoDecoder"] += 1
    return Gst.PadProbeReturn.OK


pipeline.get_by_name("pictures").connect("new-sample", on_picture)
pipeline.get_by_name("sound").connect("new-sample", on_sound)
pipeline.get_by_name("parse").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, on_parsed)
pipeline.set_state(Gst.State.PLAYING)


def cpu_seconds():
    with open("/proc/self/stat") as stat:
        fields = stat.read().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


loop = GLib.MainLoop()
start = {}


def begin():
    # Skip the start-up; measure a steady stretch.
    start.update(cpu=cpu_seconds(), at=time.monotonic(), **{k: v for k, v in counts.items()})
    return False


def finish():
    elapsed = time.monotonic() - start["at"]
    with open("/proc/self/status") as status:
        rss = next(int(line.split()[1]) for line in status if line.startswith("VmRSS"))
    gaps = [b - a for a, b in zip(picture_times, picture_times[1:]) if a >= start["at"]]
    print(
        json.dumps(
            {
                "seconds": round(elapsed, 1),
                "cpuPercentOfOneCore": round((cpu_seconds() - start["cpu"]) / elapsed * 100, 1),
                "rssMb": round(rss / 1024),
                "threads": len(os.listdir("/proc/self/task")),
                "picturesPerSecond": round((counts["pictures"] - start["pictures"]) / elapsed, 2),
                "longestGapBetweenPicturesSeconds": round(max(gaps), 2) if gaps else None,
                "pictureBytes": counts["pictureBytes"],
                "audioSamplesPerSecond": round((counts["samples"] - start["samples"]) / elapsed),
                "framesIntoParserPerSecond": round((counts["framesIntoParser"] - start["framesIntoParser"]) / elapsed, 1),
                "keyframesPerSecond": round((counts["keyframesIntoParser"] - start["keyframesIntoParser"]) / elapsed, 2),
                "framesIntoDecoderPerSecond": round((counts["framesIntoDecoder"] - start["framesIntoDecoder"]) / elapsed, 1),
                "mode": "drop before decoder" if drop_before_decoder else "decoder skips non-keyframes",
            }
        ),
        flush=True,
    )
    loop.quit()
    return False


GLib.timeout_add_seconds(4, begin)
GLib.timeout_add_seconds(4 + seconds, finish)
loop.run()
pipeline.set_state(Gst.State.NULL)
