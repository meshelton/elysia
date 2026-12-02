/**
 * Clip rendering: from a clip id to an uploaded file and a recorded outcome.
 * The workflow engine is the real one on a test Postgres. The read models
 * and commands are small fakes; the media store is the local one; the
 * clipper is the real ffmpeg in the happy path and a stand-in where only the
 * bookkeeping is under test.
 *
 * Each `withRendering` is a server that starts and, when its body ends,
 * stops. Two of them over the same clip are a restart. What a restart in
 * the middle of each step does is in `workflowDurability.test.ts`.
 */
import { layoutPresets, newId, type AssembledTrack, type Id } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderTimeLimit, chooseTracks, fileNameFor, toRenderRequest } from "../src/clipper/ClipRenderingInProcess.ts";
import { makeClipRenderingInProcess, makeClipRenderingRemote } from "../src/clipper/ClipRenderWorkflow.ts";
import { buildFfmpegArgs } from "@smash-clips/clipper";
import { JOB_VERSION, redactLinks, type RenderJob } from "@smash-clips/clipper";
import { makeServer as makeRendererServer } from "../../renderer/src/index.ts";
import { callRenderer } from "../src/clipper/rendererClient.ts";
import { compareUpload, linkSecondsFor, nextStep, toRenderJob, type RendererConfig } from "../src/clipper/ClipRenderingRemote.ts";
import { makeClipperFfmpeg } from "../src/clipper/ClipperFfmpeg.ts";
import { frame, makeVideo, probe, timelineColours, type Rgb } from "@smash-clips/clipper/testing";
import { Clipper, ClipRenderError, ClipRendering, type ClipperShape, type RenderRequest } from "../src/services/Clipper.ts";
import { ClipCommands, NotFound, type ClipCommandsShape, type CommandContext } from "../src/services/Commands.ts";
import { MediaStore, MediaStoreError, mediaKeys, type MediaStoreShape } from "../src/services/MediaStore.ts";
import { ReadModels, type ClipRecord, type ReadModelsShape, type SessionDetailRecord } from "../src/services/ReadModels.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";
import { freshDatabase } from "../src/testing/postgres.ts";
import { everythingStored, testWorkflowEngine } from "../src/testing/workflows.ts";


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
  /** With a renderer, clips go to it first and `clipper` is the in-process fallback. */
  readonly renderer?: RendererConfig;
  /** Collects everything rendering logs, as text. */
  readonly logs?: Array<string>;
}

/**
 * Builds the rendering layer over the given parts and runs `body` with it.
 * The layer (and with it any render still running) is shut down when `body` ends.
 */
const withRendering = <A>(
  parts: Parts,
  body: (start: (clipId: string) => Promise<void>, tempRoot: string, databaseUrl: string) => Promise<A>,
  given: { readonly tempRoot?: string; readonly databaseUrl?: string } = {},
) => {
  // A server's own database unless the test is about the same server starting again: a run that
  // a test leaves unfinished would otherwise be carried on by the next test, with that test's fakes.
  const databaseUrl = given.databaseUrl ?? freshDatabase().url;
  const tempRoot = given.tempRoot ?? mkdtempSync(join(dir, "tmp-"));
  const options = { tempRoot, lookupAttempts: 3, lookupDelay: "5 millis" } as const;
  const logs = parts.logs;
  // Renders run in the engine's fibers, so the logger goes under everything.
  const logger =
    logs === undefined
      ? Layer.empty
      : Logger.layer([Logger.make((entry) => void logs.push(`${inspect(entry.message, { depth: 8 })} ${Cause.pretty(entry.cause)}`))]);
  const layer = (parts.renderer ? makeClipRenderingRemote(parts.renderer, options) : makeClipRenderingInProcess(options)).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ReadModels, parts.readModels),
        Layer.succeed(MediaStore, parts.media ?? store),
        Layer.succeed(Clipper, parts.clipper),
        Layer.succeed(ClipCommands, parts.commands),
        testWorkflowEngine(databaseUrl),
      ),
    ),
    Layer.provide(logger),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const rendering = yield* ClipRendering;
      return yield* Effect.promise(() => body((clipId) => Effect.runPromise(rendering.start(clipId)), tempRoot, databaseUrl));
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
    // Two looks that found nothing, the one that found it, and then the steps' own.
    expect(readModels.lookups.clip).toBeGreaterThanOrEqual(3);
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

  it("records nothing for a render cut short by shutdown, removes the temporary file, and renders it at the next start", async () => {
    const stuck = clipperFake({ before: Effect.never });
    const commands = commandsFake();
    const clip = clipOf();
    const readModels = readModelsOf([clip]).service;
    let tempRoot = "";
    let databaseUrl = "";
    await withRendering({ readModels, commands: commands.service, clipper: stuck.service }, async (start, root, url) => {
      tempRoot = root;
      databaseUrl = url;
      await start(clip.id);
      await expect.poll(() => stuck.requests.length).toBe(1);
      // Leaving here closes the layer while the render is still running.
    });
    // The clip is neither rendered nor failed: its run is waiting for the server.
    expect(commands.outcomes).toEqual([]);
    expect(readdirSync(tempRoot)).toEqual([]);

    // The server starts again. Nobody asks for the clip: the engine goes on with the run.
    const clipper = clipperFake();
    await withRendering({ readModels, commands: commands.service, clipper: clipper.service }, () => commands.first, { tempRoot, databaseUrl });
    expect(commands.outcomes).toMatchObject([{ kind: "complete", clipId: clip.id }]);
    expect(clipper.requests).toHaveLength(1);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("renders a clip once however often it is started, also after it is done and after a restart", async () => {
    const commands = commandsFake();
    const clipper = clipperFake();
    const clip = clipOf();
    const readModels = readModelsOf([clip]).service;
    const databaseUrl = freshDatabase().url;
    await withRendering({ readModels, commands: commands.service, clipper: clipper.service }, async (start) => {
      await Promise.all([start(clip.id), start(clip.id), start(clip.id)]);
      await commands.first;
      await start(clip.id);
    }, { databaseUrl });
    await withRendering({ readModels, commands: commands.service, clipper: clipper.service }, async (start) => {
      await start(clip.id);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }, { databaseUrl });
    expect(commands.outcomes.map((outcome) => outcome.kind)).toEqual(["complete"]);
    expect(clipper.requests).toHaveLength(1);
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

  it("renders a clip that is waiting to be rendered, and leaves alone one that already has an outcome", async () => {
    // What the log's triggers do after a deploy: every clip ever requested is started once more.
    const stuck = clipOf({ status: "rendering" });
    const done = clipOf({ status: "ready" });
    const failed = clipOf({ status: "failed" });
    const commands = commandsFake();
    const clipper = clipperFake();
    await withRendering(
      { readModels: readModelsOf([stuck, done, failed]).service, commands: commands.service, clipper: clipper.service },
      async (start) => {
        await start(done.id);
        await start(failed.id);
        await start(stuck.id);
        await commands.first;
        await new Promise((resolve) => setTimeout(resolve, 200));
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

// ---------------------------------------------------------------------------
// The remote renderer (D33): a small HTTP server stands in for it, and in one
// test the real one (apps/renderer) with real ffmpeg.
// ---------------------------------------------------------------------------

const TOKEN = "renderer-token-not-for-logs";
const servers: Array<http.Server> = [];
const listen = (server: http.Server) =>
  new Promise<string>((resolve) => {
    servers.push(server);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
afterAll(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

/** The bucket's HTTP side: takes the PUT an upload link points at and writes it into the local store. */
let sinkUrl: string;
beforeAll(async () => {
  sinkUrl = await listen(
    http.createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const path = join(dir, "bucket", decodeURIComponent(new URL(request.url!, "http://sink").pathname));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.concat(chunks));
      response.writeHead(200).end();
    }),
  );
});

/** The local store with upload links. `signed` makes the read links look like signed ones (for a renderer that never opens them). */
const mediaWithUploads = (options: { readonly signed?: boolean; readonly made?: Array<string> } = {}): MediaStoreShape => ({
  ...store,
  urlFor: (key, linkOptions) =>
    Effect.sync(() => void options.made?.push(key)).pipe(
      Effect.andThen(store.urlFor(key, linkOptions)),
      Effect.map((path) => (options.signed ? `https://bucket.test/${key}?X-Amz-Signature=readsecret` : path)),
    ),
  uploadUrlFor: (key) =>
    Effect.succeed({ url: `${sinkUrl}/${key}?X-Amz-Signature=writesecret`, headers: { "content-type": "video/mp4" } }),
});

interface Seen {
  readonly job: RenderJob;
  readonly authorization: string | undefined;
  readonly accept: string | undefined;
  /** Set when the caller hung up before the answer was finished. */
  callerLeft: boolean;
}
type Handler = (job: RenderJob, response: http.ServerResponse, nth: number) => unknown;

/** A renderer that does whatever the test says with each job. */
const fakeRenderer = async (handler: Handler, patience: Partial<RendererConfig> = {}) => {
  const seen: Array<Seen> = [];
  const url = await listen(
    http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) body += chunk;
      const entry: Seen = {
        job: JSON.parse(body) as RenderJob,
        authorization: request.headers.authorization,
        accept: request.headers.accept,
        callerLeft: false,
      };
      response.on("close", () => {
        if (!response.writableFinished) entry.callerLeft = true;
      });
      seen.push(entry);
      await handler(entry.job, response, seen.length);
    }),
  );
  const config: RendererConfig = { url, token: TOKEN, retryDelayMs: 5, connectTimeoutMs: 2000, stallTimeoutMs: 2000, ...patience };
  return { config, seen };
};

/** What a renderer does: start the stream, upload the clip, report it. */
const begin = (response: http.ServerResponse) => {
  response.writeHead(200, { "content-type": "application/x-ndjson" });
  response.write('{"progress":0}\n');
};
const upload = async (job: RenderJob, bytes = "clip") => {
  await fetch(job.upload.url, { method: "PUT", headers: job.upload.headers, body: bytes });
};
const report = (response: http.ServerResponse, sizeBytes = 4) =>
  response.end(JSON.stringify({ result: { duration: 1, width: 320, height: 180, sizeBytes, renderSeconds: 0.2, uploadSeconds: 0.1 } }) + "\n");
const answer = (response: http.ServerResponse, status: number, body: unknown) =>
  response.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
const wellBehaved: Handler = async (job, response) => {
  begin(response);
  await upload(job);
  report(response);
};

const stored = (clipId: string) => Effect.runPromise(store.list(mediaKeys.clipFolder(clipId)));
const SECRETS = /readsecret|writesecret|renderer-token-not-for-logs/;

describe("ClipRenderingRemote: the job and the decisions", () => {
  const chosen = chooseTracks(clipOf().layout, session.tracks);
  if (typeof chosen === "string") throw new Error(chosen);

  it("builds a job with a link per track and the upload link, and no path or command", () => {
    const clip = clipOf();
    const job = toRenderJob(clip, chosen, (t) => `https://b/${t.trackId}?sig`, { url: "https://b/out?sig", headers: { "content-type": "video/mp4" } });
    expect(job).toEqual({
      version: JOB_VERSION,
      clipId: clip.id,
      request: {
        start: 0.5,
        end: 1.5,
        game: { source: `https://b/${gameTrack.trackId}?sig`, offset: 0, width: 320, height: 180 },
        cams: [{ source: `https://b/${camTrack.trackId}?sig`, offset: 0.5, x: 0, y: 0, w: 0.25 }],
        audio: [{ source: `https://b/${gameTrack.trackId}?sig`, offset: 0 }],
      },
      upload: { url: "https://b/out?sig", headers: { "content-type": "video/mp4" } },
    });
  });

  it("makes links that last as long as the render may, and a minute more", () => {
    expect(linkSecondsFor(5)).toBe(360);
    expect(linkSecondsFor(60)).toBe(1860);
  });

  it("takes the renderer's word for an upload only when the bucket has a file of that size", () => {
    expect(compareUpload(4, 4)).toEqual({ ok: true });
    expect(compareUpload(4, undefined)).toEqual({ ok: false, why: "the renderer reported a clip of 4 bytes, but the bucket has none" });
    expect(compareUpload(4, 9)).toEqual({ ok: false, why: "the renderer reported a clip of 4 bytes, but the bucket has one of 9" });
  });

  it("decides what each answer means for the clip", () => {
    const result = { duration: 1, width: 2, height: 2, sizeBytes: 4, renderSeconds: 1, uploadSeconds: 1 };
    expect(nextStep({ _tag: "Rendered", result })).toEqual({ _tag: "Check", result });
    expect(nextStep({ _tag: "ClipFailed", message: "ffmpeg failed", detail: "tail" })).toEqual({ _tag: "Fail", message: "ffmpeg failed", detail: "tail" });
    expect(nextStep({ _tag: "Unavailable", stage: "before", reason: "could not connect" })).toEqual({
      _tag: "RenderHere",
      why: "the renderer did not take the clip: could not connect",
    });
    expect(nextStep({ _tag: "Unavailable", stage: "during", reason: "the connection dropped" })._tag).toBe("RenderHere");
  });
});

describe("ClipRenderingRemote", () => {
  it("sends the renderer one authenticated job and records what it reports, without rendering here", async () => {
    const renderer = await fakeRenderer(wellBehaved);
    const clipper = clipperFake();
    const logs: Array<string> = [];
    const clip = clipOf();
    const { outcome, outcomes } = await renderOne(clip, {
      clipper: clipper.service,
      media: mediaWithUploads({ signed: true }),
      renderer: renderer.config,
      logs,
    });

    const key = `clips/${clip.id}/big-win-3.mp4`;
    expect(outcomes).toHaveLength(1);
    expect(outcome).toMatchObject({ kind: "complete", clipId: clip.id, input: { file: key, duration: 1, sizeBytes: 4, width: 320, height: 180 } });
    expect(await stored(clip.id)).toEqual([{ key, sizeBytes: 4 }]);
    expect(clipper.requests).toEqual([]);

    expect(renderer.seen).toHaveLength(1);
    const { job, authorization, accept } = renderer.seen[0]!;
    expect(authorization).toBe(`Bearer ${TOKEN}`);
    // A streamed answer, so the gateway does not cut a long render.
    expect(accept).toBe("application/x-ndjson");
    expect(job).toMatchObject({
      version: JOB_VERSION,
      clipId: clip.id,
      request: { start: 0.5, end: 1.5, game: { offset: 0, width: 320, height: 180 }, cams: [{ offset: 0.5, x: 0, y: 0, w: 0.25 }] },
      upload: { headers: { "content-type": "video/mp4" } },
    });
    expect(job.request.game!.source).toBe(`https://bucket.test/${gameTrack.original}?X-Amz-Signature=readsecret`);
    expect(job.upload.url).toContain(`/${key}?`);
    // Structured data only: nothing that names a file on the renderer or an ffmpeg option.
    expect(Object.keys(job).sort()).toEqual(["clipId", "request", "upload", "version"]);
    expect(JSON.stringify(job)).not.toMatch(/outputPath|-i |filter_complex/);

    expect(logs.join("\n")).toContain("clip rendered by the renderer in 0.2 s");
    expect(logs.join("\n")).not.toMatch(SECRETS);
  });

  it("makes the same clip through the real renderer and real ffmpeg", async () => {
    const rendererLog: Array<string> = [];
    const url = await listen(makeRendererServer({ allowLocalSources: true, workDir: dir, token: TOKEN, log: (line) => rendererLog.push(line) }));
    const clipper = clipperFake();
    const clip = clipOf();
    const { outcome } = await renderOne(clip, { clipper: clipper.service, media: mediaWithUploads(), renderer: { url, token: TOKEN } });

    const key = `clips/${clip.id}/big-win-3.mp4`;
    const uploaded = await Effect.runPromise(store.urlFor(key));
    const probed = await probe(uploaded);
    const video = probed.streams.find((stream) => stream.codec_type === "video")!;
    expect(outcome).toMatchObject({
      kind: "complete",
      input: { file: key, duration: probed.duration, sizeBytes: statSync(uploaded).size, width: 320, height: 180 },
    });
    expect({ width: video.width, height: video.height }).toEqual({ width: 320, height: 180 });
    expect(Math.abs(probed.duration - 1)).toBeLessThanOrEqual(1 / 30);
    expect(probed.streams.map((stream) => stream.codec_name).sort()).toEqual(["aac", "h264"]);
    // The camera is in the top left corner, over the game: the same picture the in-process render gives.
    const local = await renderOne(clipOf(), { clipper: makeClipperFfmpeg() });
    const localFile = await Effect.runPromise(store.urlFor((local.outcome.input as { file: string }).file));
    const [remote, here] = await Promise.all([frame(uploaded, 20, { width: 320, height: 180 }), frame(localFile, 20, { width: 320, height: 180 })]);
    for (const [x, y] of [[20, 15], [200, 100], [300, 170]] as const) {
      expect(remote.at(x, y)).toEqual(here.at(x, y));
    }
    // It was the renderer that made it, not this process.
    expect(clipper.requests).toEqual([]);
    expect(rendererLog).toEqual([`render of clip ${clip.id} started`, expect.stringMatching(/^render of clip .* done: 1\.0\d s of 320x180/)]);
  });

  it("renders here when the renderer cannot be reached", async () => {
    // A port nothing listens on.
    const closed = http.createServer();
    const url = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    const clipper = clipperFake();
    const logs: Array<string> = [];
    const clip = clipOf();
    const { outcome } = await renderOne(clip, {
      clipper: clipper.service,
      media: mediaWithUploads({ signed: false }),
      renderer: { url, token: TOKEN, retryDelayMs: 5 },
      logs,
    });
    expect(outcome).toMatchObject({ kind: "complete", input: { file: `clips/${clip.id}/big-win-3.mp4`, sizeBytes: 4 } });
    expect(clipper.requests).toHaveLength(1);
    expect(logs.join("\n")).toMatch(/the renderer did not take the clip: could not connect: .*ECONNREFUSED.*Rendering in this process instead/);
    expect(logs.join("\n")).not.toMatch(SECRETS);
  });

  const notTheClipsFault: ReadonlyArray<readonly [string, Handler, RegExp]> = [
    ["answers 500", (_job, response) => answer(response, 500, { error: "boom" }), /answered 500: boom/],
    ["refuses the token", (_job, response) => answer(response, 401, { error: "a valid token is required" }), /answered 401/],
    ["does not understand the job", (_job, response) => answer(response, 400, { error: "version must be 2" }), /answered 400: version must be 2/],
    ["is busy", (_job, response) => answer(response, 503, { error: "busy with another render" }), /answered 503/],
    ["is cut off by the gateway", (_job, response) => answer(response, 524, "<html>A timeout occurred</html>"), /answered 524/],
    [
      "made the clip but could not upload it",
      (_job, response) => (begin(response), void response.end('{"error":"the upload was refused with 403: SignatureDoesNotMatch","kind":"upload"}\n')),
      /the renderer failed \(upload\)/,
    ],
    ["breaks", (_job, response) => (begin(response), void response.end('{"error":"spawn ffmpeg ENOENT","kind":"internal"}\n')), /the renderer failed \(internal\)/],
    ["ends its answer without a result", (_job, response) => (begin(response), void response.end()), /the answer ended without a result/],
    ["drops the connection part-way", (_job, response) => (begin(response), void setTimeout(() => response.destroy(), 20)), /the connection dropped/],
    ["says it uploaded a clip that is not there", (_job, response) => (begin(response), void report(response)), /reported a clip of 4 bytes, but the bucket has none/],
    [
      "reports another size than the bucket holds",
      async (job, response) => (begin(response), await upload(job, "half"), void report(response, 9)),
      /reported a clip of 9 bytes, but the bucket has one of 4/,
    ],
  ];
  it.each(notTheClipsFault)("renders here when the renderer %s", async (_name, handler, logged) => {
    const renderer = await fakeRenderer(handler);
    const clipper = clipperFake();
    const logs: Array<string> = [];
    const clip = clipOf();
    const { outcome, outcomes } = await renderOne(clip, {
      clipper: clipper.service,
      media: mediaWithUploads({ signed: true }),
      renderer: renderer.config,
      logs,
    });
    expect(outcomes).toHaveLength(1);
    expect(outcome).toMatchObject({ kind: "complete", input: { file: `clips/${clip.id}/big-win-3.mp4`, sizeBytes: 4 } });
    // The in-process render made the file that is there now.
    expect(clipper.requests).toHaveLength(1);
    expect(await stored(clip.id)).toEqual([{ key: `clips/${clip.id}/big-win-3.mp4`, sizeBytes: 4 }]);
    expect(logs.join("\n")).toMatch(logged);
    expect(logs.join("\n")).not.toMatch(SECRETS);
  });

  it("renders here when the renderer goes quiet, and hangs up on it", async () => {
    const renderer = await fakeRenderer((_job, response) => begin(response), { stallTimeoutMs: 80 });
    const clipper = clipperFake();
    const logs: Array<string> = [];
    const { outcome } = await renderOne(clipOf(), { clipper: clipper.service, media: mediaWithUploads(), renderer: renderer.config, logs });
    expect(outcome.kind).toBe("complete");
    expect(clipper.requests).toHaveLength(1);
    expect(logs.join("\n")).toMatch(/the renderer's answer was lost: the renderer went quiet/);
    // The real renderer stops its ffmpeg when its caller goes away.
    await expect.poll(() => renderer.seen[0]!.callerLeft).toBe(true);
  });

  it("asks a renderer that is not ready once more before rendering here", async () => {
    const renderer = await fakeRenderer((job, response, nth) => (nth === 1 ? answer(response, 503, { error: "starting" }) : wellBehaved(job, response, nth)));
    const clipper = clipperFake();
    const { outcome } = await renderOne(clipOf(), { clipper: clipper.service, media: mediaWithUploads(), renderer: renderer.config });
    expect(outcome.kind).toBe("complete");
    expect(renderer.seen).toHaveLength(2);
    expect(clipper.requests).toEqual([]);
  });

  it("renders here when the store cannot make an upload link", async () => {
    const renderer = await fakeRenderer(wellBehaved);
    const clipper = clipperFake();
    // The plain local store has no upload links.
    const { outcome } = await renderOne(clipOf(), { clipper: clipper.service, media: store, renderer: renderer.config });
    expect(outcome.kind).toBe("complete");
    expect(renderer.seen).toEqual([]);
    expect(clipper.requests).toHaveLength(1);
  });

  it("fails the clip, without rendering here, when ffmpeg fails on it in the renderer", async () => {
    const renderer = await fakeRenderer((job, response) => {
      begin(response);
      // The renderer removes signatures itself; this one does not, to show the API does too.
      response.end(JSON.stringify({ error: `ffmpeg failed: ${job.request.game!.source} : Invalid data found`, kind: "render", detail: `tail ${job.request.game!.source}` }) + "\n");
    });
    const clipper = clipperFake();
    const logs: Array<string> = [];
    const clip = clipOf();
    const { outcome, outcomes } = await renderOne(clip, {
      clipper: clipper.service,
      media: mediaWithUploads({ signed: true }),
      renderer: renderer.config,
      logs,
    });
    expect(outcomes).toHaveLength(1);
    // The same generic reason an in-process ffmpeg failure records.
    expect(outcome).toMatchObject({ kind: "fail", clipId: clip.id, input: { reason: "the video could not be encoded" } });
    expect(clipper.requests).toEqual([]);
    expect(renderer.seen).toHaveLength(1);
    expect(await stored(clip.id)).toEqual([]);
    // The detail is in the log, without the links' signatures.
    expect(logs.join("\n")).toContain("Invalid data found");
    expect(logs.join("\n")).not.toMatch(SECRETS);
  });

  it("leaves no file behind when the renderer uploaded, its answer was lost, and rendering here failed too", async () => {
    const renderer = await fakeRenderer(async (job, response) => {
      begin(response);
      await upload(job);
      response.destroy();
    });
    const clipper = clipperFake({ before: Effect.fail(new ClipRenderError({ message: "ffmpeg failed: here too" })) });
    const clip = clipOf();
    const { outcome } = await renderOne(clip, { clipper: clipper.service, media: mediaWithUploads(), renderer: renderer.config });
    expect(outcome).toMatchObject({ kind: "fail", input: { reason: "the video could not be encoded" } });
    expect(clipper.requests).toHaveLength(1);
    expect(await stored(clip.id)).toEqual([]);
  });

  it("removes the uploaded file when the clip was deleted while the renderer worked", async () => {
    const renderer = await fakeRenderer(wellBehaved);
    const clip = clipOf();
    const commands = commandsFake({ failToRecord: true });
    const outcome = await withRendering(
      { readModels: readModelsOf([clip]).service, commands: commands.service, clipper: clipperFake().service, media: mediaWithUploads(), renderer: renderer.config },
      async (start) => (await start(clip.id), commands.first),
    );
    expect(outcome).toMatchObject({ kind: "fail", input: { reason: "the clip was deleted while it was rendering" } });
    expect(await stored(clip.id)).toEqual([]);
  });

  it("sends one clip at a time, and makes a clip's links only when its turn comes", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const renderer = await fakeRenderer(async (job, response, nth) => {
      begin(response);
      if (nth === 1) await held;
      await upload(job);
      report(response);
    });
    const made: Array<string> = [];
    const first = clipOf();
    const second = clipOf({ layout: { gameTrackId: gameTrack.trackId, cams: [], audioTrackIds: [] } });
    const commands = commandsFake();
    await withRendering(
      { readModels: readModelsOf([first, second]).service, commands: commands.service, clipper: clipperFake().service, media: mediaWithUploads({ made }), renderer: renderer.config },
      async (start) => {
        await start(first.id);
        // Each clip is its own run, so which of two started together gets the first turn is not fixed.
        await expect.poll(() => renderer.seen.length).toBe(1);
        await start(second.id);
        await new Promise((resolve) => setTimeout(resolve, 250));
        // The second clip waits: no job sent, no link made (the first clip needed two).
        expect(renderer.seen).toHaveLength(1);
        expect(made).toHaveLength(2);
        release();
        await expect.poll(() => commands.outcomes.length).toBe(2);
      },
    );
    expect(commands.outcomes.map((outcome) => outcome.kind)).toEqual(["complete", "complete"]);
    expect(renderer.seen.map((entry) => entry.job.clipId)).toEqual([first.id, second.id]);
    expect(made).toHaveLength(3);
  });

  it("hangs up on the renderer at shutdown, records nothing, and sends the clip again at the next start", async () => {
    // The first job is left hanging; the one after the restart is answered.
    const renderer = await fakeRenderer(async (job, response, nth) => {
      begin(response);
      if (nth === 1) return;
      await upload(job);
      report(response);
    });
    const commands = commandsFake();
    const clip = clipOf();
    const parts = { readModels: readModelsOf([clip]).service, commands: commands.service, clipper: clipperFake().service, media: mediaWithUploads(), renderer: renderer.config };
    const databaseUrl = freshDatabase().url;
    await withRendering(parts, async (start) => {
      await start(clip.id);
      await expect.poll(() => renderer.seen.length).toBe(1);
      // Leaving here closes the layer while the renderer is still working.
    }, { databaseUrl });
    expect(commands.outcomes).toEqual([]);
    await expect.poll(() => renderer.seen[0]!.callerLeft).toBe(true);

    await withRendering(parts, () => commands.first, { databaseUrl });
    expect(commands.outcomes).toMatchObject([{ kind: "complete", clipId: clip.id }]);
    expect(renderer.seen.map((entry) => entry.job.clipId)).toEqual([clip.id, clip.id]);
  });

  it("keeps no link, signature or token in the engine's tables", async () => {
    // Two clips through one database: one the renderer makes, one it fails on with a link in what it says.
    const databaseUrl = freshDatabase().url;
    const renderer = await fakeRenderer(async (job, response, nth) => {
      if (nth === 1) return wellBehaved(job, response, nth);
      begin(response);
      response.end(JSON.stringify({ error: "ffmpeg failed", kind: "render", detail: `could not open ${job.request.game?.source}` }) + "\n");
    });
    const clip = clipOf();
    const other = clipOf();
    const commands = commandsFake();
    await withRendering(
      { readModels: readModelsOf([clip, other]).service, commands: commands.service, clipper: clipperFake().service, media: mediaWithUploads({ signed: true }), renderer: renderer.config },
      async (start) => {
        await start(clip.id);
        await commands.first;
        await start(other.id);
        await expect.poll(() => commands.outcomes.length).toBe(2);
        // Let the second run store its last step.
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
      { databaseUrl },
    );
    expect(commands.outcomes.map((outcome) => outcome.kind)).toEqual(["complete", "fail"]);
    expect(renderer.seen[0]!.job.upload.url).toMatch(/writesecret/);
    expect(JSON.stringify(renderer.seen[1]!.job)).toMatch(/readsecret/);
    const kept = await everythingStored(databaseUrl);
    expect(kept).toContain(clip.id);
    expect(kept).not.toMatch(SECRETS);
    expect(kept).not.toMatch(/X-Amz-Signature|https?:\/\/|Bearer/i);
  });
});

describe("the renderer client", () => {
  const job: RenderJob = {
    version: JOB_VERSION,
    request: { start: 0, end: 1, game: { source: "https://b/g.mp4?X-Amz-Signature=readsecret", offset: 0, width: 2, height: 2 }, cams: [], audio: [] },
    upload: { url: "https://b/out.mp4?X-Amz-Signature=writesecret", headers: {} },
  };

  it("reports progress and the result", async () => {
    const renderer = await fakeRenderer((_job, response) => {
      begin(response);
      response.write('{"progress":0.5}\n');
      report(response, 7);
    });
    const progress: Array<number> = [];
    const outcome = await callRenderer({ ...renderer.config, job, onProgress: (seconds) => progress.push(seconds) });
    expect(outcome).toEqual({ _tag: "Rendered", result: { duration: 1, width: 320, height: 180, sizeBytes: 7, renderSeconds: 0.2, uploadSeconds: 0.1 } });
    expect(progress).toEqual([0, 0.5]);
    expect(renderer.seen[0]!.job).toEqual(job);
  });

  it("does not ask again when the answer is a plain no", async () => {
    const renderer = await fakeRenderer((_job, response) => answer(response, 401, { error: "a valid token is required" }));
    const outcome = await callRenderer({ ...renderer.config, job });
    expect(outcome).toEqual({ _tag: "Unavailable", stage: "before", reason: "the renderer answered 401: a valid token is required" });
    expect(renderer.seen).toHaveLength(1);
  });

  it("asks at most twice when the renderer is not ready", async () => {
    const renderer = await fakeRenderer((_job, response) => answer(response, 404, "not here yet"));
    const outcome = await callRenderer({ ...renderer.config, job });
    expect(outcome).toEqual({ _tag: "Unavailable", stage: "before", reason: "the renderer answered 404" });
    expect(renderer.seen).toHaveLength(2);
  });

  it("gives up on a renderer that never starts answering", async () => {
    const renderer = await fakeRenderer(() => undefined, { connectTimeoutMs: 60, attempts: 1 });
    const outcome = await callRenderer({ ...renderer.config, job });
    expect(outcome).toEqual({ _tag: "Unavailable", stage: "before", reason: "no answer in 0 s" });
  });

  it("reads an unstreamed 422 as the clip's failure, and never repeats a signature", async () => {
    const renderer = await fakeRenderer((sent, response) =>
      answer(response, 422, { error: `ffmpeg failed: ${sent.request.game!.source} : 403`, kind: "render", detail: sent.upload.url }),
    );
    const outcome = await callRenderer({ ...renderer.config, job });
    expect(outcome).toEqual({
      _tag: "ClipFailed",
      message: "ffmpeg failed: https://b/g.mp4?<redacted> : 403",
      detail: "https://b/out.mp4?<redacted>",
    });
  });

  it("stops when its caller stops, and the renderer sees the caller leave", async () => {
    const renderer = await fakeRenderer((_job, response) => begin(response));
    const caller = new AbortController();
    const call = callRenderer({ ...renderer.config, job, signal: caller.signal });
    await expect.poll(() => renderer.seen.length).toBe(1);
    caller.abort();
    await expect(call).rejects.toThrow();
    await expect.poll(() => renderer.seen[0]!.callerLeft).toBe(true);
  });
});
