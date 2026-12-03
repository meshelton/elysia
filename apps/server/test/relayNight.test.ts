/**
 * A night on the relay, from the API's side (docs/DECISIONS.md D41's eight
 * stories, D43).
 *
 * Everything of ours is real: the application over real HTTP, the commands,
 * the event log, the projections and the workflow engine on a test Postgres,
 * the bucket a local directory, tokens and signatures made and checked by
 * the contract's own helpers. Three things are stand-ins: sign-in (the
 * cookie is the user's id), ffmpeg (a recording is a few bytes that say
 * "video" or "audio"), and the relay itself (`testing/fakeRelay.ts`, which
 * has the contract's endpoints, callbacks and storage layout and no media).
 *
 * The waits are cut short: an empty room is closed after a third of a
 * second, a close is asked for again after a fifth.
 */
import {
  parseCompanionLink,
  RELAY_CALLBACK_PATH,
  RELAY_PROTOCOL_VERSION,
  relayEventIds,
  relayKeys,
  relaySignalUrl,
  relayWhipUrl,
  signRelayRequest,
  verifyRelayToken,
  type CompanionFeed,
  type Id,
  type RelayCallback,
  type RelayJoin,
  type RelayTrackFacts,
  type User,
} from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { MediaTools } from "../src/assembly/media.ts";
import { makeSessionAssemblyInProcess } from "../src/assembly/SessionAssemblyWorkflow.ts";
import { timelineColours } from "@smash-clips/clipper/testing";
import { makeRelayAudio, makeRelayVideo } from "../src/testing/relayMedia.ts";
import { statSync } from "node:fs";
import { readFeedToken } from "../src/companion/codes.ts";
import { ClipCommandsDirect, MatchCommandsDirect, SessionCommandsDirect } from "../src/domain/index.ts";
import { EventStoreMigrations, EventStorePostgres } from "../src/eventstore/index.ts";
import { serveRelayHttpApp } from "../src/http/app.ts";
import { readModelsPostgres } from "../src/projections/index.ts";
import { RelayLive } from "../src/relay/client.ts";
import { LiveRoomOverRelay } from "../src/relay/liveRoom.ts";
import { lookAtRelayAtStart, relayNights } from "../src/relay/RoomWorkflows.ts";
import { Auth, type AuthShape } from "../src/services/Auth.ts";
import { ClipRendering } from "../src/services/Clipper.ts";
import { CompanionLive } from "../src/services/Companion.ts";
import { LiveKit, LiveKitUnavailable, WebhookRejected, type LiveKitShape } from "../src/services/LiveKit.ts";
import { MediaStore } from "../src/services/MediaStore.ts";
import { ReadModels } from "../src/services/ReadModels.ts";
import { FakeRelay } from "../src/testing/fakeRelay.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";
import { freshDatabase } from "../src/testing/postgres.ts";
import { everythingStored, queryRows, testPostgres } from "../src/testing/workflows.ts";
import { workflowEngine } from "../src/workflows/engine.ts";
import { everyWorkflow, relayRoomCloseTrigger, sessionEndedTrigger } from "../src/workflows/installed.ts";
import { workflowRuns } from "../src/workflows/runs.ts";
import { workflowTriggers } from "../src/workflows/triggers.ts";

vi.setConfig({ testTimeout: 60_000 });

const SECRET = "a-relay-secret-shared-by-both-sides-0123456789";
const COMPANION_SECRET = "a-test-secret-for-companion-links-123456";
const RELAY_PUBLIC = "https://relay.example.test";

const users: Record<string, User> = {
  admin: { id: "u-admin", name: "Ada", email: "ada@example.test", role: "admin" },
  mel: { id: "u-mel", name: "Mel", email: "mel@example.test", role: "member" },
  sam: { id: "u-sam", name: "Sam", email: "sam@example.test", role: "member" },
};
type Who = keyof typeof users;

const authFake: AuthShape = {
  signInOptions: { discord: false },
  handler: async () => new Response(null, { status: 204 }),
  // The test's "session cookie" is simply the user's id.
  userFromHeaders: (headers) =>
    Effect.sync(() => Object.values(users).find((user) => user.id === /session=([\w-]+)/.exec(headers.get("cookie") ?? "")?.[1])),
  listUsers: Effect.succeed([]),
  setRole: () => Effect.die("not used"),
  listInvites: Effect.succeed([]),
  createInvite: () => Effect.die("not used"),
  revokeInvite: () => Effect.die("not used"),
  bootstrapAdmin: () => Effect.void,
};

/** LiveKit as it is when the relay runs the room: not configured, so off. Nothing may ask it anything. */
const liveKitOff: LiveKitShape = {
  publicUrl: undefined,
  available: Effect.succeed(false),
  listRooms: Effect.fail(new LiveKitUnavailable({ message: "LiveKit was asked for its rooms" })),
  createRoom: () => Effect.die("LiveKit was asked to make a room"),
  deleteRoom: () => Effect.die("LiveKit was asked to close a room"),
  activeRecordings: () => Effect.die("LiveKit was asked what is recording"),
  createFeedIngress: () => Effect.die("LiveKit was asked for an ingress"),
  deleteIngress: () => Effect.die("LiveKit was asked to delete an ingress"),
  deleteIngresses: () => Effect.die("LiveKit was asked to delete ingresses"),
  tokenFor: () => Effect.die("LiveKit was asked for a token"),
  readWebhook: () => Effect.fail(new WebhookRejected({ message: "not configured" })),
};

// ---------------------------------------------------------------------------
// A world (what outlives an API process) and API processes over it
// ---------------------------------------------------------------------------

const root = mkdtempSync(join(tmpdir(), "relay-night-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface World {
  readonly databaseUrl: string;
  readonly bucket: string;
  readonly relay: FakeRelay;
  readonly tempRoot: string;
}

interface Api {
  readonly url: string;
  readonly run: <A, E>(effect: Effect.Effect<A, E, ReadModels>) => Promise<A>;
  readonly stop: () => Promise<void>;
}

const worlds: Array<{ world: World; apis: Array<Api> }> = [];

afterEach(async () => {
  for (const { world, apis } of worlds.splice(0)) {
    for (const api of apis) await api.stop();
    await world.relay.close();
  }
});

/** A recording's stand-in bytes say what it is, so the stand-in ffprobe can tell. */
const fileFor = (track: RelayTrackFacts): Uint8Array | undefined =>
  track.label.startsWith("silent") ? undefined : new TextEncoder().encode(track.codec.mimeType.startsWith("video/") ? "video" : "audio");

const tools: MediaTools = {
  probe: (source) =>
    Effect.sync(() =>
      readFileSync(source, "utf8") === "video"
        ? { duration: 10, video: { codec: "h264", width: 1280, height: 720, fps: 30 }, audio: [] }
        : { duration: 10, video: undefined, audio: [{ codec: "opus", channels: 2 }] },
    ),
  gamePreview: (request) => Effect.sync(() => writeFileSync(request.output, "preview")),
  cameraPreview: (request) => Effect.sync(() => writeFileSync(request.output, "preview")),
};

const newWorld = async (options: { readonly fileFor?: typeof fileFor } = {}): Promise<World> => {
  const directory = mkdtempSync(join(root, "world-"));
  const bucket = join(directory, "bucket");
  const tempRoot = join(directory, "tmp");
  mkdirSync(bucket);
  mkdirSync(tempRoot);
  const relay = new FakeRelay({ secret: SECRET, bucket, fileFor: options.fileFor ?? fileFor });
  await relay.listen();
  const world = { databaseUrl: freshDatabase().url, bucket, relay, tempRoot };
  worlds.push({ world, apis: [] });
  return world;
};

/** Starts an API process over the world, and points the relay's callbacks at it. */
const startApi = async (world: World, options: { readonly internalUrl?: string; readonly secret?: string; readonly realTools?: boolean } = {}): Promise<Api> => {
  const durable = Layer.mergeAll(
    // The log starts assembly, and sees an ended night's room through to closed.
    workflowTriggers([sessionEndedTrigger, relayRoomCloseTrigger], { pollInterval: "20 millis" }),
    workflowRuns(everyWorkflow),
    lookAtRelayAtStart,
  ).pipe(
    Layer.provideMerge(
      makeSessionAssemblyInProcess({
        recorder: "relay",
        tempRoot: world.tempRoot,
        // `realTools`: ffprobe and ffmpeg themselves, on real files.
        ...(options.realTools ? {} : { tools }),
        attempts: 1,
        stepAttempts: 1,
        waitTimes: { settleSeconds: 0.02, recordingSeconds: 0.05, emptySeconds: 0.05, goneSeconds: 0.02, goneLooks: 3 },
      }),
    ),
    Layer.provideMerge(LiveRoomOverRelay),
    Layer.provideMerge(relayNights({ emptyRoomSeconds: 0.3, closeResendSeconds: 0.2 })),
    Layer.provideMerge(RelayLive({ publicUrl: RELAY_PUBLIC, internalUrl: options.internalUrl ?? world.relay.url, secret: options.secret ?? SECRET, timeoutMs: 2000 })),
  );
  const layer = serveRelayHttpApp({ port: 0, host: "127.0.0.1" }).pipe(
    Layer.provideMerge(durable),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(Auth, authFake),
        Layer.succeed(ClipRendering, { start: () => Effect.void }),
        Layer.succeed(LiveKit, liveKitOff),
        Layer.succeed(MediaStore, makeMediaStoreLocal(world.bucket)),
        CompanionLive({ secret: COMPANION_SECRET, baseUrl: "https://clips.example.test/" }),
      ),
    ),
    Layer.provideMerge(workflowEngine({ pollInterval: "100 millis", shutdownGrace: "50 millis" })),
    Layer.provideMerge(Layer.mergeAll(SessionCommandsDirect, ClipCommandsDirect, MatchCommandsDirect)),
    Layer.provideMerge(readModelsPostgres({ pollInterval: "20 millis" })),
    Layer.provideMerge(EventStorePostgres),
    Layer.provideMerge(EventStoreMigrations),
    Layer.provideMerge(testPostgres(world.databaseUrl, { maxConnections: 6 })),
  );
  const runtime = ManagedRuntime.make(layer);
  const address = await runtime.runPromise(
    Effect.gen(function* () {
      return (yield* HttpServer).address;
    }),
  );
  if (address._tag === "UnixPathAddress") throw new Error("expected a TCP address");
  const api: Api = {
    url: `http://127.0.0.1:${address.port}`,
    run: (effect) => runtime.runPromise(effect as Effect.Effect<never, never, never>),
    stop: () => runtime.dispose(),
  };
  world.relay.apiUrl = api.url;
  worlds.find((entry) => entry.world === world)!.apis.push(api);
  return api;
};

// ---------------------------------------------------------------------------
// Ways to call the API, and to look at what came of it
// ---------------------------------------------------------------------------

const call = async (api: Api, who: Who | undefined, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: {
      ...(who === undefined ? {} : { cookie: `session=${users[who]!.id}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text === "" ? undefined : (JSON.parse(text) as unknown) };
};

const joinAs = async (api: Api, who: Who): Promise<RelayJoin> => {
  const answer = await call(api, who, "POST", "/api/live/join");
  expect(answer.status).toBe(200);
  return answer.json as RelayJoin;
};

/** Joins through the API and then the relay, as the room page does. Returns the room and the peer. */
const enter = async (world: World, api: Api, who: Who) => {
  const join = await joinAs(api, who);
  const joined = await world.relay.join(join.token);
  if ("error" in joined) throw new Error(`the relay refused the join: ${joined.error}`);
  return { room: join.room as Id, peerId: joined.peerId };
};

const publish = async (world: World, at: { room: string; peerId: string }, what: Parameters<FakeRelay["publish"]>[2]) => {
  const track = await world.relay.publish(at.room, at.peerId, what);
  if ("error" in track) throw new Error(`the relay refused the track: ${track.error}`);
  return track;
};

const sessionOf = (api: Api, id: Id) =>
  api.run(
    Effect.gen(function* () {
      const readModels = yield* ReadModels;
      yield* readModels.caughtUp;
      return yield* readModels.getSession(id);
    }),
  );

/** The session's events, oldest first. */
const eventsOf = (world: World, id: string) =>
  queryRows<{ type: string; payload: Record<string, unknown>; meta: Record<string, unknown> }>(
    world.databaseUrl,
    "select type, payload, meta from events where stream_id = $1 order by version",
    [`session/${id}`],
  );

const typesOf = async (world: World, id: string) => (await eventsOf(world, id)).map((event) => event.type);

const eventually = async <A>(look: () => Promise<A>, good: (found: A) => boolean, what: string, timeoutMs = 20_000): Promise<A> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await look();
    if (good(found)) return found;
    if (Date.now() > deadline) throw new Error(`still waiting for ${what}; last seen: ${JSON.stringify(found)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const status = (world: World, api: Api, id: Id, wanted: string | undefined) =>
  eventually(
    () => sessionOf(api, id),
    (session) => session?.status === wanted,
    `session ${id} to be ${wanted ?? "gone"}`,
  );

const closeCommands = (world: World, room: string) => world.relay.commands.filter((command) => command.startsWith(`POST /v1/rooms/${room}/close`));

/** A feed handed to the companion: the room page asks for the link, the companion trades the code in. */
const goLiveWithObs = async (api: Api, who: Who, label: string) => {
  const link = await call(api, who, "POST", "/api/live/obs-feeds", { label });
  expect(link.status).toBe(200);
  const { code } = parseCompanionLink((link.json as { link: string }).link)!;
  const claim = await call(api, undefined, "POST", "/api/companion/feeds", { code });
  expect(claim.status).toBe(200);
  return claim.json as CompanionFeed;
};

const feedStatus = (api: Api, feed: CompanionFeed) => call(api, undefined, "GET", "/api/companion/feed", undefined, { authorization: `Bearer ${feed.feedToken}` });

// ---------------------------------------------------------------------------
// The eight stories
// ---------------------------------------------------------------------------

describe("a night on the relay, story by story", () => {
  it("1. a person joins and publishes camera and microphone, and another watches", async () => {
    const world = await newWorld();
    const api = await startApi(world);

    expect((await call(api, "mel", "GET", "/api/live")).json).toEqual({ available: true });
    // Only someone signed in is let in, and nothing is opened for anyone else.
    expect((await call(api, undefined, "POST", "/api/live/join")).status).toBe(401);
    expect(world.relay.commands.filter((command) => command.startsWith("PUT"))).toEqual([]);
    const join = await joinAs(api, "mel");
    expect(join).toMatchObject({
      backend: "relay",
      version: RELAY_PROTOCOL_VERSION,
      url: relaySignalUrl(RELAY_PUBLIC),
      expiresInSeconds: 120,
    });
    // The room was opened on the relay before the way in was handed out.
    expect(world.relay.isOpen(join.room)).toBe(true);
    // The token is the contract's page token: this user, this room, every source, and watching.
    const token = await verifyRelayToken(SECRET, join.token, "page", Date.now());
    expect(token).toMatchObject({
      ok: true,
      claims: { room: join.room, userId: "u-mel", name: "Mel", publish: ["camera", "mic", "game", "game-audio"], watch: true },
    });
    // Nobody has published: there is no session yet.
    expect(await sessionOf(api, join.room as Id)).toBeUndefined();

    const mel = await world.relay.join(join.token);
    if ("error" in mel) throw new Error(mel.error);
    const camera = await publish(world, { room: join.room, peerId: mel.peerId }, { source: "camera" });
    const mic = await publish(world, { room: join.room, peerId: mel.peerId }, { source: "mic" });
    expect(world.relay.sent.map((sent) => [sent.callback.event, sent.status])).toEqual([
      ["track-started", 200],
      ["track-started", 200],
    ]);

    // The session is the room, it began when the first track did on the relay's clock, and both feeds are filed.
    const events = await eventsOf(world, join.room);
    expect(events.map((event) => event.type)).toEqual(["SessionStarted", "FeedPublished", "FeedPublished"]);
    expect(events[0]!.payload).toMatchObject({ sessionId: join.room, startedAt: new Date(camera.startedAtMs).toISOString() });
    expect(events[1]!.payload).toMatchObject({ feedId: camera.id, kind: "camera", ownerUserId: "u-mel", ownerName: "Mel", label: "Mel" });
    expect(events[2]!.payload).toMatchObject({ feedId: mic.id, kind: "mic", ownerUserId: "u-mel", label: "Mel" });
    expect((await call(api, "sam", "GET", "/api/live")).json).toMatchObject({ available: true, session: { id: join.room } });

    // The second person is sent to the same room, with a token of their own.
    const other = await joinAs(api, "sam");
    expect(other.room).toBe(join.room);
    expect(await world.relay.join(other.token)).toEqual({ peerId: "u-sam" });
    expect(world.relay.peersIn(join.room)).toEqual(["u-mel", "u-sam"]);
  });

  it("2. someone adds a capture card: a game feed under the name they typed", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    const card = await publish(world, mel, { source: "game", origin: "device", label: "Switch" });
    const events = await eventsOf(world, mel.room);
    expect(events.map((event) => event.type)).toEqual(["SessionStarted", "FeedPublished"]);
    expect(events[1]!.payload).toMatchObject({ feedId: card.id, kind: "game", label: "Switch", ownerUserId: "u-mel" });
    // A capture card's sound has no meaning yet (D27): the relay refuses it, and nothing is filed.
    expect(await world.relay.publish(mel.room, mel.peerId, { source: "game-audio", origin: "device" })).toEqual({ error: "invalid" });
  });

  it("3. someone goes live with OBS through the companion, and stops", async () => {
    const world = await newWorld();
    const api = await startApi(world);

    // No one is in the room yet: asking for the link makes tonight's room.
    const feed = await goLiveWithObs(api, "sam", "Melee");
    expect(feed).toMatchObject({ label: "Melee", ownerName: "Sam", whipUrl: relayWhipUrl(RELAY_PUBLIC), videoBitrateKbps: 8000, fps: 60 });
    const whip = await verifyRelayToken(SECRET, feed.streamKey, "whip", Date.now());
    if (!whip.ok) throw new Error(whip.reason);
    expect(whip.claims).toMatchObject({ userId: "u-sam", name: "Sam", label: "Melee" });
    // The companion's own token names the same feed, which is how it is stopped later.
    expect(readFeedToken(COMPANION_SECRET, feed.feedToken, Date.now())).toEqual({
      feedId: whip.claims.feedId,
      room: whip.claims.room,
      userId: "u-sam",
    });
    expect(world.relay.isOpen(whip.claims.room)).toBe(true);
    expect((await feedStatus(api, feed)).json).toEqual({ state: "live" });

    const obs = await world.relay.whip(feed.streamKey);
    expect(obs.status).toBe(201);
    expect(obs.peerId).toBe(`feed:u-sam:${whip.claims.feedId}`);
    const events = await eventsOf(world, whip.claims.room);
    expect(events.map((event) => event.type)).toEqual(["SessionStarted", "FeedPublished", "FeedPublished"]);
    // Both halves belong to the person who pressed the button, not to the feed's own peer.
    expect(events[1]!.payload).toMatchObject({ kind: "game", label: "Melee", ownerUserId: "u-sam", ownerName: "Sam" });
    expect(events[2]!.payload).toMatchObject({ kind: "game", label: "Melee audio", ownerUserId: "u-sam" });
    expect((await feedStatus(api, feed)).json).toEqual({ state: "live" });

    // The person stops the feed: its peer is removed, and OBS is refused from then on.
    const stopped = await call(api, undefined, "DELETE", "/api/companion/feed", undefined, { authorization: `Bearer ${feed.feedToken}` });
    expect(stopped.status).toBe(204);
    expect(world.relay.commands.at(-1)).toBe(
      `DELETE /v1/rooms/${whip.claims.room}/peers/${encodeURIComponent(obs.peerId!)} -> 204`,
    );
    expect(world.relay.peersIn(whip.claims.room)).toEqual([]);
    expect(world.relay.sent.filter((sent) => sent.callback.event === "track-ended").map((sent) => sent.status)).toEqual([200, 200]);
    expect((await world.relay.whip(feed.streamKey)).status).toBe(403);
    // Stopping twice is fine, and a made-up token is refused.
    expect((await call(api, undefined, "DELETE", "/api/companion/feed", undefined, { authorization: `Bearer ${feed.feedToken}` })).status).toBe(204);
    expect((await call(api, undefined, "DELETE", "/api/companion/feed", undefined, { authorization: "Bearer nonsense" })).status).toBe(401);
  });

  it("4. a person reloads the page: a second join, the same room, new tracks beside the old", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const first = await enter(world, api, "mel");
    const before = await publish(world, first, { source: "camera" });

    // The new page has no resume key, so it asks the API again.
    const second = await enter(world, api, "mel");
    expect(second).toEqual(first);
    // The relay dropped the old peer: its track ended as `replaced`, which the API acknowledges.
    expect(world.relay.sent.at(-1)).toMatchObject({ callback: { event: "track-ended", trackId: before.id, reason: "replaced" }, status: 200 });
    const after = await publish(world, second, { source: "camera" });
    expect(await typesOf(world, first.room)).toEqual(["SessionStarted", "FeedPublished", "FeedPublished"]);
    // One person, one room, one session, two feeds for the same camera (D26).
    expect((await eventsOf(world, first.room)).slice(1).map((event) => event.payload.feedId)).toEqual([before.id, after.id]);
    expect(world.relay.peersIn(first.room)).toEqual(["u-mel"]);
  });

  it("5. an admin stops the night: the room closes, every file is recorded, the session is assembled", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    const game = await publish(world, mel, { source: "game", origin: "device", label: "Switch" });
    const camera = await publish(world, mel, { source: "camera" });
    const mic = await publish(world, mel, { source: "mic" });
    const feed = await goLiveWithObs(api, "sam", "Melee");
    await world.relay.whip(feed.streamKey);

    // Only an admin may stop the night.
    expect((await call(api, "mel", "POST", "/api/live/end")).status).toBe(403);
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    const session = await status(world, api, mel.room, "ready");

    // The relay was asked to close; its report recorded every track, with the relay's own times.
    expect(closeCommands(world, mel.room)[0]).toBe(`POST /v1/rooms/${mel.room}/close -> 202`);
    const closed = world.relay.sent.find((sent) => sent.callback.event === "room-closed")!;
    expect(closed.status).toBe(200);
    const report = closed.callback as Extract<RelayCallback, { event: "room-closed" }>;
    expect(report.recorded).toHaveLength(5);
    const recorded = (await eventsOf(world, mel.room)).filter((event) => event.type === "TrackRecorded");
    expect(recorded).toHaveLength(5);
    const ofMic = report.recorded.find((track) => track.track.id === mic.id)!;
    expect(recorded.find((event) => event.payload.trackId === mic.id)!.payload).toEqual({
      trackId: mic.id,
      kind: "mic",
      ownerUserId: "u-mel",
      label: "Mel",
      startedAt: new Date(ofMic.firstFrameAtMs).toISOString(),
      endedAt: new Date(ofMic.lastFrameAtMs).toISOString(),
      file: relayKeys.file(mel.room, mic.id),
      // Sound arrives as Opus in MP4.
      mimeType: "audio/mp4",
    });
    // One end, by the admin; one assembly.
    const types = await typesOf(world, mel.room);
    expect(types.filter((type) => type === "SessionEnded")).toHaveLength(1);
    expect(types.filter((type) => type === "SessionAssembled")).toHaveLength(1);

    // Assembled from the relay's files: each track placed by its first frame after the session's zero.
    expect(session!.tracks).toHaveLength(5);
    expect(session!.tracks.find((track) => track.trackId === game.id)).toMatchObject({
      kind: "game",
      label: "Switch",
      original: relayKeys.file(mel.room, game.id),
      preview: `sessions/${mel.room}/preview/${game.id}.mp4`,
      // The session's zero is this track's start; its first frame came 40 ms later.
      offset: 0.04,
    });
    const zero = Date.parse(session!.startedAt);
    for (const track of session!.tracks) {
      const first = report.recorded.find((entry) => entry.track.id === track.trackId)!.firstFrameAtMs;
      expect(track.offset).toBeCloseTo((first - zero) / 1000, 6);
    }
    expect(session!.tracks.find((track) => track.trackId === camera.id)).toMatchObject({ kind: "camera", label: "Mel" });

    // The night is over for the companion and for OBS, and its room never opens again.
    expect((await feedStatus(api, feed)).json).toEqual({ state: "ended" });
    expect((await world.relay.whip(feed.streamKey)).status).toBe(404);
    expect((await call(api, "mel", "GET", "/api/live")).json).toEqual({ available: true });
    const next = await joinAs(api, "mel");
    expect(next.room).not.toBe(mel.room);
    // The admin's list of durable work shows the close, seen through, beside the assembly.
    // (The close run looks again a moment after it asked: `closeResendSeconds`. Assembly can be done before that.)
    type Runs = { runs: Array<{ workflow: string; status: string; outcome?: string }> };
    let runs = (await call(api, "admin", "GET", "/api/admin/workflows")).json as Runs;
    for (let n = 0; n < 50 && runs.runs.find((run) => run.workflow === "RelayRoomClose")?.status !== "done"; n++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      runs = (await call(api, "admin", "GET", "/api/admin/workflows")).json as Runs;
    }
    expect(runs.runs.find((run) => run.workflow === "RelayRoomClose")).toMatchObject({ status: "done" });
    expect(runs.runs.find((run) => run.workflow === "SessionAssembly")).toMatchObject({ status: "done" });
    // Nothing secret went into the workflow engine's tables.
    const stored = await everythingStored(world.databaseUrl);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain(feed.streamKey);
  });

  // D46: after a fix to the converter, a night's files are made again from its packet log and the
  // session is assembled again from them. Real ffprobe and ffmpeg on real files.
  it("5c. an admin has the files made again and the session assembled again: markers, matches and clips stay", async () => {
    const media = join(root, "real-media");
    if (!existsSync(join(media, "audio.mp4"))) {
      await makeRelayVideo(join(media, "video.mp4"), { width: 320, height: 180, colours: timelineColours.slice(0, 4) });
      await makeRelayAudio(join(media, "audio.mp4"), { hz: 440, seconds: 4 });
    }
    const real = (track: RelayTrackFacts) => readFileSync(join(media, track.codec.mimeType.startsWith("video/") ? "video.mp4" : "audio.mp4"));
    const world = await newWorld({ fileFor: real });
    const api = await startApi(world, { realTools: true });
    const mel = await enter(world, api, "mel");
    const game = await publish(world, mel, { source: "game", origin: "device", label: "Switch" });
    await publish(world, mel, { source: "mic" });
    expect((await call(api, "mel", "POST", "/api/live/markers", {})).status).toBe(200);
    expect((await call(api, "mel", "POST", "/api/live/matches", {})).status).toBe(200);
    const room = mel.room;

    // Not while the night is on.
    expect((await call(api, "admin", "POST", `/api/admin/sessions/${room}/remake-files`)).status).toBe(400);
    expect((await call(api, "admin", "POST", `/api/admin/sessions/${room}/reassemble`)).status).toBe(400);
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    const first = (await status(world, api, room, "ready"))!;
    expect(first.tracks.find((track) => track.trackId === game.id)!.offset).toBeCloseTo(0.04, 6);
    const clip = await call(api, "mel", "POST", `/api/sessions/${room}/clips`, {
      title: "Before",
      start: 0,
      end: 2,
      layout: { gameTrackId: game.id, cams: [], audioTrackIds: [] },
    });
    expect(clip.status).toBe(200);
    const preview = join(world.bucket, `sessions/${room}/preview/${game.id}.mp4`);
    const previewMadeAt = statSync(preview).mtimeMs;

    // Admins only.
    expect((await call(api, "mel", "POST", `/api/admin/sessions/${room}/remake-files`)).status).toBe(403);
    expect((await call(api, "mel", "POST", `/api/admin/sessions/${room}/reassemble`)).status).toBe(403);

    // The files made again: this time each track's first frame is half a second later.
    world.relay.firstFrameDelayMs = 540;
    const reports = () => world.relay.sent.filter((sent) => sent.callback.event === "room-closed").length;
    const before = reports();
    expect((await call(api, "admin", "POST", `/api/admin/sessions/${room}/remake-files`)).status).toBe(204);
    expect(world.relay.remakes).toEqual([room]);
    await eventually(async () => reports(), (n) => n > before, "the files to be made again");
    // The report, sent again for a session that is ready, changes nothing on the log.
    expect((await typesOf(world, room)).filter((type) => type === "TrackRecorded")).toHaveLength(2);

    const asked = await call(api, "admin", "POST", `/api/admin/sessions/${room}/reassemble`);
    expect(asked.status).toBe(200);
    expect(asked.json).toMatchObject({ workflow: "SessionReassembly" });
    const again = await eventually(
      () => sessionOf(api, room),
      (session) => session?.tracks.find((track) => track.trackId === game.id)?.offset !== first.tracks.find((track) => track.trackId === game.id)!.offset,
      "the session to be assembled again",
      60_000,
    );
    // Placed by the files' new first frames, measured afresh, previews made again.
    expect(again!.tracks.find((track) => track.trackId === game.id)).toMatchObject({ offset: expect.closeTo(0.54, 6), width: 320, height: 180 });
    expect(again!.status).toBe("ready");
    expect(statSync(preview).mtimeMs).toBeGreaterThan(previewMadeAt);
    const reassembled = (await eventsOf(world, room)).filter((event) => event.type === "SessionReassembled");
    expect(reassembled).toHaveLength(1);
    expect(reassembled[0]!.payload).toMatchObject({ requestedByUserId: "u-admin", referenceTrackId: game.id });
    expect(reassembled[0]!.meta).toMatchObject({ schemaVersion: 1, cause: { _tag: "User", userId: "u-admin" } });
    // Markers, matches and clips are as they were.
    expect(again!.markers).toEqual(first.markers);
    expect(again!.matches).toEqual(first.matches);
    const detail = (await call(api, "mel", "GET", `/api/sessions/${room}`)).json as { clips: Array<{ title: string }>; markers: unknown[]; matches: unknown[] };
    expect(detail.clips.map((listed) => listed.title)).toEqual(["Before"]);
    expect(detail.markers).toHaveLength(1);
    expect(detail.matches).toHaveLength(1);

    // The run is in the admin's list of durable work.
    type Runs = { runs: Array<{ workflow: string; status: string }> };
    const runs = await eventually(
      async () => ((await call(api, "admin", "GET", "/api/admin/workflows")).json as Runs).runs,
      (list) => list.some((run) => run.workflow === "SessionReassembly" && run.status === "done"),
      "the reassembly to show as done",
    );
    expect(runs.filter((run) => run.workflow === "SessionReassembly")).toHaveLength(1);
  });

  it("5b. the relay dies while making the files: the close is asked for again until the report comes", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    await publish(world, mel, { source: "game", origin: "screen" });
    world.relay.finishCloses = false;
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    // Asked, and asked again, and the session waits: nothing has been reported.
    await eventually(async () => closeCommands(world, mel.room).length, (asks) => asks >= 3, "the close to be asked for again");
    expect((await sessionOf(api, mel.room))!.status).toBe("assembling");
    expect(existsSync(join(world.bucket, relayKeys.recorded(mel.room)))).toBe(false);
    // The relay comes back and finishes the room from the bucket on the next ask.
    await world.relay.restart({ announce: false });
    world.relay.finishCloses = true;
    const session = await status(world, api, mel.room, "ready");
    expect(session!.tracks.map((track) => track.label)).toEqual(["Mel's screen"]);
    // Once the report is in, the asking stops.
    const asks = closeCommands(world, mel.room).length;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(closeCommands(world, mel.room).length).toBe(asks);
  });

  it("6. the relay restarts mid-night: the room is opened again and the night goes on as one session", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    const early = await publish(world, mel, { source: "camera" });
    const feed = await goLiveWithObs(api, "sam", "Melee");
    expect((await world.relay.whip(feed.streamKey)).status).toBe(201);

    world.relay.commands.length = 0;
    await world.relay.restart();
    // `relay-started` was acknowledged, and by then the API had opened the night's room again.
    expect(world.relay.sent.at(-1)).toMatchObject({ callback: { event: "relay-started" }, status: 200 });
    expect(world.relay.commands).toContain(`PUT /v1/rooms/${mel.room} -> 200`);
    expect(world.relay.isOpen(mel.room)).toBe(true);
    // OBS reconnects with the key it has, and the companion's poll says the night is still on.
    expect((await feedStatus(api, feed)).json).toEqual({ state: "live" });
    expect((await world.relay.whip(feed.streamKey)).status).toBe(201);
    // The page rejoins: the same room, the same session.
    const again = await enter(world, api, "mel");
    expect(again.room).toBe(mel.room);
    const late = await publish(world, again, { source: "camera" });
    expect((await typesOf(world, mel.room)).filter((type) => type === "SessionStarted")).toHaveLength(1);

    // At the close the relay makes every manifest in the bucket into a file: both runs' tracks.
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    const session = await status(world, api, mel.room, "ready");
    const ids = session!.tracks.map((track) => track.trackId);
    expect(ids).toContain(early.id);
    expect(ids).toContain(late.id);
    // Camera before and after, and the feed's picture and sound before and after.
    expect(session!.tracks).toHaveLength(6);
  });

  it("6b. the relay restarts with nobody coming back: the empty room is closed and the night ends", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    await publish(world, mel, { source: "camera" });
    await world.relay.restart();
    // The room was opened again and found empty: after the wait the night is ended and closed.
    const session = await status(world, api, mel.room, "ready");
    expect(session!.tracks).toHaveLength(1);
    expect((await typesOf(world, mel.room)).filter((type) => type === "SessionEnded")).toHaveLength(1);
  });

  it("7. the API restarts mid-night: callbacks sent meanwhile are sent again, and the night goes on", async () => {
    const world = await newWorld();
    const first = await startApi(world);
    const mel = await enter(world, first, "mel");
    const camera = await publish(world, mel, { source: "camera" });
    await first.stop();

    // Nobody in the room notices. What the relay says meanwhile gets no answer.
    const mic = await publish(world, mel, { source: "mic" });
    expect(world.relay.sent.at(-1)).toMatchObject({ callback: { event: "track-started" }, status: undefined });

    world.relay.commands.length = 0;
    const second = await startApi(world);
    // On start the API asked for the room of the night being recorded. Mel is in it: no wait is started.
    await eventually(async () => world.relay.commands, (commands) => commands.includes(`PUT /v1/rooms/${mel.room} -> 200`), "the API to look at the relay");
    // The relay sends the unanswered callback again, and it lands as if nothing had happened.
    expect(await world.relay.send(world.relay.sent.at(-1)!.callback)).toBe(200);
    const events = await eventsOf(world, mel.room);
    expect(events.map((event) => event.type)).toEqual(["SessionStarted", "FeedPublished", "FeedPublished"]);
    expect(events.map((event) => event.payload.feedId).slice(1)).toEqual([camera.id, mic.id]);
    // The next person joins the same night.
    expect((await joinAs(second, "sam")).room).toBe(mel.room);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await sessionOf(second, mel.room))!.status).toBe("recording");
  });

  it("7b. the API restarts and finds the night's room empty: it is closed after the wait", async () => {
    const world = await newWorld();
    const first = await startApi(world);
    const mel = await enter(world, first, "mel");
    await publish(world, mel, { source: "camera" });
    await first.stop();
    // Everyone left while the API was away; its callbacks went nowhere.
    await world.relay.leave(mel.room, mel.peerId);
    expect(world.relay.sent.at(-1)).toMatchObject({ callback: { event: "room-emptied" }, status: undefined });

    const second = await startApi(world);
    const session = await status(world, second, mel.room, "ready");
    expect(session!.tracks).toHaveLength(1);
  });

  it("8. everyone leaves without stopping: after the wait the night ends, closes and is assembled", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    const sam = await enter(world, api, "sam");
    await publish(world, mel, { source: "game", origin: "screen" });
    await publish(world, mel, { source: "game-audio", origin: "screen" });
    await publish(world, sam, { source: "mic" });
    await world.relay.leave(mel.room, mel.peerId);
    // One person is still there: no `room-emptied`, and nothing ends.
    expect(world.relay.sent.some((sent) => sent.callback.event === "room-emptied")).toBe(false);
    await world.relay.leave(sam.room, sam.peerId);
    expect(world.relay.sent.at(-1)).toMatchObject({ callback: { event: "room-emptied" }, status: 200 });

    const session = await status(world, api, mel.room, "ready");
    expect(session!.tracks.map((track) => track.label).sort()).toEqual(["Mel's screen", "Mel's screen audio", "Sam"]);
    const ended = (await eventsOf(world, mel.room)).filter((event) => event.type === "SessionEnded");
    expect(ended).toHaveLength(1);
    // Ended by the system, not by a person.
    expect(ended[0]!.meta).toMatchObject({ cause: { _tag: "System" } });
  });

  it("8b. someone comes back within the wait: nothing ends", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    await publish(world, mel, { source: "camera" });
    await world.relay.leave(mel.room, mel.peerId);
    const back = await enter(world, api, "mel");
    expect(back.room).toBe(mel.room);
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect((await sessionOf(api, mel.room))!.status).toBe("recording");
    expect(closeCommands(world, mel.room)).toEqual([]);
    expect(world.relay.isOpen(mel.room)).toBe(true);
  });

  // D43 left this open, D45 closed it: a session's zero is on the relay's clock, and "Clip that!" used the API's.
  it("9. the relay's clock is a minute and a half behind ours: markers and matches still land where they were pressed", async () => {
    const world = await newWorld();
    world.relay.clockOffsetMs = -90_000;
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    const camera = await publish(world, mel, { source: "camera" });
    // The session's zero is the relay's time, ninety seconds before ours.
    expect(Date.now() - camera.startedAtMs).toBeGreaterThan(89_000);
    const marker = await call(api, "mel", "POST", "/api/live/markers", {});
    expect(marker.status).toBe(200);
    // Pressed a moment into the night, not ninety seconds in.
    expect((marker.json as { at: number }).at).toBeGreaterThanOrEqual(0);
    expect((marker.json as { at: number }).at).toBeLessThan(5);
    const match = await call(api, "mel", "POST", "/api/live/matches", {});
    expect(match.status).toBe(200);
    expect((match.json as { startedAt: number }).startedAt).toBeLessThan(5);
    // And the night's end is on the same clock as its start.
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    const ended = (await eventsOf(world, mel.room)).find((event) => event.type === "SessionEnded")!;
    const length = Date.parse((ended.payload as { endedAt: string }).endedAt) - camera.startedAtMs;
    expect(length).toBeGreaterThanOrEqual(0);
    expect(length).toBeLessThan(10_000);
  });

  it("8c. a room nobody ever published in closes the same way, and leaves no session", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    // A link for OBS, made while the room was open and not opened in time.
    const link = await call(api, "sam", "POST", "/api/live/obs-feeds", { label: "Melee" });
    const { code } = parseCompanionLink((link.json as { link: string }).link)!;
    await world.relay.leave(mel.room, mel.peerId);
    await eventually(async () => world.relay.sent.at(-1), (sent) => sent?.callback.event === "room-closed", "the empty room to be closed");
    // The room's night is over, though it never had a session: the code is refused, and nothing is opened.
    expect((await call(api, undefined, "POST", "/api/companion/feeds", { code })).status).toBe(401);
    expect(world.relay.isOpen(mel.room)).toBe(false);
    expect(world.relay.sent.at(-1)).toMatchObject({ callback: { recorded: [], unrecorded: [] }, status: 200 });
    expect(await eventsOf(world, mel.room)).toEqual([]);
    // The next join gets a new room: the finished one can never be opened again.
    expect((await joinAs(api, "mel")).room).not.toBe(mel.room);
  });
});

// ---------------------------------------------------------------------------
// Callbacks as facts: twice, out of order, unsigned, unknown
// ---------------------------------------------------------------------------

describe("the relay's callbacks", () => {
  it("delivered twice change nothing the second time", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    await publish(world, mel, { source: "camera" });
    await publish(world, mel, { source: "mic" });
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    await status(world, api, mel.room, "ready");
    const before = await typesOf(world, mel.room);
    // Every callback of the night, again, in the order it was sent.
    for (const sent of [...world.relay.sent]) expect(await world.relay.send(sent.callback)).toBe(200);
    expect(await typesOf(world, mel.room)).toEqual(before);
  });

  it("delivered twice before the night is assembled record each thing once", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    world.relay.holdCallbacks = true;
    await publish(world, mel, { source: "camera" });
    await publish(world, mel, { source: "mic" });
    await world.relay.closeRoom(mel.room);
    const held = [...world.relay.held];
    // Each one twice in a row.
    await world.relay.release((all) => all.flatMap((callback) => [callback, callback]));
    expect(world.relay.sent.map((sent) => sent.status)).toEqual(held.flatMap(() => [200, 200]));
    await status(world, api, mel.room, "ready");
    const types = await typesOf(world, mel.room);
    expect(types.filter((type) => type === "SessionStarted")).toHaveLength(1);
    expect(types.filter((type) => type === "FeedPublished")).toHaveLength(2);
    expect(types.filter((type) => type === "TrackRecorded")).toHaveLength(2);
    expect(types.filter((type) => type === "SessionEnded")).toHaveLength(1);
  });

  it("out of order: `room-closed` first makes the whole night, and what arrives after it is too late", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    world.relay.holdCallbacks = true;
    // One reading of the clock for both, so the two starts are exactly two seconds apart.
    const now = world.relay.now();
    const game = await publish(world, mel, { source: "game", origin: "device", label: "Switch", startedAtMs: now - 5000 });
    const mic = await publish(world, mel, { source: "mic", startedAtMs: now - 3000 });
    await world.relay.closeRoom(mel.room);
    // Sent backwards: the report, then the ends, then the starts.
    await world.relay.release((all) => [...all].reverse());
    expect(world.relay.sent.map((sent) => [sent.callback.event, sent.status])).toEqual([
      ["room-closed", 200],
      ["track-ended", 200],
      ["track-ended", 200],
      ["track-started", 200],
      ["track-started", 200],
    ]);
    const session = await status(world, api, mel.room, "ready");
    const events = await eventsOf(world, mel.room);
    expect(events.slice(0, 6).map((event) => event.type)).toEqual([
      "SessionStarted",
      "FeedPublished",
      "FeedPublished",
      "TrackRecorded",
      "TrackRecorded",
      "SessionEnded",
    ]);
    // The night began with its earliest track, and each track sits where its first frame was.
    expect(events[0]!.payload).toMatchObject({ startedAt: new Date(game.startedAtMs).toISOString() });
    expect(session!.tracks.find((track) => track.trackId === game.id)!.offset).toBeCloseTo(0.04, 6);
    expect(session!.tracks.find((track) => track.trackId === mic.id)!.offset).toBeCloseTo(2.04, 6);
    expect(session!.tracks.find((track) => track.trackId === mic.id)).toMatchObject({ kind: "mic", label: "Mel", ownerUserId: "u-mel" });
  });

  it("`room-closed` before some `track-ended`, and a later track that started before the session's zero", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    // The first callback the API hears is for the later of two tracks.
    world.relay.holdCallbacks = true;
    const early = await publish(world, mel, { source: "mic", startedAtMs: world.relay.now() - 4000 });
    const late = await publish(world, mel, { source: "camera", startedAtMs: world.relay.now() - 1000 });
    await world.relay.release((all) => [...all].reverse());
    world.relay.holdCallbacks = true;
    await world.relay.closeRoom(mel.room);
    // The report overtakes the two `track-ended`.
    await world.relay.release((all) => [all.at(-1)!, ...all.slice(0, -1)]);
    expect(world.relay.sent.slice(-3).map((sent) => [sent.callback.event, sent.status])).toEqual([
      ["room-closed", 200],
      ["track-ended", 200],
      ["track-ended", 200],
    ]);
    const session = await status(world, api, mel.room, "ready");
    // Zero is the first track the API was told of. The one that turned out to start before it is placed at zero.
    expect(Date.parse(session!.startedAt)).toBe(late.startedAtMs);
    expect(session!.tracks.find((track) => track.trackId === early.id)!.offset).toBe(0);
    expect(session!.tracks.find((track) => track.trackId === late.id)!.offset).toBeCloseTo(0.04, 6);
  });

  it("with a bad signature are refused with 401 before anything is read", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    world.relay.holdCallbacks = true;
    await publish(world, mel, { source: "camera" });
    const callback = world.relay.held[0]!;
    const body = JSON.stringify(callback);
    const post = (headers: Record<string, string>, sent = body) =>
      fetch(`${api.url}${RELAY_CALLBACK_PATH}`, { method: "POST", headers, body: sent }).then((response) => response.status);

    // No signature; another secret; a command's signature; a signature over another body; one from ten minutes ago.
    expect(await post({})).toBe(401);
    expect(await world.relay.send(callback, { secret: "another-secret-another-secret-another-secret" })).toBe(401);
    const signed = (direction: "callback" | "command", over: string, at: number) =>
      signRelayRequest(SECRET, { direction, method: "POST", path: RELAY_CALLBACK_PATH, body: over }, at);
    expect(await post({ "x-relay-signature": await signed("command", body, Date.now()) })).toBe(401);
    expect(await post({ "x-relay-signature": await signed("callback", `${body} `, Date.now()) })).toBe(401);
    expect(await post({ "x-relay-signature": await signed("callback", body, Date.now() - 10 * 60 * 1000) })).toBe(401);
    // Not even malformed JSON is looked at without a signature.
    expect(await post({}, "{not json")).toBe(401);
    expect(await eventsOf(world, mel.room)).toEqual([]);
    // The same body with a good signature is taken.
    expect(await post({ "x-relay-signature": await signed("callback", body, Date.now()) })).toBe(200);
    expect(await typesOf(world, mel.room)).toEqual(["SessionStarted", "FeedPublished"]);
  });

  it("answers with the contract's statuses for what it cannot read, does not know, or has no use for", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const send = (callback: unknown) => world.relay.send(typeof callback === "string" ? callback : JSON.stringify(callback));
    const base = { version: RELAY_PROTOCOL_VERSION, run: world.relay.run };
    const room = "0b0f6a52-3a55-4a0e-9d55-0d6a0f8f1c11";

    // 400: never readable. Not JSON, or a protocol version this API does not speak.
    expect(await send("{not json")).toBe(400);
    expect(await send({ ...base, version: 2, id: "x", event: "room-emptied", room, emptiedAtMs: 1 })).toBe(400);
    // 422: an event this API knows, in a shape it does not have. A room that is not a UUID is one.
    expect(await send({ ...base, id: "x", event: "track-ended", room })).toBe(422);
    expect(await send({ ...base, id: "x", event: "room-emptied", room: "living-room", emptiedAtMs: 1 })).toBe(422);
    // 200: an event from a newer relay is ignored, not an error.
    expect(await send({ ...base, id: "x", event: "peer-sneezed", room })).toBe(200);
    // 200: facts about a room this API has no session for change nothing.
    expect(await send({ ...base, id: relayEventIds.trackEnded(room), event: "track-ended", room, trackId: room, endedAtMs: 5, reason: "left" })).toBe(200);
    expect(await send({ ...base, id: relayEventIds.roomClosed(room), event: "room-closed", room, closedAtMs: 5, recorded: [], unrecorded: [] })).toBe(200);
    expect(await queryRows(world.databaseUrl, "select 1 from events")).toEqual([]);
    expect(await sessionOf(api, room as Id)).toBeUndefined();
  });

  it("503 while the relay cannot be asked, so `relay-started` is sent again", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    await publish(world, mel, { source: "camera" });
    world.relay.unavailable = true;
    await world.relay.restart();
    expect(world.relay.sent.at(-1)).toMatchObject({ callback: { event: "relay-started" }, status: 503 });
    // The room page is told the room cannot be joined right now.
    expect((await call(api, "mel", "POST", "/api/live/join")).status).toBe(503);
    world.relay.unavailable = false;
    expect(await world.relay.announce()).toBe(200);
    expect(world.relay.isOpen(mel.room)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A relay that is not there, or is not ours
// ---------------------------------------------------------------------------

describe("the relay's answers", () => {
  it("a relay that does not answer: the room is unavailable, and the API still starts and serves", async () => {
    const world = await newWorld();
    // An address nothing listens on: a second relay, started and stopped.
    const gone = new FakeRelay({ secret: SECRET, bucket: world.bucket });
    const nowhere = await gone.listen();
    await gone.close();
    const api = await startApi(world, { internalUrl: nowhere });
    expect((await call(api, "mel", "GET", "/api/live")).json).toEqual({ available: false });
    expect((await call(api, "mel", "POST", "/api/live/join")).status).toBe(503);
    expect((await call(api, "mel", "POST", "/api/live/obs-feeds", { label: "Melee" })).status).toBe(503);
    // Nothing of the address or the failure reaches the page.
    expect(JSON.stringify((await call(api, "mel", "POST", "/api/live/join")).json ?? "")).not.toContain("127.0.0.1");
  });

  it("a relay with another secret refuses every command, which the page sees as unavailable to join", async () => {
    const world = await newWorld();
    const api = await startApi(world, { secret: "not-the-relays-secret-not-the-relays-secret" });
    // Health needs no signature, so the relay looks up; joining needs a signed command.
    expect((await call(api, "mel", "GET", "/api/live")).json).toEqual({ available: true });
    expect((await call(api, "mel", "POST", "/api/live/join")).status).toBe(503);
    expect(world.relay.commands.at(-1)).toMatch(/-> 401$/);
    // And the relay's callbacks are refused in turn: neither side believes the other.
    expect(await world.relay.announce()).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Nights that leave little or nothing
// ---------------------------------------------------------------------------

describe("what a night leaves", () => {
  it("a night that recorded nothing is deleted, and its room's folders with it", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    // A track that never sent media: there will be no file for it.
    await publish(world, mel, { source: "game", origin: "device", label: "silent Switch" });
    expect((await sessionOf(api, mel.room))!.status).toBe("recording");
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    await status(world, api, mel.room, undefined);
    const report = world.relay.sent.find((sent) => sent.callback.event === "room-closed")!.callback as Extract<RelayCallback, { event: "room-closed" }>;
    expect(report.recorded).toEqual([]);
    expect(report.unrecorded).toHaveLength(1);
    expect((await typesOf(world, mel.room)).slice(-2)).toEqual(["SessionEnded", "SessionDeleted"]);
    // The manifest and `recorded.json` are not recordings: they did not keep the night, and they are gone.
    await eventually(async () => existsSync(join(world.bucket, "raw", mel.room)) && existsSync(join(world.bucket, relayKeys.recorded(mel.room))), (there) => !there, "the room's folder to be emptied");
  });

  it("the packet log and manifests beside the files are not mistaken for recordings", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    await publish(world, mel, { source: "camera" });
    // What the real relay also writes under the session's raw prefix.
    const pcap = join(world.bucket, relayKeys.packetLogPiece(mel.room, world.relay.run, 1));
    mkdirSync(join(pcap, ".."), { recursive: true });
    writeFileSync(pcap, "packets");
    const live = join(world.bucket, relayKeys.livePiece(mel.room, "t", 1, 1));
    mkdirSync(join(live, ".."), { recursive: true });
    writeFileSync(live, "piece");
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    const session = await status(world, api, mel.room, "ready");
    expect(session!.tracks).toHaveLength(1);

    // Deleting the session takes the room's raw folder and its live pieces with it.
    expect((await call(api, "admin", "DELETE", `/api/admin/sessions/${mel.room}`)).status).toBe(204);
    expect(existsSync(pcap)).toBe(false);
    expect(existsSync(live)).toBe(false);
    expect(existsSync(join(world.bucket, relayKeys.file(mel.room, session!.tracks[0]!.trackId)))).toBe(false);
  });

  it("the relay being away: the room says so, a code survives it, and stopping the night still ends the session", async () => {
    const world = await newWorld();
    const api = await startApi(world);
    const mel = await enter(world, api, "mel");
    await publish(world, mel, { source: "camera" });
    const link = await call(api, "sam", "POST", "/api/live/obs-feeds", { label: "Melee" });
    const { code } = parseCompanionLink((link.json as { link: string }).link)!;

    world.relay.unavailable = true;
    expect((await call(api, "mel", "POST", "/api/live/join")).status).toBe(503);
    // 503 does not use the code up.
    expect((await call(api, undefined, "POST", "/api/companion/feeds", { code })).status).toBe(503);
    world.relay.unavailable = false;
    expect((await call(api, undefined, "POST", "/api/companion/feeds", { code })).status).toBe(200);
    expect((await call(api, undefined, "POST", "/api/companion/feeds", { code })).status).toBe(401);

    world.relay.unavailable = true;
    expect((await call(api, "admin", "POST", "/api/live/end")).status).toBe(204);
    expect((await sessionOf(api, mel.room))!.status).toBe("assembling");
    // When the relay answers again, the close that was being asked for goes through.
    world.relay.unavailable = false;
    await status(world, api, mel.room, "ready");
  });
});
