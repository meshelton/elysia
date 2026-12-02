# Spike: a mediasoup relay that records, to replace LiveKit

2026-12-02. Code: `apps/relay/`. Decision record: D38. Everything here was run on the development machine only; nothing was deployed and no cloud resource was touched.

## Verdict

**Yes, with conditions.** A small Node program on mediasoup, with one GStreamer process beside it, can replace LiveKit + Egress + Ingress for this product. In the spike:

- browsers published a camera (two H.264 simulcast layers) and a microphone, each uploaded once, and watched only the tracks they asked for;
- ffmpeg and a real OBS 30+ (through the unchanged companion) published over WHIP;
- every track was recorded without re-encoding, twice over: as fragmented-MP4 pieces put in the bucket every 1 to 2 seconds by GStreamer's own S3 sink, and as a raw packet log (pcap) uploaded every 2 seconds;
- a 75-second 1080p60 game feed came back **bit-identical**: all 4500 decoded frames and all 3751 Opus packets from the packet log; the live pieces held the last 4380 frames and 3742 packets, also identical (the live recorder starts 1 to 2 seconds into a track);
- picture and sound published from one instant landed within 7 ms of each other, across two separate publishers too;
- a time range was cut from storage while its tracks were still being recorded;
- the whole thing is three processes however many tracks there are, and for a five-person night used about a quarter to a half of one core of this desktop and under 450 MB.

The conditions:

1. **GStreamer's S3 sinks do not work as shipped** (gst-plugins-rs 0.15.4, in Arch's package and built from the tag). They need a two-line patch and our own build of that one plugin. This is the least comfortable dependency in the design.
2. **The cost has not been measured on a 2-vCPU server**, only on a 10-core desktop that was also running someone else's ffmpeg jobs. The numbers say it should fit; a night on the real server has to confirm it.
3. **The live recorder alone is not a faithful enough record.** It loses the first second or two of every track, 4.5 to 6.4 seconds per track if it is killed, and sometimes restarts a track when a camera changes resolution. The packet log had none of these gaps. Run both; the packet log is what makes the gaps repairable. The repair tool is not built.
4. **We own the SDP bridge for WHIP** (260 lines, tested against ffmpeg and OBS only) and the signalling. Nothing maintained exists to take instead.
5. Not tried at all: a real network between people, TURN or TCP fallback, Firefox and Safari, DigitalOcean Spaces or R2 as the bucket, a night longer than a few minutes, more than one room.

## What was asked, and how the brief changed

The first brief asked for a Rust program. During the spike the owner changed three things, and the spike followed:

- Rust is not required; compare Node and Rust honestly and prefer Node if close. **Node was chosen** (below).
- Use existing pieces to turn packets into files. **GStreamer was chosen by the owner**; we wrote no depacketiser and no muxer.
- The target shape is three processes: the Node relay, mediasoup's worker, and one GStreamer recorder with a pipeline per track, fed by mediasoup directly so that packets do not pass through Node. Recordings must be readable by time range during the night, and a second live reader (the game detector) must be possible in its own process.

## Step 1: what was established

### mediasoup: Node or Rust

| | Node (`mediasoup` on npm) | Rust (`mediasoup` crate) |
|---|---|---|
| Version, date | 3.32.2, 2026-11-04 | 0.33.2, 2026-11-04 (five minutes apart) |
| Cadence | ten releases from 2026-09-14 to 2026-11-04 | nine in the same weeks, each within minutes of its Node twin |
| Licence | ISC | ISC |
| The C++ worker | a prebuilt 10 MB binary, downloaded by the package's install script | compiled by `build.rs` on every clean build; no prebuilt path |
| What a build needs | nothing (pnpm must be told to allow the install script) | Python 3 with pip, a C++20 compiler, network access (pip installs invoke, meson and ninja; meson downloads OpenSSL, libuv, libsrtp, flatbuffers). 2 min 3 s on this 20-thread machine, about 20 CPU-minutes |
| How it runs | a child process, talked to over pipes | a thread in our process |
| Who commits | ibc and jmillan (the maintainers) | the same two; the original Rust author's last commits are from April 2025 |

Sources: [crates.io](https://crates.io/crates/mediasoup), [npm](https://www.npmjs.com/package/mediasoup), [the repository](https://github.com/versatica/mediasoup), [Rust changelog](https://github.com/versatica/mediasoup/blob/v3/rust/CHANGELOG.md), [installation](https://mediasoup.org/documentation/v3/mediasoup/installation/), `mediasoup-sys-0.24.1/build.rs`.

Both APIs were read in source (`mediasoup-0.33.2/src/router/*.rs` and `mediasoup/node/lib/*.d.ts`) and both have everything this needs: WebRtcTransport and WebRtcServer (every client on one UDP port), producers and consumers, simulcast with `preferredLayers` and a layers-changed event, bandwidth estimation (built in since 3.32.0; no libwebrtc any more), NACK, RTX and PLI, PlainTransport, DirectTransport with a consumer `rtp` event (`on_rtp` in Rust), data channels, the `abs-capture-time` header extension, and producer trace events including `sr`, which reports each RTCP sender report of the publisher (its clock's time and the RTP timestamp it belongs to). docs.rs calls the Rust API "not a one-to-one port" and publishes no list of gaps; none was found for what we use. On this machine the crate's newest dependencies need rustc 1.95 and the installed one is 1.94, so `event-listener-primitives` is held at 2.0.2 in `bench-rust/Cargo.lock`.

**The cost of handing every packet to our code**, measured with the same synthetic night (3450 packets/s, 29.5 Mbit/s: five cameras, five microphones, two game feeds) on PlainTransport producers tapped by DirectTransport consumers, `apps/relay/scripts/bench.sh`, 20 s each:

```
node:      3450 packets/s, 29.52 Mbit/s, cpu node 3.0% + worker 2.1% = 5.1% of one core, rss node 102 MB + worker 13 MB, worst timer lag 1.0 ms
node+copy: 3450 packets/s, 29.52 Mbit/s, cpu node 4.7% + worker 2.3% = 7.0% of one core, rss node 112 MB + worker 13 MB, worst timer lag 1.6 ms
rust:      3449 packets/s, 29.52 Mbit/s, cpu 2.4% of one core (whole process), VmRSS: 16268 kB
```

Rust is two to three times cheaper and uses 100 MB less memory, and neither matters at this size: the Node event loop was 92% idle in a profile of the real relay writing the packet log. Node installs in seconds, is the language of the rest of the server, and is the API the maintainers lead with. **Node.**

### Signalling

mediasoup does not speak SDP. Two paths are needed and both were built:

- **Browsers: `mediasoup-client` 3.26.0** with eight JSON calls of ours (`GET capabilities`, `GET tracks`, `POST transports`, `connect`, `produce`, `consume`, `consumers/<id>/resume`, `close`). It builds the SDP inside the browser, so the server never sees any. One transport carries everything a person watches, and adding or dropping a track is one call. This is why browsers do not use WHIP/WHEP: WHEP would mean a connection per watched track or renegotiation written by us.
- **OBS and ffmpeg: WHIP**, with an SDP bridge of our own (`apps/relay/src/sdp.ts`, 260 lines, plain functions, tested): parse the offer, pick Opus and H.264 (packetization-mode 1) with RTX if offered, build mediasoup's produce parameters, write the answer. Narrow on purpose: no simulcast, one audio and one video section.

Existing bridges, none usable as a dependency: [versatica/mediasoup-sdp-bridge](https://github.com/versatica/mediasoup-sdp-bridge) (last commit 2020), [weitongh/mediasoup-whip-whep-server](https://github.com/weitongh/mediasoup-whip-whep-server) (TypeScript, created August 2026, no licence, no stars), [mediasoup-demo PR #107](https://github.com/versatica/mediasoup-demo/pull/107) (open and unmerged since 2021). Nothing in Rust. mediasoup-client's own `handlers/sdp` is the maintained reference if the bridge has to grow (simulcast from OBS, for instance).

### Turning packets into files: what exists

The owner chose GStreamer. For the record, what else was looked at before that decision:

- **ffmpeg** cannot do it offline: `ffmpeg -demuxers` lists only `rtp` and `sdp`, which read from the network. There is no pcap or rtpdump input, so a packet log would have to be replayed over UDP.
- **werift** (npm, 0.29.2, MIT, released the day before this spike) is a whole WebRTC stack in TypeScript whose recorder is labelled non-standard; not evaluated further. **rtp.js** 1.1.0 (mediasoup's authors, ISC) only parses. **mediabunny** 1.66.5 (MPL-2.0) and **mp4-muxer** 5.2.2 (no release since mid-2025) mux frames that are already assembled, so a depacketiser would still be ours. The Rust crates (webrtc-rs, Shiguredo's MP4) were not evaluated.

**GStreamer** 1.28.9 with gst-plugins-rs 0.15.4 does all of it: `pcapparse`, `rtpjitterbuffer`, `rtph264depay`, `rtpopusdepay`, `h264parse`, `opusparse`, `isofmp4mux` (fragmented MP4), `awss3putobjectsink`. This machine has GStreamer 1.28.9 installed without the "good" plugin set (no RTP elements), so everything ran in a Docker image, `sc-relay-tools` (`apps/relay/docker/tools.Dockerfile`): Arch Linux with every plugin set plus ffmpeg, 2.85 GB. A lean image needs only these packages (installed sizes): gstreamer 11.9 MiB, gst-plugins-base-libs 12.9, gst-plugins-base 0.6, gst-plugins-good 7.4, gst-plugins-bad-libs 14.7, gst-plugin-isobmff 1.3, our build of the S3 plugin 12.2, gst-python 0.3, python-gobject 1.6, plus Python (74) and GLib (38) and their dependencies; roughly 200 MB over a base image. Not built.

**Driving GStreamer.** `gst-launch-1.0` cannot add and remove pipelines while it runs, so the one-process recorder needs a small program. The choices: GStreamer's own Python bindings (gst-python, released with GStreamer), its own Rust bindings (gstreamer-rs 0.25.4), or a Node binding (gstreamer-superficial: last release 2022; gst-kit 0.3.1: a young third-party package). **Python was used**: `apps/relay/recorder/recorder.py`, 200 lines, no media passes through the Python code. gstreamer-rs is the alternative if a compiled helper is wanted; the program would have the same shape.

## What was built

```
apps/relay/
  src/main.ts          the relay: rooms, the JSON calls, WHIP, both recorders' wiring
  src/sdp.ts           the WHIP SDP bridge (plain functions)
  src/liveRecorder.ts  starts, restarts and instructs the recorder process; keeps each track's index of pieces
  src/packetLog.ts     the pcap log and the "a packet never came, ask for a keyframe" watcher
  src/pcap.ts, packets.ts   pcap records; ordering and timing of a track's packets (plain functions)
  src/convert.ts       packet log -> one MP4 per track, by GStreamer
  src/liveFiles.ts     read the live pieces back: whole tracks, or a time range across tracks
  src/s3.ts            put, get, list, signed by hand (the spike has no SDK)
  recorder/recorder.py the one-process GStreamer recorder
  recorder/detector-standin.py   a second live reader of a game feed, for measuring
  page/                a test page on mediasoup-client
  scripts/             the tests and measurements below
  bench-rust/          the Rust half of the Node-or-Rust measurement
  test/relay.test.ts   15 unit tests (run by the repository's vitest)
```

The relay is a workspace package (`@smash-clips/relay`), run by Node's type stripping like the server. `mediasoup`, `mediasoup-client` and `esbuild` are pinned in the catalog, and `pnpm-workspace.yaml` now allows mediasoup's install script (`onlyBuiltDependencies`), which downloads the worker.

### How a track is recorded

When a producer appears, however it was published:

1. **Live.** The relay creates a PlainTransport and a consumer for the track, pointed at a local UDP port (RTP) and the next one (RTCP), and tells the recorder to listen there. The recorder builds
   `udpsrc ! rtpjitterbuffer latency=1000 ! rtph264depay ! h264parse ! (avc3) ! h264timestamper ! isofmp4mux fragment-duration=2s ! awss3putobjectsink next-file=next-key-frame`
   (Opus: `rtpopusdepay ! opusparse`). Objects: `live/<room>/<track>/<part>/00000.m4s` is the init piece; `00001.m4s` onwards are each the init piece plus one fragment, so **every object plays by itself**. The relay writes `live/<room>/<track>/index.json` every 2 seconds from the recorder's reports: each piece's key, start time and size.
2. **Packet log.** The relay also consumes the track on a DirectTransport and appends every RTP packet, with its arrival time in microseconds, to a pcap buffer for the room; each track has its own made-up UDP port. The publisher's sender reports (from mediasoup's `sr` trace event) are written into the same file as real RTCP packets. Every 2 seconds the buffer goes to `raw/<room>/pcap/000001.pcap`, `000002.pcap`, ... Each is a complete pcap file that Wireshark opens. `raw/<room>/tracks/<track>.json` says what each port is.

**Time.** Every recorder pipeline runs on the machine's wall clock with base time zero, so the timestamps inside the MP4 pieces are Unix time: `ffprobe` on a piece says `start_time=1796189542.049500`. Tracks line up with no bookkeeping, across recorder restarts too.

**What the in-process tap delivers** (the brief asked): packets in the order mediasoup received them, which is *after* retransmission but *not reordered*. A packet resent after a NACK arrives late and out of place (603 of 21353 on loopback in the first run, thousands on a bad network). So a reorder step is needed, and both GStreamer's jitter buffer and the 30 lines in `packets.ts` do it; they gave identical files. A consumer starts on a keyframe and mediasoup asks the publisher for one when the consumer starts.

**Timing information available**: arrival time at the relay (per packet); RTP timestamps; the publisher's sender reports (clock time against RTP timestamp, per track); and `abs-capture-time` if the browser sends it (not used). mediasoup does not forward the publisher's RTCP: what a consumer receives are sender reports mediasoup writes itself.

### Why fragmented MP4

It is what browsers play and ffmpeg reads; a piece is useful alone; it can be uploaded as it is written; and with `avc3` (H.264 parameter sets inside the stream, not in the header) one file survives a change of resolution. Opus in MP4 is standard and ffmpeg reads it. `mp4mux` with the usual `avc1` header produced files that broke at the first resolution change.

## Tests and what they showed

All with `docker --context default` and a local MinIO (`sc-relay-minio`, port 9100). The game feed is 90 s of the real night's recording re-encoded to 1080p60, 7 Mbit/s CBR, a keyframe every second, Opus stereo, sent with `ffmpeg -re -c copy -f whip`, so what was sent is known exactly.

### A five-person night (`scripts/night.mjs`)

Five headless Chromium (a browser each), a real 720p picture as the fake camera, two game feeds, everyone watching all cameras and microphones and one game feed:

```
steady state over 60 s (per cent of one core, resident memory):
  relay     cpu  23.7%   rss  207 MB   threads 7
  worker    cpu  29.3%   rss   41 MB   threads 1
  recorder  cpu  24.5%   rss  106 MB   threads 74
  total     cpu  77.5%
  packet log: 3449 packets/s, 27.92 Mbit/s, failed uploads 0
  tracks 14, browser consumers 50
```

Each person decoded four cameras at 960x540 (the browsers' own bandwidth estimate held the cameras below 720p at the 2.5 Mbit/s cap) and the game feed at 1920x1080, with no packets lost on video. All 28 files (14 tracks, recorded both ways) decode with **no decoder errors**; durations 72 to 73 s as expected.

### Cost, measured more cleanly

The run above has five browsers encoding and decoding on the same machine (load average 12 to 30), which inflates everything. `scripts/quiet-night.sh` repeats the night with no browsers: ffmpeg publishes five pre-encoded 2.5 Mbit/s cameras with sound and two game feeds (stream copy), and five stand-in viewers each receive what a person would, SRTP-encrypted, sent to a dead port. 40 s each, per cent of one core of an i9-10850K. **Another session's ffmpeg jobs were using five to six cores throughout** (load average 6 to 17), so these are still disturbed; they were not repeated on an idle machine.

| Recording | relay (Node) | worker | recorder | total | memory |
|---|---|---|---|---|---|
| none | 0.0 | 6.4 | – | **6.4** | 111 + 33 MB |
| packet log only | 15.2 | 13.0 | – | **28.2** | 173 + 39 MB |
| live only | 0.8 | 11.6 | 11.7 | **24.1** | 120 + 39 + 109 MB |
| both | 17.8 | 16.6 | 17.8 | **52.2** | 202 + 40 + 106 MB |
| both, nobody watching | 11.7 | 7.3 | 10.7 | **29.7** | 198 + 36 + 107 MB |

Reading it: forwarding to five viewers is about 6% (without a browser's retransmission requests and bandwidth feedback, which the stand-ins do not send; with real browsers the worker was at 24%). Live recording adds about 18%, split between the worker sending the copies and the recorder. The packet log adds about 22%, which is three times the benchmark's figure; the profile shows the event loop only 8% busy, so most of it is outside JavaScript (pipe reads, garbage collection, the upload). The recorder for 14 tracks: **74 threads, 106 to 112 MB**.

**Does it fit beside a small site and Postgres on 2 vCPU / 4 GB?** Memory: yes, under 450 MB. CPU: between a quarter and a half of one desktop core by the clean measurement, 0.8 of one with real browsers on a saturated machine. A shared cloud vCPU is slower than this core, by an amount not measured. So: probably, with both recorders on, taking most of one vCPU during a night; comfortably with the live recorder alone. **Unverified on the real size.**

### Correctness

- **Game feed against what was sent** (room `main1`): packet log: 4500 of 4500 decoded frames identical (per-frame MD5), 3751 of 3751 Opus packets identical. Live pieces: 4380 frames and 3742 packets, identical to the last 4380 and 3742 sent; the first 2.0 s are missing because the pipeline is started after the track appears and then waits for the next keyframe (ffmpeg and OBS do not answer a request for one).
- **Sync** (`scripts/sync-source.sh`, `sync-times.py`): one ffmpeg process sends a white frame and a 30 ms beep at the start of every second to two separate WHIP connections. In the live files the picture's flashes are 0.0 ms apart between the two publishers, and each sound is 6.8 ms after its picture (Opus's encoder delay, so correct). From the packet log, placed by arrival time: 0.7 ms between publishers, 6.7 ms sound after picture. Placed by sender reports: exact within a publisher, and **161 ms wrong between the two**, because each connection's reports have their own origin: sender reports line up one publisher's own tracks and nothing else.
- **A sender that bursts** (ffmpeg `-re` sends its first half second at once) pulls arrival-based placement early by the size of the burst (0.66 s here), and made the live recorder's timestamps wander 250 ms over 40 s while it adapted. With a steady sender the wander was 0.3 ms. OBS and browsers do not burst; real capture hardware was not tried.
- **Resolution change** (`night.mjs --scale-at`): one live file, 422 frames at 1280 then 282 at 640, decodes clean. The muxer logs "Updated caps not accepted" and carries on. In two of the bad-network runs a camera's pipeline stopped at a resolution change instead; the relay restarted it as a new part (measured gap 1.4 s).
- **Real OBS** (`sc-companion-obs` with the companion's own test, pointed at the relay): every one of the companion's 17 checks passed, 8.2 Mbit/s, 0 frames dropped. Recorded 1824 frames in 30.4 s at 1920x1080, a keyframe every 1.000 s, 0 packets lost, no decode errors. OBS sends sender reports, and offers `nack`, `nack pli` and `goog-remb`. Its SDP says constrained baseline (`42e01f`) while x264 is set to High.

### Reading a time range during the night (`src/liveFiles.ts range`)

"This track from 21:30:00 to 21:33:15" needs only `index.json` (piece keys and start times) and the pieces that overlap. A first cut was made while a game feed was still publishing (11 picture pieces and 8 sound pieces for 13.5 s, fetched and joined in well under a second); that proved the pieces are readable mid-recording, but its sound later turned out to be misplaced by ffmpeg (below). Checked properly afterwards on the sync source, with the picture from one publisher and the sound from the other: 15.5 s asked for, 465 frames out (15.5 x 30), flashes at 0.633 s and beeps at 0.638 s into the cut, every second; 594 ms to fetch 20 pieces and re-encode.

Two things learnt: ffmpeg mis-cuts inputs whose timestamps are Unix time (the sound came out 460 s from the picture), so the tool first moves every fragment's decode time back by the same whole number of seconds (25 lines); and copying the sound through `-ss`/`-to` was still wrong by 45 s, so both tracks are decoded, trimmed and re-encoded, which is what a "watchable version" needs anyway. A copy of the picture can only start on a piece boundary.

**Piece length.** Pieces close on keyframes: 1 to 2 s for a game feed with a keyframe every second; for a browser the relay asks for a keyframe every 2 s (`RELAY_KEYFRAME_EVERY_MS`). A range is readable about 3 to 5 s after it happened (fragment, plus the 1 s jitter buffer, plus the upload). Per object the overhead is the repeated init piece (about 600 to 700 bytes) and the fragment header: nothing for video, but about a quarter of a 24 kbit/s microphone track. A three-hour night with a dozen tracks is 5400 pieces a track, **about 65,000 objects**, plus 5400 for the packet log. With 10 s pieces: 13,000 objects, and a range is readable 12 s late.

**The same from the packet log** would mean fetching the 2 s pcap pieces for the range plus enough before it to reach a keyframe, filtering one track, and converting (seconds, not milliseconds). Possible; nothing in the log says where keyframes are, so it would start a few seconds early and trim.

### Bad networks (`scripts/lossy-night.sh`, `bad-network.ts`)

`tc netem` could not be used: the running kernel's netem module is not on disk (the kernel was updated since boot) and loading modules needs root. Instead a user-space UDP forwarder sits between the publisher and the relay and does what `netem loss L% delay D J` does to the publisher's packets. The publisher is Chromium (camera and microphone); ffmpeg's WHIP output slowed to 0.04x real time behind even a loss-free jittery path and could not be used. **OBS on a bad network was not tried.**

| Network | Video: out of order, never arrived | Sound: never arrived | Packet-log file | Live file, 200 ms jitter buffer | Live file, 1 s |
|---|---|---|---|---|---|
| no loss, 30 ± 25 ms | 2361 of 4329; 2 | 0 of 2054 | 977 frames, 8 decoder messages | 931 frames, over 140 decoder errors (74 damaged blocks) | – |
| 2% loss, 40 ± 15 ms | 6002 of 9085; 1 | 29 of 2022 | 1055 frames, 7 decoder messages | 1051 frames, about 80 decoder errors (43 damaged blocks) | in a second run: the same 10 messages as that run's packet log, 911 frames to its 930 |
| 10% loss, 60 ± 30 ms | 317 of 1278; 1 | 181 of 1845 | 1138 frames, no decoder messages | 1109 frames, about 10 decoder messages | – |

Retransmission works: one or two video packets were lost for good even at 10%. Sound has no retransmission and loses what the network loses (its timing is kept; the gaps are silence). The browser reacts to a bad network by shrinking the picture again and again (1280 down to 80 wide), all in one file. The live recorder's jitter buffer has to be long: at 200 ms it threw away retransmitted packets and damaged frames the packet log had whole; at 1 s the two agreed. The default is now 1 s.

### Things dying (`scripts/crash-test.sh`, `night.mjs --leave-at`)

- **A publisher's browser killed** at 06:29:54.815: its camera file ends at 54.811, its microphone at 54.821, both play. The relay noticed after ICE consent ran out (set to 10 s) and closed the tracks.
- **A game publisher killed** (SIGKILL): the same; the file is playable to the last piece.
- **One track's storage hangs** (an endpoint that accepts and never answers): that track wrote nothing; the other six tracks in the process kept writing pieces throughout. The stalled pipelines had not yet given up when the test ended 30 s in (the sink is set to 10 s and three tries), and the recorder's memory was 120 MB against about 70 without them; what happens over minutes was **not watched**.
- **The recorder killed** at 06:26:17.705 (`docker kill`): the call carried on; the relay saw it exit 140 ms later, the new process was ready after 0.9 s, and every track resumed as part 2. Per track the live recording has a hole from 4.5 s (a camera: 14.258 to 19.060) to 6.4 s (a microphone: 12.398 to 18.758): the fragment being written, the second in the jitter buffer, the restart, and the wait for a keyframe. The packet log has no hole.
- **The relay killed** at 06:26:47.836 (SIGKILL; the recorder goes with it): the packet log in the bucket ends at 46.137 (1.7 s lost), the live pieces between 42.6 and 44.7 (3.1 to 5.2 s lost).
- **A multipart upload killed** (`awss3sink`, checked separately): nothing appears in the bucket at all until the upload is completed, which is why pieces are separate objects.

### A second live reader (`scripts/detector-test.sh`)

The relay sends a copy of a game feed's picture and sound to two more local ports (`POST /rooms/<room>/taps`); a separate GStreamer process decodes Opus to 16 kHz mono continuously and, with `avdec_h264 skip-frame=non-key`, only the keyframes, to 320x180 greyscale in an `appsink`.

| Feed | CPU | Memory | Pictures | Sound |
|---|---|---|---|---|
| 1080p60, 7 Mbit/s, keyframe every 1 s | 3.1% of one core | 102 MB | 1.0 a second (60 frames a second in, longest gap 1.06 s) | 16,000 samples a second |
| a browser's camera, nobody asking | 1.2% | 92 MB | 0.24 a second, longest gap 9.2 s | 16,012 |
| the same, the copy asks every second | 1.4% | 89 MB | 1.04 a second, longest gap 1.04 s | 16,012 |

Dropping the other frames before the decoder (a pad probe) instead of asking the decoder to skip them cost the same 3.1% and gave the same pictures, so the decoder's skip really does only decode keyframes. A browser has no setting for regular keyframes; the way to get them is `consumer.requestKeyFrame()` on a timer, which the relay does for the recorder and can do for the detector's copy.

## What broke, and what was done

1. pnpm 10 skips install scripts, so mediasoup had no worker: `onlyBuiltDependencies: [mediasoup]`.
2. ffmpeg's WHIP offer says `a=setup:passive`; answering `passive` too left both sides waiting. The bridge now takes whichever DTLS role the publisher leaves.
3. **This machine's Chromium (158) cannot receive H.264 High**: it lists baseline, constrained baseline, Main and High 4:4:4. mediasoup matches profiles exactly, so a publisher that says High cannot be watched there ("cannot consume"). The test feed was encoded as Main. Real OBS says constrained baseline and sends High; whether every browser decodes that was **not checked** (no browser watched the OBS feed).
4. The fragmented-MP4 muxer wants a decode time on every frame: `h264timestamper`.
5. **The S3 sinks could not make a request**: "No HTTP client was available to send this request". The plugin asks the AWS SDK for its 2023 behaviour, under which current SDK versions only offer an HTTP client the plugin does not enable. Changing `BehaviorVersion::v2023_11_09` to `latest` and enabling `default-https-client` fixed it (in the Dockerfile). Worth reporting upstream.
6. `next-file=next-buffer` made an object per audio packet; `next-key-frame` has a hidden 10 s minimum. `next-key-frame min-keyframe-distance=0` gives an object per fragment.
7. **Cameras were recorded at their smallest layer and then not at all**: mediasoup estimates bandwidth on a PlainTransport by default (starting at 600 kbit/s), heard no feedback from GStreamer, and stepped the simulcast consumer down to nothing after 14 s. `enableBwe: false` on every local copy.
8. At a change of resolution `h264timestamper` jumped 1000 hours ahead and the muxer stopped ("too big sample duration"). Seen every time while item 7 was unfixed (the recorder was then being fed layer switches constantly); after it, one deliberate change passed cleanly and two on bad networks ended the pipeline, which the relay restarts as a new part.
9. The live jitter buffer at 200 ms dropped retransmissions: 1 s.
10. A relay that restarts hands out the same log ports again; the converter now also matches the SSRC.
11. From a container, the relay on the host was unreachable over UDP (the host's firewall, not inspectable without root), and ffmpeg tries only the first ICE candidate. The bad-network test runs on the host instead.

## What the rest of the system would change

- **Web** (`apps/web/src/features/live/`). `room.ts` (139 lines) is already a seam: the page talks to a `LiveRoom` interface and `livekitRoom.ts` (361 lines) is the only file that knows LiveKit. A `mediasoupRoom.ts` of similar size replaces it: `setCamera`, `setMicrophone`, `publishCaptureCard`, `shareScreen` become `produce`; `setSubscribed` becomes consume and close; `attach` hangs a consumer's track on a video element. What leaks and has to be redefined: `connect(url, token)` (a LiveKit JWT), the source names (`camera`, `microphone`, `screen_share`, `screen_share_audio`), `speaking` (LiveKit's active speakers; mediasoup has an `ActiveSpeakerObserver`, or the page can measure levels), `EndReason`, and presence itself: mediasoup has no participants, so the list of people and tracks must come from our API over a socket. `feeds.ts`, `ObsFeed.tsx` and the fake room follow. `@livekit/components-react` and `-styles` are already unused.
- **Server.** `apps/server/src/livekit/` (seven files, 921 lines) and `services/LiveKit.ts` go: tokens, RoomService, auto-egress, ingress creation, the webhook receiver. In their place a small client of the relay. `http/live.ts`: `POST /api/live/join` answers with a relay address and a short-lived token instead of `{url, token, room}`; the webhook route becomes the relay's callbacks. The domain events stay (`SessionStarted`, `FeedPublished`, `TrackRecorded`, `SessionEnded`), driven by the relay's "track started" and "track ended" instead of `track_published` and `egress_ended`. `http/companion.ts` stops creating an ingress.
- **Recording contract.** Today: one finished file per track at `raw/<room>/<identity>/<source>-<track>-<time>.mp4|ogg|webm`, start and end from Egress. Assembly (`assembly/plan.ts`, `SessionAssemblyInProcess.ts`) probes one seekable file per `TrackRecorded` over a presigned link. With the relay a track is a list of pieces (and maybe several parts with gaps). Either assembly first joins a track's pieces into one object (a concatenation with the repeated init pieces dropped: `liveFiles.ts all` does it), or `TrackRecorded.file` becomes a list. Offsets come straight from the pieces' own timestamps. Sound is Opus in MP4, not Ogg.
- **Core.** The companion contract (`packages/core/src/companion.ts`) survives whole: `whipUrl` and `streamKey` are already "OBS's server and bearer token". `obsFeedKey`/`obsFeedLabel` (the label smuggled through the identity because Ingress dropped track names) are no longer needed: the relay can be told the label. `LiveJoin` and the source vocabulary in `live.ts` change.
- **Companion.** Nothing, as tested: the unmodified companion drove OBS into the relay. The stream key should become a per-feed token the relay can check.
- **Infra.** `infra/src/media/` loses LiveKit, Egress, Ingress, Redis and the on/off machinery of D6 and D37; the relay, the recorder and Caddy run on the one server. Firewall: one UDP port and the same TCP port for media. TURN is not provided by mediasoup; the same port over TCP is the fallback, untested. `scripts/dev-services.sh live` changes likewise.
- **Tests.** Over 4000 lines of server tests name LiveKit (`livekit`, `liveWebhooks`, `liveHttp`, `liveSweep`, parts of `http`, `assembly`); the web's page tests use the fake room and mostly survive; the three live e2e scripts assert behaviour and should survive with new plumbing.

### Permissions and events (described, not built)

The relay stays a separate process that knows nothing about users. The site's API mints a short-lived signed token per person and room saying what they may do (publish which kinds, watch) and under what name, exactly as it mints codes for the companion today (HMAC over the claims); the relay verifies it on every call and on WHIP. The relay tells the API what happens with signed POSTs carrying an idempotency key (`<track id>:started`, `<track id>:ended`, `<room>:empty`): track started (id, peer, kind, source, label, wall-clock start), track ended (end time, where its pieces are, its parts and gaps), recorder restarted. The API can also ask the relay for a room's tracks, to recover after either restarts.

## What it would take

Rough sizes, for one person who knows the codebase:

| Piece | Size |
|---|---|
| Relay to production quality: tokens, callbacks with retry, a socket for presence, reconnects, limits, logging, graceful end of night | 2 to 3 weeks |
| `mediasoupRoom.ts` and the page's presence, with tests | 1 to 2 weeks |
| Server: replace `livekit/`, new join and callbacks, tests rewritten | 2 weeks |
| Assembly from pieces; gap repair from the packet log; deleting the log afterwards | 1 to 2 weeks |
| Recorder image (lean, the patched S3 plugin, pinned), infra for one server, dev services | 1 week |
| A real night on the real server, on real networks, then fixing what it finds | unknown; at least a week |

Two to three months in all, with the last line the one that can grow.

## Risks and everything unverified

- **The S3 plugin patch** is ours to carry until upstream fixes it; the tools image installs Arch packages by name, unpinned (rolling), which a production image must not.
- **Not tried against DigitalOcean Spaces or R2**: only MinIO, path-style, plain HTTP.
- **CPU on a 2-vCPU cloud server** is extrapolated. All measurements shared the machine with other heavy jobs.
- **Real networks**: no TURN, TCP fallback untested, no NAT, nothing but loopback and a user-space impairment.
- **Browsers**: only headless Chromium 158 on Linux with its software H.264 encoder (OpenH264). Firefox, Safari, hardware encoders (Chrome may then send one layer instead of simulcast, per mediasoup's documentation) untested.
- **H.264 profiles**: a browser that does not list a publisher's profile cannot watch it; OBS's mislabelled High stream was recorded but not watched in a browser.
- **The live recorder at a resolution change** is unreliable (one clean, two restarts). Simulcast multiplies the changes. If the live pieces are to be the record, cameras should hold their resolution or not use simulcast.
- **Simulcast and sender reports**: a simulcast camera's reports are per layer and cannot be applied to the stitched stream we record; such tracks are placed by arrival time only.
- **Timestamps in live pieces** come from arrival times smoothed by GStreamer; a few dozen frames per minute share a timestamp with their neighbour at millisecond precision. Harmless to ffmpeg's decoder; not checked against the clipper.
- **Unix time inside the pieces** confused ffmpeg's cutting until the timestamps were moved; other tools may stumble the same way.
- **Long runs**: nothing ran longer than four minutes. Memory growth, RTP timestamp wrap (13 hours for video), 65,000 objects in one prefix, the relay's unbounded in-memory piece index: all unobserved.
- **A stalled upload** beyond 30 s, and what the recorder's memory does meanwhile.
- **The converter** loads a whole room's log into memory (250 MB for a 72 s night was fine; a three-hour night is about 37 GB) and starts a container per track; it needs to stream. 14 tracks of 72 s took 22.9 s.
- **OBS on a lossy path**, OBS reconnecting, two WHIP posts with one key.
- **Audio-only gaps, muting, screen share, capture cards** through the browser: not exercised.
- **Data channels** exist in mediasoup and were not used.
- The storage report and cut tool parse MP4 box headers (sizes, `tfdt`, `mdhd`): small, but it is parsing we own.

## Running it

```
docker --context default build -t sc-relay-tools -f apps/relay/docker/tools.Dockerfile apps/relay/docker   # about 10 minutes the first time
docker --context default run -d --name sc-relay-minio -p 127.0.0.1:9100:9000 \
  -e MINIO_ROOT_USER=relaydev -e MINIO_ROOT_PASSWORD=relaydev-secret pgsty/minio:RELEASE.2026-08-04T00-00-00Z server /data
pnpm --filter @smash-clips/relay bundle-page
cd apps/relay
scripts/relay.sh start /tmp/relay.log            # http 8787, media 44444/udp+tcp, recorder in a container
node scripts/night.mjs --room demo --people 2 --feeds 1 --seconds 30 --game <a 1080p H.264 Main + Opus file>
node src/liveFiles.ts all demo /tmp/demo-live    # the live pieces, joined per track
node src/convert.ts demo /tmp/demo-log           # the packet log, converted by GStreamer
scripts/relay.sh stop
docker --context default rm -f sc-relay-minio
```

The Rust half of the benchmark needs `PYTHON=<a python with pip> cargo build --release` in `apps/relay/bench-rust` (a venv in `apps/relay/.tools/` was used; it is git-ignored).
