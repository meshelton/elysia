/**
 * In-process clip rendering: from a clip id to an uploaded file and a
 * recorded outcome. The read models and commands are small fakes; the media
 * store is the local one; the clipper is the real ffmpeg in the happy path
 * and a stand-in where only the bookkeeping is under test.
 */
import { layoutPresets, newId, type AssembledTrack, type Id } from "@smash-clips/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  renderTimeLimit,
  chooseTracks,
  fileNameFor,
  makeClipRenderingInProcess,
  toRenderRequest,
} from "../src/clipper/ClipRenderingInProcess.ts";
import { buildFfmpegArgs } from "../src/clipper/args.ts";
import { makeClipperFfmpeg, redactLinks } from "../src/clipper/ClipperFfmpeg.ts";
import { frame, makeVideo, probe, timelineColours, type Rgb } from "../src/clipper/testing/media.ts";
import { Clipper, ClipRenderError, ClipRendering, type ClipperShape, type RenderRequest } from "../src/services/Clipper.ts";
import { ClipCommands, NotFound, type ClipCommandsShape, type CommandContext } from "../src/services/Commands.ts";
import { MediaStore, MediaStoreError, mediaKeys, type MediaStoreShape } from "../src/services/MediaStore.ts";
import { ReadModels, type ClipRecord, type ReadModelsShape, type SessionDetailRecord } from "../src/services/ReadModels.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";

// ffmpeg is quick on these inputs, but the machine may be busy with other suites.
vi.setConfig({ testTimeout: 30_000 });

// --- a small world: one session with a game, a camera and a silent camera ---

let dir: string;
let store: MediaStoreShape;
const sessionId = newId();
const track = (kind: AssembledTrack["kind"], extra: Partial<AssembledTrack> = {}): AssembledTrack => {
  const trackId = newId();
  return { trackId, kind, label: kind, offset: 0, original: mediaKeys.original(sessionId, trackId, "mp4"), hasAudio: true, ...extra };
};
const gameTrack = track("game", { width: 320, height: 180, fps: 30 });
const camTrack = track("camera", { width: 160, height: 120, hasAudio: false, offset: 0.5 });
const session: SessionDetailRecord = {
  id: sessionId,
  title: "Friday",
  startedAt: "2026-11-27T20:00:00.000Z",
  status: "ready",
  duration: 3,
  clipCount: 0,
  tracks: [gameTrack, camTrack],
  markers: [],
  matches: [],
  recordedTracks: [],
};
const clipOf = (overrides: Partial<ClipRecord> = {}): ClipRecord => ({
  id: newId(),
  sessionId,
  title: "Big Win! #3",
  status: "rendering",
  start: 0.5,
  end: 1.5,
  layout: { gameTrackId: gameTrack.trackId, cams: [{ trackId: camTrack.trackId, x: 0, y: 0, w: 0.25 }], audioTrackIds: [gameTrack.trackId] },
  public: false,
  createdAt: "2026-11-27T21:00:00.000Z",
  createdByUserId: "user-1",
  ...overrides,
});

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rendering-"));
  store = makeMediaStoreLocal(join(dir, "bucket"));
  const game = join(dir, "game.mp4");
  const cam = join(dir, "cam.mp4");
  await Promise.all([
    makeVideo(game, { width: 320, height: 180, colours: timelineColours.slice(0, 3), toneHz: 440 }),
    makeVideo(cam, { width: 160, height: 120, colours: timelineColours.slice(3, 6) }),
  ]);
  await Effect.runPromise(store.putFile(gameTrack.original, game));
  await Effect.runPromise(store.putFile(camTrack.original, cam));
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

// --- fakes ---

const unused = Effect.die("not used by clip rendering");

const readModelsOf = (clips: ReadonlyArray<ClipRecord>, sessions: ReadonlyArray<SessionDetailRecord> = [session]) => {
  const lookups = { clip: 0 };
  /** Lets a test make the clip appear only after some lookups, as a lagging projection would. */
  const state = { hiddenFor: 0 };
  const service: ReadModelsShape = {
    listSessions: unused,
    getSession: (id) => Effect.succeed(sessions.find((candidate) => candidate.id === id)),
    listSessionsWithStatus: () => unused,
    getMatch: () => unused,
    listClips: () => unused,
    getClip: (id) =>
      Effect.sync(() => (++lookups.clip <= state.hiddenFor ? undefined : clips.find((candidate) => candidate.id === id))),
    getPlayerByUser: () => unused,
    listClipsWithStatus: (status) => Effect.succeed(clips.filter((candidate) => candidate.status === status)),
    caughtUpTo: () => Effect.void,
    caughtUp: Effect.void,
  };
  return { service, lookups, state };
};

type Outcome =
  | { readonly kind: "complete"; readonly clipId: Id; readonly input: Parameters<ClipCommandsShape["complete"]>[1]; readonly context: CommandContext }
  | { readonly kind: "fail"; readonly clipId: Id; readonly input: { reason: string }; readonly context: CommandContext };

/** Records what rendering reports, and lets a test wait for the first report. */
const commandsFake = (options: { readonly failToRecord?: boolean } = {}) => {
  const outcomes: Array<Outcome> = [];
  let announce!: (outcome: Outcome) => void;
  const first = new Promise<Outcome>((resolve) => (announce = resolve));
  const record = (outcome: Outcome) =>
    Effect.sync(() => {
      outcomes.push(outcome);
      announce(outcome);
    });
  const service: ClipCommandsShape = {
    request: () => unused,
    complete: (clipId, input, context) =>
      options.failToRecord ? Effect.fail(new NotFound({ kind: "clip", id: clipId })) : record({ kind: "complete", clipId, input, context }),
    fail: (clipId, input, context) => record({ kind: "fail", clipId, input, context }),
    rename: () => unused,
    setVisibility: () => unused,
    delete: () => unused,
  };
  return { service, outcomes, first };
};

/** A clipper that writes a few bytes and reports fixed numbers, without ffmpeg. */
const clipperFake = (behaviour: { readonly before?: Effect.Effect<void, ClipRenderError> } = {}) => {
  const requests: Array<RenderRequest> = [];
  const service: ClipperShape = {
    render: (request) =>
      Effect.gen(function* () {
        requests.push(request);
        if (behaviour.before) yield* behaviour.before;
        writeFileSync(request.outputPath, "clip");
        return { duration: 1, width: 320, height: 180, sizeBytes: 4 };
      }),
  };
  return { service, requests };
};

interface Parts {
  readonly readModels: ReadModelsShape;
  readonly commands: ClipCommandsShape;
  readonly clipper: ClipperShape;
  readonly media?: MediaStoreShape;
}

/**
 * Builds the rendering layer over the given parts and runs `body` with it.
 * The layer (and with it any render still running) is shut down when `body` ends.
 */
const withRendering = <A>(
  parts: Parts,
  body: (start: (clipId: string) => Promise<void>, tempRoot: string, resume: () => Promise<void>) => Promise<A>,
) => {
  const tempRoot = mkdtempSync(join(dir, "tmp-"));
  const layer = makeClipRenderingInProcess({ tempRoot, lookupAttempts: 3, lookupDelay: "5 millis" }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ReadModels, parts.readModels),
        Layer.succeed(MediaStore, parts.media ?? store),
        Layer.succeed(Clipper, parts.clipper),
        Layer.succeed(ClipCommands, parts.commands),
      ),
    ),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const rendering = yield* ClipRendering;
      return yield* Effect.promise(() =>
        body(
          (clipId) => Effect.runPromise(rendering.start(clipId)),
          tempRoot,
          () => Effect.runPromise(rendering.resumeUnfinished),
        ),
      );
    }).pipe(Effect.provide(layer)),
  );
};

/** Starts one clip and waits for its outcome. Also returns what is left in the temporary directory. */
const renderOne = async (clip: ClipRecord, parts: Omit<Parts, "commands" | "readModels"> & { readonly readModels?: ReadModelsShape }, clipId: string = clip.id) => {
  const commands = commandsFake();
  let left: Array<string> = [];
  const outcome = await withRendering(
    { readModels: parts.readModels ?? readModelsOf([clip]).service, commands: commands.service, ...parts },
    async (start, tempRoot) => {
      await start(clipId);
      const first = await commands.first;
      left = readdirSync(tempRoot);
      return first;
    },
  );
  return { outcome, outcomes: commands.outcomes, left };
};

describe("ClipRenderingInProcess", () => {
  it("renders with ffmpeg, uploads under a file-name-safe key and completes with the probed values", async () => {
    const clip = clipOf();
    const { outcome, outcomes, left } = await renderOne(clip, { clipper: makeClipperFfmpeg() });

    const key = `clips/${clip.id}/big-win-3.mp4`;
    const uploaded = await Effect.runPromise(store.urlFor(key));
    const probed = await probe(uploaded);
    const video = probed.streams.find((stream) => stream.codec_type === "video")!;
    expect(outcomes).toHaveLength(1);
    expect(outcome).toMatchObject({
      kind: "complete",
      clipId: clip.id,
      input: { file: key, duration: probed.duration, sizeBytes: statSync(uploaded).size, width: video.width, height: video.height },
      context: { cause: { _tag: "System" } },
    });
    expect(outcome.context.idempotencyKey).toContain(clip.id);
    expect({ width: video.width, height: video.height }).toEqual({ width: 320, height: 180 });
    expect(Math.abs(probed.duration - 1)).toBeLessThanOrEqual(1 / 30);
    expect(probed.streams.map((stream) => stream.codec_name).sort()).toEqual(["aac", "h264"]);
    expect(left).toEqual([]);
  });

  it("hands the clipper each track's original, offset and placement", async () => {
    const clipper = clipperFake();
    const clip = clipOf();
    const { outcome } = await renderOne(clip, { clipper: clipper.service });
    expect(outcome.kind).toBe("complete");
    const gameSource = await Effect.runPromise(store.urlFor(gameTrack.original));
    const camSource = await Effect.runPromise(store.urlFor(camTrack.original));
    expect(clipper.requests).toHaveLength(1);
    expect(clipper.requests[0]).toMatchObject({
      start: 0.5,
      end: 1.5,
      game: { source: gameSource, offset: 0, width: 320, height: 180 },
      cams: [{ source: camSource, offset: 0.5, x: 0, y: 0, w: 0.25 }],
      audio: [{ source: gameSource, offset: 0 }],
    });
  });

  it("returns from start before the render has finished", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const clipper = clipperFake({ before: Effect.promise(() => gate) });
    const commands = commandsFake();
    const clip = clipOf();
    await withRendering({ readModels: readModelsOf([clip]).service, commands: commands.service, clipper: clipper.service }, async (start) => {
      await start(clip.id);
      // The render is under way and held at the gate; start has already returned.
      await expect.poll(() => clipper.requests.length).toBe(1);
      expect(commands.outcomes).toEqual([]);
      release();
      expect((await commands.first).kind).toBe("complete");
    });
  });

  it("waits for a clip the read models have not caught up to yet", async () => {
    const clip = clipOf();
    const readModels = readModelsOf([clip]);
    readModels.state.hiddenFor = 2;
    const { outcome } = await renderOne(clip, { clipper: clipperFake().service, readModels: readModels.service });
    expect(outcome.kind).toBe("complete");
    expect(readModels.lookups.clip).toBe(3);
  });

  it("fails when the clip does not exist", async () => {
    const clipper = clipperFake();
    const missing = newId();
    const { outcome } = await renderOne(clipOf(), { clipper: clipper.service }, missing);
    expect(outcome).toMatchObject({ kind: "fail", clipId: missing, input: { reason: "the clip was not found" }, context: { cause: { _tag: "System" } } });
    expect(clipper.requests).toEqual([]);
  });

  it("fails when the clip's session does not exist", async () => {
    const clip = clipOf({ sessionId: newId() });
    const { outcome } = await renderOne(clip, { clipper: clipperFake().service });
    expect(outcome).toMatchObject({ kind: "fail", clipId: clip.id, input: { reason: "the clip's session was not found" } });
  });

  it("fails when the layout names a track the session does not have", async () => {
    const stranger = newId();
    const clipper = clipperFake();
    for (const layout of [
      { gameTrackId: stranger, cams: [], audioTrackIds: [] },
      { gameTrackId: gameTrack.trackId, cams: [{ trackId: stranger, x: 0, y: 0, w: 0.2 }], audioTrackIds: [] },
      { cams: [], audioTrackIds: [stranger] },
    ]) {
      const { outcome } = await renderOne(clipOf({ layout }), { clipper: clipper.service });
      expect(outcome).toMatchObject({ kind: "fail", input: { reason: `track ${stranger} is not in the session` } });
    }
    expect(clipper.requests).toEqual([]);
  });

  it("fails without ffmpeg's own words when ffmpeg fails, and removes the temporary file", async () => {
    // A session whose game original is not a video at all.
    const broken = track("game", { width: 320, height: 180 });
    writeFileSync(join(dir, "broken.mp4"), "this is not a video");
    await Effect.runPromise(store.putFile(broken.original, join(dir, "broken.mp4")));
    const clip = clipOf({ layout: { gameTrackId: broken.trackId, cams: [], audioTrackIds: [] } });
    const readModels = readModelsOf([clip], [{ ...session, tracks: [broken] }]);
    const { outcome, left } = await renderOne(clip, { clipper: makeClipperFfmpeg(), readModels: readModels.service });
    expect(outcome.kind).toBe("fail");
    // The reason is shown to members and on public links, so it is ours, not ffmpeg's.
    expect(outcome.input).toEqual({ reason: "the video could not be encoded" });
    expect(left).toEqual([]);
    expect(await Effect.runPromise(store.list(mediaKeys.clipFolder(clip.id)))).toEqual([]);
  });

  it("keeps the recorded reason short however much ffmpeg says", async () => {
    const clipper = clipperFake({ before: Effect.fail(new ClipRenderError({ message: `ffmpeg failed: ${"x".repeat(5000)}`, detail: "long log" })) });
    const { outcome } = await renderOne(clipOf(), { clipper: clipper.service });
    expect(outcome.kind).toBe("fail");
    expect((outcome.input as { reason: string }).reason.length).toBeLessThanOrEqual(300);
  });

  it("fails when the upload fails, and removes the temporary file", async () => {
    const media: MediaStoreShape = { ...store, putFile: () => Effect.fail(new MediaStoreError({ message: "bucket is full" })) };
    const { outcome, left } = await renderOne(clipOf(), { clipper: clipperFake().service, media });
    // The store's own message ("bucket is full") stays in the server log.
    expect(outcome).toMatchObject({
      kind: "fail",
      input: { reason: "a recording could not be read from, or the clip could not be saved to, storage" },
    });
    expect(left).toEqual([]);
  });

  it("fails when an original cannot be linked to", async () => {
    const media: MediaStoreShape = { ...store, urlFor: () => Effect.fail(new MediaStoreError({ message: "no such key" })) };
    const { outcome } = await renderOne(clipOf(), { clipper: clipperFake().service, media });
    expect(outcome).toMatchObject({
      kind: "fail",
      input: { reason: "a recording could not be read from, or the clip could not be saved to, storage" },
    });
  });

  it("fails when the finished clip cannot be recorded", async () => {
    const commands = commandsFake({ failToRecord: true });
    const clip = clipOf();
    const outcome = await withRendering(
      { readModels: readModelsOf([clip]).service, commands: commands.service, clipper: clipperFake().service },
      async (start) => (await start(clip.id), commands.first),
    );
    expect(outcome).toMatchObject({ kind: "fail", input: { reason: "the clip was deleted while it was rendering" } });
  });

  it("fails rather than crashes when the clipper itself breaks", async () => {
    const clipper: ClipperShape = { render: () => Effect.die(new Error("bug")) };
    const { outcome, left } = await renderOne(clipOf(), { clipper });
    expect(outcome).toMatchObject({ kind: "fail", input: { reason: "unexpected error while rendering" } });
    expect(left).toEqual([]);
  });

  it("records a render cut short by shutdown as failed, and removes the temporary file", async () => {
    const clipper = clipperFake({ before: Effect.never });
    const commands = commandsFake();
    const clip = clipOf();
    let tempRoot = "";
    await withRendering({ readModels: readModelsOf([clip]).service, commands: commands.service, clipper: clipper.service }, async (start, root) => {
      tempRoot = root;
      await start(clip.id);
      await expect.poll(() => clipper.requests.length).toBe(1);
      // Leaving here closes the layer while the render is still running.
    });
    expect(commands.outcomes).toMatchObject([{ kind: "fail", clipId: clip.id, input: { reason: "rendering was interrupted" } }]);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("renders one clip at a time by default", async () => {
    let running = 0;
    let most = 0;
    const clipper: ClipperShape = {
      render: (request) =>
        Effect.gen(function* () {
          most = Math.max(most, ++running);
          yield* Effect.sleep("30 millis");
          running--;
          writeFileSync(request.outputPath, "clip");
          return { duration: 1, width: 2, height: 2, sizeBytes: 4 };
        }),
    };
    const clips = [clipOf(), clipOf(), clipOf()];
    const commands = commandsFake();
    await withRendering({ readModels: readModelsOf(clips).service, commands: commands.service, clipper }, async (start) => {
      for (const clip of clips) await start(clip.id);
      await expect.poll(() => commands.outcomes.length).toBe(3);
    });
    expect(commands.outcomes.map((outcome) => outcome.kind)).toEqual(["complete", "complete", "complete"]);
    expect(most).toBe(1);
  });

  it("ignores an id that cannot name a clip", async () => {
    const commands = commandsFake();
    const clipper = clipperFake();
    await withRendering({ readModels: readModelsOf([]).service, commands: commands.service, clipper: clipper.service }, async (start) => {
      await start("not-an-id");
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(commands.outcomes).toEqual([]);
    expect(clipper.requests).toEqual([]);
  });
});

describe("choosing tracks and naming the file", () => {
  it("makes a title safe for a file name", () => {
    expect(fileNameFor("Big Win! #3")).toBe("big-win-3");
    expect(fileNameFor("  ../../etc/passwd  ")).toBe("etc-passwd");
    expect(fileNameFor("勝利!!!")).toBe("clip");
    // Cut to 60 characters, without a dash left dangling at the cut.
    expect(fileNameFor(`${"a".repeat(59)} tail`)).toBe("a".repeat(59));
    expect(fileNameFor("x".repeat(200))).toHaveLength(60);
  });

  it("leaves a chosen track with no sound out of the mix", () => {
    const chosen = chooseTracks({ cams: [], audioTrackIds: [camTrack.trackId, gameTrack.trackId] }, session.tracks);
    expect(typeof chosen).not.toBe("string");
    expect((chosen as Exclude<typeof chosen, string>).audio.map((chosenTrack) => chosenTrack.trackId)).toEqual([gameTrack.trackId]);
  });

  it("refuses a game picture whose size is unknown", () => {
    const sizeless = track("game");
    expect(chooseTracks({ gameTrackId: sizeless.trackId, cams: [], audioTrackIds: [] }, [sizeless])).toMatch(/no picture size/);
  });

  it("builds a cameras-only request with no game", () => {
    const chosen = chooseTracks({ cams: [{ trackId: camTrack.trackId, x: 0.1, y: 0.2, w: 0.3 }], audioTrackIds: [] }, session.tracks);
    const request = toRenderRequest({ start: 2, end: 4 }, chosen as Exclude<typeof chosen, string>, (chosenTrack) => `url:${chosenTrack.trackId}`, "/tmp/x.mp4");
    expect(request).toEqual({
      start: 2,
      end: 4,
      cams: [{ source: `url:${camTrack.trackId}`, offset: 0.5, x: 0.1, y: 0.2, w: 0.3 }],
      audio: [],
      // With no game in the clip, the frame comes from the session's game track.
      canvas: { width: 320, height: 180, fps: 30 },
      outputPath: "/tmp/x.mp4",
    });
  });
});

describe("after the review: renders that go wrong in ways a user would otherwise be stuck with", () => {
  it("removes the uploaded file when the clip was deleted while it rendered", async () => {
    const clip = clipOf();
    const commands = commandsFake({ failToRecord: true });
    await withRendering(
      { readModels: readModelsOf([clip]).service, commands: commands.service, clipper: clipperFake().service },
      async (start) => {
        await start(clip.id);
        await commands.first;
      },
    );
    // Nothing will ever point at the file, so it must not stay in the bucket.
    expect(await Effect.runPromise(store.list(mediaKeys.clipFolder(clip.id)))).toEqual([]);
  });

  it("renders again, at start-up, every clip a crash left rendering, and no others", async () => {
    const stuck = clipOf({ status: "rendering" });
    const done = clipOf({ status: "ready" });
    const commands = commandsFake();
    const clipper = clipperFake();
    await withRendering(
      { readModels: readModelsOf([stuck, done]).service, commands: commands.service, clipper: clipper.service },
      async (_start, _tempRoot, resume) => {
        await resume();
        await commands.first;
      },
    );
    expect(commands.outcomes.map((outcome) => `${outcome.kind} ${outcome.clipId}`)).toEqual([`complete ${stuck.id}`]);
    expect(clipper.requests).toHaveLength(1);
  });

  it("gives up on a render that never finishes, so later clips are not blocked for ever", () => {
    // Never less than five minutes, and thirty times the clip's length beyond that.
    expect(Duration.toSeconds(renderTimeLimit(5))).toBe(300);
    expect(Duration.toSeconds(renderTimeLimit(30))).toBe(900);
    expect(Duration.toSeconds(renderTimeLimit(600))).toBe(18000);
  });

  it("makes its links only once the clip's turn has come", async () => {
    const order: Array<string> = [];
    const media: MediaStoreShape = {
      ...store,
      urlFor: (key, options) => Effect.sync(() => void order.push("link")).pipe(Effect.andThen(store.urlFor(key, options))),
    };
    const clipper: ClipperShape = {
      render: (request) =>
        Effect.sync(() => {
          order.push("render");
          writeFileSync(request.outputPath, "clip");
          return { duration: 1, width: 320, height: 180, sizeBytes: 4 };
        }),
    };
    const first = clipOf();
    const second = clipOf();
    const commands = commandsFake();
    await withRendering(
      { readModels: readModelsOf([first, second]).service, commands: commands.service, clipper, media },
      async (start) => {
        await start(first.id);
        await start(second.id);
        for (let i = 0; i < 200 && commands.outcomes.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      },
    );
    expect(commands.outcomes).toHaveLength(2);
    // One clip at a time: the second clip's links come after the first clip's render, not before.
    const firstRender = order.indexOf("render");
    expect(order.slice(firstRender + 1)).toContain("link");
    expect(order.at(-1)).toBe("render");
  });
});

describe("ffmpeg arguments and output, after the review", () => {
  it("puts a read timeout on sources read over the network, and not on local files", () => {
    const base = { start: 0, end: 1, cams: [], audio: [], outputPath: "/tmp/out.mp4" };
    const remote = buildFfmpegArgs({ ...base, game: { source: "https://bucket.test/a.mp4?sig=1", offset: 0, width: 320, height: 180 } });
    const local = buildFfmpegArgs({ ...base, game: { source: "/tmp/a.mp4", offset: 0, width: 320, height: 180 } });
    expect(remote[remote.indexOf("-rw_timeout") + 1]).toBe("30000000");
    expect(remote.indexOf("-rw_timeout")).toBeLessThan(remote.indexOf("-i"));
    expect(local).not.toContain("-rw_timeout");
  });

  it("takes signatures out of links before ffmpeg's output is logged or stored", () => {
    const tail = "https://nyc3.example.com/bucket/sessions/a/original/t.mp4?X-Amz-Signature=abc&X-Amz-Credential=KEY: Server returned 403 Forbidden";
    const redacted = redactLinks(tail);
    expect(redacted).toBe("https://nyc3.example.com/bucket/sessions/a/original/t.mp4?<redacted> Server returned 403 Forbidden");
    expect(redacted).not.toContain("abc");
    expect(redacted).not.toContain("KEY");
    expect(redactLinks("no links here")).toBe("no links here");
  });
});

describe("multi-feed layouts (phase 5)", () => {
  it("renders two game feeds side by side on the session's frame, with a camera over them", async () => {
    // Two game pictures of different colours, so each half of the frame can be told apart.
    const left = track("game", { width: 320, height: 180 });
    const right = track("game", { width: 320, height: 180 });
    const face = track("camera", { width: 160, height: 90 });
    const files: Array<[AssembledTrack, Rgb]> = [[left, [255, 0, 0]], [right, [0, 0, 255]], [face, [255, 255, 255]]];
    for (const [t, colour] of files) {
      const path = join(dir, `${t.trackId}.mp4`);
      await makeVideo(path, { width: t.width!, height: t.height!, colours: [colour, colour], ...(t.hasAudio ? { toneHz: 440 } : {}) });
      await Effect.runPromise(store.putFile(t.original, path));
    }
    const tracks = [left, right, face];
    const preset = layoutPresets(tracks).find((p) => p.id === "side-by-side")!;
    const clip = clipOf({ start: 0, end: 1, layout: preset.layout });
    const readModels = readModelsOf([clip], [{ ...session, tracks }]);
    const { outcome } = await renderOne(clip, { clipper: makeClipperFfmpeg(), readModels: readModels.service });
    expect(outcome.kind).toBe("complete");
    expect(outcome.input).toMatchObject({ width: 320, height: 180 });

    // The local store's link to a file is its path.
    const out = await Effect.runPromise(store.urlFor((outcome.input as { file: string }).file));
    const picture = await frame(out, 10, { width: 320, height: 180 });
    const colours = [
      picture.at(80, 90), // middle of the left half
      picture.at(240, 90), // middle of the right half
      picture.at(160, 10), // above both feeds: the empty band
    ];
    expect(colours[0]![0]).toBeGreaterThan(180);
    expect(colours[0]![2]).toBeLessThan(80);
    expect(colours[1]![2]).toBeGreaterThan(180);
    expect(colours[1]![0]).toBeLessThan(80);
    expect(Math.max(...colours[2]!)).toBeLessThan(40);
  });
});
