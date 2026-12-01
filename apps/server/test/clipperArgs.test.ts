/** The clip command's layout and timing maths, checked without running ffmpeg. */
import { describe, expect, it } from "vitest";
import {
  buildFfmpegArgs,
  camBox,
  even,
  fallbackCanvas,
  InvalidRenderRequest,
  outputSize,
  seekFor,
} from "../src/clipper/args.ts";
import type { RenderRequest } from "../src/services/Clipper.ts";

const game = { source: "game.mp4", offset: 0, width: 1920, height: 1080 };
const base: RenderRequest = { start: 10, end: 25.5, game, cams: [], audio: [], outputPath: "out.mp4" };

/** The value that follows a flag, e.g. the filter graph after -filter_complex. */
const after = (args: ReadonlyArray<string>, flag: string) => args[args.indexOf(flag) + 1];
/** Every "-ss <seek> -i <source>" pair, in input order. */
const inputs = (args: ReadonlyArray<string>) =>
  args.flatMap((arg, i) => (arg === "-i" ? [{ seek: args[i - 1], source: args[i + 1] }] : []));
const maps = (args: ReadonlyArray<string>) => args.flatMap((arg, i) => (arg === "-map" ? [args[i + 1]] : []));

describe("layout maths", () => {
  it("rounds sizes down to even numbers", () => {
    expect([even(1080), even(1081), even(719.9), even(3)]).toEqual([1080, 1080, 718, 2]);
    expect(outputSize({ game: { ...game, width: 1921, height: 1079 } })).toEqual({ width: 1920, height: 1078 });
    expect(outputSize({})).toEqual({ width: fallbackCanvas.width, height: fallbackCanvas.height });
  });

  it("turns a camera's fractions into a pixel box of even width", () => {
    const frame = { width: 1920, height: 1080 };
    expect(camBox({ x: 0.5, y: 0.25, w: 0.2 }, frame)).toEqual({ x: 960, y: 270, width: 384 });
    // 0.333 * 1920 = 639.36: the width goes down to 638, the corner rounds to the nearest pixel.
    expect(camBox({ x: 0.333, y: 0.333, w: 0.333 }, frame)).toEqual({ x: 639, y: 360, width: 638 });
    // A camera may hang off the top-left of the frame.
    expect(camBox({ x: -0.1, y: -0.05, w: 0.25 }, frame)).toEqual({ x: -192, y: -54, width: 480 });
    // Never so small that the encoder cannot scale to it.
    expect(camBox({ x: 0, y: 0, w: 0.02 }, { width: 320, height: 180 }).width).toBe(16);
    expect(Object.is(camBox({ x: -0.0001, y: 0, w: 0.5 }, frame).x, 0)).toBe(true);
  });

  it("finds where to start reading a shifted track", () => {
    expect(seekFor(10, 0)).toEqual({ seek: 10, delay: 0 });
    // The track began 4 s into the session, so session time 10 is its time 6.
    expect(seekFor(10, 4)).toEqual({ seek: 6, delay: 0 });
    // The track began 2 s before the session's time zero.
    expect(seekFor(10, -2)).toEqual({ seek: 12, delay: 0 });
    // The clip starts 3 s before the track exists: read from its start, 3 s late.
    expect(seekFor(10, 13)).toEqual({ seek: 0, delay: 3 });
  });
});

describe("buildFfmpegArgs", () => {
  it("cuts the game alone: seek before the input, exact length, H.264, no sound", () => {
    const args = buildFfmpegArgs(base);
    expect(inputs(args)).toEqual([{ seek: "10.000", source: "game.mp4" }]);
    expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
    expect(after(args, "-t")).toBe("15.500");
    expect(after(args, "-c:v")).toBe("libx264");
    expect(after(args, "-pix_fmt")).toBe("yuv420p");
    expect(args).toContain("-an");
    expect(args).not.toContain("-c:a");
    expect(args.at(-1)).toBe("out.mp4");
    expect(args.slice(-3, -1)).toEqual(["-movflags", "+faststart"]);
  });

  it("makes an odd game size even", () => {
    const args = buildFfmpegArgs({ ...base, game: { ...game, width: 1281, height: 721 } });
    expect(after(args, "-filter_complex")).toBe("[0:v:0]scale=1280:720,setsar=1[game]");
  });

  it("places each camera in its pixel box, later cameras on top", () => {
    const args = buildFfmpegArgs({
      ...base,
      cams: [
        { source: "a.mp4", offset: 0, x: 0.01, y: 0.02, w: 0.2 },
        { source: "b.mp4", offset: 0, x: 0.75, y: -0.1, w: 0.333 },
      ],
    });
    expect(after(args, "-filter_complex")!.split(";")).toEqual([
      "[0:v:0]scale=1920:1080,setsar=1[game]",
      "[1:v:0]scale=384:-2,setpts=PTS-STARTPTS+0.000/TB[c0]",
      "[game][c0]overlay=19:22:eof_action=pass[o0]",
      "[2:v:0]scale=638:-2,setpts=PTS-STARTPTS+0.000/TB[c1]",
      "[o0][c1]overlay=1440:-108:eof_action=pass[o1]",
    ]);
    expect(maps(args)).toEqual(["[o1]"]);
  });

  it("seeks every input by its own offset, and delays one the clip starts before", () => {
    const args = buildFfmpegArgs({
      ...base,
      game: { ...game, offset: 1.5 },
      cams: [
        { source: "late.mp4", offset: 12.25, x: 0, y: 0, w: 0.25 },
        { source: "early.mp4", offset: -3, x: 0, y: 0, w: 0.25 },
      ],
      audio: [
        { source: "mic.m4a", offset: 4 },
        { source: "latemic.m4a", offset: 10.5 },
      ],
    });
    expect(inputs(args)).toEqual([
      { seek: "8.500", source: "game.mp4" },
      { seek: "0.000", source: "late.mp4" },
      { seek: "13.000", source: "early.mp4" },
      { seek: "6.000", source: "mic.m4a" },
      { seek: "0.000", source: "latemic.m4a" },
    ]);
    const graph = after(args, "-filter_complex")!;
    expect(graph).toContain("[1:v:0]scale=480:-2,setpts=PTS-STARTPTS+2.250/TB[c0]");
    expect(graph).toContain("[2:v:0]scale=480:-2,setpts=PTS-STARTPTS+0.000/TB[c1]");
    expect(graph).toContain("[4:a:0]adelay=500:all=1[a1]");
    expect(graph).toContain("[3:a:0][a1]amix=inputs=2:normalize=0:duration=longest[a]");
  });

  it("shows black until a game track that starts after the clip does", () => {
    const args = buildFfmpegArgs({ ...base, start: 1, end: 5, game: { ...game, offset: 3 } });
    expect(inputs(args)).toEqual([{ seek: "0.000", source: "game.mp4" }]);
    expect(after(args, "-filter_complex")!.split(";")).toEqual([
      "color=c=black:s=1920x1080:r=30:d=4.000[bg]",
      "[0:v:0]scale=1920:1080,setsar=1,setpts=PTS-STARTPTS+2.000/TB[late]",
      "[bg][late]overlay=0:0:eof_action=pass[game]",
    ]);
  });

  it("puts cameras on a black frame when there is no game picture", () => {
    const { game: _none, ...noGame } = base;
    const args = buildFfmpegArgs({ ...noGame, cams: [{ source: "a.mp4", offset: 2, x: 0.5, y: 0.5, w: 0.5 }] });
    expect(inputs(args)).toEqual([{ seek: "8.000", source: "a.mp4" }]);
    expect(after(args, "-filter_complex")!.split(";")).toEqual([
      "color=c=black:s=1920x1080:r=30:d=15.500[bg]",
      "[0:v:0]scale=960:-2,setpts=PTS-STARTPTS+0.000/TB[c0]",
      "[bg][c0]overlay=960:540:eof_action=pass[o0]",
    ]);
    expect(maps(args)).toEqual(["[o0]"]);
    expect(after(args, "-c:v")).toBe("libx264");
  });

  it("maps one audio track directly and opens the game file once for picture and sound", () => {
    const args = buildFfmpegArgs({ ...base, audio: [{ source: "game.mp4", offset: 0 }] });
    expect(inputs(args)).toHaveLength(1);
    expect(maps(args)).toEqual(["[game]", "0:a:0"]);
    expect(after(args, "-c:a")).toBe("aac");
    expect(args).not.toContain("-an");
  });

  it("mixes several audio tracks at their recorded volume, each from its own input", () => {
    const args = buildFfmpegArgs({
      ...base,
      audio: [
        { source: "game.mp4", offset: 0 },
        { source: "mic1.m4a", offset: 0 },
        { source: "mic2.m4a", offset: 0 },
        // Listed twice by mistake: must not be mixed in twice.
        { source: "mic1.m4a", offset: 0 },
      ],
    });
    expect(inputs(args).map((input) => input.source)).toEqual(["game.mp4", "mic1.m4a", "mic2.m4a"]);
    expect(after(args, "-filter_complex")).toContain("[0:a:0][1:a:0][2:a:0]amix=inputs=3:normalize=0:duration=longest[a]");
    expect(maps(args)).toEqual(["[game]", "[a]"]);
  });

  it("makes a sound-only file when no picture is chosen", () => {
    const { game: _none, ...noGame } = base;
    const args = buildFfmpegArgs({ ...noGame, audio: [{ source: "mic.m4a", offset: 0 }] });
    expect(args).toContain("-vn");
    expect(args).not.toContain("-filter_complex");
    expect(maps(args)).toEqual(["0:a:0"]);
  });

  it("uses the given encoder settings", () => {
    const args = buildFfmpegArgs({ ...base, audio: [{ source: "m.m4a", offset: 0 }] }, { preset: "slow", crf: 17, audioBitrate: "96k" });
    expect([after(args, "-preset"), after(args, "-crf"), after(args, "-b:a")]).toEqual(["slow", "17", "96k"]);
  });

  it("refuses a clip with nothing in it or no length", () => {
    const { game: _none, ...noGame } = base;
    expect(() => buildFfmpegArgs(noGame)).toThrow(InvalidRenderRequest);
    expect(() => buildFfmpegArgs({ ...base, end: base.start })).toThrow(InvalidRenderRequest);
    expect(() => buildFfmpegArgs({ ...base, start: 30 })).toThrow(/Out point/);
    expect(() => buildFfmpegArgs({ ...base, end: Number.NaN })).toThrow(InvalidRenderRequest);
  });
});
