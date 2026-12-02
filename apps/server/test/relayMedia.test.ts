/**
 * The relay's recordings against the real ffmpeg and ffprobe, on small
 * generated files shaped like the relay's (`src/testing/relayMedia.ts`).
 *
 * Two kinds of file come from the relay:
 *
 * - the per-track files assembly reads, `raw/<room>/files/<track>.mp4`:
 *   H.264 or Opus in fragmented MP4. `relay.ts` does not say what the
 *   timestamps inside are, so everything that reads them (measuring,
 *   previews, the clipper) is tested on both shapes: starting at zero, and
 *   carrying Unix time, which is the case the spike found ffmpeg can
 *   mishandle;
 * - the live pieces, `live/<room>/<track>/<part>/0000n.m4s` with their
 *   index, which always carry Unix time, and from which a stretch of the
 *   night is cut while it is still going.
 *
 * The "game" changes colour every second, so a frame's colour tells where a
 * cut landed, and each sound is a tone of its own pitch, so the pitches tell
 * which sound is where.
 */
import { buildFfmpegArgs } from "@smash-clips/clipper";
import { frame, probe, sameColour, samples, timelineColours, toneLevel, type Rgb } from "@smash-clips/clipper/testing";
import { livePiecesInRange, newId, relayKeys, relayRunAt, type RelayLivePiece, type RelaySource, type RelayTrackFacts } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ffmpegMediaTools, probeRecording } from "../src/assembly/media.ts";
import { makeClipperFfmpeg } from "../src/clipper/ClipperFfmpeg.ts";
import { cutLiveRange, readLiveIndex, readLiveTracks, readObject } from "../src/relay/liveCut.ts";
import {
  baseSecondsFor,
  joinPieces,
  LIVE_CUT_FRAME,
  liveRangeArgs,
  liveSourceFor,
  movedEarlier,
  piecesByPart,
  withoutInit,
} from "../src/relay/livePieces.ts";
import { lengthOf, readProbe } from "../src/seed/ffmpeg.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";
import { boxesOf, makeRelayAudio, makeRelayVideo, writeLivePart, writeLiveTrack } from "../src/testing/relayMedia.ts";

vi.setConfig({ testTimeout: 60_000 });

/** A night in late 2026, in whole Unix seconds: the size of timestamp the relay's recorders write. */
const NIGHT = 1_796_169_600;
const GAME = { width: 320, height: 180 };
const BLACK: Rgb = [0, 0, 0];
/** The level of ffmpeg's `sine` source (amplitude 1/8) when it is in a mix. */
const TONE = 0.125;

let dir: string;
let n = 0;
const file = (name: string) => join(dir, name);
const out = () => file(`out-${n++}.mp4`);
const colourAt = async (path: string, frameNumber: number, size = GAME): Promise<Rgb> =>
  (await frame(path, frameNumber, size)).at(Math.floor(size.width / 2), Math.floor(size.height / 2));

/** The two shapes of a per-track file's timestamps. */
const shapes = [
  { name: "starting at zero", suffix: "0", unixSeconds: undefined as number | undefined },
  { name: "carrying Unix time", suffix: "U", unixSeconds: NIGHT },
];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "relay-media-"));
  await Promise.all(
    shapes.flatMap(({ suffix, unixSeconds }) => [
      makeRelayVideo(file(`game${suffix}.mp4`), { ...GAME, colours: timelineColours, ...(unixSeconds === undefined ? {} : { unixSeconds }) }),
      // The game's sound and a microphone, which started 2 s after the game.
      makeRelayAudio(file(`gameAudio${suffix}.mp4`), { hz: 440, seconds: 6, ...(unixSeconds === undefined ? {} : { unixSeconds }) }),
      makeRelayAudio(file(`mic${suffix}.mp4`), { hz: 880, seconds: 3, ...(unixSeconds === undefined ? {} : { unixSeconds: unixSeconds + 2 }) }),
    ]),
  );
}, 120_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// The per-track files: measuring, previews, clips
// ---------------------------------------------------------------------------

describe.each(shapes)("a relay recording $name", ({ suffix }) => {
  const game = () => file(`game${suffix}.mp4`);
  const gameAudio = () => file(`gameAudio${suffix}.mp4`);
  const mic = () => file(`mic${suffix}.mp4`);

  it("is fragmented MP4 of one track, with no index at its end", () => {
    const types = boxesOf(readFileSync(game())).map((box) => box.type);
    expect(types.slice(0, 2)).toEqual(["ftyp", "moov"]);
    expect(types.filter((type) => type === "moof")).toHaveLength(6);
    expect(types).not.toContain("mfra");
  });

  it("is measured as what it is: its real length, H.264 with a size, or Opus with no picture", async () => {
    const video = await Effect.runPromise(probeRecording(game()));
    expect(video.duration).toBeCloseTo(6, 1);
    expect(video.video).toMatchObject({ codec: "h264", width: 320, height: 180 });
    expect(video.video!.fps).toBeCloseTo(30, 3);
    expect(video.audio).toEqual([]);
    // Sound arrives as Opus in MP4 (`audio/mp4`).
    const sound = await Effect.runPromise(probeRecording(mic()));
    expect(sound.duration).toBeCloseTo(3, 1);
    expect(sound.video).toBeUndefined();
    expect(sound.audio).toEqual([{ codec: "opus", channels: 2 }]);
  });

  it("makes a game preview of the game's length with every sound at its own offset", async () => {
    const output = out();
    await Effect.runPromise(
      ffmpegMediaTools.gamePreview({
        source: game(),
        ...GAME,
        duration: 6,
        ownAudio: false,
        // The game's sound from the start, and the microphone 2 s in.
        audio: [
          { source: gameAudio(), offset: 0 },
          { source: mic(), offset: 2 },
        ],
        output,
      }),
    );
    const probed = await probe(output);
    expect(probed.duration).toBeCloseTo(6, 1);
    expect(probed.streams.map((stream) => stream.codec_name).sort()).toEqual(["aac", "h264"]);
    // The picture is the game's, second by second.
    const size = { width: 1280, height: 720 };
    for (const second of [0, 3, 5]) expect(sameColour(await colourAt(output, second * 30 + 15, size), timelineColours[second]!)).toBe(true);
    const pcm = await samples(output);
    expect(toneLevel(pcm, 440, 0.2, 5.8)).toBeGreaterThan(TONE * 0.6);
    // The microphone is silent until its offset, there for its 3 s, and gone after.
    expect(toneLevel(pcm, 880, 0.2, 1.8)).toBeLessThan(TONE * 0.1);
    expect(toneLevel(pcm, 880, 2.2, 4.8)).toBeGreaterThan(TONE * 0.6);
    expect(toneLevel(pcm, 880, 5.2, 5.9)).toBeLessThan(TONE * 0.1);
  });

  it("makes a camera preview", async () => {
    const output = out();
    await Effect.runPromise(ffmpegMediaTools.cameraPreview({ source: game(), ...GAME, output }));
    const probed = await probe(output);
    expect(probed.duration).toBeCloseTo(6, 1);
    expect(probed.streams.map((stream) => stream.codec_name)).toEqual(["h264"]);
    expect(sameColour(await colourAt(output, 4 * 30 + 15, { width: 640, height: 360 }), timelineColours[4]!)).toBe(true);
  });

  it("is cut by the clipper to the frame, with picture and sound kept together", async () => {
    const outputPath = out();
    // On the session's timeline the game starts at 1 s and the microphone at 3 s.
    const request = {
      start: 3.5,
      end: 5.5,
      game: { source: game(), offset: 1, ...GAME },
      cams: [],
      audio: [
        { source: gameAudio(), offset: 1 },
        { source: mic(), offset: 3 },
      ],
      outputPath,
    };
    // The argument builder treats these files like any other: one seek per input, before it.
    const args = buildFfmpegArgs(request);
    expect(args.filter((arg) => arg === "-ss")).toHaveLength(3);
    expect(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 4)).toEqual(["-ss", "2.500", "-i", game()]);
    expect(args).not.toContain("-copyts");

    const result = await Effect.runPromise(makeClipperFfmpeg().render(request));
    expect(result.duration).toBeCloseTo(2, 1);
    const probed = await probe(outputPath);
    expect(probed.streams.map((stream) => stream.codec_name).sort()).toEqual(["aac", "h264"]);
    // 3.5 s on the timeline is 2.5 s into the game: its third colour, then its fourth half a second later.
    expect(sameColour(await colourAt(outputPath, 0), timelineColours[2]!)).toBe(true);
    expect(sameColour(await colourAt(outputPath, 14), timelineColours[2]!)).toBe(true);
    expect(sameColour(await colourAt(outputPath, 16), timelineColours[3]!)).toBe(true);
    expect(sameColour(await colourAt(outputPath, 59), timelineColours[4]!)).toBe(true);
    // Both sounds are there for the whole clip: neither was put seconds away from the picture.
    const pcm = await samples(outputPath);
    for (const [from, to] of [[0.1, 0.9], [1.1, 1.9]] as const) {
      expect(toneLevel(pcm, 440, from, to)).toBeGreaterThan(TONE * 0.6);
      expect(toneLevel(pcm, 880, from, to)).toBeGreaterThan(TONE * 0.6);
    }
  });

  it("is cut by the clipper when the clip starts before the track does, and after a sound has ended", async () => {
    const outputPath = out();
    // The game starts at 2 s, the clip at 1 s; the microphone ran from 0 to 3 s.
    await Effect.runPromise(
      makeClipperFfmpeg().render({
        start: 1,
        end: 5,
        game: { source: game(), offset: 2, ...GAME },
        cams: [],
        audio: [{ source: mic(), offset: 0 }],
        outputPath,
      }),
    );
    expect((await probe(outputPath)).duration).toBeCloseTo(4, 1);
    // Black until the game begins a second in, then the game from its first colour.
    expect(sameColour(await colourAt(outputPath, 15), BLACK)).toBe(true);
    expect(sameColour(await colourAt(outputPath, 45), timelineColours[0]!)).toBe(true);
    expect(sameColour(await colourAt(outputPath, 75), timelineColours[1]!)).toBe(true);
    const pcm = await samples(outputPath);
    // The microphone from 1 s into it, for the 2 s it has left.
    expect(toneLevel(pcm, 880, 0.2, 1.8)).toBeGreaterThan(TONE * 0.6);
    expect(toneLevel(pcm, 880, 2.3, 3.9)).toBeLessThan(TONE * 0.1);
  });
});

describe("a file's length from ffprobe's numbers", () => {
  it("is the duration, except where the duration is really the end of Unix-sized timestamps", () => {
    expect(lengthOf(12, 0)).toBe(12);
    expect(lengthOf(12, Number.NaN)).toBe(12);
    // A recording that started an hour into its own clock is still its duration long.
    expect(lengthOf(7200, 3600)).toBe(7200);
    expect(lengthOf(NIGHT + 12.5, NIGHT)).toBe(12.5);
    expect(readProbe({ format: { duration: String(NIGHT + 12), start_time: String(NIGHT) }, streams: [] })).toMatchObject({ duration: 12 });
    expect(readProbe({ format: { duration: "12.000" }, streams: [] })).toMatchObject({ duration: 12 });
  });
});

// ---------------------------------------------------------------------------
// The live pieces
// ---------------------------------------------------------------------------

const room = newId();
const run = relayRunAt(NIGHT * 1000);
const facts = (source: RelaySource, startedAtMs: number, extra: Partial<RelayTrackFacts> = {}): RelayTrackFacts => ({
  id: newId(),
  room,
  peerId: "u-mel",
  ownerUserId: "u-mel",
  ownerName: "Mel",
  source,
  origin: "device",
  label: "Mel",
  startedAtMs,
  codec: source === "camera" || source === "game" ? { mimeType: "video/H264", clockRate: 90000 } : { mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  simulcastLayers: 1,
  run,
  ...extra,
});

const piece = (trackId: string, part: number, number: number, ptsSeconds: number, seconds = 2): RelayLivePiece => ({
  key: relayKeys.livePiece(room, trackId, part, number),
  init: false,
  pts: ptsSeconds * 1e9,
  duration: seconds * 1e9,
  bytes: 1,
});

describe("liveSourceFor", () => {
  const game = facts("game", NIGHT * 1000);
  const mic = facts("mic", NIGHT * 1000 + 500);
  const camera = facts("camera", NIGHT * 1000);
  const range = { fromMs: (NIGHT + 10) * 1000, toMs: (NIGHT + 20) * 1000 };
  const pieces = (trackId: string, untilSeconds: number) =>
    Array.from({ length: untilSeconds / 2 }, (_, index) => piece(trackId, 1, index + 1, NIGHT + index * 2));

  it("is not ready while a track's pieces have not reached the range's end", () => {
    const indexes = new Map([
      [game.id, { pieces: pieces(game.id, 24) }],
      [mic.id, { pieces: pieces(mic.id, 16) }],
    ]);
    expect(liveSourceFor({ tracks: [game, mic], indexes, ...range, nowMs: (NIGHT + 24) * 1000 })).toEqual({ _tag: "NotYet" });
  });

  it("is ready once every track's pieces cover the range: the game's picture and every sound, no cameras", () => {
    const indexes = new Map([
      [game.id, { pieces: pieces(game.id, 24) }],
      [mic.id, { pieces: pieces(mic.id, 20) }],
      [camera.id, { pieces: pieces(camera.id, 4) }],
    ]);
    expect(liveSourceFor({ tracks: [mic, camera, game], indexes, ...range, nowMs: (NIGHT + 21) * 1000 })).toEqual({
      _tag: "Ready",
      tracks: [
        { trackId: game.id, media: "video" },
        { trackId: mic.id, media: "audio" },
      ],
    });
  });

  it("stops waiting for a track that has stood still: it stopped part-way, or never recorded", () => {
    const stopped = facts("game-audio", NIGHT * 1000, { origin: "screen" });
    const never = facts("mic", NIGHT * 1000);
    const indexes = new Map([
      [game.id, { pieces: pieces(game.id, 24) }],
      [stopped.id, { pieces: pieces(stopped.id, 14) }],
    ]);
    const tracks = [game, stopped, never];
    expect(liveSourceFor({ tracks, indexes, ...range, nowMs: (NIGHT + 30) * 1000 })).toEqual({ _tag: "NotYet" });
    expect(liveSourceFor({ tracks, indexes, ...range, nowMs: (NIGHT + 50) * 1000 })).toEqual({
      _tag: "Ready",
      // The sound that stopped at 14 s still has four seconds of the range; the one with no pieces has none.
      tracks: [
        { trackId: game.id, media: "video" },
        { trackId: stopped.id, media: "audio" },
      ],
    });
  });

  it("has nothing to cut without a game picture in the range, and ignores tracks that began after it", () => {
    const later = facts("game", (NIGHT + 25) * 1000);
    const indexes = new Map([[mic.id, { pieces: pieces(mic.id, 24) }]]);
    expect(liveSourceFor({ tracks: [mic, later], indexes, ...range, nowMs: (NIGHT + 21) * 1000 })).toEqual({ _tag: "Nothing" });
    expect(liveSourceFor({ tracks: [], indexes: new Map(), ...range, nowMs: (NIGHT + 21) * 1000 })).toEqual({ _tag: "Nothing" });
  });

  it("takes the first game feed that has any of the range", () => {
    const second = facts("game", NIGHT * 1000 + 1);
    const indexes = new Map([
      [game.id, { pieces: pieces(game.id, 8) }],
      [second.id, { pieces: pieces(second.id, 24) }],
    ]);
    expect(liveSourceFor({ tracks: [second, game], indexes, ...range, nowMs: (NIGHT + 60) * 1000 })).toEqual({
      _tag: "Ready",
      tracks: [{ trackId: second.id, media: "video" }],
    });
  });
});

describe("the boxes of live pieces", () => {
  it("groups a range's pieces by part, in order", () => {
    const all = [piece("t", 1, 1, NIGHT), piece("t", 1, 2, NIGHT + 2), piece("t", 2, 1, NIGHT + 6), piece("t", 2, 2, NIGHT + 8)];
    const parts = piecesByPart(all, (NIGHT + 3) * 1000, (NIGHT + 7) * 1000);
    expect(parts.map((part) => part.map((each) => each.key.split("/").slice(-2).join("/")))).toEqual([["1/00002.m4s"], ["2/00001.m4s"]]);
    expect(piecesByPart(all, (NIGHT + 20) * 1000, (NIGHT + 30) * 1000)).toEqual([]);
  });

  it("joins a part's pieces under one init, and moves its fragments by whole seconds only", async () => {
    await makeRelayVideo(file("boxes.mp4"), { ...GAME, colours: timelineColours.slice(0, 3), unixSeconds: NIGHT });
    const bucket = file("boxes-bucket");
    const pieces = writeLivePart(bucket, { room, trackId: "boxes", part: 1, file: file("boxes.mp4"), unixSeconds: NIGHT });
    expect(pieces.map((each) => each.init)).toEqual([true, false, false, false]);
    const bodies = pieces.slice(1).map((each) => readFileSync(join(bucket, each.key)));
    // Each piece is playable alone: init boxes, then one fragment.
    expect(boxesOf(bodies[1]!).map((box) => box.type)).toEqual(["ftyp", "moov", "moof", "mdat"]);
    expect(boxesOf(withoutInit(bodies[1]!)).map((box) => box.type)).toEqual(["moof", "mdat"]);
    const joined = joinPieces(bodies);
    expect(boxesOf(joined).map((box) => box.type)).toEqual(["ftyp", "moov", "moof", "mdat", "moof", "mdat", "moof", "mdat"]);
    // Joined, it is the file the pieces were cut from; moved there and back, it is unchanged.
    expect(Buffer.compare(Buffer.from(joined), readFileSync(file("boxes.mp4")))).toBe(0);
    expect(Buffer.compare(Buffer.from(movedEarlier(movedEarlier(joined, NIGHT), -NIGHT)), Buffer.from(joined))).toBe(0);
    expect(() => movedEarlier(joined, 0.5)).toThrow(/whole number/);
    // Moved back by the range's base, it starts a minute in: near zero, where ffmpeg cuts correctly.
    const base = baseSecondsFor(NIGHT * 1000 + 250);
    expect(base).toBe(NIGHT - 60);
    const moved = file("boxes-moved.mp4");
    writeFileSync(moved, movedEarlier(joined, base));
    const info = await Effect.runPromise(probeRecording(moved));
    expect(info.duration).toBeGreaterThan(2.9);
    expect(info.duration).toBeLessThan(64);
  });
});

describe("liveRangeArgs", () => {
  it("keeps the inputs' timestamps, trims each to the range, and always makes one picture and one sound", () => {
    const args = liveRangeArgs({
      inputs: [
        { path: "v1.mp4", media: "video" },
        { path: "a1.mp4", media: "audio" },
        { path: "v2.mp4", media: "video" },
      ],
      start: 62.5,
      end: 65.5,
      output: "cut.mp4",
    });
    expect(args.filter((arg) => arg === "-copyts")).toHaveLength(1);
    expect(args.indexOf("-copyts")).toBeLessThan(args.indexOf("-i"));
    const graph = args[args.indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("[0:v:0]trim=start=62.500:end=65.500,setpts=PTS-62.500/TB");
    expect(graph).toContain("[1:a:0]atrim=start=62.500:end=65.500,asetpts=PTS-62.500/TB");
    // Two parts of the picture are laid over black one after the other; the sound is mixed over silence.
    expect(graph).toContain("[v0][p0]overlay=0:0:eof_action=pass[v1]");
    expect(graph).toContain("[v1][p2]overlay=0:0:eof_action=pass[v2]");
    expect(graph).toContain("[s1][quiet]amix=inputs=2:normalize=0");
    expect(args.slice(args.indexOf("-map"), args.indexOf("-map") + 4)).toEqual(["-map", "[v2]", "-map", "[a]"]);
    expect(args.slice(args.indexOf("-t"), args.indexOf("-t") + 2)).toEqual(["-t", "3.000"]);
  });

  it("refuses a range with no length, or with no picture", () => {
    expect(() => liveRangeArgs({ inputs: [{ path: "v.mp4", media: "video" }], start: 5, end: 5, output: "o.mp4" })).toThrow(/length/);
    expect(() => liveRangeArgs({ inputs: [{ path: "a.mp4", media: "audio" }], start: 1, end: 2, output: "o.mp4" })).toThrow(/picture/);
  });
});

describe("cutting a range from the live pieces in the bucket", () => {
  const bucket = () => file("bucket");
  const game = facts("game", NIGHT * 1000, { label: "Switch", feed: "Switch" });
  const gameAudio = facts("game-audio", NIGHT * 1000, { origin: "screen", label: "Mel's screen audio" });
  const mic = facts("mic", (NIGHT + 2) * 1000);
  const camera = facts("camera", NIGHT * 1000);

  beforeAll(async () => {
    // The game's picture in two parts: seconds 0 to 6, then (the recorder restarted) 8 to 12.
    await Promise.all([
      makeRelayVideo(file("part1.mp4"), { ...GAME, colours: timelineColours, unixSeconds: NIGHT }),
      makeRelayVideo(file("part2.mp4"), { ...GAME, colours: timelineColours.slice(0, 4), unixSeconds: NIGHT + 8 }),
      makeRelayAudio(file("liveGameAudio.mp4"), { hz: 440, seconds: 12, unixSeconds: NIGHT }),
      makeRelayAudio(file("liveMic.mp4"), { hz: 880, seconds: 5, unixSeconds: NIGHT + 2 }),
      makeRelayVideo(file("liveCamera.mp4"), { width: 160, height: 120, colours: [BLACK, BLACK], unixSeconds: NIGHT }),
    ]);
    const part = (trackId: string, number: number, name: string, unixSeconds: number) =>
      writeLivePart(bucket(), { room, trackId, part: number, file: file(name), unixSeconds });
    // The game's index in files of four pieces, as a long night's is in files of 150 (D45): the reader joins them.
    writeLiveTrack(bucket(), game, [...part(game.id, 1, "part1.mp4", NIGHT), ...part(game.id, 2, "part2.mp4", NIGHT + 8)], { piecesPerFile: 4 });
    writeLiveTrack(bucket(), gameAudio, part(gameAudio.id, 1, "liveGameAudio.mp4", NIGHT));
    writeLiveTrack(bucket(), mic, part(mic.id, 1, "liveMic.mp4", NIGHT + 2), { ended: true });
    writeLiveTrack(bucket(), camera, part(camera.id, 1, "liveCamera.mp4", NIGHT));
  }, 120_000);

  it("reads the room's tracks and indexes from the contract's layout", async () => {
    const media = makeMediaStoreLocal(bucket());
    const whole = { fromMs: NIGHT * 1000, toMs: (NIGHT + 12) * 1000 };
    const found = await Effect.runPromise(readLiveTracks(media, room, whole));
    expect(found.tracks.map((track) => track.id).sort()).toEqual([game.id, gameAudio.id, mic.id, camera.id].sort());
    // The game's index is three files; the others' one each.
    const indexFiles = async (trackId: string) => (await Effect.runPromise(media.list(relayKeys.liveIndexPrefix(room, trackId)))).map((object) => object.key);
    expect(await indexFiles(game.id)).toEqual([NIGHT, NIGHT + 3, NIGHT + 8].map((seconds) => relayKeys.liveIndexFile(room, game.id, seconds * 1000)));
    expect(await indexFiles(mic.id)).toHaveLength(1);
    // Read alone, the same pieces; an index that names another track's pieces is not believed.
    expect(await Effect.runPromise(readLiveIndex(media, room, game.id, whole))).toEqual(found.indexes.get(game.id)!.pieces);
    expect(await Effect.runPromise(readLiveIndex(media, room, newId(), whole))).toEqual([]);
    const index = found.indexes.get(game.id)!;
    // Six pieces and an init in the first part, four and an init in the second.
    expect(index.pieces.filter((each) => each.init)).toHaveLength(2);
    expect(livePiecesInRange(index.pieces, (NIGHT + 4.5) * 1000, (NIGHT + 9.5) * 1000).map((each) => each.key.split("/").slice(-2).join("/"))).toEqual([
      "1/00005.m4s",
      "1/00006.m4s",
      "2/00001.m4s",
      "2/00002.m4s",
    ]);
    // A room with nothing in the bucket has no tracks; an object that is not there cannot be read.
    expect(await Effect.runPromise(readLiveTracks(media, newId(), whole))).toEqual({ tracks: [], indexes: new Map() });
    await expect(Effect.runPromise(readObject(media, "live/nothing/here.m4s"))).rejects.toThrow();
  });

  it("cuts to the frame across pieces, with the sounds kept with the picture", async () => {
    const media = makeMediaStoreLocal(bucket());
    const fromMs = (NIGHT + 2.5) * 1000;
    const toMs = (NIGHT + 5.5) * 1000;
    const source = liveSourceFor({ ...(await Effect.runPromise(readLiveTracks(media, room, { fromMs, toMs }))), fromMs, toMs, nowMs: (NIGHT + 12) * 1000 });
    expect(source).toMatchObject({ _tag: "Ready", tracks: [{ trackId: game.id }, { trackId: gameAudio.id }, { trackId: mic.id }] });
    if (source._tag !== "Ready") throw new Error("not ready");
    const outputKey = `sessions/${room}/matches/${newId()}.mp4`;
    const made = await Effect.runPromise(cutLiveRange(media, { room, tracks: source.tracks, fromMs, toMs, outputKey, tempRoot: dir }));
    expect(made).toMatchObject({ key: outputKey });
    const output = join(bucket(), outputKey);
    const probed = await probe(output);
    expect(probed.duration).toBeCloseTo(3, 1);
    expect(probed.streams.map((stream) => stream.codec_name).sort()).toEqual(["aac", "h264"]);
    // 2.5 s into the game: the third colour for half a second, then the fourth, the fifth, and half a second of the sixth.
    const size = LIVE_CUT_FRAME;
    expect(sameColour(await colourAt(output, 1, size), timelineColours[2]!)).toBe(true);
    expect(sameColour(await colourAt(output, 13, size), timelineColours[2]!)).toBe(true);
    expect(sameColour(await colourAt(output, 17, size), timelineColours[3]!)).toBe(true);
    expect(sameColour(await colourAt(output, 47, size), timelineColours[4]!)).toBe(true);
    expect(sameColour(await colourAt(output, 88, size), timelineColours[5]!)).toBe(true);
    // The game's sound and the microphone (which began half a second before the range) all the way through.
    const pcm = await samples(output);
    for (const [from, to] of [[0.1, 0.9], [2.1, 2.9]] as const) {
      expect(toneLevel(pcm, 440, from, to)).toBeGreaterThan(TONE * 0.6);
      expect(toneLevel(pcm, 880, from, to)).toBeGreaterThan(TONE * 0.6);
    }
    // No temporary files are left.
    expect(readdirSync(dir).filter((name) => name.startsWith("live-cut-"))).toEqual([]);
  });

  it("keeps time across a gap between two parts, and places a sound that starts or stops inside the range", async () => {
    const media = makeMediaStoreLocal(bucket());
    // 1 s to 10 s: the picture has a hole from 6 to 8, and the microphone runs from 2 to 7.
    const fromMs = (NIGHT + 1) * 1000;
    const toMs = (NIGHT + 10) * 1000;
    const outputKey = `sessions/${room}/matches/gap.mp4`;
    await Effect.runPromise(
      cutLiveRange(media, {
        room,
        tracks: [
          { trackId: game.id, media: "video" },
          { trackId: mic.id, media: "audio" },
        ],
        fromMs,
        toMs,
        outputKey,
        tempRoot: dir,
      }),
    );
    const output = join(bucket(), outputKey);
    expect((await probe(output)).duration).toBeCloseTo(9, 1);
    const size = LIVE_CUT_FRAME;
    // Second 1 of the first part; black in the hole; then the second part, which began at 8 s, at its own time.
    expect(sameColour(await colourAt(output, 15, size), timelineColours[1]!)).toBe(true);
    expect(sameColour(await colourAt(output, 4 * 30 + 15, size), timelineColours[5]!)).toBe(true);
    expect(sameColour(await colourAt(output, 6 * 30, size), BLACK)).toBe(true);
    expect(sameColour(await colourAt(output, 7 * 30 + 15, size), timelineColours[0]!)).toBe(true);
    expect(sameColour(await colourAt(output, 8 * 30 + 15, size), timelineColours[1]!)).toBe(true);
    const pcm = await samples(output);
    // The microphone starts a second into the cut and stops six seconds in.
    expect(toneLevel(pcm, 880, 0.1, 0.8)).toBeLessThan(TONE * 0.1);
    expect(toneLevel(pcm, 880, 1.3, 5.7)).toBeGreaterThan(TONE * 0.6);
    expect(toneLevel(pcm, 880, 6.4, 8.9)).toBeLessThan(TONE * 0.1);
  });

  it("makes nothing when no picture has any piece in the range", async () => {
    const media = makeMediaStoreLocal(bucket());
    const outputKey = `sessions/${room}/matches/none.mp4`;
    const made = await Effect.runPromise(
      cutLiveRange(media, {
        room,
        tracks: [{ trackId: game.id, media: "video" }],
        fromMs: (NIGHT + 100) * 1000,
        toMs: (NIGHT + 110) * 1000,
        outputKey,
        tempRoot: dir,
      }),
    );
    expect(made).toBeUndefined();
    expect(existsSync(join(bucket(), outputKey))).toBe(false);
  });
});
