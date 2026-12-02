# Spike: the vision library in Rust, loaded with Neon (D35)

2026-12-01. Status: **works**, with conditions that the measurements forced: native code runs in a supervised child *process* (a worker thread does not contain a crash), frames are lent across the Node boundary instead of copied, and detectors ask for small grey pictures unless they need colour. The live pass is researched, not built. Nothing was deployed and nothing here costs money.

This is the half of phase 6's opening spikes that needs no Smash footage: "test async Neon exports under load plus a deliberate native crash". The other half, a detector on a real night's recording, is not here; no Smash code exists in this work.

## Verdicts

| Question | Verdict | In short |
|---|---|---|
| Neon on Node 26: builds, loads, every export async | **Works** | Neon 1.1.2, Node 26.13.1 and 26.14.0. No Node headers, no node-gyp, no install hook. |
| Frames and sound across the Node boundary | **Works** | A lent 1080p frame holds the JavaScript thread for about 0.01 ms; a copied one for 0.3 to 1.0 ms. Sound is copied: 0.004 ms a push. |
| A native crash cannot take down the caller | **Works with conditions** | Only as a child process. Abort, segfault, panic and an endless loop each fail one feed with a clear error; the worker is replaced; the next job runs. In a worker thread, abort and segfault killed the whole process. |
| Several feeds at once, live-like | **Works** | 8 feeds of 1080p at 4 frames/s with a 50 ms detector: timers in the same process ran under half a millisecond late 99% of the time and 16 ms at worst. |
| Memory over many frames | **Works** | Flat over 30,000 frames in the process, and over 108,000 frames (an hour at 30/s) in a worker. |
| The offline pass over an hour of recording | **Works** | Sound only: about 2 to 4 seconds. Grey 640x360 at 15/s: 56 s for 720p, 107 s for 1080p on this machine; 474 s for 1080p on one core's two threads. |
| The addon in a Docker image | **Works** | Built in a plain Rust image, loaded in `node:26-slim` with Debian's ffmpeg 7.1; the self-check passed, crash included. |
| The live pass (`@livekit/rtc-node`) | **Not built**; needs two more pieces | The detector interface takes it as it is. Missing: cutting and scaling live frames to what a detector asked for, and mapping live time to the recording's time. |

## What was built

- `crates/vision` (Rust): the detector trait and what a detector can ask for, the registry, the `test-pattern` detector, one thread per feed with a bounded queue (`runner.rs`), deliberate faults (`fault.rs`) and the Neon binding (`node.rs`). 23 unit tests (`cargo test`).
- `packages/vision` (TypeScript): the loader with its "not built" error (`native.ts`), the typed detector (`detector.ts`), ffmpeg readers for frames and sound (`ffmpeg.ts`), the offline pass (`offline.ts`), the supervised worker (`supervisor.ts`, `worker.ts`), generated test recordings (`testMedia.ts`). 40 tests: 8 run anywhere, 32 need the addon (18 of those ffmpeg too) and are skipped, with the reason in their names, without it.
- `packages/vision/Dockerfile` and four scripts that repeat every measurement below (`docs/RUNNING.md`, "The vision library").

## The interfaces

**The seam with a game module** is an observation, as plain JSON. `kind` and `data` are the module's own words; this library never reads them. The caller adds session, feed and run ids.

```json
{ "kind": "marker", "at": 2.5, "data": { "value": 5 } }
```

`at` is seconds on the feed's own timeline: time 0 is the start of the feed's recording.

**A detector, in Rust** (`crates/vision/src/detector.rs`). One instance per feed; it keeps its own state; it is created from the module's options (a JSON object) by a factory in the registry, which is keyed by module id.

```rust
pub trait Detector: Send {
    fn wants(&self) -> Wants;   // { video: Option<VideoWants>, audio: Option<AudioWants> }
    fn push_video(&mut self, frame: &Frame<'_>) -> Result<Vec<Observation>, DetectorError>;
    fn push_audio(&mut self, audio: &Audio<'_>) -> Result<Vec<Observation>, DetectorError>;
    fn finish(&mut self) -> Result<Vec<Observation>, DetectorError>;
}
// VideoWants { fps, width, height, format: gray8 | rgb24 | rgba, region: Option<Region> }  region = fractions of the picture
// AudioWants { sample_rate }                                                               mono, signed 16-bit
// Frame { width, height, format, data: &[u8], at }      Audio { sample_rate, samples: &[i16], at }
```

Sound is in the interface because the first real signal will probably be sound: the group's current site finds "3, 2, 1, GO!" and "GAME!" by matching audio. A detector that wants only sound never has a picture decoded for it.

**The same, from Node** (`packages/vision/src/detector.ts`):

```ts
const detector = await createDetector(moduleId, options, { maxQueued });   // throws VisionAddonMissing, VisionError
detector.wants                         // { video: { fps, width, height, format, region } | null, audio: { sampleRate } | null }
await detector.pushVideo(frame)        // Observation[]; the frame is copied once
await detector.pushVideoBorrowed(frame)// Observation[]; the frame is lent: do not touch it until this settles
await detector.pushAudio(chunk)        // Observation[]; { samples: Int16Array, sampleRate, at }
await detector.close()                 // Observation[]: whatever was still pending
```

Errors are `VisionError` with a `code`: `DETECTOR` (it refused its options or the media), `PANICKED`, `BUSY` (its queue is full: the push was refused, not kept), `CLOSED`.

**The offline pass** (`offline.ts`) reads what the detector asked for and yields observations as they are made:

```ts
for await (const observation of analyzeRecording({
  source,            // a path or an http(s) link, such as a presigned link to the bucket
  audioSource,       // optional: the feed's sound, when it is its own file (LiveKit records it so)
  moduleId, detectorOptions,
  fps, start, end,   // optional: another frame rate; a part of the recording
  signal, onProgress,
})) { … }
```

**The same pass with crash isolation** (`supervisor.ts`), which is what a server calls:

```ts
const worker = startVisionWorker({ stallTimeoutMs, onEvent });
for await (const observation of worker.analyze(job, { label: feedId, signal, onProgress })) { … }
// throws VisionWorkerFailed (reason: crashed | stalled | closed; signal; exitCode) or VisionJobFailed (causeName, code)
```

**The `test-pattern` detector** stands in for a game. Video: it reads an 8-bit marker drawn in the top row of the picture (`marker { value }`), a white flash (`flash`) and a large change of picture (`scene-change { score }`), reading every pixel of every frame. Sound: it reports when a tone of a set pitch starts and stops (`tone { hz }`, `tone-end { seconds }`), to a hundredth of a second. `makeTestMedia` has ffmpeg draw and play exactly that, so tests state the expected observations and times outright. Its options also slow it down (`simulateWorkMs`) and make it fail on purpose (`fault`), the latter only in a process started with `SC_VISION_ALLOW_FAULTS=1`.

## Neon: what was checked

| Fact | Where it comes from |
|---|---|
| 1.1.2 is the latest stable release; 1.2.0 is an alpha | `cargo info neon`, 2026-12-01: "version: 1.1.2 (latest 1.2.0-alpha.0)" |
| It builds with stable Rust 1.94 and needs no Node headers and no node-gyp | Built in `rust:1.94.0-slim-bookworm`, an image with no Node in it |
| The addon is the crate's shared library under a `.node` name, loaded with `require()` | https://neon-rs.dev/docs/hello-world; `scripts/build-native.mjs` does the copy |
| It loads on Node 26 | Node 26.13.1 on this machine, 26.14.0 in the image; feature `napi-8` |
| A promise's `Deferred` can be settled from any thread, and one dropped unsettled rejects the promise | Neon's source (`types_impl/promise.rs`); seen in the thread test below: "`neon::types::Deferred` was dropped without being settled" |
| A `Channel` keeps Node alive while an answer is owed | Neon's source (`event/channel.rs`); the tests would hang or exit early otherwise |
| A `Uint8Array` can be kept alive from another thread with `Root` | Neon's source (`handle/root.rs`); this is what lending a frame relies on |

How "every export is async" is kept: each feed has one Rust thread that owns its detector. An export parses its arguments, puts a job on that thread's bounded queue and returns a promise; the thread settles it. No export runs detector code on the JavaScript thread, and creating a detector (which for a real one may load templates or a model) happens on the feed's thread too. The addon is 6.2 MB, 28 crates in `Cargo.lock`, all pinned.

## Crossing the Node boundary

`pnpm --filter @smash-clips/vision spike:boundary`, on Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 6.93 11.15 14.51. Run three times; this is the third. Across the three, a copied 1920x1080 rgb24 frame held the JavaScript thread for 0.30, 0.96 and 0.80 ms on average and a lent one for 0.007, 0.015 and 0.010 ms: the copy's cost moves with how busy the machine's memory is, the lent frame's does not.

```
## 1. Node to Rust in one process (300 frames each, one at a time)

| frame           | MB   | push     | handover mean (ms) | handover p99 (ms) | round trip mean (ms) | frames/s |
|-----------------|------|----------|--------------------|-------------------|----------------------|----------|
| 1280x720 rgb24  | 2.76 | copy     | 0.300              | 0.985             | 1.554                | 643      |
| 1280x720 rgb24  | 2.76 | borrowed | 0.010              | 0.043             | 1.222                | 818      |
| 1280x720 gray8  | 0.92 | copy     | 0.047              | 0.122             | 0.248                | 4036     |
| 1280x720 gray8  | 0.92 | borrowed | 0.005              | 0.033             | 0.190                | 5251     |
| 1920x1080 rgb24 | 6.22 | copy     | 0.803              | 1.600             | 3.516                | 284      |
| 1920x1080 rgb24 | 6.22 | borrowed | 0.010              | 0.030             | 2.575                | 388      |
| 1920x1080 gray8 | 2.07 | copy     | 0.139              | 0.427             | 0.592                | 1690     |
| 1920x1080 gray8 | 2.07 | borrowed | 0.005              | 0.012             | 0.412                | 2427     |

Sound, a tenth of a second at 16 kHz (3.2 kB, always copied), 2000 pushes: handover 0.0039 ms mean, 0.0089 ms p99; round trip 0.015 ms.
```

- **Decision: lend frames.** `pushVideoBorrowed` passes a pointer; Rust reads the `Uint8Array` in place while Neon keeps it alive, and the caller promises not to touch it until the promise settles. The offline pass can promise that: it reads each frame from ffmpeg into one buffer it owns and waits for the answer before reading the next. So a frame is copied once in its life, from the pipe's chunks into that buffer.
- `pushVideo` copies the frame once on the way in, for callers that cannot make the promise. That copy is the whole difference between the "copy" and "borrowed" rows.
- The round trip is mostly the test detector reading every pixel on its own thread, not the crossing.
- Sound is copied. A tenth of a second at 16 kHz is 3.2 kB.
- Observations come back as one JSON string per push. Their `data` is opaque to the library, and a push yields few of them.
- **Rust decoding the video itself was set aside.** Linking ffmpeg's libraries into the addon would put ffmpeg's own crashes and a heavy build dependency inside it, to save a handover that costs about 0.01 ms. ffmpeg stays a child process. What limits the offline pass is ffmpeg's colour conversion (below), which Rust would not avoid.

## Crossing a process boundary

The same script, second part. The detector is in a child process; how should frames reach it?

```
## 2. Process to process (rgb24, 200 frames each, one at a time; the child lends each frame to the detector)

| frame     | how the frame gets to the child       | per frame (ms)      | MB/s | parent CPU per frame (ms) | parent worst timer delay (ms) |
|-----------|---------------------------------------|---------------------|------|---------------------------|-------------------------------|
| 1280x720  | process.send (advanced serialization) | 2.74                | 1009 | 1.36                      | 1.28                          |
| 1280x720  | pipe to the child's stdin             | 2.68                | 1031 | 0.66                      | 4.46                          |
| 1280x720  | the child runs ffmpeg itself          | 0 (nothing crosses) | -    | 0                         | -                             |
| 1920x1080 | process.send (advanced serialization) | 5.71                | 1090 | 2.83                      | 3.46                          |
| 1920x1080 | pipe to the child's stdin             | 4.97                | 1252 | 1.31                      | 1.76                          |
| 1920x1080 | the child runs ffmpeg itself          | 0 (nothing crosses) | -    | 0                         | -                             |

For scale: at 30 frames a second, 1920x1080 rgb24 is 187 MB every second of recording.
```

"Per frame" includes the child's detector reading the frame, which is the round trip of the "borrowed" rows above; the rest is the crossing: about 1.5 ms for a 720p frame and 2.5 to 3 ms for a 1080p one, and 0.7 to 2.8 ms of the parent's own CPU. That is for every frame, in the process that is meant to be left alone. **Decision: the child runs ffmpeg itself.** The parent sends a job (a few hundred bytes) and receives observations; no media crosses, and the parent's event loop is not involved in the work at all.

## Crash isolation

`pnpm --filter @smash-clips/vision spike:crash`, on Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 9.30 13.67 15.77. Run twice, with the same outcome in every cell; the times are the second run's.

```
## 1. The addon in a worker thread (node:worker_threads)

| fault in the thread | what happened to the process that owns the thread                                                                                               |
|---------------------|-------------------------------------------------------------------------------------------------------------------------------------------------|
| abort               | the WHOLE PROCESS died (SIGABRT)                                                                                                                |
| segfault            | the WHOLE PROCESS died (SIGSEGV)                                                                                                                |
| panic               | exit 0: thread said: the promise rejected: `neon::types::Deferred` was dropped without being settled; the process is still running 300 ms later |
| hang                | exit 0: the process is still running after 1500 ms, with the thread spinning                                                                    |

## 2. The addon in a supervised child process (startVisionWorker)

A healthy pass over the 20-second recording gives 22 observations.

| fault at frame 60 | what feed A's caller got                                                                             | after (ms) | worker replaced                  | feed A again        | feed B (other worker) | this process: worst timer delay (ms) |
|-------------------|------------------------------------------------------------------------------------------------------|------------|----------------------------------|---------------------|-----------------------|--------------------------------------|
| abort             | VisionWorkerFailed: feed A: the vision worker died (SIGABRT)                                         | 1686       | yes (crashed, SIGABRT); 2 starts | ok, 22 observations | ok, 22 observations   | 2.27                                 |
| segfault          | VisionWorkerFailed: feed A: the vision worker died (SIGSEGV)                                         | 1643       | yes (crashed, SIGSEGV); 2 starts | ok, 22 observations | ok, 22 observations   | 2.72                                 |
| panic             | VisionJobFailed: feed A: the detector panicked: deliberate panic (fault injection)                   | 599        | no, same process; 1 start        | ok, 22 observations | ok, 22 observations   | 3.79                                 |
| hang              | VisionWorkerFailed: feed A: the vision worker was killed because feed A reported nothing for 2000 ms | 2511       | yes (stalled, SIGKILL); 2 starts | ok, 22 observations | ok, 22 observations   | 2.20                                 |

## 3. How long a replacement takes

From abort() in the worker to the new worker being ready, 5 runs: 1240, 1193, 1255, 1142, 1165 ms
```

- **A worker thread is not isolation.** A thread shares its process: `abort()` and a null write in Rust, on a Rust thread started from a worker thread, ended the whole process. Only a panic (which Rust unwinds) and a loop (which just burns a core for ever) left it standing.
- **A child process is.** In every case the caller got an error naming the feed, the other worker's feed finished untouched, and the same `VisionWorker` object ran the next job on a fresh process.
- **A panic never reaches the supervisor.** The feed's thread catches it, the push rejects with `PANICKED`, the detector is not used again, and the worker lives. This needs `panic = "unwind"` in the release profile (it is the default; `Cargo.toml` says why it must stay).
- **A hang is only caught by the clock.** Nothing inside a process can stop a native thread, so the supervisor kills a worker whose job has reported nothing for `stallTimeoutMs` (30 seconds by default, 2 here). The heartbeat is tied to the detector answering, so opening a slow link also counts as silence: the timeout must stay longer than that takes.
- **"After" counts from the start of the job**, and the fault is at frame 60, four seconds into the recording: the panic row shows that getting there takes about 0.6 seconds. So a crash was reported about a second after it happened, which is also what part 3 measures for the replacement being ready.
- **Jobs on one worker share its fate.** Give each feed its own worker (the tests show both arrangements). A worker costs about 167 MB while it runs a pass.
- **Core dumps slow the report of a crash.** This machine pipes core dumps to `systemd-coredump`. An aborting bare Node process took 712 to 722 ms to be reported dead, against 80 to 92 ms with the core limit at 0 (`prlimit --core=0`; 4 runs each; a plain exit takes about 30 ms). That delay is most of that second. A production container should run with `--ulimit core=0` unless the dumps are wanted.
- Deliberate faults are refused unless the process was started with `SC_VISION_ALLOW_FAULTS=1`, so no input can trigger one in production.

## Load

`pnpm --filter @smash-clips/vision spike:load`, on Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 10.81 13.59 15.65. Other work was building and testing on this machine throughout: the load average in each header would be near 0 on an idle machine and was between 6 and 28 here. So these numbers are what a busy machine gives, not a best case, and the live and offline tables were each run more than once; where runs differed it is said.

### Live-like: several feeds in one process

What the live pass will do: frames at 4 a second, each copied in (the conservative case), and sound in hundredths of a second, for every feed, all in the process whose timers are being watched. "Timer delay" is how late a 1 ms timer fired, which is what anything else in that process would have waited.

```
Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 10.81 13.59 15.65

## Live-like: feeds in this process, 4 frames/s rgb24 (copied in) and 100 runs of sound/s each, 8 seconds per row

| feeds | frame     | detector work per frame | frames answered | frames dropped (busy) | frame round trip (ms) | timer delay p50 / p99 / max (ms) | process CPU (cores) |
|-------|-----------|-------------------------|-----------------|-----------------------|-----------------------|----------------------------------|---------------------|
| 1     | 1280x720  | test pattern only       | 32              | 0                     | 1.85                  | 0.06 / 0.35 / 2.76               | 0.03                |
| 4     | 1280x720  | test pattern only       | 128             | 0                     | 2.55                  | 0.06 / 0.38 / 5.89               | 0.05                |
| 8     | 1280x720  | test pattern only       | 256             | 0                     | 3.09                  | 0.06 / 0.35 / 7.78               | 0.09                |
| 1     | 1280x720  | 50 ms                   | 32              | 0                     | 51.8                  | 0.06 / 0.31 / 1.72               | 0.21                |
| 4     | 1280x720  | 50 ms                   | 128             | 0                     | 51.8                  | 0.06 / 0.34 / 3.18               | 0.81                |
| 8     | 1280x720  | 50 ms                   | 256             | 0                     | 52.3                  | 0.06 / 0.42 / 10.3               | 1.61                |
| 4     | 1280x720  | 400 ms                  | 64              | 64                    | 402                   | 0.06 / 0.26 / 2.98               | 3.17                |
| 1     | 1920x1080 | test pattern only       | 32              | 0                     | 3.60                  | 0.06 / 0.18 / 1.49               | 0.03                |
| 4     | 1920x1080 | test pattern only       | 128             | 0                     | 4.44                  | 0.06 / 0.22 / 5.83               | 0.08                |
| 8     | 1920x1080 | test pattern only       | 256             | 0                     | 5.44                  | 0.06 / 0.24 / 9.57               | 0.15                |
| 1     | 1920x1080 | 50 ms                   | 32              | 0                     | 53.6                  | 0.06 / 0.19 / 1.34               | 0.22                |
| 4     | 1920x1080 | 50 ms                   | 128             | 0                     | 54.2                  | 0.06 / 0.42 / 9.26               | 0.85                |
| 8     | 1920x1080 | 50 ms                   | 256             | 0                     | 54.8                  | 0.06 / 0.49 / 15.6               | 1.68                |
| 4     | 1920x1080 | 400 ms                  | 64              | 64                    | 404                   | 0.06 / 0.36 / 7.29               | 3.12                |

Load average at the end: 7.01 11.24 14.56
```

- The event loop pays only for the handover. With a detector that takes 50 ms of CPU a frame, eight 1080p feeds use 1.7 cores of Rust threads and the loop's 99th-percentile delay stays under half a millisecond.
- The worst single delays (up to 16 ms) come when eight frames are copied in the same tick, 0.3 to 1.0 ms each at 1080p. Lending the frames instead removes that.
- This table is the third run. The first, with the machine's load average near 9, agreed with it (worst delay 12 ms). The second ran while the load average was 20: the process was itself starved (its Rust threads got 0.97 cores where they needed 1.7), one frame was dropped, and the worst delays were 125 and 179 ms on the two 1080p rows with a 50 ms detector. That is the machine, not the library, but it is what sharing a busy server looks like.
- **Overload drops frames; it does not queue them.** At 400 ms a frame the detector cannot keep up with 4 frames a second; with a queue of 2 the extra pushes were refused with `BUSY` and memory stayed flat. A live pass should drop a refused frame and carry on.

### Offline: several recordings at once

Each job in its own worker, which runs its own ffmpegs. The recordings are generated: ffmpeg's moving test picture with noise, x264 `veryfast` without B-frames at 4 Mbit/s (720p) and 8 Mbit/s (1080p), 30 frames a second, AAC sound. That is about what OBS sends; a real feed's decoding cost may differ.

```
Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 11.40 15.97 16.74

## Offline: 60-second H.264 recordings (30 frames/s, AAC), each job in its own worker, 20 cores available

| recording | the detector asked for          | jobs at once | wall (s) | x real time, each | frames/s, all jobs | worker peak memory (MB) | host timer delay p99 / max (ms) | host CPU (cores) |
|-----------|---------------------------------|--------------|----------|-------------------|--------------------|-------------------------|---------------------------------|------------------|
| 1280x720  | sound only                      | 1            | 0.18     | 330               | 0                  | 88.7                    | 0.65 / 1.03                     | 0.09             |
| 1280x720  | 640x360 gray8 at 15/s + sound   | 1            | 0.93     | 64.7              | 970                | 106                     | 0.65 / 0.99                     | 0.02             |
| 1280x720  | 640x360 gray8 at 15/s + sound   | 4            | 2.62     | 22.9              | 1374               | 107                     | 2.26 / 8.51                     | 0.04             |
| 1280x720  | full size rgb24 at 15/s + sound | 1            | 2.17     | 27.7              | 415                | 148                     | 0.50 / 1.07                     | 0.02             |
| 1280x720  | full size rgb24 at 15/s + sound | 4            | 6.57     | 9.14              | 548                | 145                     | 1.76 / 6.95                     | 0.03             |
| 1280x720  | full size rgb24 at 30/s + sound | 1            | 3.95     | 15.2              | 456                | 152                     | 0.37 / 1.09                     | 0.01             |
| 1280x720  | full size rgb24 at 30/s + sound | 4            | 11.3     | 5.30              | 636                | 147                     | 1.51 / 5.82                     | 0.03             |
| 1920x1080 | sound only                      | 1            | 0.21     | 280               | 0                  | 87.7                    | 0.09 / 0.50                     | 0.01             |
| 1920x1080 | 640x360 gray8 at 15/s + sound   | 1            | 1.82     | 33.0              | 495                | 105                     | 0.55 / 1.38                     | 0.01             |
| 1920x1080 | 640x360 gray8 at 15/s + sound   | 4            | 5.18     | 11.6              | 695                | 107                     | 3.44 / 9.33                     | 0.03             |
| 1920x1080 | full size rgb24 at 15/s + sound | 1            | 4.74     | 12.7              | 190                | 161                     | 1.18 / 2.61                     | 0.01             |
| 1920x1080 | full size rgb24 at 15/s + sound | 4            | 14.2     | 4.22              | 253                | 155                     | 2.01 / 6.18                     | 0.03             |
| 1920x1080 | full size rgb24 at 30/s + sound | 1            | 8.57     | 7.00              | 210                | 162                     | 0.64 / 1.58                     | 0.01             |
| 1920x1080 | full size rgb24 at 30/s + sound | 4            | 23.7     | 2.53              | 304                | 152                     | 1.53 / 9.94                     | 0.02             |

## The same 1920x1080 recording through ffmpeg alone (60 s, 1800 frames)

| what ffmpeg does                                                  | wall (s) | frames/s |
|-------------------------------------------------------------------|----------|----------|
| decode only                                                       | 1.65     | 1089     |
| decode, convert to rgb24, write to /dev/null                      | 4.14     | 435      |
| decode, convert to rgb24, write to a pipe (187 MB/s of recording) | 5.32     | 338      |
| decode, convert to gray8, write to a pipe                         | 2.69     | 670      |
| decode, 15/s, scale to 640x360 gray8, write to a pipe             | 1.77     | 508      |

Load average at the end: 20.13 17.90 17.37
```

- **Sound only is nearly free**: no picture is decoded.
- **Full-size `rgb24` is limited by ffmpeg's colour conversion, not by decoding and not by Rust.** The second table shows ffmpeg alone: converting every 1080p frame to `rgb24` runs at a fraction of the decoding speed, and writing it down a pipe costs more again. `gray8` is the picture's luma plane and needs no conversion.
- **So a detector should ask for `gray8`, a region and a small size unless it needs colour.** The cut and the scaling happen inside ffmpeg, and little data comes down the pipe.
- The host process's timers were at most 10 ms late, and that at the moment four workers were started (`fork` is synchronous); during the passes the host does nothing but receive observations, and used 0.01 to 0.09 of a core.
- Four jobs at once do not run four times the frames: they share the machine's cores and its memory bandwidth, and each ffmpeg already uses every core for decoding.

### Memory

```
Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 20.13 17.90 17.37

## Memory over many pushes (this process's resident memory, MB)

| pushes so far                 | 0   | 5000 | 10000 | 15000 | 20000 | 25000 | 30000 |
|-------------------------------|-----|------|-------|-------|-------|-------|-------|
| 1280x720 rgb24, frames copied | 120 | 124  | 119   | 119   | 119   | 119   | 119   |
| 1280x720 rgb24, frames lent   | 119 | 119  | 119   | 119   | 119   | 119   | 118   |
| sound, 0.1 s at 16 kHz        | 118 | 118  | 118   | 118   | 118   | 118   | 118   |

## Memory and threads over many detectors (each created, given 3 frames, closed)

| detectors so far | resident memory (MB) | threads in the process |
|------------------|----------------------|------------------------|
| 0                | 118                  | 7                      |
| 1000             | 118                  | 7                      |
| 2000             | 118                  | 7                      |
| 3000             | 118                  | 7                      |
| 4000             | 118                  | 7                      |
```

Flat, in both the copied and the lent path, for sound, and across 4,000 detectors: each detector's thread ends when it is closed. In the hour-long passes below a worker's peak memory was 167 MB at most, whatever the length.

## An hour of recording

`pnpm --filter @smash-clips/vision spike:load hour` (and `hour-lean` under `taskset`). One-hour recordings (a five-minute generated recording joined twelve times without re-encoding), one job in one worker. "Wall" includes starting the worker.

All 20 threads of this machine:

```
Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 6.20 12.98 14.06

## One hour of recording, offline, one job in a worker, 20 cores available to it

| recording (1 hour)      | the detector asked for          | wall (s) | x real time | frames | seconds of sound | observations | worker peak memory (MB) | host timer delay max (ms) |
|-------------------------|---------------------------------|----------|-------------|--------|------------------|--------------|-------------------------|---------------------------|
| 1280x720 H.264 + AAC    | sound only                      | 2.04     | 1763        | 0      | 3600             | 48           | 91.2                    | 0.66                      |
| 1280x720 H.264 + AAC    | 640x360 gray8 at 15/s + sound   | 56.4     | 63.9        | 54000  | 3600             | 3648         | 149                     | 9.01                      |
| 1280x720 H.264 + AAC    | full size rgb24 at 30/s + sound | 385      | 9.35        | 108001 | 3600             | 3648         | 163                     | 19.9                      |
| 1920x1080 H.264 + AAC   | sound only                      | 4.01     | 898         | 0      | 3600             | 48           | 92.1                    | 1.70                      |
| 1920x1080 H.264 + AAC   | 640x360 gray8 at 15/s + sound   | 107      | 33.7        | 54000  | 3600             | 3648         | 151                     | 7.40                      |
| 1920x1080 H.264 + AAC   | full size rgb24 at 30/s + sound | 825      | 4.36        | 108001 | 3600             | 3648         | 167                     | 34.3                      |
| Opus in OGG, no picture | sound only                      | 4.23     | 850         | 0      | 3600             | 48           | 90.6                    | 0.79                      |

Load average at the end: 11.40 15.97 16.74
```

Pinned to one core's two threads (`taskset -c 0,10`), roughly a 2-vCPU server, and to two cores' four threads (`taskset -c 1,2,11,12`), roughly the 4-vCPU MicroVM. The two ran at the same time on different cores. An i9-10850K core is faster than a shared cloud vCPU, so a Droplet will be slower than this; by how much is not measured.

```
Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 28.32 17.89 13.30

## One hour of recording, offline, one job in a worker, 2 cores available to it

| recording (1 hour)      | the detector asked for        | wall (s) | x real time | frames | seconds of sound | observations | worker peak memory (MB) | host timer delay max (ms) |
|-------------------------|-------------------------------|----------|-------------|--------|------------------|--------------|-------------------------|---------------------------|
| 1280x720 H.264 + AAC    | sound only                    | 5.38     | 670         | 0      | 3600             | 48           | 92.9                    | 6.46                      |
| 1280x720 H.264 + AAC    | 640x360 gray8 at 15/s + sound | 221      | 16.3        | 54000  | 3600             | 3648         | 149                     | 16.6                      |
| 1920x1080 H.264 + AAC   | sound only                    | 6.94     | 519         | 0      | 3600             | 48           | 93.3                    | 5.40                      |
| 1920x1080 H.264 + AAC   | 640x360 gray8 at 15/s + sound | 474      | 7.60        | 54000  | 3600             | 3648         | 117                     | 22.6                      |
| Opus in OGG, no picture | sound only                    | 8.10     | 445         | 0      | 3600             | 48           | 92.1                    | 6.21                      |

Load average at the end: 6.20 12.98 14.06
```

```
Intel(R) Core(TM) i9-10850K CPU @ 3.60GHz, 20 threads, node v26.13.1, load average 28.32 17.89 13.30

## One hour of recording, offline, one job in a worker, 4 cores available to it

| recording (1 hour)      | the detector asked for        | wall (s) | x real time | frames | seconds of sound | observations | worker peak memory (MB) | host timer delay max (ms) |
|-------------------------|-------------------------------|----------|-------------|--------|------------------|--------------|-------------------------|---------------------------|
| 1280x720 H.264 + AAC    | sound only                    | 4.81     | 748         | 0      | 3600             | 48           | 94.0                    | 1.94                      |
| 1280x720 H.264 + AAC    | 640x360 gray8 at 15/s + sound | 118      | 30.4        | 54000  | 3600             | 3648         | 150                     | 6.53                      |
| 1920x1080 H.264 + AAC   | sound only                    | 3.19     | 1128        | 0      | 3600             | 48           | 92.3                    | 2.51                      |
| 1920x1080 H.264 + AAC   | 640x360 gray8 at 15/s + sound | 323      | 11.1        | 54000  | 3600             | 3648         | 118                     | 41.7                      |
| Opus in OGG, no picture | sound only                    | 5.33     | 676         | 0      | 3600             | 48           | 92.6                    | 3.03                      |

Load average at the end: 15.63 19.70 15.86
```

- The number of observations is right in every row: 48 tone starts and ends, and 3,600 marker changes when there is a picture.
- The headers say "cores" for what are hardware threads (`os.availableParallelism()`).
- The hour of full-size 1080p ran at 131 frames a second, against 210 for the 60-second recording in the table above. The hour was run once; other work on the machine is the likely reason, and it was not chased.
- "Host timer delay" is higher in the pinned runs because the host process was pinned to the same two or four threads as its worker's ffmpeg.
- The recordings were first made with x264 `ultrafast`, which decodes about twice as fast (the grey pass over 720p on four threads took 59 s, against 118 s here). They were re-made with OBS's default preset and everything was run again; only these runs are shown.

## Where it should run

The facts: the app server has 2 vCPUs and 4 GB and holds the API and Postgres; the media server exists only on game nights; clips render in a MicroVM that pauses when idle (D22).

- **The offline pass belongs in the MicroVM, beside the clip renderer.** It has the same shape as a render: short-lived links to the originals in, a streamed answer out, nothing running in between, billed by the second. The renderer's conditions carry over (`docs/spikes/microvm-renderer.md`): the answer must stream, which this one does naturally (observations and progress as they come), and the idle timeout must be at least a minute. A pass can also be cut into ranges (`start`, `end`) if single requests should stay short; a detector's state does not carry across ranges, so they would have to overlap.
- **A sound-only detector can run on the app server**, in the supervised child, and that is the way to start: an hour of sound took 5 to 7 seconds on two threads. It is also the fallback when the MicroVM is not there, as the in-process renderer is for clips.
- **Video passes should not run on the app server.** An hour of 1080p took 474 seconds on two threads (and 221 seconds for 720p), with ffmpeg using both for all of it, on a core that is faster than the Droplet's; a night is several feeds of several hours. That is the API and the database short of CPU for a long while.
- **The live pass runs on the media server**, where LiveKit is, as DESIGN.md says.
- Both sit behind one interface (as `ClipRendering` does for clips), so which one runs is a deployment choice.

**What the image needs** (`packages/vision/Dockerfile`, proven by `spike:image`):

```
image size: 997 MB
addon size: 6.2 MB

node v26.14.0 on linux-x64
ffmpeg version 7.1.5-0+deb13u1 Copyright (c) 2000-2026 the FFmpeg developers
addon /app/native/sc-vision.node
ok   the addon loads and lists its detectors
ok   a 20-second 720p recording gives the expected observations
     made in 1.4 s, analysed in 0.61 s (33x real time)
ok   a segfault in the detector fails that feed only
ok   the replaced worker analyses the next recording
The vision image works.
```

- Node 26 (`node:26-slim`, Debian 13), ffmpeg from Debian (7.1) and `ca-certificates` for https links; the package's sources; the addon. No `node_modules`: the package uses only Node's standard library, and Node runs the TypeScript directly.
- The addon is built in a Rust stage of the same Dockerfile (DESIGN.md's risk table: "Build for Linux x64 inside the vision pool's image"). It is linked against glibc 2.36 (Debian 12), so it also loads in the renderer's `bookworm` image; it will not load on Alpine (musl).
- The image is 997 MB uncompressed, most of it Debian's ffmpeg and its libraries on top of `node:26-slim` (356 MB). The renderer's image carries the same two, so one image could serve both; that is a choice for when the renderer is wired in.
- `--ulimit core=0`, and for the live pass the `@livekit/rtc-node` package (below).
- The repository root is the build context, as for `Dockerfile.server`. `.dockerignore` now excludes `**/target`, `packages/vision/native` and `packages/vision/.spike`, so Rust's build output is never uploaded on deploy.

## The live pass: how it plugs in

Not built. Read from `@livekit/rtc-node` 1.2.3 (npm, 2026-12-01): its type definitions and source, and one `require()` on Node 26.13.1, which loaded. No room was joined.

1. **Joining.** A token with `roomJoin`, `hidden: true`, `canSubscribe: true`, `canPublish: false` (`VideoGrant` in livekit-server-sdk 2.20.1) makes the hidden participant DESIGN.md describes. It subscribes to the game feed's video and audio tracks.
2. **Sound.** `new AudioStream(track, { sampleRate, numChannels: 1 })` is a `ReadableStream<AudioFrame>`; rtc-node resamples and mixes down. `AudioFrame.data` is an `Int16Array`, which is exactly what `detector.pushAudio` takes. An `AudioFrame` carries no time, so the pass counts samples from the first one.
3. **Picture.** `new VideoStream(track)` is a `ReadableStream<{ frame, timestampUs, rotation }>`. `frame.data` is a `Uint8Array` that rtc-node has already copied out of its native side (`FfiClient.copyBuffer` in `video_frame.ts`), so it can be lent to the detector with no second copy. The default layout is I420, whose first `width * height` bytes are the luma plane: that is `gray8` with no conversion. `frame.convert(VideoBufferType.RGB24)` gives colour, at a cost not measured.
4. **Rate.** `VideoStream` has no rate option: every decoded frame arrives. The pass reads them all and hands on one every `1 / wants.video.fps` seconds. A push refused with `BUSY` is a dropped frame (measured above: overload drops, it does not queue).
5. **Where.** A second kind of job in the same supervised worker (`worker.ts`): room address, token, track, module id and options in; observations out as messages, exactly as the offline job sends them. rtc-node is itself a native addon (26 MB, prebuilt for Linux x64 and arm64 with glibc, macOS and Windows), so the child process contains its crashes too.

**What it still needs**

- **Cutting and scaling.** rtc-node delivers frames at the size the publisher sent. The offline pass gets region and size from ffmpeg; live needs the same done in Rust, in front of the detector (a cut and an area-average scale in `runner.rs`). The offline pass could then use that code too, with ffmpeg delivering full-size `gray8`, so both passes give a detector the very same pixels. Worth deciding when the first real detector exists: template matching is sensitive to how a picture was scaled.
- **Time.** Observations carry seconds on the feed's own timeline, which for the offline pass is the recording's. The live pass has `timestampUs` per frame and a sample count; turning those into recording time needs the moment the feed's recording began, which the server knows. What `timestampUs` counts from was not checked. Live observations are provisional anyway (the offline pass's result is kept), so an error of a frame or two matters little.
- **Decoding cost.** rtc-node decodes every subscribed frame in software inside the worker. How much CPU several 1080p60 feeds take on the media server is not measured, and neither is whether a lower simulcast layer can be asked for.

## How it was checked

| Check | Result |
|---|---|
| `cargo test --locked` in `crates/vision` | 23 passed |
| `pnpm check` with the addon built | 62 test files passed, 1058 tests passed (40 of them in `packages/vision`) |
| `pnpm check` as on a machine without the addon (`SC_VISION_ADDON` pointed at a file that does not exist, which takes the same path as a missing build) | 59 files passed and 3 skipped; 1026 tests passed and 32 skipped |
| What a skipped block looks like in the report | `↓ packages/vision/test/offline.test.ts > the offline pass [SKIPPED: the vision addon is not built; run pnpm --filter @smash-clips/vision build:native]` |
| `createDetector` without the addon | throws `VisionAddonMissing`: "The vision addon has not been built (looked for …). Build it with: pnpm --filter @smash-clips/vision build:native" (a test that runs everywhere) |
| `spike:image`, twice | passed both times; no container or image named `sc-vision-*` left afterwards |

No dependency was added to the pnpm workspace: `packages/vision` uses Node's standard library only, so the catalog is unchanged. The Rust dependencies (Neon 1.1.2 and serde_json 1.0.154) are pinned with `=` in `Cargo.toml` and locked in `Cargo.lock`.

## Not verified

- **Any real footage.** Every recording here is generated. Real feeds decode at a different cost, and a real detector's cost per frame is unknown (50 ms was a stand-in).
- **The live pass**, beyond reading rtc-node's types and loading it: no room joined, no frame received, no decode cost, nothing about `timestampUs`.
- **A cloud machine.** No Droplet or MicroVM ran any of this. The 2- and 4-thread numbers are this desktop's cores pinned with `taskset`, while other work ran on the remaining cores.
- **A presigned Spaces link.** Links were tested against a local HTTP server with Range requests, not the bucket. The renderer's spike read the same kind of link with the same ffmpeg options.
- **LiveKit's own recordings.** The readers were tested on generated H.264 in MP4 and Matroska, VP8 in WebM, and Opus in OGG, AAC and PCM sound; not on files Egress wrote (which can start late, have gaps, or change size: D16).
- **arm64, macOS, Windows.** Built and run on Linux x64 only. `build-native.mjs` names the library for the other two; untested.
- **The same addon binary on another Node version.** Node-API promises it; the two Node versions here each ran their own build.
- **Back-pressure across the worker boundary** is for media only. Observations queue in the parent until the consumer takes them; they are small (3,648 for an hour of the test pattern).
- **Run supersession, the Match entity, and writing observations anywhere.** This work ends at "observations out".
