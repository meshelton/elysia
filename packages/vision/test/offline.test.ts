// The offline pass over generated recordings, with real ffmpeg and the real
// addon. Skipped (with the reason in the name) when either is missing.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeRecording, makeTestMedia, readAudio, readFrames } from "../src/index.ts";
import type { AnalyzeProgress, Observation } from "../src/index.ts";
import { brief, collect, hasAddon, hasFfmpeg, needs, processRunning, serveFiles } from "./helpers.ts";

const VIDEO_KINDS = ["marker", "flash", "scene-change"];
const AUDIO_KINDS = ["tone", "tone-end"];

// Four seconds at 30 frames a second. The marker counts up twice a second,
// the picture flashes from 1 s to 1.5 s and changes at 3 s; a tone sounds
// from 1 s to 1.5 s and from 2.6 s to 3.2 s.
const video = { width: 320, height: 180, rate: 30, markerEveryFrames: 15, flashes: [[1, 1.5]], sceneChanges: [3] } as const;
const audio = { tones: [[1, 1.5], [2.6, 3.2]] } as const;
const duration = 4;

const markersAt4Fps = [0, 1, 2, 3, 4, 5, 6, 7].map((value) => `marker@${value / 2}`);
const picture = [...markersAt4Fps, "flash@1", "scene-change@1", "scene-change@1.5", "scene-change@3"].sort();
const tones = ["tone@1", "tone-end@1.5", "tone@2.6", "tone-end@3.2"];

describe.skipIf(!hasAddon || !hasFfmpeg)(`the offline pass${needs({ ffmpeg: true })}`, () => {
  let dir: string;
  let exact: string; // H.264 with uncompressed sound: exact times
  let camera: string; // H.264 and AAC in MP4
  let screen: string; // VP8 in WebM, no sound
  let voice: string; // Opus in OGG, no picture: how LiveKit records sound
  let server: Awaited<ReturnType<typeof serveFiles>>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sc-vision-test-"));
    exact = join(dir, "exact.mkv");
    camera = join(dir, "camera.mp4");
    screen = join(dir, "screen.webm");
    voice = join(dir, "voice.ogg");
    await Promise.all([
      makeTestMedia(exact, { duration, video, audio }),
      makeTestMedia(camera, { duration, video, audio: { ...audio, noise: true } }),
      makeTestMedia(screen, { duration, video }),
      makeTestMedia(voice, { duration, audio: { ...audio, noise: true } }),
    ]);
    server = await serveFiles({ "/camera.mp4": camera });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("sees and hears a recording at the times things happen", async () => {
    const seen = await collect(analyzeRecording({ source: exact, moduleId: "test-pattern" }));
    expect(brief(seen, VIDEO_KINDS).sort()).toEqual(picture);
    expect(brief(seen, AUDIO_KINDS)).toEqual(tones);
    expect(seen.find((o) => o.kind === "marker" && o.at === 2.5)?.data).toEqual({ value: 5 });
    // Picture and sound arrive in step: nothing is reported more than one
    // run of sound (a tenth of a second) out of order.
    for (let i = 1; i < seen.length; i++) expect(seen[i]!.at).toBeGreaterThanOrEqual(seen[i - 1]!.at - 0.1);
  });

  it("gives the detector the rate, size, format and region it asked for", async () => {
    const seen = await collect(
      analyzeRecording({
        source: camera,
        moduleId: "test-pattern",
        // The top half of the picture, at 30 frames a second: the marker row
        // is then twice as tall and still read, and every source frame is looked at.
        detectorOptions: {
          audio: false,
          video: { fps: 30, width: 640, height: 180, format: "rgb24", region: { x: 0, y: 0, width: 1, height: 0.5 } },
        },
      }),
    );
    expect(brief(seen, ["marker"])).toEqual(markersAt4Fps);
    expect(brief(seen, ["flash"])).toEqual(["flash@1"]);
  });

  it("lets the caller choose another frame rate, and a part of the recording", async () => {
    const progress: AnalyzeProgress[] = [];
    const seen = await collect(
      analyzeRecording({
        source: exact,
        moduleId: "test-pattern",
        fps: 10,
        start: 2,
        end: 3.5,
        onProgress: (p) => progress.push(p),
      }),
    );
    expect(brief(seen, ["marker"])).toEqual(["marker@2", "marker@2.5", "marker@3"]);
    expect(brief(seen, AUDIO_KINDS)).toEqual(["tone@2.6", "tone-end@3.2"]);
    const last = progress.at(-1)!;
    expect(last.frames).toBe(15);
    expect(last.audioSeconds).toBeCloseTo(1.5, 2);
  });

  it("reads lossy sound (AAC, and Opus from its own file) to within two hundredths of a second", async () => {
    for (const options of [{ source: camera }, { source: screen, audioSource: voice }]) {
      const seen = await collect(analyzeRecording({ ...options, moduleId: "test-pattern" }));
      expect(brief(seen, VIDEO_KINDS).sort()).toEqual(picture);
      const heard = seen.filter((o) => AUDIO_KINDS.includes(o.kind));
      expect(heard.map((o) => o.kind)).toEqual(["tone", "tone-end", "tone", "tone-end"]);
      [1, 1.5, 2.6, 3.2].forEach((at, i) => expect(Math.abs(heard[i]!.at - at)).toBeLessThanOrEqual(0.02 + 1e-9));
    }
  });

  it("runs a sound-only detector without decoding any picture, and a picture-only one without sound", async () => {
    const heard = await collect(analyzeRecording({ source: voice, moduleId: "test-pattern", detectorOptions: { video: false } }));
    expect(heard.map((o) => o.kind)).toEqual(["tone", "tone-end", "tone", "tone-end"]);
    const seen = await collect(analyzeRecording({ source: screen, moduleId: "test-pattern", detectorOptions: { audio: false } }));
    expect(brief(seen).sort()).toEqual(picture);
  });

  it("reads a recording from a link, as a presigned bucket link is", async () => {
    const before = server.requests();
    const seen = await collect(analyzeRecording({ source: `${server.url}/camera.mp4`, moduleId: "test-pattern" }));
    expect(brief(seen, VIDEO_KINDS).sort()).toEqual(picture);
    expect(brief(seen, ["tone"])).toHaveLength(2);
    expect(server.requests()).toBeGreaterThan(before);
  });

  it("delivers frames and sound with the right sizes and times", async () => {
    const frames: Array<[number, number]> = [];
    for await (const frame of readFrames({ source: camera, fps: 2, format: "gray8", scale: { width: 64, height: 36 }, end: 2 })) {
      frames.push([frame.at, frame.data.length]);
    }
    expect(frames).toEqual([[0, 2304], [0.5, 2304], [1, 2304], [1.5, 2304]]);
    // With no size asked for, frames have the recording's own.
    for await (const frame of readFrames({ source: camera, fps: 1, end: 1 })) expect([frame.width, frame.height, frame.data.length]).toEqual([320, 180, 172800]);

    const chunks: Array<[number, number]> = [];
    for await (const chunk of readAudio({ source: exact, sampleRate: 8000, chunkSeconds: 0.5, start: 3 })) chunks.push([chunk.at, chunk.samples.length]);
    // The resampler may come up a sample short at the very end.
    expect(chunks.map(([at]) => at)).toEqual([3, 3.5]);
    expect(chunks[0]![1]).toBe(4000);
    expect(chunks[1]![1]).toBeGreaterThan(3990);
  });

  it("does not read ahead of a slow consumer", async () => {
    let frames = 0;
    const observations = analyzeRecording({
      source: camera,
      moduleId: "test-pattern",
      detectorOptions: { audio: false },
      fps: 30,
      onProgress: (p) => (frames = p.frames),
    });
    const first = await observations.next();
    expect((first.value as Observation).kind).toBe("marker");
    await sleep(400);
    // 120 frames are there to read; only the first has been handed over.
    expect(frames).toBe(1);
    await observations.return();
    expect(processRunning(camera)).toBe(false);
  });

  it("stops ffmpeg when the consumer stops or the signal is aborted", async () => {
    for await (const _ of analyzeRecording({ source: exact, moduleId: "test-pattern", detectorOptions: { simulateWorkMs: 20 } })) break;
    expect(processRunning(exact)).toBe(false);

    const abort = new AbortController();
    const running = collect(
      analyzeRecording({ source: exact, moduleId: "test-pattern", detectorOptions: { simulateWorkMs: 50 }, signal: abort.signal }),
    );
    await sleep(300);
    expect(processRunning(exact)).toBe(true);
    abort.abort(new Error("the session was deleted"));
    await expect(running).rejects.toThrow("the session was deleted");
    expect(processRunning(exact)).toBe(false);
  });

  it("reports what ffmpeg said when a recording cannot be read", async () => {
    const missing = join(dir, "missing.mp4");
    await expect(collect(analyzeRecording({ source: missing, moduleId: "test-pattern" }))).rejects.toMatchObject({
      name: "FfmpegFailed",
      message: expect.stringContaining("No such file or directory"),
    });
    await expect(collect(analyzeRecording({ source: `${server.url}/missing`, moduleId: "test-pattern" }))).rejects.toMatchObject({
      name: "FfmpegFailed",
      message: expect.stringContaining("404"),
    });
    // A detector that wants sound, on a recording that has none.
    await expect(collect(analyzeRecording({ source: screen, moduleId: "test-pattern" }))).rejects.toMatchObject({
      name: "FfmpegFailed",
      message: expect.stringMatching(/matches no streams/i),
    });
    await expect(collect(readFrames({ source: camera, fps: 4, ffmpegPath: "/nonexistent/ffmpeg", scale: { width: 8, height: 8 } }))).rejects.toThrow(
      "Could not run /nonexistent/ffmpeg",
    );
    expect(processRunning(dir)).toBe(false);
  });
});
