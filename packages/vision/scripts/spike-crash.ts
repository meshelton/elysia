// Spike: can a crash in native code take down the process that asked for the
// work? (Phase 6: "a deliberate native crash".)
//
//   pnpm --filter @smash-clips/vision spike:crash
//
// Part 1 loads the addon into a worker THREAD and crashes it, to show what
// does not work. Part 2 crashes the supervised child PROCESS in four ways
// while this process keeps a timer running and another feed is analysed on a
// second worker, and shows what this process saw.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { startVisionWorker } from "../src/index.ts";
import { loadAddon } from "../src/native.ts";
import type { FaultKind, WorkerEvent } from "../src/index.ts";
import { cached, machineLine, requireAddon, table, watchLoop } from "./spikeTools.ts";

const self = fileURLToPath(import.meta.url);

// --- Part 1, inside the thread: load the addon and fail on purpose.
if (!isMainThread) {
  const kind = workerData as FaultKind;
  loadAddon()
    .fault(kind)
    .catch((error: Error) => parentPort!.postMessage(`the promise rejected: ${error.message}`));
}

// --- Part 1, the process that owns the thread. Run as `spike-crash.ts thread <kind>`.
const threadHost = (kind: FaultKind) => {
  const worker = new Worker(self, { workerData: kind });
  worker.on("message", (message: string) => {
    console.log(`thread said: ${message}`);
    setTimeout(() => {
      console.log("the process is still running 300 ms later");
      process.exit(0);
    }, 300);
  });
  setTimeout(() => {
    console.log("the process is still running after 1500 ms, with the thread spinning");
    process.exit(0);
  }, 1500).unref();
  setInterval(() => undefined, 50);
};

const runThreadHost = (kind: FaultKind) =>
  new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [self, "thread", kind], {
      env: { ...process.env, SC_VISION_ALLOW_FAULTS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.on("exit", (code, signal) =>
      resolve(signal ? `the WHOLE PROCESS died (${signal})` : `exit ${code}: ${out.trim().split("\n").join("; ")}`),
    );
  });

const main = async () => {
  requireAddon();
  console.log(machineLine());

  console.log("\n## 1. The addon in a worker thread (node:worker_threads)\n");
  const threadRows: Array<Array<string>> = [["fault in the thread", "what happened to the process that owns the thread"]];
  for (const kind of ["abort", "segfault", "panic", "hang"] as const) threadRows.push([kind, await runThreadHost(kind)]);
  console.log(table(threadRows));

  console.log("\n## 2. The addon in a supervised child process (startVisionWorker)\n");
  const recording = await cached(
    "crash-720p-veryfast.mp4",
    { duration: 20, video: { width: 1280, height: 720, rate: 30, markerEveryFrames: 30, background: "busy" }, audio: { tones: [[1, 2]], noise: true } },
    { videoBitrate: "4M", h264Preset: "veryfast" },
  );
  const job = (detectorOptions: Record<string, unknown>) => ({
    source: recording,
    moduleId: "test-pattern",
    detectorOptions: { video: { fps: 15, width: 1280, height: 720, format: "rgb24" }, ...detectorOptions },
  });
  const count = async (observations: AsyncIterable<unknown>) => {
    let n = 0;
    for await (const _ of observations) n += 1;
    return n;
  };
  const healthy = await (async () => {
    const worker = startVisionWorker();
    const n = await count(worker.analyze(job({})));
    await worker.close();
    return n;
  })();
  console.log(`A healthy pass over the 20-second recording gives ${healthy} observations.\n`);

  const rows: Array<Array<string | number>> = [
    ["fault at frame 60", "what feed A's caller got", "after (ms)", "worker replaced", "feed A again", "feed B (other worker)", "this process: worst timer delay (ms)"],
  ];
  for (const kind of ["abort", "segfault", "panic", "hang"] as const) {
    const events: WorkerEvent[] = [];
    const worker = startVisionWorker({ env: { SC_VISION_ALLOW_FAULTS: "1" }, stallTimeoutMs: 2000, onEvent: (e) => events.push(e) });
    const other = startVisionWorker();
    const stop = watchLoop();
    const began = performance.now();
    const bystander = count(other.analyze(job({}), { label: "feed B" }));
    let got = "finished without an error (unexpected)";
    try {
      await count(worker.analyze(job({ fault: { kind, atFrame: 60 } }), { label: "feed A" }));
    } catch (error) {
      got = `${(error as Error).name}: ${(error as Error).message}`;
    }
    const failedAfter = performance.now() - began;
    const again = await count(worker.analyze(job({}), { label: "feed A" }));
    const b = await bystander;
    const loop = stop();
    const exited = events.find((e) => e.type === "exited");
    rows.push([
      kind,
      got,
      Math.round(failedAfter),
      exited ? `yes (${exited.reason}, ${exited.signal ?? `exit ${exited.exitCode}`}); ${worker.starts} starts` : `no, same process; ${worker.starts} start`,
      again === healthy ? `ok, ${again} observations` : `WRONG: ${again}`,
      b === healthy ? `ok, ${b} observations` : `WRONG: ${b}`,
      loop.max,
    ]);
    await Promise.all([worker.close(), other.close()]);
  }
  console.log(table(rows));

  console.log("\n## 3. How long a replacement takes\n");
  const starts: number[] = [];
  for (let i = 0; i < 5; i++) {
    const events: WorkerEvent[] = [];
    const worker = startVisionWorker({ env: { SC_VISION_ALLOW_FAULTS: "1" }, onEvent: (e) => events.push(e) });
    await count(worker.analyze({ ...job({}), end: 1 }));
    const began = performance.now();
    worker.fault("abort");
    while (events.filter((e) => e.type === "started").length < 2) await new Promise((r) => setTimeout(r, 2));
    starts.push(performance.now() - began);
    await worker.close();
  }
  console.log(`From abort() in the worker to the new worker being ready, 5 runs: ${starts.map((ms) => Math.round(ms)).join(", ")} ms`);
};

if (isMainThread) {
  if (process.argv[2] === "thread") threadHost(process.argv[3] as FaultKind);
  else await main();
}
