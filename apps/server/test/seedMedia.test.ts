// Generated media and previews, checked with real ffmpeg and ffprobe.
import * as Effect from "effect/Effect";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseFrameRate, probe, readProbe } from "../src/seed/ffmpeg.ts";
import { GAME_TONE, generateSessionMedia, micFrequency, type GeneratedMedia } from "../src/seed/generate.ts";
import { makeCameraPreview, makeGamePreview, placeAudio } from "../src/seed/previews.ts";

const exec = promisify(execFile);
const SAMPLE_RATE = 16000;

/** The file's first audio stream as mono samples at `SAMPLE_RATE`. */
const decodeAudio = async (path: string): Promise<Float32Array> => {
  const { stdout } = await exec(
    "ffmpeg",
    ["-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "f32le", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
};

/**
 * How loud one frequency is between two times, as the amplitude of a sine
 * (a Goertzel filter over a Hann window, so a nearby tone does not leak in).
 */
const loudness = (samples: Float32Array, frequency: number, from: number, to: number): number => {
  const start = Math.round(from * SAMPLE_RATE);
  const length = Math.round((to - from) * SAMPLE_RATE);
  let real = 0;
  let imaginary = 0;
  for (let n = 0; n < length; n++) {
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (length - 1));
    const value = (samples[start + n] ?? 0) * window;
    const angle = (2 * Math.PI * frequency * n) / SAMPLE_RATE;
    real += value * Math.cos(angle);
    imaginary -= value * Math.sin(angle);
  }
  // The Hann window halves a sine's measured amplitude; undo that.
  return (4 * Math.hypot(real, imaginary)) / length;
};

/** Presentation times of the video's keyframes, in order. */
const keyframeTimes = async (path: string): Promise<number[]> => {
  const { stdout } = await exec("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", path,
  ]);
  return stdout
    .trim()
    .split("\n")
    .map((line) => line.split(","))
    .filter(([, flags]) => flags?.includes("K"))
    .map(([time]) => Number(time))
    .sort((a, b) => a - b);
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const DURATION = 3;
let directory: string;
let media: GeneratedMedia;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "seed-media-test-"));
  media = await run(
    generateSessionMedia({ directory, duration: DURATION, cameras: ["Ann's cam: 100%", "Bo"], mics: ["Ann", "Bo"] }),
  );
}, 60_000);

afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("generateSessionMedia", () => {
  it("makes exactly the files it reports, and leaves nothing else behind", () => {
    const reported = [media.game.path, ...media.cameras.map((c) => c.path), ...media.mics.map((m) => m.path)];
    expect(reported.map((path) => path.slice(directory.length + 1)).sort()).toEqual(readdirSync(directory).sort());
    expect(media.cameras.map((c) => c.label)).toEqual(["Ann's cam: 100%", "Bo"]);
    expect(media.mics.map((m) => m.label)).toEqual(["Ann", "Bo"]);
  });

  it("makes a 1280x720, 30 fps game video with audio, of the requested length", async () => {
    const info = await run(probe(media.game.path));
    expect(info.video).toEqual({ codec: "h264", width: 1280, height: 720, fps: 30 });
    expect(info.audio).toHaveLength(1);
    expect(info.duration).toBeCloseTo(DURATION, 1);
    const samples = await decodeAudio(media.game.path);
    expect(loudness(samples, GAME_TONE, 0.5, 1.5)).toBeGreaterThan(0.09);
  });

  it("makes silent cameras of the requested length, sized differently from the game, each its own colour", async () => {
    for (const camera of media.cameras) {
      const info = await run(probe(camera.path));
      expect(info.video).toMatchObject({ width: 640, height: 480 });
      expect(info.audio).toEqual([]);
      expect(info.duration).toBeCloseTo(DURATION, 1);
    }
    // The colour of one pixel near a corner, away from the label.
    const corner = async (path: string) => {
      const { stdout } = await exec(
        "ffmpeg",
        ["-v", "error", "-i", path, "-frames:v", "1", "-vf", "crop=2:2:8:8", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        { encoding: "buffer" },
      );
      return [...stdout.subarray(0, 3)];
    };
    const [first, second] = await Promise.all(media.cameras.map((camera) => corner(camera.path)));
    const difference = first!.reduce((sum, value, index) => sum + Math.abs(value - second![index]!), 0);
    expect(difference).toBeGreaterThan(100);
  });

  it("makes Opus mics of the requested length, each its own pitch, beeping at the start of every second", async () => {
    expect(new Set(media.mics.map((m) => m.frequency)).size).toBe(media.mics.length);
    for (const [index, mic] of media.mics.entries()) {
      expect(mic.frequency).toBe(micFrequency(index));
      const info = await run(probe(mic.path));
      expect(info.video).toBeUndefined();
      expect(info.audio.map((a) => a.codec)).toEqual(["opus"]);
      expect(info.duration).toBeCloseTo(DURATION, 1);
      const samples = await decodeAudio(mic.path);
      for (const second of [0, 1, 2]) {
        expect(loudness(samples, mic.frequency, second + 0.03, second + 0.17)).toBeGreaterThan(0.15);
        expect(loudness(samples, mic.frequency, second + 0.4, second + 0.9)).toBeLessThan(0.01);
      }
    }
  });
});

describe("makeGamePreview", () => {
  // Mic 0 starts 0.4 s late; mic 1 started 0.3 s early.
  const LATE = 0.4;
  const EARLY = -0.3;
  let preview: string;

  beforeAll(async () => {
    preview = join(mkdtempSync(join(tmpdir(), "seed-preview-test-")), "game.mp4");
    await run(
      makeGamePreview({
        game: media.game.path,
        mics: [
          { path: media.mics[0]!.path, offset: LATE },
          { path: media.mics[1]!.path, offset: EARLY },
        ],
        output: preview,
      }),
    );
  }, 60_000);

  it("is 720p H.264 with one AAC track, as long as the game", async () => {
    const info = await run(probe(preview));
    expect(info.video).toEqual({ codec: "h264", width: 1280, height: 720, fps: 30 });
    expect(info.audio).toEqual([{ codec: "aac", channels: 2 }]);
    expect(info.duration).toBeCloseTo(DURATION, 1);
  });

  it("has a keyframe every second", async () => {
    expect(await keyframeTimes(preview)).toEqual([0, 1, 2]);
  });

  it("contains the game's tone and every mic's tone", async () => {
    const samples = await decodeAudio(preview);
    expect(loudness(samples, GAME_TONE, 0, DURATION - 0.1)).toBeGreaterThan(0.09);
    expect(loudness(samples, media.mics[0]!.frequency, 1 + LATE + 0.03, 1 + LATE + 0.17)).toBeGreaterThan(0.15);
    expect(loudness(samples, media.mics[1]!.frequency, 1 + EARLY + 0.03, 1 + EARLY + 0.17)).toBeGreaterThan(0.15);
    // A pitch nobody plays is absent, so the checks above are not just noise.
    expect(loudness(samples, 1500, 0, DURATION - 0.1)).toBeLessThan(0.01);
  });

  it("shifts each mic by its offset", async () => {
    const samples = await decodeAudio(preview);
    const [late, early] = [media.mics[0]!.frequency, media.mics[1]!.frequency];
    // Unshifted, both mics beep during the first 0.2 s of every second.
    // The late mic's first beep is at 0.4 s instead, and nothing before it.
    expect(loudness(samples, late, 0.03, 0.17)).toBeLessThan(0.01);
    expect(loudness(samples, late, LATE + 0.03, LATE + 0.17)).toBeGreaterThan(0.15);
    expect(loudness(samples, late, 1.03, 1.17)).toBeLessThan(0.01);
    // The early mic lost its first 0.3 s, so its beeps land at 0.7 s, 1.7 s.
    expect(loudness(samples, early, 0.03, 0.17)).toBeLessThan(0.01);
    expect(loudness(samples, early, 0.73, 0.87)).toBeGreaterThan(0.15);
    expect(loudness(samples, early, 1.73, 1.87)).toBeGreaterThan(0.15);
  });

  it("still has one audio track when neither the game nor a mic has sound", async () => {
    const output = join(mkdtempSync(join(tmpdir(), "seed-preview-test-")), "silent.mp4");
    // A camera file stands in for a game feed with no audio.
    await run(makeGamePreview({ game: media.cameras[0]!.path, output }));
    const info = await run(probe(output));
    expect(info.video).toMatchObject({ height: 720 });
    expect(info.audio).toEqual([{ codec: "aac", channels: 2 }]);
    expect(info.duration).toBeCloseTo(DURATION, 1);
  }, 60_000);
});

describe("makeCameraPreview", () => {
  it("is 360p H.264 with no audio, and a keyframe every second", async () => {
    const output = join(mkdtempSync(join(tmpdir(), "seed-preview-test-")), "camera.mp4");
    await run(makeCameraPreview({ camera: media.cameras[0]!.path, output }));
    const info = await run(probe(output));
    expect(info.video).toEqual({ codec: "h264", width: 480, height: 360, fps: 30 });
    expect(info.audio).toEqual([]);
    expect(await keyframeTimes(output)).toEqual([0, 1, 2]);
  }, 60_000);

  it("drops the audio of an input that has some", async () => {
    const output = join(mkdtempSync(join(tmpdir(), "seed-preview-test-")), "camera.mp4");
    await run(makeCameraPreview({ camera: media.game.path, output }));
    expect((await run(probe(output))).audio).toEqual([]);
  }, 60_000);
});

describe("ffmpeg helpers", () => {
  it("fails with the tool's own message for a file that is not there", async () => {
    const error = await run(Effect.flip(probe(join(directory, "missing.mp4"))));
    expect(error._tag).toBe("MediaToolError");
    expect(error.message).toMatch(/No such file/);
  });

  it("reads frame rates and rejects unknown ones", () => {
    expect(parseFrameRate("30/1")).toBe(30);
    expect(parseFrameRate("30000/1001")).toBeCloseTo(29.97, 2);
    expect(parseFrameRate("0/0")).toBeUndefined();
    expect(parseFrameRate(undefined)).toBeUndefined();
  });

  it("says what a probe result lacks", () => {
    expect(readProbe({ streams: [] })).toBe("no duration");
    expect(readProbe({ format: { duration: "1.5" }, streams: [{ codec_type: "video", codec_name: "h264" }] })).toMatch(
      /size or frame rate/,
    );
    expect(readProbe({ format: { duration: "1.5" }, streams: [{ codec_type: "audio", codec_name: "opus", channels: 1 }] })).toEqual({
      duration: 1.5,
      video: undefined,
      audio: [{ codec: "opus", channels: 1 }],
    });
  });

  it("delays a late track, trims an early one, and leaves one on time alone", () => {
    expect(placeAudio("[1:a:0]", 0.4, "[m]")).toMatch(/,adelay=delays=400:all=1\[m\]$/);
    expect(placeAudio("[1:a:0]", -0.3, "[m]")).toMatch(/,atrim=start=0\.3,asetpts=PTS-STARTPTS\[m\]$/);
    expect(placeAudio("[1:a:0]", 0, "[m]")).not.toMatch(/adelay|atrim/);
  });
});
