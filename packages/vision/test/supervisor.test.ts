// Crash isolation: the detector in a supervised child process. Each test
// makes native code fail in a different way and checks that this process is
// told clearly, that the worker is replaced and that the next job runs.
// Skipped (with the reason in the name) without the addon or ffmpeg.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { analyzeRecording, makeTestMedia, startVisionWorker } from "../src/index.ts";
import type { Observation, VisionWorker, VisionWorkerOptions, WorkerEvent } from "../src/index.ts";
import { brief, collect, hasAddon, hasFfmpeg, needs, processRunning } from "./helpers.ts";

describe.skipIf(!hasAddon || !hasFfmpeg)(`the supervised vision worker${needs({ ffmpeg: true })}`, () => {
  let dir: string;
  let recording: string;
  let expected: string[];
  let worker: VisionWorker | undefined;
  let events: WorkerEvent[];

  const start = (options: VisionWorkerOptions = {}) => {
    events = [];
    worker = startVisionWorker({ env: { SC_VISION_ALLOW_FAULTS: "1" }, onEvent: (event) => events.push(event), ...options });
    return worker;
  };
  const job = (detectorOptions: Record<string, unknown> = {}) => ({ source: recording, moduleId: "test-pattern", fps: 10, detectorOptions });
  /** Collects what a job yields until it fails. */
  const run = async (observations: AsyncIterable<Observation>) => {
    const seen: Observation[] = [];
    try {
      for await (const observation of observations) seen.push(observation);
      return { seen, error: undefined };
    } catch (error) {
      return { seen, error: error as Error & Record<string, unknown> };
    }
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sc-vision-test-"));
    recording = join(dir, "feed.mkv");
    await makeTestMedia(recording, {
      duration: 3,
      video: { width: 320, height: 180, rate: 30, markerEveryFrames: 15 },
      audio: { tones: [[1, 2]] },
    });
    expected = brief(await collect(analyzeRecording(job())));
  }, 60_000);

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("runs the offline pass in another process and gives the same observations", async () => {
    const w = start();
    const progress: number[] = [];
    const seen = await collect(w.analyze(job(), { onProgress: (p) => progress.push(p.frames) }));
    expect(brief(seen)).toEqual(expected);
    expect(expected).toContain("marker@2.5");
    expect(expected).toContain("tone@1");
    expect(w.pid).not.toBe(process.pid);
    expect(progress.length).toBeGreaterThan(0);
    expect(w.starts).toBe(1);
  });

  for (const [kind, signal] of [["abort", "SIGABRT"], ["segfault", "SIGSEGV"]] as const) {
    it(`survives ${kind} in native code: the feed fails with ${signal}, the worker is replaced, the next job runs`, async () => {
      const w = start();
      const first = w.pid;
      const { seen, error } = await run(w.analyze(job({ fault: { kind, atFrame: 12 } }), { label: "feed A" }));
      expect(error).toMatchObject({ name: "VisionWorkerFailed", reason: "crashed", signal, message: `feed A: the vision worker died (${signal})` });
      // What was seen before the crash still arrived.
      expect(brief(seen, ["marker"])).toEqual(["marker@0", "marker@0.5", "marker@1"]);
      expect(events.filter((e) => e.type === "exited")).toMatchObject([{ reason: "crashed", signal, failedJobs: 1 }]);

      expect(brief(await collect(w.analyze(job())))).toEqual(expected);
      expect(w.starts).toBe(2);
      expect(w.pid).not.toBe(first);
      expect(processRunning(recording)).toBe(false);
    });
  }

  it("reports a panic as that job's failure and keeps the worker", async () => {
    const w = start();
    const { error } = await run(w.analyze(job({ fault: { kind: "panic", atFrame: 3 } }), { label: "feed A" }));
    expect(error).toMatchObject({
      name: "VisionJobFailed",
      causeName: "VisionError",
      code: "PANICKED",
      message: "feed A: the detector panicked: deliberate panic (fault injection)",
    });
    expect(brief(await collect(w.analyze(job())))).toEqual(expected);
    expect(w.starts).toBe(1);
  });

  it("kills a worker whose detector never answers, and says which feed stalled", async () => {
    const w = start({ stallTimeoutMs: 600 });
    const began = Date.now();
    const { error } = await run(w.analyze(job({ fault: { kind: "hang", atFrame: 5 } }), { label: "feed A" }));
    expect(error).toMatchObject({
      name: "VisionWorkerFailed",
      reason: "stalled",
      message: "feed A: the vision worker was killed because feed A reported nothing for 600 ms",
    });
    expect(Date.now() - began).toBeLessThan(5000);
    expect(brief(await collect(w.analyze(job())))).toEqual(expected);
    expect(w.starts).toBe(2);
  });

  it("fails every job on a worker that dies, and none on another worker", async () => {
    const shared = start();
    const other = startVisionWorker({ env: { SC_VISION_ALLOW_FAULTS: "1" } });
    try {
      const slow = { simulateWorkMs: 20 };
      const [crashing, bystander, separate] = await Promise.all([
        run(shared.analyze(job({ ...slow, fault: { kind: "abort", atFrame: 8 } }), { label: "feed A" })),
        run(shared.analyze(job(slow), { label: "feed B" })),
        run(other.analyze(job(slow), { label: "feed C" })),
      ]);
      expect(crashing.error?.message).toBe("feed A: the vision worker died (SIGABRT)");
      expect(bystander.error?.message).toBe("feed B: the vision worker died (SIGABRT)");
      expect(separate.error).toBeUndefined();
      expect(brief(separate.seen)).toEqual(expected);
    } finally {
      await other.close();
    }
  });

  it("is replaced after a crash outside any job", async () => {
    const w = start();
    await collect(w.analyze(job()));
    w.fault("segfault");
    await expect.poll(() => events.filter((e) => e.type === "started").length, { timeout: 10_000 }).toBe(2);
    expect(events.find((e) => e.type === "exited")).toMatchObject({ reason: "crashed", signal: "SIGSEGV", failedJobs: 0 });
    expect(brief(await collect(w.analyze(job())))).toEqual(expected);
  });

  it("passes on ordinary failures and cancels a job that is dropped", async () => {
    const w = start();
    const missing = await run(w.analyze({ ...job(), source: join(dir, "missing.mkv") }, { label: "feed A" }));
    expect(missing.error).toMatchObject({ name: "VisionJobFailed", causeName: "FfmpegFailed" });
    expect(missing.error?.message).toContain("No such file or directory");

    for await (const _ of w.analyze(job({ simulateWorkMs: 30 }))) break;
    await expect.poll(() => processRunning(recording), { timeout: 5000 }).toBe(false);

    const abort = new AbortController();
    const running = run(w.analyze(job({ simulateWorkMs: 30 }), { signal: abort.signal }));
    setTimeout(() => abort.abort(new Error("stop")), 200);
    expect((await running).error?.message).toBe("stop");
    await expect.poll(() => processRunning(recording), { timeout: 5000 }).toBe(false);
    expect(w.starts).toBe(1);
  });
});
