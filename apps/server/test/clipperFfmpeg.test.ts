/**
 * The clipper against the real ffmpeg, on small generated recordings.
 *
 * The "game" changes colour every second and hums at 440 Hz; microphones hum
 * at other pitches. So a clip's first frame tells where it was cut, a pixel
 * tells what was drawn there, and the pitches tell which sound went in.
 */
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { lastLine, parseProbe } from "@smash-clips/clipper";
import { makeClipperFfmpeg } from "../src/clipper/ClipperFfmpeg.ts";
import { fallbackCanvas } from "@smash-clips/clipper";
import {
  frame,
  makeTone,
  makeVideo,
  probe,
  sameColour,
  samples,
  timelineColours,
  toneLevel,
  type Rgb,
} from "@smash-clips/clipper/testing";
import { ClipRenderError, type RenderRequest } from "../src/services/Clipper.ts";

// ffmpeg is quick on these inputs, but the machine may be busy with other suites.
vi.setConfig({ testTimeout: 30_000 });

const GAME = { width: 320, height: 180 };
const FPS = 30;
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
/** The level of ffmpeg's `sine` source (amplitude 1/8) when it is in the mix. */
const TONE = 0.125;

let dir: string;
let n = 0;
const file = (name: string) => join(dir, name);
const out = () => file(`out-${n++}.mp4`);
const clipper = makeClipperFfmpeg();
const render = (request: RenderRequest) => Effect.runPromise(clipper.render(request));
const game = (offset = 0) => ({ source: file("game.mp4"), offset, ...GAME });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "clipper-"));
  await Promise.all([
    makeVideo(file("game.mp4"), { ...GAME, fps: FPS, colours: timelineColours, toneHz: 440 }),
    makeVideo(file("white.mp4"), { width: 160, height: 120, fps: FPS, colours: [WHITE, WHITE, WHITE, WHITE] }),
    // Microphones at another sample rate than the game, as real ones may be.
    makeTone(file("mic880.m4a"), { hz: 880, seconds: 6, sampleRate: 44100 }),
    makeTone(file("mic1320.m4a"), { hz: 1320, seconds: 6, sampleRate: 44100 }),
  ]);
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("ClipperFfmpeg", () => {
  it("renders the requested length as H.264 and AAC, and reports what it made", async () => {
    const outputPath = out();
    const result = await render({ start: 1, end: 3.5, game: game(), cams: [], audio: [game()], outputPath });

    const probed = await probe(outputPath);
    const video = probed.streams.find((stream) => stream.codec_type === "video")!;
    const audio = probed.streams.find((stream) => stream.codec_type === "audio")!;
    expect(video.codec_name).toBe("h264");
    expect(audio.codec_name).toBe("aac");
    expect(Math.abs(probed.duration - 2.5)).toBeLessThanOrEqual(1 / FPS);
    expect(Number(video.nb_frames)).toBe(2.5 * FPS);
    expect(result).toEqual({
      duration: probed.duration,
      width: video.width,
      height: video.height,
      sizeBytes: statSync(outputPath).size,
    });
    expect({ width: result.width, height: result.height }).toEqual(GAME);
  });

  it("cuts on the exact frame, not on a keyframe", async () => {
    // The source's only keyframe is at 0. Its colour changes from [2] to [3]
    // at 3.0 s. Starting half a frame before the last frame of [2]:
    const one = out();
    await render({ start: 3 - 1.5 / FPS, end: 4, game: game(), cams: [], audio: [], outputPath: one });
    expect(sameColour((await frame(one, 0, GAME)).at(160, 90), timelineColours[2]!)).toBe(true);
    expect(sameColour((await frame(one, 1, GAME)).at(160, 90), timelineColours[3]!)).toBe(true);
    // One frame later, the clip opens on [3].
    const two = out();
    await render({ start: 3 - 0.5 / FPS, end: 4, game: game(), cams: [], audio: [], outputPath: two });
    expect(sameColour((await frame(two, 0, GAME)).at(160, 90), timelineColours[3]!)).toBe(true);
  });

  it("draws a camera exactly where its placement says", async () => {
    const outputPath = out();
    await render({
      start: 0,
      end: 0.5,
      game: game(),
      // A quarter of the frame wide, so 80 px; the 4:3 camera is then 60 px tall.
      cams: [{ source: file("white.mp4"), offset: 0, x: 0.25, y: 0.5, w: 0.25 }],
      audio: [],
      outputPath,
    });
    const picture = await frame(outputPath, 3, GAME);
    const red = timelineColours[0]!;
    // Expected box: x 80..159, y 90..149. Samples sit 4 px from each edge,
    // clear of the colour smear that video compression leaves on an edge.
    for (const [x, y] of [[84, 94], [155, 94], [84, 145], [155, 145], [120, 120]] as const) {
      expect(sameColour(picture.at(x, y), WHITE), `inside at ${x},${y}`).toBe(true);
    }
    for (const [x, y] of [[75, 120], [164, 120], [120, 85], [120, 154], [10, 10]] as const) {
      expect(sameColour(picture.at(x, y), red), `outside at ${x},${y}`).toBe(true);
    }
  });

  it("lets a camera hang off the edge of the frame", async () => {
    const outputPath = out();
    await render({
      start: 0,
      end: 0.5,
      game: game(),
      cams: [{ source: file("white.mp4"), offset: 0, x: -0.125, y: 0, w: 0.25 }],
      audio: [],
      outputPath,
    });
    const picture = await frame(outputPath, 3, GAME);
    // Box: x -40..39, y 0..59.
    expect(sameColour(picture.at(2, 30), WHITE)).toBe(true);
    expect(sameColour(picture.at(35, 30), WHITE)).toBe(true);
    expect(sameColour(picture.at(45, 30), timelineColours[0]!)).toBe(true);
  });

  it("makes an odd game size even", async () => {
    const outputPath = out();
    const result = await render({ start: 0, end: 0.5, game: { ...game(), width: 319, height: 179 }, cams: [], audio: [], outputPath });
    expect({ width: result.width, height: result.height }).toEqual({ width: 318, height: 178 });
  });

  it("shifts a picture track by its offset, either way", async () => {
    // Track time = session time - offset.
    const later = out();
    await render({ start: 3.5, end: 4, game: game(2), cams: [], audio: [], outputPath: later });
    expect(sameColour((await frame(later, 0, GAME)).at(160, 90), timelineColours[1]!)).toBe(true);

    const earlier = out();
    await render({ start: 1.5, end: 2, game: game(-2), cams: [], audio: [], outputPath: earlier });
    expect(sameColour((await frame(earlier, 0, GAME)).at(160, 90), timelineColours[3]!)).toBe(true);
  });

  it("puts cameras on a black frame when there is no game, and shows a late camera once it begins", async () => {
    const outputPath = out();
    // The camera (the colour-changing recording) begins 2 s into the session;
    // the clip runs from 1 s to 3.5 s. So: 1 s of black, then the camera's
    // first colour, then its second from 2 s into the clip.
    const result = await render({
      start: 1,
      end: 3.5,
      cams: [{ source: file("game.mp4"), offset: 2, x: 0.5, y: 0, w: 0.5 }],
      audio: [],
      outputPath,
    });
    const size = { width: fallbackCanvas.width, height: fallbackCanvas.height };
    expect({ width: result.width, height: result.height }).toEqual(size);
    expect(Math.abs(result.duration - 2.5)).toBeLessThanOrEqual(1 / FPS);
    // The camera's box is the top-right quarter: x 960..1919, y 0..539.
    const inBox = [1440, 270] as const;
    const before = await frame(outputPath, 0.5 * FPS, size);
    expect(sameColour(before.at(...inBox), BLACK)).toBe(true);
    const first = await frame(outputPath, 1.5 * FPS, size);
    expect(sameColour(first.at(...inBox), timelineColours[0]!)).toBe(true);
    expect(sameColour(first.at(480, 270), BLACK)).toBe(true);
    expect(sameColour(first.at(1440, 810), BLACK)).toBe(true);
    const second = await frame(outputPath, 2.5 * FPS - 6, size);
    expect(sameColour(second.at(...inBox), timelineColours[1]!)).toBe(true);
  });

  it("shifts an audio track by its offset", async () => {
    const outputPath = out();
    // The microphone begins 1 s into the session, so a clip of 0 s to 2 s is
    // silent for its first second.
    await render({ start: 0, end: 2, game: game(), cams: [], audio: [{ source: file("mic880.m4a"), offset: 1 }], outputPath });
    const pcm = await samples(outputPath);
    expect(toneLevel(pcm, 880, 0.1, 0.9)).toBeLessThan(0.01);
    expect(toneLevel(pcm, 880, 1.1, 1.9)).toBeGreaterThan(TONE * 0.7);
  });

  it("mixes only the chosen audio, each track at its recorded volume", async () => {
    const mixed = out();
    await render({
      start: 1,
      end: 2.5,
      game: game(),
      cams: [],
      audio: [game(), { source: file("mic1320.m4a"), offset: 0 }],
      outputPath: mixed,
    });
    const both = await samples(mixed);
    // Present, and not turned down to make room for each other.
    expect(toneLevel(both, 440)).toBeGreaterThan(TONE * 0.8);
    expect(toneLevel(both, 1320)).toBeGreaterThan(TONE * 0.8);
    expect(toneLevel(both, 880)).toBeLessThan(0.01);

    // A microphone alone: the game is seen but not heard.
    const alone = out();
    await render({ start: 1, end: 2.5, game: game(), cams: [], audio: [{ source: file("mic880.m4a"), offset: 0 }], outputPath: alone });
    const mic = await samples(alone);
    expect(toneLevel(mic, 880)).toBeGreaterThan(TONE * 0.8);
    expect(toneLevel(mic, 440)).toBeLessThan(0.01);
    expect(toneLevel(mic, 1320)).toBeLessThan(0.01);
  });

  it("leaves the sound out altogether when no audio is chosen", async () => {
    const outputPath = out();
    await render({ start: 0, end: 0.5, game: game(), cams: [], audio: [], outputPath });
    expect((await probe(outputPath)).streams.map((stream) => stream.codec_type)).toEqual(["video"]);
  });

  it("fails with ffmpeg's own words when an input is missing", async () => {
    const exit = await Effect.runPromiseExit(
      clipper.render({ start: 0, end: 1, game: { ...game(), source: file("nowhere.mp4") }, cams: [], audio: [], outputPath: out() }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const error = Option.getOrUndefined(Cause.findErrorOption((exit as Exit.Failure<never, ClipRenderError>).cause))!;
    expect(error).toBeInstanceOf(ClipRenderError);
    expect(error.message).toMatch(/^ffmpeg failed: .*No such file or directory/);
    expect(error.detail).toContain("nowhere.mp4");
    expect(error.detail!.split("\n").length).toBeLessThanOrEqual(30);
  });

  it("fails without running ffmpeg when the request selects nothing", async () => {
    const exit = await Effect.runPromiseExit(clipper.render({ start: 0, end: 1, cams: [], audio: [], outputPath: out() }));
    const error = Option.getOrUndefined(Cause.findErrorOption((exit as Exit.Failure<never, ClipRenderError>).cause))!;
    expect(error).toBeInstanceOf(ClipRenderError);
    expect(error.message).toMatch(/Nothing selected/);
  });

  it("fails clearly when ffmpeg is not installed", async () => {
    const broken = makeClipperFfmpeg({ ffmpegPath: file("no-such-ffmpeg") });
    const exit = await Effect.runPromiseExit(broken.render({ start: 0, end: 1, game: game(), cams: [], audio: [], outputPath: out() }));
    const error = Option.getOrUndefined(Cause.findErrorOption((exit as Exit.Failure<never, ClipRenderError>).cause))!;
    expect(error.message).toMatch(/could not run .*no-such-ffmpeg/);
  });

  it("kills ffmpeg when the render is interrupted", async () => {
    // A stand-in for ffmpeg that says who it is and then would run for a minute.
    const pidFile = file("ffmpeg.pid");
    const slow = file("slow-ffmpeg.sh");
    writeFileSync(slow, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`);
    chmodSync(slow, 0o755);
    const fiber = Effect.runFork(
      makeClipperFfmpeg({ ffmpegPath: slow }).render({ start: 0, end: 1, game: game(), cams: [], audio: [], outputPath: out() }),
    );
    await expect.poll(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", { timeout: 5000 }).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();

    await Effect.runPromise(Fiber.interrupt(fiber));
    // Signal 0 only asks whether the process exists. Interruption has waited for it to go.
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });
});

describe("reading ffprobe's answer", () => {
  it("takes the length from the file and the size from the picture stream", () => {
    const json = JSON.stringify({
      format: { duration: "2.533" },
      streams: [{ codec_type: "audio" }, { codec_type: "video", width: 1280, height: 720 }],
    });
    expect(parseProbe(json)).toEqual({ duration: 2.533, width: 1280, height: 720 });
  });

  it("gives a sound-only file a 0 x 0 picture", () => {
    expect(parseProbe(JSON.stringify({ format: { duration: "4" }, streams: [{ codec_type: "audio" }] }))).toEqual({
      duration: 4,
      width: 0,
      height: 0,
    });
  });

  it("rejects output that describes no media", () => {
    expect(parseProbe("")).toBeUndefined();
    expect(parseProbe("{}")).toBeUndefined();
    expect(parseProbe("null")).toBeUndefined();
    expect(parseProbe(JSON.stringify({ format: { duration: "N/A" }, streams: [] }))).toBeUndefined();
  });

  it("picks the last line that says something", () => {
    expect(lastLine("first\nError opening input\n  \n")).toBe("Error opening input");
    expect(lastLine("")).toBeUndefined();
  });
});
