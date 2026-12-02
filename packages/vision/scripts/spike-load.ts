// Spike: the detector under load. (Phase 6: "async Neon exports under load".)
//
//   pnpm --filter @smash-clips/vision spike:load [live] [offline] [leak] [hour] [hour-lean]
//
// With no section named it runs live, offline and leak; `hour` is separate
// because it makes 6 GB of recordings under packages/vision/.spike and takes
// minutes (`hour-lean` leaves out the full-size passes). To see a smaller
// machine, pin the run to some CPUs, which pins the workers and their
// ffmpegs too. On this machine CPUs 0 and 10 are the two threads of one
// core (/sys/devices/system/cpu/cpu0/topology/thread_siblings_list):
//
//   taskset -c 0,10 pnpm --filter @smash-clips/vision spike:load hour-lean
//
// - live: several feeds at once in THIS process, 4 frames a second plus
//   sound in hundredths of a second (what @livekit/rtc-node delivers), and
//   how late this process's timers ran meanwhile.
// - offline: several recordings at once, each in its own supervised worker.
// - leak: memory over tens of thousands of pushes and thousands of detectors.
// - hour: one hour of recording, offline, start to finish.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { bytesPerPixel, createDetector, startVisionWorker } from "../src/index.ts";
import type { AnalyzeJob, PixelFormat } from "../src/index.ts";
import { cached, fixed, machineLine, repeated, requireAddon, rssMb, table, watchLoop } from "./spikeTools.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

// ---------------------------------------------------------------- live

const live = async () => {
  console.log("\n## Live-like: feeds in this process, 4 frames/s rgb24 (copied in) and 100 runs of sound/s each, 8 seconds per row\n");
  const rows: Array<Array<string | number>> = [
    ["feeds", "frame", "detector work per frame", "frames answered", "frames dropped (busy)", "frame round trip (ms)", "timer delay p50 / p99 / max (ms)", "process CPU (cores)"],
  ];
  const SECONDS = 8;
  for (const [width, height] of [[1280, 720], [1920, 1080]] as const) {
    // 400 ms a frame is more than the quarter second between frames: the
    // detector cannot keep up, and frames must be refused, not queued.
    for (const workMs of [0, 50, 400]) {
      for (const feeds of workMs === 400 ? [4] : [1, 4, 8]) {
        const frame = new Uint8Array(width * height * 3).fill(60);
        const samples = new Int16Array(160);
        const detectors = await Promise.all(
          Array.from({ length: feeds }, () =>
            createDetector("test-pattern", { video: { fps: 4, width, height, format: "rgb24" }, simulateWorkMs: workMs }, { maxQueued: 2 }),
          ),
        );
        let answered = 0;
        let dropped = 0;
        const round: number[] = [];
        const pending: Promise<unknown>[] = [];
        const stop = watchLoop();
        const began = performance.now();
        // One tick every hundredth of a second, corrected for drift.
        for (let tick = 0; tick < SECONDS * 100; tick++) {
          const due = began + tick * 10;
          const wait = due - performance.now();
          if (wait > 0) await sleep(wait);
          const at = tick / 100;
          for (const detector of detectors) {
            pending.push(detector.pushAudio({ samples, sampleRate: 16000, at }).catch(() => undefined));
            if (tick % 25 === 0) {
              const t0 = performance.now();
              pending.push(
                detector.pushVideo({ data: frame, width, height, format: "rgb24", at }).then(
                  () => {
                    answered += 1;
                    round.push(performance.now() - t0);
                  },
                  () => (dropped += 1),
                ),
              );
            }
          }
        }
        await Promise.all(pending);
        const loop = stop();
        await Promise.all(detectors.map((d) => d.close()));
        rows.push([feeds, `${width}x${height}`, workMs ? `${workMs} ms` : "test pattern only", answered, dropped, mean(round), `${fixed(loop.p50)} / ${fixed(loop.p99)} / ${fixed(loop.max)}`, loop.cpu]);
      }
    }
  }
  console.log(table(rows));
};

// ---------------------------------------------------------------- offline

/** Runs the jobs at once, each in its own worker, and measures. */
const runJobs = async (jobs: ReadonlyArray<AnalyzeJob>) => {
  const workers = jobs.map(() => startVisionWorker());
  const stop = watchLoop();
  const results = await Promise.all(
    jobs.map(async (job, index) => {
      let observations = 0;
      let last = { frames: 0, audioSeconds: 0, at: 0 };
      for await (const _ of workers[index]!.analyze(job, { onProgress: (p) => (last = p) })) observations += 1;
      return { observations, ...last };
    }),
  );
  const loop = stop();
  // The most memory any of the workers ever held (the kernel keeps count).
  const peakRss = Math.max(...workers.map((w) => (w.pid ? rssMb(w.pid, true) : 0)));
  await Promise.all(workers.map((w) => w.close()));
  return { loop, peakRss, results };
};

const WANTS = {
  "sound only": { video: false },
  "640x360 gray8 at 15/s + sound": { video: { fps: 15, width: 640, height: 360, format: "gray8" } },
  "full size rgb24 at 15/s + sound": (w: number, h: number) => ({ video: { fps: 15, width: w, height: h, format: "rgb24" } }),
  "full size rgb24 at 30/s + sound": (w: number, h: number) => ({ video: { fps: 30, width: w, height: h, format: "rgb24" } }),
} as const;

const recording = (width: number, height: number, seconds: number) =>
  cached(
    `load-${height}p-${seconds}s-veryfast.mp4`,
    { duration: seconds, video: { width, height, rate: 30, markerEveryFrames: 30, background: "busy" }, audio: { tones: [[1, 2], [30, 31]], noise: true } },
    // About what OBS sends for these sizes: x264 "veryfast", no B-frames
    // (WHIP does not carry them), 4 and 8 Mbit/s.
    { videoBitrate: height >= 1080 ? "8M" : "4M", h264Preset: "veryfast" },
  );

const offline = async () => {
  console.log(`\n## Offline: 60-second H.264 recordings (30 frames/s, AAC), each job in its own worker, ${availableParallelism()} cores available\n`);
  const rows: Array<Array<string | number>> = [
    ["recording", "the detector asked for", "jobs at once", "wall (s)", "x real time, each", "frames/s, all jobs", "worker peak memory (MB)", "host timer delay p99 / max (ms)", "host CPU (cores)"],
  ];
  for (const [width, height] of [[1280, 720], [1920, 1080]] as const) {
    const source = await recording(width, height, 60);
    for (const [name, wants] of Object.entries(WANTS)) {
      for (const count of name === "sound only" ? [1] : [1, 4]) {
        const detectorOptions = typeof wants === "function" ? wants(width, height) : wants;
        const { loop, peakRss, results } = await runJobs(Array.from({ length: count }, () => ({ source, moduleId: "test-pattern", detectorOptions })));
        const frames = results.reduce((sum, r) => sum + r.frames, 0);
        rows.push([`${width}x${height}`, name, count, loop.seconds, 60 / loop.seconds, frames / loop.seconds, peakRss, `${fixed(loop.p99)} / ${fixed(loop.max)}`, loop.cpu]);
      }
    }
  }
  console.log(table(rows));

  // Where the time goes for full-size frames: ffmpeg alone, no Node and no detector.
  console.log("\n## The same 1920x1080 recording through ffmpeg alone (60 s, 1800 frames)\n");
  const source = await recording(1920, 1080, 60);
  const quiet = `ffmpeg -nostdin -loglevel error -y -i ${source} -map 0:v:0`;
  const full = "-vf fps=fps=30:start_time=0 -f rawvideo";
  const alone: Array<Array<string | number>> = [["what ffmpeg does", "wall (s)", "frames/s"]];
  for (const [name, command] of [
    ["decode only", `${quiet} -f null -`],
    ["decode, convert to rgb24, write to /dev/null", `${quiet} ${full} -pix_fmt rgb24 /dev/null`],
    ["decode, convert to rgb24, write to a pipe (187 MB/s of recording)", `${quiet} ${full} -pix_fmt rgb24 pipe:1 | cat > /dev/null`],
    ["decode, convert to gray8, write to a pipe", `${quiet} ${full} -pix_fmt gray pipe:1 | cat > /dev/null`],
    ["decode, 15/s, scale to 640x360 gray8, write to a pipe", `${quiet} -vf fps=fps=15:start_time=0,scale=640:360:flags=area -pix_fmt gray -f rawvideo pipe:1 | cat > /dev/null`],
  ] as const) {
    const began = performance.now();
    spawnSync("sh", ["-c", command], { stdio: "ignore" });
    const seconds = (performance.now() - began) / 1000;
    alone.push([name, seconds, (name.includes("15/s") ? 900 : 1800) / seconds]);
  }
  console.log(table(alone));
};

// ---------------------------------------------------------------- leak

const threads = () => Number(/Threads:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))?.[1]);

const leak = async () => {
  console.log("\n## Memory over many pushes (this process's resident memory, MB)\n");
  const [width, height] = [1280, 720];
  const format: PixelFormat = "rgb24";
  const frame = new Uint8Array(width * height * bytesPerPixel(format)).fill(60);
  const samples = new Int16Array(1600);
  const STEP = 5000;
  const rows: Array<Array<string | number>> = [["pushes so far", "0", ...Array.from({ length: 6 }, (_, i) => String((i + 1) * STEP))]];
  for (const mode of ["frames copied", "frames lent", "sound"] as const) {
    const detector = await createDetector("test-pattern", {});
    const row: Array<string | number> = [`1280x720 rgb24, ${mode}`, Math.round(rssMb())];
    if (mode === "sound") row[0] = "sound, 0.1 s at 16 kHz";
    for (let i = 1; i <= STEP * 6; i++) {
      const at = i / 30;
      // The marker changes every frame, so every push returns an observation.
      frame.fill(i & 1 ? 255 : 0, 80, 120);
      if (mode === "frames copied") await detector.pushVideo({ data: frame, width, height, format, at });
      else if (mode === "frames lent") await detector.pushVideoBorrowed({ data: frame, width, height, format, at });
      else await detector.pushAudio({ samples, sampleRate: 16000, at: i / 10 });
      if (i % STEP === 0) row.push(Math.round(rssMb()));
    }
    await detector.close();
    rows.push(row);
  }
  console.log(table(rows));

  console.log("\n## Memory and threads over many detectors (each created, given 3 frames, closed)\n");
  const small = new Uint8Array(320 * 180).fill(60);
  const made: Array<Array<string | number>> = [["detectors so far", "resident memory (MB)", "threads in the process"]];
  made.push([0, Math.round(rssMb()), threads()]);
  for (let i = 1; i <= 4000; i++) {
    const detector = await createDetector("test-pattern", {});
    for (let f = 0; f < 3; f++) await detector.pushVideo({ data: small, width: 320, height: 180, format: "gray8", at: f });
    await detector.close();
    if (i % 1000 === 0) {
      await sleep(50);
      made.push([i, Math.round(rssMb()), threads()]);
    }
  }
  console.log(table(made));
};

// ---------------------------------------------------------------- hour

const hour = async (lean: boolean) => {
  console.log(`\n## One hour of recording, offline, one job in a worker, ${availableParallelism()} cores available to it\n`);
  const rows: Array<Array<string | number>> = [
    ["recording (1 hour)", "the detector asked for", "wall (s)", "x real time", "frames", "seconds of sound", "observations", "worker peak memory (MB)", "host timer delay max (ms)"],
  ];
  for (const [width, height] of [[1280, 720], [1920, 1080]] as const) {
    const source = repeated(`hour-${height}p.mp4`, await recording(width, height, 300), 12);
    for (const [name, wants] of Object.entries(WANTS)) {
      if (name.includes("full size") && (lean || name.includes("at 15/s"))) continue;
      const detectorOptions = typeof wants === "function" ? wants(width, height) : wants;
      const { loop, peakRss, results } = await runJobs([{ source, moduleId: "test-pattern", detectorOptions }]);
      const r = results[0]!;
      rows.push([`${width}x${height} H.264 + AAC`, name, loop.seconds, 3600 / loop.seconds, r.frames, Math.round(r.audioSeconds), r.observations, peakRss, loop.max]);
      console.error(`  ${rows.at(-1)!.join(" | ")}`);
    }
  }
  // Sound in its own file, as LiveKit records it.
  const voice = repeated("hour-voice.ogg", await cached("load-voice-300s.ogg", { duration: 300, audio: { tones: [[1, 2], [30, 31]], noise: true } }), 12);
  const { loop, peakRss, results } = await runJobs([{ source: voice, moduleId: "test-pattern", detectorOptions: { video: false } }]);
  rows.push(["Opus in OGG, no picture", "sound only", loop.seconds, 3600 / loop.seconds, 0, Math.round(results[0]!.audioSeconds), results[0]!.observations, peakRss, loop.max]);
  console.log(table(rows));
};

requireAddon();
console.log(machineLine());
const sections = process.argv.slice(2).length ? process.argv.slice(2) : ["live", "offline", "leak"];
for (const section of sections) {
  if (section === "live") await live();
  else if (section === "offline") await offline();
  else if (section === "leak") await leak();
  else if (section === "hour") await hour(false);
  else if (section === "hour-lean") await hour(true);
  else console.error(`unknown section "${section}" (live, offline, leak, hour, hour-lean)`);
}
console.log(`\nLoad average at the end: ${machineLine().split("load average ")[1]}`);
