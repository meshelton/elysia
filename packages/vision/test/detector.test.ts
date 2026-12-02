// The native addon, called directly. Skipped (with the reason in the name)
// when the addon has not been built.
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { bytesPerPixel, createDetector, detectorIds } from "../src/index.ts";
import type { AudioChunk, Frame, PixelFormat } from "../src/index.ts";
import { hasAddon, needs } from "./helpers.ts";

/** A flat frame with the marker drawn in, the same layout as `render` in test_pattern.rs. */
const frame = (at: number, marker: number | undefined, format: PixelFormat = "gray8", width = 320, height = 180, level = 60): Frame => {
  const bpp = bytesPerPixel(format);
  const data = Buffer.alloc(width * height * bpp, level);
  if (marker !== undefined) {
    for (let cell = 0; cell < 12; cell++) {
      const white = cell === 0 || cell === 11 ? true : cell === 1 || cell === 10 ? false : ((marker >> (9 - cell)) & 1) === 1;
      const x0 = Math.floor((cell * width) / 32);
      const x1 = Math.floor(((cell + 1) * width) / 32);
      for (let y = 0; y < Math.floor(height / 18); y++) data.fill(white ? 255 : 0, (y * width + x0) * bpp, (y * width + x1) * bpp);
    }
  }
  return { data, width, height, format, at };
};

/** Silence with a sine at 1000 Hz, half of full scale, wherever a `[from, to)` range says. */
const sound = (at: number, seconds: number, tones: ReadonlyArray<readonly [number, number]>, sampleRate = 16000): AudioChunk => {
  const samples = new Int16Array(Math.round(seconds * sampleRate));
  for (let i = 0; i < samples.length; i++) {
    const t = i / sampleRate;
    if (tones.some(([from, to]) => t >= from && t < to)) samples[i] = Math.trunc(Math.sin(2 * Math.PI * 1000 * t) * 16384);
  }
  return { samples, sampleRate, at };
};

describe.skipIf(!hasAddon)(`the native detector${needs()}`, () => {
  it("says what media it wants, and its options change that", async () => {
    const standard = await createDetector("test-pattern");
    expect(standard.wants).toEqual({
      video: { fps: 4, width: 320, height: 180, format: "gray8", region: null },
      audio: { sampleRate: 16000 },
    });
    await standard.close();
    const custom = await createDetector("test-pattern", {
      video: { fps: 30, width: 1280, height: 720, format: "rgb24", region: { x: 0, y: 0, width: 1, height: 0.25 } },
      audio: false,
    });
    expect(custom.wants).toEqual({
      video: { fps: 30, width: 1280, height: 720, format: "rgb24", region: { x: 0, y: 0, width: 1, height: 0.25 } },
      audio: null,
    });
    await custom.close();
  });

  it("turns sound into observations, with times to the hundredth of a second", async () => {
    const detector = await createDetector("test-pattern", { video: false });
    expect(await detector.pushAudio(sound(0, 1, [[0.5, 0.75]]))).toEqual([
      { kind: "tone", at: 0.5, data: { hz: 1000 } },
      { kind: "tone-end", at: 0.75, data: { seconds: 0.25 } },
    ]);
    // A view into a larger array, and a tone that is still sounding at the end.
    const chunk = sound(1, 1, [[0.9, 1]]);
    const big = new Int16Array(chunk.samples.length + 10);
    big.set(chunk.samples, 5);
    expect(await detector.pushAudio({ ...chunk, samples: big.subarray(5, 5 + chunk.samples.length) })).toEqual([
      { kind: "tone", at: 1.9, data: { hz: 1000 } },
    ]);
    expect(await detector.close()).toEqual([{ kind: "tone-end", at: 2, data: { seconds: 0.1 } }]);
  });

  it("takes picture and sound for one feed, in the order pushed", async () => {
    const detector = await createDetector("test-pattern");
    const answers = await Promise.all([
      detector.pushAudio(sound(0, 0.2, [[0.1, 0.2]])),
      detector.pushVideo(frame(0.1, 3)),
      detector.pushAudio(sound(0.2, 0.2, [])),
    ]);
    expect(answers.map((seen) => seen.map((o) => `${o.kind}@${o.at}`))).toEqual([["tone@0.1"], ["marker@0.1"], ["tone-end@0.2"]]);
    await expect(detector.pushAudio(sound(0.4, 0.1, [], 48000))).rejects.toMatchObject({
      code: "DETECTOR",
      message: "test-pattern: sound at 48000 samples a second was pushed, but 16000 was asked for",
    });
    await detector.close();
  });

  it("lists the registered modules", async () => {
    expect(await detectorIds()).toEqual(["test-pattern"]);
  });

  it("turns frames into observations, in every pixel format", async () => {
    for (const format of ["gray8", "rgb24", "rgba"] as const) {
      const detector = await createDetector("test-pattern");
      expect(await detector.pushVideo(frame(0, 5, format))).toEqual([{ kind: "marker", at: 0, data: { value: 5 } }]);
      expect(await detector.pushVideo(frame(0.25, 5, format))).toEqual([]);
      expect(await detector.pushVideo(frame(0.5, 200, format, 1920, 1080))).toEqual([{ kind: "marker", at: 0.5, data: { value: 200 } }]);
      expect(await detector.close()).toEqual([]);
    }
  });

  it("keeps each detector's state to itself", async () => {
    const a = await createDetector("test-pattern");
    const b = await createDetector("test-pattern");
    expect(await a.pushVideo(frame(0, 1))).toHaveLength(1);
    expect(await b.pushVideo(frame(0, 1))).toHaveLength(1);
    expect(await a.pushVideo(frame(1, 1))).toHaveLength(0);
    await Promise.all([a.close(), b.close()]);
  });

  it("push copies the frame, so the caller's buffer can be reused at once", async () => {
    const detector = await createDetector("test-pattern", { simulateWorkMs: 30 });
    const f = frame(0, 9);
    const answer = detector.pushVideo(f);
    (f.data as Buffer).fill(0); // the detector has not looked yet
    expect(await answer).toEqual([{ kind: "marker", at: 0, data: { value: 9 } }]);
    await detector.close();
  });

  it("pushBorrowed reads the caller's buffer in place", async () => {
    const detector = await createDetector("test-pattern");
    expect(await detector.pushVideoBorrowed(frame(2, 77, "rgb24"))).toEqual([{ kind: "marker", at: 2, data: { value: 77 } }]);
    // A view into a larger buffer works too: offset and length are honoured.
    const f = frame(3, 78, "rgb24");
    const big = Buffer.alloc(f.data.length + 64);
    big.set(f.data, 32);
    expect(await detector.pushVideoBorrowed({ ...f, data: big.subarray(32, 32 + f.data.length) })).toEqual([
      { kind: "marker", at: 3, data: { value: 78 } },
    ]);
    await detector.close();
  });

  it("does its work off the event loop", async () => {
    const detector = await createDetector("test-pattern", { simulateWorkMs: 300 });
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 10);
    const started = performance.now();
    const answer = detector.pushVideo(frame(0, 1));
    const handedOver = performance.now() - started;
    await answer;
    clearInterval(timer);
    expect(handedOver).toBeLessThan(50);
    expect(performance.now() - started).toBeGreaterThanOrEqual(295);
    // A blocked loop would have run the timer once at most.
    expect(ticks).toBeGreaterThan(15);
    await detector.close();
  });

  it("refuses frames beyond its queue instead of holding them", async () => {
    const detector = await createDetector("test-pattern", { simulateWorkMs: 100 }, { maxQueued: 1 });
    const results = await Promise.allSettled([0, 1, 2, 3, 4, 5].map((i) => detector.pushVideo(frame(i, undefined))));
    const busy = results.filter((r) => r.status === "rejected" && (r.reason as { code?: string }).code === "BUSY");
    expect(results[0]?.status).toBe("fulfilled");
    expect(busy.length).toBeGreaterThanOrEqual(3);
    expect((busy[0] as PromiseRejectedResult).reason.message).toBe(
      "the detector is busy: 1 pushes are already waiting (await each push, or drop frames)",
    );
    await detector.close();
  });

  it("reports bad input as errors with a code", async () => {
    await expect(createDetector("smash")).rejects.toMatchObject({
      name: "VisionError",
      code: "DETECTOR",
      message: 'no detector is registered for module "smash" (registered: test-pattern)',
    });
    await expect(createDetector("test-pattern", { nope: true })).rejects.toMatchObject({
      code: "DETECTOR",
      message: 'test-pattern: unknown option "nope"',
    });
    const detector = await createDetector("test-pattern");
    await expect(detector.pushVideo({ ...frame(0, 1), width: 640 })).rejects.toMatchObject({
      code: "DETECTOR",
      message: "frame data is 57600 bytes, but 640x180 Gray8 needs 115200",
    });
    await expect(detector.pushVideo({ ...frame(0, 1), format: "yuv" as PixelFormat })).rejects.toMatchObject({
      code: "NATIVE",
      message: 'unknown pixel format "yuv" (gray8, rgb24 or rgba)',
    });
    // The detector is still usable after a refused frame.
    expect(await detector.pushVideo(frame(1, 4))).toHaveLength(1);
    await detector.close();
  });

  it("close waits for frames in flight, and a closed detector says so", async () => {
    const detector = await createDetector("test-pattern", { simulateWorkMs: 20 });
    const pending = [detector.pushVideo(frame(0, 1)), detector.pushVideo(frame(1, 2))];
    const closed = detector.close();
    expect(await closed).toEqual([]);
    expect((await Promise.all(pending)).map((seen) => seen.length)).toEqual([1, 1]);
    await expect(detector.pushVideo(frame(2, 3))).rejects.toMatchObject({ code: "CLOSED" });
    expect(await detector.close()).toEqual([]);
  });

  it("survives a panic in the detector: that feed fails, the process and other feeds do not", async () => {
    process.env.SC_VISION_ALLOW_FAULTS = "1";
    try {
      const broken = await createDetector("test-pattern", { fault: { kind: "panic", atFrame: 1 } });
      const healthy = await createDetector("test-pattern");
      expect(await broken.pushVideo(frame(0, 1))).toHaveLength(1);
      await expect(broken.pushVideo(frame(1, 2))).rejects.toMatchObject({
        code: "PANICKED",
        message: "the detector panicked: deliberate panic (fault injection)",
      });
      await expect(broken.pushVideo(frame(2, 3))).rejects.toMatchObject({ code: "PANICKED" });
      expect(await healthy.pushVideo(frame(0, 8))).toEqual([{ kind: "marker", at: 0, data: { value: 8 } }]);
      await sleep(10);
      await healthy.close();
    } finally {
      delete process.env.SC_VISION_ALLOW_FAULTS;
    }
  });

  it("refuses fault injection unless the process allows it", async () => {
    delete process.env.SC_VISION_ALLOW_FAULTS;
    await expect(createDetector("test-pattern", { fault: { kind: "segfault", atFrame: 0 } })).rejects.toMatchObject({
      code: "DETECTOR",
      message: "test-pattern: fault injection is off (start the process with SC_VISION_ALLOW_FAULTS=1)",
    });
  });
});
