/**
 * Durability of the real workflows on the real stack: the event log, the
 * commands, the projections and the workflow engine all on one test Postgres,
 * the bucket a local directory. Only ffmpeg, LiveKit and the game module are
 * stand-ins.
 *
 * The main test, for every step of every workflow, twice: a server is
 * stopped while that step is at work (once before the step has done
 * anything, once after its work is done but before the engine has stored
 * its answer, which is the worst moment), a second server is started over
 * the same database, and the work must come out finished exactly once: one
 * event of each kind, one file, one run. Stopping a server here interrupts
 * it rather than killing the process; the kill is done by hand on a running
 * API (docs/DECISIONS.md D39 has the transcript).
 */
import { newId, type AssembledTrack, type Highlight, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { MediaTools } from "../src/assembly/media.ts";
import { makeSessionAssemblyInProcess, SessionAssemblyWorkflow, SessionReassemblyWorkflow } from "../src/assembly/SessionAssemblyWorkflow.ts";
import { ClipRenderWorkflow, makeClipRenderingInProcess, makeClipRenderingRemote } from "../src/clipper/ClipRenderWorkflow.ts";
import type { RendererConfig } from "../src/clipper/ClipRenderingRemote.ts";
import { ClipCommandsDirect, MatchCommandsDirect, SessionCommandsDirect } from "../src/domain/index.ts";
import { EventStoreMigrations, EventStorePostgres } from "../src/eventstore/index.ts";
import { SessionDetectionWorkflow } from "../src/detection/SessionDetectionWorkflow.ts";
import { matchWatchable, MatchWatchableWorkflow } from "../src/matches/MatchWatchableWorkflow.ts";
import { clipIdFor } from "../src/matches/watchable.ts";
import { readModelsPostgres } from "../src/projections/index.ts";
import { Clipper, ClipRenderError, ClipRendering, type ClipperShape } from "../src/services/Clipper.ts";
import { ClipCommands, MatchCommands, SessionCommands } from "../src/services/Commands.ts";
import { EventStoreError } from "../src/services/EventStore.ts";
import { Highlights } from "../src/services/Highlights.ts";
import { LiveKit } from "../src/services/LiveKit.ts";
import { MediaStore, mediaKeys, type MediaStoreShape } from "../src/services/MediaStore.ts";
import { ReadModels } from "../src/services/ReadModels.ts";
import { SessionAssembly } from "../src/services/SessionAssembly.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";
import { freshDatabase } from "../src/testing/postgres.ts";
import { everythingStored, queryRows, testPostgres } from "../src/testing/workflows.ts";
import { workflowEngine } from "../src/workflows/engine.ts";
import { clipRequestedTrigger, matchEndedTrigger, sessionEndedTrigger, workflows } from "../src/workflows/installed.ts";
import { WorkflowRuns, workflowRuns } from "../src/workflows/runs.ts";
import { StepHooks } from "../src/workflows/steps.ts";
import { workflowTriggers, WorkflowTriggers } from "../src/workflows/triggers.ts";

vi.setConfig({ testTimeout: 60_000 });

// ---------------------------------------------------------------------------
// A world (what outlives a server) and servers over it
// ---------------------------------------------------------------------------

const root = mkdtempSync(join(tmpdir(), "durability-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface World {
  /** The database: the event log, the read models, the workflow engine's tables. */
  readonly databaseUrl: string;
  readonly bucket: string;
  readonly store: MediaStoreShape;
  readonly tempRoot: string;
  /** What the stand-ins were asked to do, over every server of the test. */
  readonly calls: { render: number; probe: Array<string>; preview: number; rendererJobs: number };
  /** What the game module calls this world's highlights. */
  highlights: ReadonlyArray<Highlight>;
}

const newWorld = (): World => {
  const directory = mkdtempSync(join(root, "world-"));
  const tempRoot = join(directory, "tmp");
  mkdirSync(tempRoot);
  return {
    databaseUrl: freshDatabase().url,
    bucket: join(directory, "bucket"),
    store: makeMediaStoreLocal(join(directory, "bucket")),
    tempRoot,
    calls: { render: 0, probe: [], preview: 0, rendererJobs: 0 },
    highlights: [],
  };
};

type TriggerName = "clip" | "session" | "match";
const triggerOf = { clip: clipRequestedTrigger, session: sessionEndedTrigger, match: matchEndedTrigger };

interface ServerOptions {
  /** Block for ever at this point of this step: where `stop()` then cuts the server off. */
  readonly stopAt?: { readonly step: string; readonly when: "before" | "after" };
  /** Which events start work. */
  readonly triggers: ReadonlyArray<TriggerName>;
  /** ffmpeg fails on every clip. */
  readonly failRender?: boolean;
  /** The event log cannot take a clip's outcome. */
  readonly failRecording?: boolean;
  /** Send clips to a renderer first. */
  readonly renderer?: RendererConfig;
  readonly media?: MediaStoreShape;
}

/** The server without anything that does work: only the log, the commands and the read models. */
const quiet = (world: World) =>
  Layer.mergeAll(SessionCommandsDirect, ClipCommandsDirect, MatchCommandsDirect).pipe(
    Layer.provideMerge(readModelsPostgres({ pollInterval: "20 millis" })),
    Layer.provideMerge(EventStorePostgres),
    Layer.provideMerge(EventStoreMigrations),
    Layer.provideMerge(testPostgres(world.databaseUrl)),
  );

const startServer = (world: World, options: ServerOptions) => {
  let reached!: () => void;
  const atStop = new Promise<void>((resolve) => (reached = resolve));
  const hold = (when: "before" | "after") => (name: string) =>
    options.stopAt?.step === name && options.stopAt.when === when ? Effect.andThen(Effect.sync(reached), Effect.never) : Effect.void;

  const clipper: ClipperShape = {
    render: (request) =>
      Effect.suspend(() => {
        world.calls.render++;
        if (options.failRender) return Effect.fail(new ClipRenderError({ message: "ffmpeg failed" }));
        writeFileSync(request.outputPath, "clip");
        return Effect.succeed({ duration: 1, width: 320, height: 180, sizeBytes: 4 });
      }),
  };
  const preview = (output: string) =>
    Effect.sync(() => {
      world.calls.preview++;
      writeFileSync(output, "preview");
    });
  const tools: MediaTools = {
    probe: (source) =>
      Effect.sync(() => {
        world.calls.probe.push(source);
        return { duration: 10, video: { codec: "h264", width: 640, height: 480, fps: 30 }, audio: [] };
      }),
    gamePreview: (request) => preview(request.output),
    cameraPreview: (request) => preview(request.output),
  };

  const rendering = { tempRoot: world.tempRoot, lookupAttempts: 50, lookupDelay: "20 millis", recordAttempts: 1 } as const;
  // The real commands, except that recording a finished clip fails as it does when the database is away.
  const brokenLog = Layer.effect(
    ClipCommands,
    Effect.map(ClipCommands, (real) => ({
      ...real,
      complete: () => Effect.fail(new EventStoreError({ message: "connection refused at https://db.internal/?X-Amz-Signature=nothing" })),
    })),
  );
  const registered = Layer.mergeAll(
    options.renderer ? makeClipRenderingRemote(options.renderer, rendering) : makeClipRenderingInProcess(rendering),
    makeSessionAssemblyInProcess({
      tempRoot: world.tempRoot,
      tools,
      attempts: 1,
      stepAttempts: 1,
      waitTimes: { settleSeconds: 0.02, recordingSeconds: 0.02, emptySeconds: 0.05, goneSeconds: 0.02, goneLooks: 3 },
    }),
    matchWatchable({ waitSeconds: 0.05, maxHighlights: 2 }),
  ).pipe(Layer.provide(options.failRecording ? brokenLog : Layer.empty));
  const layer = Layer.mergeAll(
    workflowTriggers(options.triggers.map((name) => triggerOf[name]), { pollInterval: "20 millis" }),
    workflowRuns(workflows),
  ).pipe(
    Layer.provideMerge(registered),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(StepHooks, { before: hold("before"), after: hold("after") }),
        Layer.succeed(Clipper, clipper),
        Layer.succeed(MediaStore, options.media ?? world.store),
        Layer.succeed(LiveKit, { activeRecordings: () => Effect.succeed(0) } as never),
        Layer.succeed(Highlights, { forSession: () => Effect.sync(() => world.highlights) }),
      ),
    ),
    Layer.provideMerge(workflowEngine({ pollInterval: "100 millis", shutdownGrace: "50 millis" })),
    Layer.provideMerge(quiet(world)),
  );
  const runtime = ManagedRuntime.make(layer);
  return { run: runtime.runPromise, atStop, stop: () => runtime.dispose() };
};
type Server = ReturnType<typeof startServer>;

const system = { cause: { _tag: "System" as const } };

// ---------------------------------------------------------------------------
// Things that happen, and ways to look at what came of them
// ---------------------------------------------------------------------------

const upload = (world: World, key: string) => {
  const path = join(world.bucket, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "recording");
};

/** A night with a game feed and a camera, recorded and ended: what "Stop for the night" leaves. */
const endedNight = (world: World, tracks = 2) => {
  const sessionId = newId();
  const trackIds = Array.from({ length: tracks }, () => newId());
  const effect = Effect.gen(function* () {
    const sessions = yield* SessionCommands;
    const startedAt = new Date("2026-11-27T20:00:00.000Z");
    yield* sessions.start({ sessionId, title: "Friday", startedAt }, system);
    for (const [index, trackId] of trackIds.entries()) {
      const file = `raw/${sessionId}/${trackId}.mp4`;
      upload(world, file);
      yield* sessions.recordTrack(
        sessionId,
        { trackId, kind: index === 0 ? "game" : "camera", label: `Feed ${index}`, startedAt, endedAt: new Date(startedAt.getTime() + 10_000), file, mimeType: "video/mp4" },
        system,
      );
    }
    yield* sessions.end(sessionId, { endedAt: new Date(startedAt.getTime() + 10_000) }, system);
  });
  return { sessionId, trackIds, effect };
};

/** A session that is assembled and ready to cut clips from. */
const readySession = (world: World) => {
  const night = endedNight(world);
  const [game, camera] = night.trackIds as [Id, Id];
  const track = (trackId: Id, kind: AssembledTrack["kind"]): AssembledTrack => ({
    trackId,
    kind,
    label: kind,
    offset: 0,
    original: `raw/${night.sessionId}/${trackId}.mp4`,
    width: 640,
    height: 480,
    fps: 30,
    hasAudio: kind === "game",
  });
  const effect = Effect.gen(function* () {
    yield* night.effect;
    yield* (yield* SessionCommands).assemble(
      night.sessionId,
      { duration: 60, referenceTrackId: game, tracks: [track(game, "game"), track(camera, "camera")] },
      system,
    );
    yield* (yield* ReadModels).caughtUp;
  });
  return { sessionId: night.sessionId, game, camera, effect };
};

const requestClip = (session: { readonly sessionId: Id; readonly game: Id }, clipId: Id = newId()) => ({
  clipId,
  effect: Effect.gen(function* () {
    yield* (yield* ClipCommands).request(
      {
        clipId,
        sessionId: session.sessionId,
        title: "Big win",
        start: 1,
        end: 2,
        layout: { gameTrackId: session.game, cams: [], audioTrackIds: [session.game] },
        requestedByUserId: "u-1",
      },
      system,
    );
  }),
});

/** The types of the events on one stream, in order. */
const eventsOn = async (world: World, stream: string) =>
  (await queryRows<{ type: string }>(world.databaseUrl, "select type from events where stream_id = $1 order by version", [stream])).map(
    (row) => row.type,
  );

const countOf = async (world: World, type: string) =>
  Number((await queryRows<{ n: string }>(world.databaseUrl, "select count(*) as n from events where type = $1", [type]))[0]!.n);

const filesUnder = async (world: World, prefix: string) => (await Effect.runPromise(world.store.list(prefix))).map((object) => object.key);

/** Every run of a workflow, as the admin sees them. */
const runsOf = async (server: Server, workflow: string) =>
  (await server.run(Effect.flatMap(WorkflowRuns, (runs) => runs.list({ limit: 1000 })))).filter((run) => run.workflow === workflow);

/** Waits until the one run of this workflow has ended, and returns how. */
const ended = async (server: Server, workflow: string) => {
  await vi.waitFor(async () => expect((await runsOf(server, workflow)).map((run) => run.status)).toEqual(["done"]), { timeout: 20_000, interval: 50 });
  return (await runsOf(server, workflow))[0]!.detail;
};

/**
 * The whole shape of a durability case: a server that stops at `stopAt`,
 * something that happens, the stop, a second server, and the wait for the
 * work to be finished.
 */
const acrossAStop = async (
  world: World,
  first: ServerOptions,
  happen: Effect.Effect<unknown, unknown, any>,
  workflow: string,
  second: Partial<ServerOptions> = {},
) => {
  const dying = startServer(world, first);
  await dying.run(happen as Effect.Effect<unknown, unknown, never>);
  await dying.atStop;
  await dying.stop();
  const { stopAt: _, ...rest } = first;
  const next = startServer(world, { ...rest, ...second });
  const outcome = await ended(next, workflow);
  return { next, outcome };
};

const beforeAndAfter = (steps: ReadonlyArray<string>) =>
  steps.flatMap((step) => [
    { step, when: "before" as const },
    { step, when: "after" as const },
  ]);

// ---------------------------------------------------------------------------
// Clip rendering
// ---------------------------------------------------------------------------

describe("a clip's render, with the server stopped in the middle of each step", () => {
  it.each(beforeAndAfter(["find", "render-here", "record-result"]))(
    "is rendered exactly once when the server stops $when the work of $step",
    async (stopAt) => {
      const world = newWorld();
      const session = readySession(world);
      const clip = requestClip(session);
      const { next, outcome } = await acrossAStop(world, { triggers: ["clip"], stopAt }, Effect.andThen(session.effect, clip.effect), "ClipRender");
      expect(outcome).toBe("rendered");
      expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested", "ClipRendered"]);
      expect(await filesUnder(world, mediaKeys.clipFolder(clip.clipId))).toEqual([`clips/${clip.clipId}/big-win.mp4`]);
      // ffmpeg ran once, except where the server stopped with the file made and that fact not yet stored.
      expect(world.calls.render).toBe(stopAt.step === "render-here" && stopAt.when === "after" ? 2 : 1);
      expect(await filesUnder(world, "")).not.toContain(expect.stringMatching(/tmp/));
      await next.stop();
    },
  );

  it.each(beforeAndAfter(["render-here", "clean-up", "record-failure"]))(
    "is failed exactly once when ffmpeg fails and the server stops $when the work of $step",
    async (stopAt) => {
      const world = newWorld();
      const session = readySession(world);
      const clip = requestClip(session);
      const { next, outcome } = await acrossAStop(
        world,
        { triggers: ["clip"], stopAt, failRender: true },
        Effect.andThen(session.effect, clip.effect),
        "ClipRender",
      );
      expect(outcome).toBe("failed");
      expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested", "ClipFailed"]);
      expect(await filesUnder(world, mediaKeys.clipFolder(clip.clipId))).toEqual([]);
      const clipRecord = await next.run(Effect.flatMap(ReadModels, (read) => Effect.andThen(read.caughtUp, read.getClip(clip.clipId))));
      expect(clipRecord).toMatchObject({ status: "failed", failure: "the video could not be encoded" });
      await next.stop();
    },
  );

  it("renders a clip once when it is started many times at once, from two servers and from the log", async () => {
    const world = newWorld();
    const session = readySession(world);
    const clip = requestClip(session);
    const one = startServer(world, { triggers: ["clip"] });
    const two = startServer(world, { triggers: ["clip"] });
    await one.run(Effect.andThen(session.effect, clip.effect));
    const start = Effect.flatMap(ClipRendering, (rendering) => rendering.start(clip.clipId));
    await Promise.all([one.run(start), one.run(start), two.run(start), two.run(start)]);
    expect(await ended(one, "ClipRender")).toBe("rendered");
    await one.run(start);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested", "ClipRendered"]);
    expect(world.calls.render).toBe(1);
    expect(await runsOf(two, "ClipRender")).toHaveLength(1);
    await Promise.all([one.stop(), two.stop()]);
  });

  it("renders a clip that was requested while nothing was running to render it", async () => {
    // The request reached the log and the process died before it started the render: only the log knows.
    const world = newWorld();
    const session = readySession(world);
    const clip = requestClip(session);
    const writer = ManagedRuntime.make(quiet(world));
    await writer.runPromise(Effect.andThen(session.effect, clip.effect));
    await writer.dispose();
    expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested"]);

    const server = startServer(world, { triggers: ["clip"] });
    expect(await ended(server, "ClipRender")).toBe("rendered");
    expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested", "ClipRendered"]);
    // The trigger has read to the end of the log, and remembers it over a restart.
    const status = await server.run(Effect.flatMap(WorkflowTriggers, (triggers) => triggers.status));
    expect(status).toEqual([{ name: "clip-render", eventType: "ClipRequested", position: status[0]!.head, head: status[0]!.head }]);
    await server.stop();
    const again = startServer(world, { triggers: ["clip"] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(world.calls.render).toBe(1);
    expect(await runsOf(again, "ClipRender")).toHaveLength(1);
    await again.stop();
  });

  /** A clip whose file is made and uploaded, and whose run is parked because the outcome could not be recorded. */
  const parkedAfterRendering = async (world: World) => {
    const session = readySession(world);
    const clip = requestClip(session);
    const server = startServer(world, { triggers: ["clip"], failRecording: true });
    await server.run(Effect.andThen(session.effect, clip.effect));
    await vi.waitFor(async () => expect((await runsOf(server, "ClipRender")).map((run) => run.status)).toEqual(["failed"]), { timeout: 20_000 });
    const run = (await runsOf(server, "ClipRender"))[0]!;
    return { clip, server, run };
  };

  it("parks the run, keeping the file, when the outcome cannot be recorded; continuing it records the file without rendering again", async () => {
    const world = newWorld();
    const { clip, server, run } = await parkedAfterRendering(world);
    expect(run).toMatchObject({ lastStep: "record-result", detail: expect.stringContaining("record-result: EventStoreError") });
    expect(run.detail).not.toMatch(/Signature=nothing/);
    // The clip is still "rendering" for its owner, and its file is there.
    expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested"]);
    expect(await filesUnder(world, mediaKeys.clipFolder(clip.clipId))).toHaveLength(1);
    await server.stop();

    // The database is back. Nothing happens by itself: a parked run waits for a person.
    const next = startServer(world, { triggers: ["clip"] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested"]);
    await next.run(Effect.flatMap(WorkflowRuns, (runs) => runs.resume("ClipRender", run.executionId)));
    expect(await ended(next, "ClipRender")).toBe("rendered");
    expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested", "ClipRendered"]);
    expect(world.calls.render).toBe(1);
    await next.stop();
  });

  it("records an abandoned clip as failed, once, and empties its folder", async () => {
    const world = newWorld();
    const { clip, server, run } = await parkedAfterRendering(world);
    const abandoned = await server.run(Effect.flatMap(WorkflowRuns, (runs) => runs.abandon("ClipRender", run.executionId)));
    expect(abandoned).toMatchObject({ status: "abandoned" });
    expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested", "ClipFailed"]);
    expect(await filesUnder(world, mediaKeys.clipFolder(clip.clipId))).toEqual([]);
    await server.stop();

    const next = startServer(world, { triggers: ["clip"] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested", "ClipFailed"]);
    const record = await next.run(Effect.flatMap(ReadModels, (read) => Effect.andThen(read.caughtUp, read.getClip(clip.clipId))));
    expect(record).toMatchObject({ status: "failed", failure: "rendering was stopped by an admin" });
    expect(world.calls.render).toBe(1);
    await next.stop();
  });
});

// ---------------------------------------------------------------------------
// Clip rendering through the renderer
// ---------------------------------------------------------------------------

const servers: Array<http.Server> = [];
afterAll(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});
const listen = (server: http.Server) =>
  new Promise<string>((resolve) => {
    servers.push(server);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });

/** A bucket that takes uploads over HTTP, and a renderer that "renders" by uploading four bytes. */
const withRenderer = async (world: World) => {
  const sink = await listen(
    http.createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const path = join(world.bucket, decodeURIComponent(new URL(request.url!, "http://sink").pathname));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.concat(chunks));
      response.writeHead(200).end();
    }),
  );
  const url = await listen(
    http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) body += chunk;
      world.calls.rendererJobs++;
      const job = JSON.parse(body) as { upload: { url: string; headers: Record<string, string> } };
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write('{"progress":0}\n');
      await fetch(job.upload.url, { method: "PUT", headers: job.upload.headers, body: "clip" });
      response.end(JSON.stringify({ result: { duration: 1, width: 320, height: 180, sizeBytes: 4, renderSeconds: 0.2, uploadSeconds: 0.1 } }) + "\n");
    }),
  );
  const media: MediaStoreShape = {
    ...world.store,
    urlFor: (key) => Effect.succeed(`https://bucket.test/${key}?X-Amz-Signature=readsecret`),
    uploadUrlFor: (key) => Effect.succeed({ url: `${sink}/${key}?X-Amz-Signature=writesecret`, headers: { "content-type": "video/mp4" } }),
  };
  const renderer: RendererConfig = { url, token: "renderer-token-not-for-storage", retryDelayMs: 5, connectTimeoutMs: 2000, stallTimeoutMs: 2000 };
  return { media, renderer };
};

describe("a clip's render in the renderer, with the server stopped in the middle of each step", () => {
  it.each(beforeAndAfter(["ask-renderer", "check-upload", "record-result"]))(
    "is rendered exactly once when the server stops $when the work of $step",
    async (stopAt) => {
      const world = newWorld();
      const { media, renderer } = await withRenderer(world);
      const session = readySession(world);
      const clip = requestClip(session);
      const { next, outcome } = await acrossAStop(
        world,
        { triggers: ["clip"], stopAt, media, renderer },
        Effect.andThen(session.effect, clip.effect),
        "ClipRender",
      );
      expect(outcome).toBe("rendered");
      expect(await eventsOn(world, `clip/${clip.clipId}`)).toEqual(["ClipRequested", "ClipRendered"]);
      expect(await filesUnder(world, mediaKeys.clipFolder(clip.clipId))).toEqual([`clips/${clip.clipId}/big-win.mp4`]);
      // The renderer was asked once, except where the server stopped with its answer in hand and not yet stored.
      expect(world.calls.rendererJobs).toBe(stopAt.step === "ask-renderer" && stopAt.when === "after" ? 2 : 1);
      expect(world.calls.render).toBe(0);
      // Nothing that was signed, and no token, is in what the engine keeps.
      expect(await everythingStored(world.databaseUrl)).not.toMatch(/readsecret|writesecret|renderer-token|X-Amz|https?:\/\//);
      await next.stop();
    },
  );
});

// ---------------------------------------------------------------------------
// Session assembly
// ---------------------------------------------------------------------------

describe("a night's assembly, with the server stopped in the middle of each step", () => {
  const cases = (["look/1", "tracks", "measure/GAME", "measure/CAMERA", "preview/GAME", "preview/CAMERA", "record"] as const).flatMap(
    (step) => [
      { step, when: "before" as const },
      { step, when: "after" as const },
    ],
  );

  it.each(cases)("is assembled exactly once when the server stops $when the work of $step", async ({ step, when }) => {
    const world = newWorld();
    const night = endedNight(world);
    const [game, camera] = night.trackIds as [Id, Id];
    const stopAt = { step: step.replace("GAME", game).replace("CAMERA", camera), when };
    const { next, outcome } = await acrossAStop(world, { triggers: ["session"], stopAt }, night.effect, "SessionAssembly");
    expect(outcome).toBe("assembled");
    const events = await eventsOn(world, `session/${night.sessionId}`);
    expect(events.filter((type) => type === "SessionAssembled")).toHaveLength(1);
    expect(events.at(-1)).toBe("SessionAssembled");
    expect((await filesUnder(world, `sessions/${night.sessionId}/preview/`)).sort()).toEqual(
      [mediaKeys.preview(night.sessionId, game), mediaKeys.preview(night.sessionId, camera)].sort(),
    );
    // Each recording was measured once and each preview encoded once, except the one whose step the stop cut off.
    const cutOff = when === "after" ? step.split("/")[0] : undefined;
    expect(world.calls.probe).toHaveLength(cutOff === "measure" ? 3 : 2);
    expect(world.calls.preview).toBe(cutOff === "preview" ? 3 : 2);
    const session = await next.run(Effect.flatMap(ReadModels, (read) => Effect.andThen(read.caughtUp, read.getSession(night.sessionId))));
    expect(session).toMatchObject({ status: "ready", tracks: [{ trackId: game }, { trackId: camera }] });
    await next.stop();
  });

  it.each(beforeAndAfter(["look/2", "delete-empty"]))(
    "deletes a night that recorded nothing exactly once when the server stops $when the work of $step",
    async (stopAt) => {
      const world = newWorld();
      const night = endedNight(world, 0);
      const { next, outcome } = await acrossAStop(world, { triggers: ["session"], stopAt }, night.effect, "SessionAssembly");
      expect(outcome).toBe("deleted");
      expect(await eventsOn(world, `session/${night.sessionId}`)).toEqual(["SessionStarted", "SessionEnded", "SessionDeleted"]);
      await next.stop();
    },
  );

  it("assembles a night once when it is started many times at once, from two servers and from the log", async () => {
    const world = newWorld();
    const night = endedNight(world);
    const one = startServer(world, { triggers: ["session"] });
    const two = startServer(world, { triggers: ["session"] });
    await one.run(night.effect);
    const start = Effect.flatMap(SessionAssembly, (assembly) => assembly.start(night.sessionId));
    await Promise.all([one.run(start), one.run(start), two.run(start), two.run(start)]);
    expect(await ended(one, "SessionAssembly")).toBe("assembled");
    await two.run(start);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await eventsOn(world, `session/${night.sessionId}`)).filter((type) => type === "SessionAssembled")).toHaveLength(1);
    expect(world.calls.probe).toHaveLength(2);
    expect(world.calls.preview).toBe(2);
    await Promise.all([one.stop(), two.stop()]);
  });

  it("leaves a seeded session alone: it is ended and assembled by its seed, and its run finds nothing to do", async () => {
    const world = newWorld();
    const session = readySession(world);
    const server = startServer(world, { triggers: ["session"] });
    await server.run(session.effect);
    expect(await ended(server, "SessionAssembly")).toBe("skipped");
    expect((await eventsOn(world, `session/${session.sessionId}`)).filter((type) => type === "SessionAssembled")).toHaveLength(1);
    expect(world.calls.probe).toEqual([]);
    await server.stop();
  });
});

// ---------------------------------------------------------------------------
// The match workflow
// ---------------------------------------------------------------------------

/** A match from 5 s to 25 s of a ready session, with two highlights inside it and one outside. */
const endedMatch = (world: World, session: { readonly sessionId: Id; readonly game: Id; readonly camera: Id }) => {
  const matchId = newId();
  world.highlights = [
    { at: 10, label: "KO", trackIds: [session.camera] },
    { at: 20, label: "KO", trackIds: [] },
    { at: 40, label: "KO in another match", trackIds: [] },
  ];
  const effect = Effect.gen(function* () {
    const matches = yield* MatchCommands;
    yield* matches.start({ matchId, sessionId: session.sessionId, startedAt: 5 }, system);
    yield* matches.end(matchId, { endedAt: 25 }, system);
  });
  const clipIds = [clipIdFor(matchId, "match"), clipIdFor(matchId, "highlight/10000"), clipIdFor(matchId, "highlight/20000")];
  return { matchId, clipIds, effect };
};

describe("making an ended match watchable, with the server stopped in the middle of each step", () => {
  const madeOnce = async (world: World, match: { readonly clipIds: ReadonlyArray<Id> }) => {
    for (const clipId of match.clipIds) expect(await eventsOn(world, `clip/${clipId}`)).toEqual(["ClipRequested", "ClipRendered"]);
    expect(await countOf(world, "ClipRequested")).toBe(3);
    expect(await countOf(world, "ClipRendered")).toBe(3);
    expect(world.calls.render).toBe(3);
  };

  it.each(beforeAndAfter(["source/1", "encode-range", "highlights"]))(
    "encodes the match and its highlights exactly once when the server stops $when the work of $step",
    async (stopAt) => {
      const world = newWorld();
      const session = readySession(world);
      const match = endedMatch(world, session);
      const first: ServerOptions = { triggers: ["clip", "match"], stopAt };
      // The session is there before the server with the match's trigger first starts; the match ends after.
      const writer = ManagedRuntime.make(quiet(world));
      await writer.runPromise(session.effect);
      await writer.dispose();
      const { next, outcome } = await acrossAStop(world, first, match.effect, "MatchWatchable");
      expect(outcome).toBe("watchable");
      await madeOnce(world, match);
      expect(await runsOf(next, "MatchWatchable")).toHaveLength(1);
      const clip = await next.run(Effect.flatMap(ReadModels, (read) => Effect.andThen(read.caughtUp, read.getClip(match.clipIds[0]!))));
      expect(clip).toMatchObject({ status: "ready", start: 5, end: 25, title: "Match at 0:05", createdByUserId: "system:match-workflow" });
      await next.stop();
    },
  );

  it("waits, across a restart, for the match's session to be assembled, and starts nothing twice", async () => {
    const world = newWorld();
    const night = endedNight(world);
    const [game, camera] = night.trackIds as [Id, Id];
    const match = endedMatch(world, { sessionId: night.sessionId, game, camera });
    // No session trigger: the night stays unassembled until this test says so.
    const first = startServer(world, { triggers: ["clip", "match"] });
    await first.run(night.effect);
    await first.run(match.effect);
    // It looks, finds the session not ready, waits and looks again. (A wait this short is held in
    // memory, so the run shows as running; the two minutes of the real setting show as waiting.)
    await vi.waitFor(
      async () => expect((await runsOf(first, "MatchWatchable"))[0]?.lastStep).toMatch(/^(source|DurableClock\/source)\/[3-9]/),
      { timeout: 10_000 },
    );
    await first.stop();
    expect(await countOf(world, "ClipRequested")).toBe(0);

    const second = startServer(world, { triggers: ["clip", "session", "match"] });
    // The session's trigger starts at the beginning of the log, finds the night and assembles it; the match follows.
    expect(await ended(second, "MatchWatchable")).toBe("watchable");
    // The assembled night is ten seconds long (the stand-in recordings are), so the match is cut
    // off at its end and only the first highlight falls inside it: two clips, each asked for once.
    expect(await countOf(world, "ClipRequested")).toBe(2);
    expect(await countOf(world, "ClipRendered")).toBe(2);
    const whole = await second.run(Effect.flatMap(ReadModels, (read) => Effect.andThen(read.caughtUp, read.getClip(match.clipIds[0]!))));
    expect(whole).toMatchObject({ status: "ready", start: 5, end: 10 });
    expect(await runsOf(second, "MatchWatchable")).toHaveLength(1);
    await second.stop();
  });

  it("does nothing for matches that ended before it was switched on, or while it is off", async () => {
    const world = newWorld();
    const session = readySession(world);
    const before = endedMatch(world, session);
    const off = startServer(world, { triggers: ["clip"] });
    await off.run(session.effect);
    await off.run(before.effect);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await runsOf(off, "MatchWatchable")).toEqual([]);
    await off.stop();

    // Switched on: its trigger starts at the end of the log, so the old match stays as it is.
    const on = startServer(world, { triggers: ["clip", "match"] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await runsOf(on, "MatchWatchable")).toEqual([]);
    const after = endedMatch(world, session);
    await on.run(after.effect);
    expect(await ended(on, "MatchWatchable")).toBe("watchable");
    expect(await eventsOn(world, `clip/${before.clipIds[0]}`)).toEqual([]);
    expect(await eventsOn(world, `clip/${after.clipIds[0]}`)).toEqual(["ClipRequested", "ClipRendered"]);
    await on.stop();
  });
});

// The workflows are the ones the admin's list knows by name (the offline detection pass, D47, is tested in detectionPasses.test.ts).
it("names every workflow the server runs", () => {
  expect(workflows.map((workflow) => workflow._tag).sort()).toEqual(
    [ClipRenderWorkflow._tag, MatchWatchableWorkflow._tag, SessionAssemblyWorkflow._tag, SessionReassemblyWorkflow._tag, SessionDetectionWorkflow._tag].sort(),
  );
});
