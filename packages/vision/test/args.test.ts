// Runs everywhere: nothing here needs the native addon or ffmpeg.
import { afterEach, describe, expect, it } from "vitest";
import {
  audioArgs,
  BUILD_COMMAND,
  createDetector,
  frameArgs,
  startVisionWorker,
  testAudioGraph,
  testVideoGraph,
  VisionAddonMissing,
} from "../src/index.ts";
import { collect } from "./helpers.ts";

describe("ffmpeg arguments for reading frames and sound", () => {
  it("keeps the asked frame rate from time 0 and writes raw pixels to the pipe", () => {
    expect(frameArgs({ source: "/tmp/game.webm", fps: 15 })).toEqual([
      "-nostdin", "-hide_banner", "-loglevel", "error",
      "-i", "/tmp/game.webm",
      "-map", "0:v:0", "-an", "-sn", "-dn",
      "-vf", "fps=fps=15:start_time=0",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ]);
  });

  it("reads the first sound stream as mono 16-bit samples, starting at time 0", () => {
    expect(audioArgs({ source: "/tmp/voice.ogg", sampleRate: 16000, start: 5, end: 65 })).toEqual([
      "-nostdin", "-hide_banner", "-loglevel", "error",
      "-ss", "5", "-t", "60",
      "-i", "/tmp/voice.ogg",
      "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-af", "aresample=16000:async=1:first_pts=0",
      "-ac", "1", "-f", "s16le", "pipe:1",
    ]);
    expect(() => audioArgs({ source: "a", sampleRate: 0 })).toThrow("sampleRate");
  });

  it("seeks, limits, cuts out a region, scales and retries a link", () => {
    const args = frameArgs({
      source: "https://bucket.example/game.webm?X-Amz-Signature=abc",
      fps: 4,
      format: "gray8",
      start: 60,
      end: 90.5,
      threads: 2,
      region: { x: 0.05, y: 0.75, width: 0.9, height: 0.25 },
      scale: { width: 860, height: 140 },
    });
    expect(args.join(" ")).toBe(
      "-nostdin -hide_banner -loglevel error -threads 2 -ss 60 -t 30.5 " +
        "-reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 5 " +
        "-i https://bucket.example/game.webm?X-Amz-Signature=abc -map 0:v:0 -an -sn -dn " +
        "-vf fps=fps=4:start_time=0,crop=iw*0.9:ih*0.25:iw*0.05:ih*0.75,scale=860:140:flags=area " +
        "-filter_threads 2 -pix_fmt gray -f rawvideo pipe:1",
    );
  });

  it("refuses values ffmpeg would misread", () => {
    expect(() => frameArgs({ source: "a", fps: 0 })).toThrow("fps must be above 0");
    expect(() => frameArgs({ source: "a", fps: 4, start: 10, end: 10 })).toThrow("end must be after start");
    expect(() => frameArgs({ source: "a", fps: 4, scale: { width: 0, height: 10 } })).toThrow("scale.width");
    expect(() => frameArgs({ source: "a", fps: 4, threads: 1.5 })).toThrow("threads");
    expect(() => frameArgs({ source: "a", fps: 4, region: { x: 0.5, y: 0, width: 0.6, height: 1 }, scale: { width: 8, height: 8 } })).toThrow(
      "region must be fractions",
    );
    expect(() => frameArgs({ source: "a", fps: 4, region: { x: 0, y: 0, width: 1, height: 0.5 } })).toThrow("region needs scale");
  });
});

describe("the test recording's filter graphs", () => {
  it("draws the marker's guard cells and one box per bit", () => {
    const graph = testVideoGraph({ width: 1280, height: 720, rate: 30, markerEveryFrames: 15 });
    expect(graph.startsWith("color=c=0x202020:size=1280x720:rate=30,drawbox=x=0:y=0:w=1280:h=40:color=black:t=fill,")).toBe(true);
    expect(graph).toContain("drawbox=x=0:y=0:w=40:h=40:color=white:t=fill,drawbox=x=440:y=0:w=40:h=40:color=white:t=fill");
    // Bit 7 (cell 2) changes every 15 * 128 frames; bit 0 (cell 9) every 15.
    expect(graph).toContain("drawbox=x=80:y=0:w=40:h=40:color=white:t=fill:enable='mod(floor(n/1920),2)'");
    expect(graph).toContain("drawbox=x=360:y=0:w=40:h=40:color=white:t=fill:enable='mod(floor(n/15),2)'");
  });

  it("plays the tone in the ranges asked for", () => {
    expect(testAudioGraph({ tones: [[1, 1.5], [3, 4]] })).toBe(
      "aevalsrc=exprs='0.5*sin(2*PI*1000*t)*(gte(t,1)*lt(t,1.5)+gte(t,3)*lt(t,4))':sample_rate=48000",
    );
  });
});

describe("without the native addon", () => {
  const before = process.env.SC_VISION_ADDON;
  afterEach(() => {
    if (before === undefined) delete process.env.SC_VISION_ADDON;
    else process.env.SC_VISION_ADDON = before;
  });

  it("says what is missing and how to build it", async () => {
    process.env.SC_VISION_ADDON = "/nonexistent/sc-vision.node";
    const error = await createDetector("test-pattern").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VisionAddonMissing);
    expect((error as Error).message).toBe(
      `The vision addon has not been built (looked for /nonexistent/sc-vision.node). Build it with: ${BUILD_COMMAND}`,
    );
  });

  it("reports the same through the worker, which stays up", async () => {
    const worker = startVisionWorker({ env: { SC_VISION_ADDON: "/nonexistent/sc-vision.node" } });
    try {
      const error = await collect(worker.analyze({ source: "/tmp/x.mp4", moduleId: "test-pattern", fps: 4 }, { label: "feed 1" })).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ name: "VisionJobFailed", causeName: "VisionAddonMissing" });
      expect((error as Error).message).toContain("feed 1: The vision addon has not been built");
      expect(worker.starts).toBe(1);
    } finally {
      await worker.close();
    }
  });
});
