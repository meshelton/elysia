// Spike: what does it cost to hand a frame to the detector?
//
//   pnpm --filter @smash-clips/vision spike:boundary
//
// Part 1, Node to Rust in one process: a push that copies the frame against
// one that lends it, by how long the JavaScript thread is held ("handover")
// and how long the answer takes ("round trip", which includes the detector
// reading every pixel).
// Part 2, process to process: sending each frame from a parent to a child
// that holds the detector, over Node's IPC channel and over a plain pipe,
// against the child reading the recording itself (nothing crosses).
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bytesPerPixel, createDetector } from "../src/index.ts";
import type { Frame, PixelFormat } from "../src/index.ts";
import { fixed, machineLine, requireAddon, table, watchLoop } from "./spikeTools.ts";

const self = fileURLToPath(import.meta.url);
const SIZES = [[1280, 720], [1920, 1080]] as const;

const makeFrame = (width: number, height: number, format: PixelFormat): Frame => {
  const data = new Uint8Array(width * height * bytesPerPixel(format));
  for (let i = 0; i < data.length; i += 97) data[i] = i & 255; // not all zero pages
  return { data, width, height, format, at: 0 };
};

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor((values.length * p) / 100))]!;

// --- Part 2, the child: holds the detector, takes frames from the parent.
const child = async (mode: "ipc" | "pipe", width: number, height: number) => {
  const detector = await createDetector("test-pattern", { audio: false });
  const frameBytes = width * height * 3;
  let index = 0;
  const take = async (data: Uint8Array) => {
    await detector.pushVideoBorrowed({ data, width, height, format: "rgb24", at: index++ / 30 });
  };
  if (mode === "ipc") {
    process.on("message", async (message: Uint8Array | "end") => {
      if (message === "end") return process.exit(0);
      await take(message);
      process.send!("ack");
    });
  } else {
    const frame = new Uint8Array(frameBytes);
    let filled = 0;
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length) {
        const n = Math.min(frameBytes - filled, chunk.length - offset);
        frame.set(chunk.subarray(offset, offset + n), filled);
        filled += n;
        offset += n;
        if (filled === frameBytes) {
          filled = 0;
          await take(frame);
          process.send!("ack");
        }
      }
    }
    process.exit(0);
  }
  process.send!("ready");
};

const acrossProcesses = async (mode: "ipc" | "pipe", width: number, height: number, frames: number) => {
  const frame = Buffer.from(makeFrame(width, height, "rgb24").data);
  const worker = fork(self, ["child", mode, String(width), String(height)], {
    execArgv: [],
    // "advanced" sends a Buffer as bytes (the structured clone format), not as a JSON array of numbers.
    serialization: "advanced",
    stdio: [mode === "pipe" ? "pipe" : "ignore", "inherit", "inherit", "ipc"],
  });
  const next = () => new Promise<string>((resolve) => worker.once("message", resolve));
  if (mode === "ipc") await next();
  const stop = watchLoop();
  const began = performance.now();
  for (let i = 0; i < frames; i++) {
    const ack = next();
    if (mode === "ipc") worker.send(frame);
    else worker.stdin!.write(frame);
    await ack;
  }
  const seconds = (performance.now() - began) / 1000;
  const loop = stop();
  if (mode === "ipc") worker.send("end");
  else worker.stdin!.end();
  await new Promise((resolve) => worker.once("exit", resolve));
  return { perFrameMs: (seconds * 1000) / frames, megabytesPerSecond: (frame.length * frames) / 1e6 / seconds, parentCpuMs: (loop.cpu * seconds * 1000) / frames, worstDelay: loop.max };
};

const main = async () => {
  requireAddon();
  console.log(machineLine());

  console.log("\n## 1. Node to Rust in one process (300 frames each, one at a time)\n");
  const rows: Array<Array<string | number>> = [
    ["frame", "MB", "push", "handover mean (ms)", "handover p99 (ms)", "round trip mean (ms)", "frames/s"],
  ];
  for (const [width, height] of SIZES) {
    for (const format of ["rgb24", "gray8"] as const) {
      for (const mode of ["copy", "borrowed"] as const) {
        const detector = await createDetector("test-pattern", { audio: false });
        const frame = makeFrame(width, height, format);
        const handover: number[] = [];
        const round: number[] = [];
        for (let i = 0; i < 320; i++) {
          const t0 = performance.now();
          const answer = mode === "copy" ? detector.pushVideo({ ...frame, at: i / 30 }) : detector.pushVideoBorrowed({ ...frame, at: i / 30 });
          const t1 = performance.now();
          await answer;
          if (i >= 20) {
            handover.push(t1 - t0);
            round.push(performance.now() - t0);
          }
        }
        await detector.close();
        rows.push([`${width}x${height} ${format}`, frame.data.length / 1e6, mode, mean(handover).toFixed(3), percentile(handover, 99).toFixed(3), mean(round).toFixed(3), Math.round(1000 / mean(round))]);
      }
    }
  }
  console.log(table(rows));

  const detector = await createDetector("test-pattern", { video: false });
  const samples = new Int16Array(1600);
  const audio: number[] = [];
  const audioRound: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const t0 = performance.now();
    const answer = detector.pushAudio({ samples, sampleRate: 16000, at: i / 10 });
    audio.push(performance.now() - t0);
    await answer;
    audioRound.push(performance.now() - t0);
  }
  await detector.close();
  console.log(
    `\nSound, a tenth of a second at 16 kHz (3.2 kB, always copied), 2000 pushes: handover ${mean(audio).toFixed(4)} ms mean, ${percentile(audio, 99).toFixed(4)} ms p99; round trip ${mean(audioRound).toFixed(3)} ms.`,
  );

  console.log("\n## 2. Process to process (rgb24, 200 frames each, one at a time; the child lends each frame to the detector)\n");
  const across: Array<Array<string | number>> = [["frame", "how the frame gets to the child", "per frame (ms)", "MB/s", "parent CPU per frame (ms)", "parent worst timer delay (ms)"]];
  for (const [width, height] of SIZES) {
    for (const mode of ["ipc", "pipe"] as const) {
      const r = await acrossProcesses(mode, width, height, 200);
      across.push([`${width}x${height}`, mode === "ipc" ? "process.send (advanced serialization)" : "pipe to the child's stdin", r.perFrameMs, Math.round(r.megabytesPerSecond), r.parentCpuMs, r.worstDelay]);
    }
    across.push([`${width}x${height}`, "the child runs ffmpeg itself", "0 (nothing crosses)", "-", "0", "-"]);
  }
  console.log(table(across));
  console.log(`\nFor scale: at 30 frames a second, 1920x1080 rgb24 is ${fixed((1920 * 1080 * 3 * 30) / 1e6)} MB every second of recording.`);
};

if (process.argv[2] === "child") await child(process.argv[3] as "ipc" | "pipe", Number(process.argv[4]), Number(process.argv[5]));
else await main();
