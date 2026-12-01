/**
 * The live room over real HTTP: the application is served on a free port
 * with in-memory stand-ins for every service, as in `http.test.ts`, and
 * called with the typed client or with plain `fetch`.
 *
 * The LiveKit stand-in fakes the media server (its rooms, whether it is up)
 * but signs tokens and checks webhook signatures with the real code, so a
 * token from `join` and a webhook's signature are the genuine article.
 */
import { Api, LIVEKIT_WEBHOOK_PATH, newId, type Id, type User } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { HttpServer } from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { AccessToken, TokenVerifier } from "livekit-server-sdk";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveHttpApp } from "../src/http/app.ts";
import { makeLiveKit } from "../src/livekit/LiveKitLive.ts";
import { feedIdFor } from "../src/livekit/room.ts";
import { Auth, type AuthShape } from "../src/services/Auth.ts";
import { ClipRendering } from "../src/services/Clipper.ts";
import {
  ClipCommands,
  MatchCommands,
  NotFound,
  Rejected,
  SessionCommands,
  type ClipCommandsShape,
  type CommandContext,
  type MatchCommandsShape,
  type SessionCommandsShape,
} from "../src/services/Commands.ts";
import { EventStoreError } from "../src/services/EventStore.ts";
import { LiveKit, LiveKitUnavailable, type LiveKitShape } from "../src/services/LiveKit.ts";
import { MediaStore, MediaStoreError, type MediaStoreShape } from "../src/services/MediaStore.ts";
import {
  ReadModelError,
  ReadModels,
  type MatchRecord,
  type ReadModelsShape,
  type RecordedTrack,
  type SessionDetailRecord,
} from "../src/services/ReadModels.ts";
import { SessionAssembly } from "../src/services/SessionAssembly.ts";

// ---------------------------------------------------------------------------
// The stand-ins. One mutable world, reset before every test.
// ---------------------------------------------------------------------------

const keys = { apiKey: "APItest", apiSecret: "a-test-secret-that-is-long-enough-123456" };
const PUBLIC_URL = "wss://live.example.test";

const users: Record<string, User> = {
  admin: { id: "u-admin", name: "Ada", email: "ada@example.test", role: "admin" },
  member: { id: "u-member", name: "Mel", email: "mel@example.test", role: "member" },
  guest: { id: "u-guest", name: "Gus", email: "gus@example.test", role: "guest" },
};

/** A secret-looking detail that internal failures carry and no response may show. */
const SECRET = "postgres://app:hunter2@db.internal/clips";

const sessionRecord = (
  id: Id,
  status: SessionDetailRecord["status"],
  startedAt: Date,
  extra: Partial<SessionDetailRecord> = {},
): SessionDetailRecord => ({
  id,
  title: "Game night, 30 Nov 2026",
  startedAt: startedAt.toISOString(),
  status,
  clipCount: 0,
  tracks: [],
  markers: [],
  matches: [],
  recordedTracks: [],
  ...extra,
});

const freshWorld = () => ({
  sessions: new Map<Id, SessionDetailRecord>(),
  matches: new Map<Id, MatchRecord>(),
  /** The rooms the fake media server has open. */
  rooms: [] as string[],
  mediaServerUp: true,
  /** Every command and room change, in the order it happened. */
  log: [] as string[],
  contexts: [] as CommandContext[],
  assemblyStarted: [] as string[],
  failReads: false,
  failStore: false,
});

let world = freshWorld();

/** Puts a session that started `secondsAgo` into the world, and returns its id. */
const given = (status: SessionDetailRecord["status"], secondsAgo: number, extra: Partial<SessionDetailRecord> = {}): Id => {
  const id = newId();
  world.sessions.set(id, sessionRecord(id, status, new Date(Date.now() - secondsAgo * 1000), extra));
  return id;
};

const givenMatch = (sessionId: Id, startedAt: number, endedAt?: number): Id => {
  const id = newId();
  world.matches.set(id, { id, sessionId, startedAt, ...(endedAt === undefined ? {} : { endedAt }) });
  return id;
};

const aTrack = (sessionId: Id): RecordedTrack => ({
  trackId: feedIdFor(sessionId, "TR_cam"),
  kind: "camera",
  label: "Mel",
  startedAt: "2026-11-30T20:00:08.000Z",
  endedAt: "2026-11-30T21:00:00.000Z",
  file: `raw/${sessionId}/u-member/camera-TR_cam-2026-11-30T200008.mp4`,
  mimeType: "video/mp4",
});

const authFake: AuthShape = {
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

const noted = (entry: string, context: CommandContext) =>
  world.failStore
    ? Effect.fail(new EventStoreError({ message: SECRET }))
    : Effect.sync(() => {
        world.log.push(entry);
        world.contexts.push(context);
      });

const sessionOf = (id: Id) => {
  const found = world.sessions.get(id);
  return found === undefined ? Effect.fail(new NotFound({ kind: "session", id })) : Effect.succeed(found);
};

const unused = () => Effect.die("not used by the live room");

const sessionCommandsFake: SessionCommandsShape = {
  start: (input, context) =>
    Effect.gen(function* () {
      yield* noted(`start session ${input.sessionId}`, context);
      world.sessions.set(input.sessionId, sessionRecord(input.sessionId, "recording", input.startedAt, { title: input.title }));
    }),
  publishFeed: (sessionId, input, context) =>
    Effect.gen(function* () {
      yield* sessionOf(sessionId);
      yield* noted(`publish ${input.kind} "${input.label}" of ${input.ownerUserId}`, context);
    }),
  recordTrack: unused,
  addMarker: (sessionId, input, context) =>
    Effect.gen(function* () {
      yield* sessionOf(sessionId);
      yield* noted(`marker ${sessionId} ${input.source} "${input.label}"`, context);
      return markerId;
    }),
  end: (sessionId, _input, context) =>
    Effect.gen(function* () {
      const found = yield* sessionOf(sessionId);
      yield* noted(`end session ${sessionId}`, context);
      world.sessions.set(sessionId, { ...found, status: "assembling" });
    }),
  assemble: unused,
  rename: unused,
  delete: (sessionId, context) =>
    Effect.gen(function* () {
      yield* sessionOf(sessionId);
      yield* noted(`delete session ${sessionId}`, context);
      world.sessions.delete(sessionId);
    }),
};

const markerId = newId();

const matchCommandsFake: MatchCommandsShape = {
  start: (input, context) =>
    Effect.gen(function* () {
      yield* noted(`start match in ${input.sessionId}`, context);
      world.matches.set(input.matchId, {
        id: input.matchId,
        sessionId: input.sessionId,
        startedAt: input.startedAt,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
      });
    }),
  end: (matchId, input, context) =>
    Effect.gen(function* () {
      const match = world.matches.get(matchId);
      if (match === undefined) return yield* Effect.fail(new NotFound({ kind: "match", id: matchId }));
      if (match.endedAt !== undefined) return yield* Effect.fail(new Rejected({ reason: "already ended" }));
      yield* noted(`end match ${matchId}`, context);
      world.matches.set(matchId, { ...match, endedAt: input.endedAt });
    }),
};

const clipCommandsFake: ClipCommandsShape = {
  request: unused,
  complete: unused,
  fail: unused,
  rename: unused,
  setVisibility: unused,
  delete: unused,
};

const reading = <A>(read: () => A) =>
  Effect.suspend(() => (world.failReads ? Effect.fail(new ReadModelError({ message: SECRET })) : Effect.sync(read)));

const matchesOf = (sessionId: Id) =>
  [...world.matches.values()].filter((match) => match.sessionId === sessionId).sort((a, b) => a.startedAt - b.startedAt);

const readModelsFake: ReadModelsShape = {
  listSessions: reading(() => [...world.sessions.values()]),
  getSession: (id) =>
    reading(() => {
      const found = world.sessions.get(id);
      return found === undefined ? undefined : { ...found, matches: matchesOf(id) };
    }),
  // Oldest first, as the contract says.
  listSessionsWithStatus: (status) =>
    reading(() =>
      [...world.sessions.values()]
        .filter((session) => session.status === status)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    ),
  getMatch: (id) => reading(() => world.matches.get(id)),
  listClips: () => Effect.succeed([]),
  getClip: () => Effect.succeed(undefined),
  listClipsWithStatus: () => Effect.succeed([]),
  getPlayerByUser: () => Effect.succeed(undefined),
  caughtUpTo: () => Effect.void,
  caughtUp: Effect.void,
};

const mediaFake: MediaStoreShape = {
  urlFor: (key) => Effect.succeed(`https://media.test/${key}`),
  putFile: () => Effect.fail(new MediaStoreError({ message: "not used" })),
  list: () => Effect.succeed([]),
  deletePrefix: () => Effect.void,
};

/** Tokens and webhook signatures are the real thing; only the media server is pretend. */
const signer = makeLiveKit(keys);

const whenUp = <A>(use: () => A) =>
  Effect.suspend(() =>
    world.mediaServerUp ? Effect.sync(use) : Effect.fail(new LiveKitUnavailable({ message: `no answer from ${SECRET}` })),
  );

const liveKitFake: LiveKitShape = {
  get publicUrl() {
    return world.mediaServerUp ? PUBLIC_URL : undefined;
  },
  available: Effect.sync(() => world.mediaServerUp),
  listRooms: whenUp(() => [...world.rooms]),
  createRoom: (room) =>
    whenUp(() => {
      world.log.push(`create room ${room}`);
      if (!world.rooms.includes(room)) world.rooms.push(room);
    }),
  deleteRoom: (room) =>
    whenUp(() => {
      world.log.push(`delete room ${room}`);
      world.rooms = world.rooms.filter((name) => name !== room);
    }),
  activeRecordings: () => whenUp(() => 0),
  tokenFor: signer.tokenFor,
  readWebhook: signer.readWebhook,
};

const serverLog: string[] = [];
const collectLogs = Logger.layer([
  Logger.make((options) => void serverLog.push(`${JSON.stringify(options.message)} ${Cause.pretty(options.cause)}`)),
]);

// ---------------------------------------------------------------------------
// The server, and ways to call it.
// ---------------------------------------------------------------------------

const runtime = ManagedRuntime.make(
  serveHttpApp({ port: 0, host: "127.0.0.1" }).pipe(
    Layer.provide([
      Layer.succeed(Auth, authFake),
      Layer.succeed(SessionCommands, sessionCommandsFake),
      Layer.succeed(ClipCommands, clipCommandsFake),
      Layer.succeed(MatchCommands, matchCommandsFake),
      Layer.succeed(ReadModels, readModelsFake),
      Layer.succeed(MediaStore, mediaFake),
      Layer.succeed(ClipRendering, { start: () => Effect.void, resumeUnfinished: Effect.void }),
      Layer.succeed(LiveKit, liveKitFake),
      Layer.succeed(SessionAssembly, {
        start: (sessionId: Id) => Effect.sync(() => void world.assemblyStarted.push(sessionId)),
        resumeUnfinished: Effect.void,
      }),
      collectLogs,
    ]),
  ),
);

let baseUrl = "";

beforeAll(async () => {
  const address = await runtime.runPromise(
    Effect.gen(function* () {
      return (yield* HttpServer).address;
    }),
  );
  if (address._tag === "UnixPathAddress") throw new Error("expected a TCP address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(() => runtime.dispose());

beforeEach(() => {
  world = freshWorld();
  serverLog.length = 0;
});

type Who = keyof typeof users | "nobody";

const cookie = (who: Who): Record<string, string> => (who === "nobody" ? {} : { cookie: `session=${users[who]!.id}` });

const clientAs = (who: Who) =>
  HttpApiClient.make(Api, {
    baseUrl,
    transformClient: HttpClient.mapRequest(HttpClientRequest.setHeaders(cookie(who))),
  }).pipe(Effect.provide(FetchHttpClient.layer));

type Client = Effect.Success<ReturnType<typeof clientAs>>;

/** Calls the API through the typed client and returns the decoded answer. */
const call = <A>(who: Who, use: (client: Client) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(clientAs(who).pipe(Effect.flatMap(use)));

/** The tag of the error a typed call fails with, e.g. `"NotFound"`. */
const failure = (who: Who, use: (client: Client) => Effect.Effect<unknown, unknown>) =>
  Effect.runPromise(
    clientAs(who).pipe(
      Effect.flatMap(use),
      Effect.flip,
      Effect.map((error) => (error as { _tag?: string })._tag),
    ),
  );

/** A raw request, for statuses and bodies the typed client would hide. */
const raw = (who: Who, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...cookie(who), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** Sign a body the way LiveKit does: a JWT carrying the body's SHA-256. */
const sign = async (body: string, signerKeys = keys): Promise<string> => {
  const token = new AccessToken(signerKeys.apiKey, signerKeys.apiSecret);
  token.sha256 = createHash("sha256").update(body).digest("base64");
  return token.toJwt();
};

const postWebhook = (body: string, authorization?: string) =>
  fetch(`${baseUrl}${LIVEKIT_WEBHOOK_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/webhook+json", ...(authorization === undefined ? {} : { authorization }) },
    body,
  });

const claimsOf = (token: string) => new TokenVerifier(keys.apiKey, keys.apiSecret).verify(token);

// ---------------------------------------------------------------------------

describe("who may use the live room", () => {
  const endpoints: Array<[string, string, unknown?]> = [
    ["GET", "/api/live"],
    ["POST", "/api/live/join"],
    ["POST", "/api/live/markers", {}],
    ["POST", "/api/live/matches", {}],
    ["POST", `/api/live/matches/${newId()}/end`],
    ["POST", "/api/live/end"],
  ];

  it("answers 401 to someone who is not signed in", async () => {
    for (const [method, path, body] of endpoints) {
      expect((await raw("nobody", method, path, body)).status, `${method} ${path}`).toBe(401);
    }
  });

  it("answers 403 to a guest", async () => {
    for (const [method, path, body] of endpoints) {
      expect((await raw("guest", method, path, body)).status, `${method} ${path}`).toBe(403);
    }
  });

  it("changes nothing for either", async () => {
    given("recording", 60);
    for (const who of ["nobody", "guest"] as const) {
      for (const [method, path, body] of endpoints) await raw(who, method, path, body);
    }
    expect(world.log).toEqual([]);
  });
});

describe("live.status", () => {
  it("says the room is unavailable while the media server is off", async () => {
    world.mediaServerUp = false;
    expect(await call("member", (client) => client.live.status())).toEqual({ available: false });
  });

  it("says the room is available, with no session until someone publishes", async () => {
    expect(await call("member", (client) => client.live.status())).toEqual({ available: true });
  });

  it("names the session being recorded: the newest, and never one that has ended", async () => {
    given("recording", 7200, { title: "Left over" });
    const tonight = given("recording", 60, { title: "Tonight" });
    given("assembling", 10, { title: "Just ended" });
    const status = await call("member", (client) => client.live.status());
    expect(status).toEqual({
      available: true,
      session: { id: tonight, title: "Tonight", startedAt: world.sessions.get(tonight)!.startedAt },
    });
  });

  it("still reports the session while the media server is off", async () => {
    const tonight = given("recording", 60);
    world.mediaServerUp = false;
    const status = await call("member", (client) => client.live.status());
    expect(status.available).toBe(false);
    expect(status.session?.id).toBe(tonight);
  });
});

describe("live.join", () => {
  it("answers 503 while the media server is off, and makes no room", async () => {
    world.mediaServerUp = false;
    const response = await raw("member", "POST", "/api/live/join");
    expect(response.status).toBe(503);
    expect(await failure("member", (client) => client.live.join())).toBe("ServiceUnavailable");
    expect(world.log).toEqual([]);
  });

  it("makes a room named with a new id when there is none, and a token for it", async () => {
    const join = await call("member", (client) => client.live.join());
    expect(join.url).toBe(PUBLIC_URL);
    expect(world.log).toEqual([`create room ${join.room}`]);
    expect(join.room).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const claims = await claimsOf(join.token);
    expect(claims.sub).toBe("u-member");
    expect(claims.name).toBe("Mel");
    expect(claims.video).toMatchObject({ room: join.room, roomJoin: true, canPublish: true });
  });

  it("reuses the room of the session being recorded", async () => {
    const tonight = given("recording", 600);
    world.rooms = [tonight];
    const join = await call("admin", (client) => client.live.join());
    expect(join.room).toBe(tonight);
    expect(world.log).toEqual([]);
    expect((await claimsOf(join.token)).video?.room).toBe(tonight);
    expect((await claimsOf(join.token)).sub).toBe("u-admin");
  });

  it("reuses a room made earlier tonight in which nobody has published", async () => {
    const empty = newId();
    world.rooms = [empty];
    expect((await call("member", (client) => client.live.join())).room).toBe(empty);
    expect(world.log).toEqual([]);
  });

  it("puts a second person in the room the first one made", async () => {
    const first = await call("member", (client) => client.live.join());
    const second = await call("admin", (client) => client.live.join());
    expect(second.room).toBe(first.room);
    expect(world.log).toEqual([`create room ${first.room}`]);
  });

  it("puts two people who join at the same moment in one room", async () => {
    const [one, two] = await Promise.all([
      call("member", (client) => client.live.join()),
      call("admin", (client) => client.live.join()),
    ]);
    expect(one.room).toBe(two.room);
    expect(world.log).toHaveLength(1);
  });

  it("makes a new room when the only room belongs to a session that has ended", async () => {
    const over = given("assembling", 7200);
    world.rooms = [over];
    const join = await call("member", (client) => client.live.join());
    expect(join.room).not.toBe(over);
    expect(world.log).toEqual([`create room ${join.room}`]);
  });

  it("prefers the room being recorded over an empty one, and ignores rooms that are not ours", async () => {
    const tonight = given("recording", 600);
    world.rooms = ["somebody-elses-room", newId(), tonight];
    expect((await call("member", (client) => client.live.join())).room).toBe(tonight);
  });

  it("answers a bare 500 when the read models fail, and keeps the reason on the server", async () => {
    world.rooms = [newId()];
    world.failReads = true;
    const response = await raw("member", "POST", "/api/live/join");
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("hunter2");
    expect(serverLog.join("\n")).toContain("hunter2");
  });
});

describe("liveAdmin.end", () => {
  it("is for admins only", async () => {
    const tonight = given("recording", 600);
    world.rooms = [tonight];
    expect((await raw("member", "POST", "/api/live/end")).status).toBe(403);
    expect(world.log).toEqual([]);
    expect(world.rooms).toEqual([tonight]);
  });

  it("ends the session, then deletes the room, and leaves assembly to the last recording", async () => {
    const tonight = given("recording", 600, { recordedTracks: [] });
    world.rooms = [tonight];
    const response = await raw("admin", "POST", "/api/live/end");
    expect(response.status).toBe(204);
    expect(world.log).toEqual([`end session ${tonight}`, `delete room ${tonight}`]);
    expect(world.contexts[0]?.cause).toEqual({ _tag: "User", userId: "u-admin" });
    expect(world.sessions.get(tonight)?.status).toBe("assembling");
    expect(world.rooms).toEqual([]);
    // Recordings are still finishing; their webhooks start assembly.
    expect(world.assemblyStarted).toEqual([]);
  });

  it("answers 404 when nothing is being recorded", async () => {
    given("assembling", 600);
    expect(await failure("admin", (client) => client.liveAdmin.end())).toBe("NotFound");
    expect(world.log).toEqual([]);
  });

  it("starts assembly itself when the media server is already gone", async () => {
    const tonight = given("recording", 600);
    world.sessions.set(tonight, { ...world.sessions.get(tonight)!, recordedTracks: [aTrack(tonight)] });
    world.mediaServerUp = false;
    expect((await raw("admin", "POST", "/api/live/end")).status).toBe(204);
    expect(world.log).toEqual([`end session ${tonight}`]);
    expect(world.assemblyStarted).toEqual([tonight]);
  });

  it("deletes a night that recorded nothing when the media server is already gone", async () => {
    const tonight = given("recording", 600);
    world.mediaServerUp = false;
    expect((await raw("admin", "POST", "/api/live/end")).status).toBe(204);
    expect(world.log).toEqual([`end session ${tonight}`, `delete session ${tonight}`]);
    expect(world.assemblyStarted).toEqual([]);
  });
});

describe("live.clipThat", () => {
  it("adds a marker at this moment on the live session's timeline", async () => {
    const tonight = given("recording", 90);
    const marker = await call("member", (client) => client.live.clipThat({ payload: {} }));
    expect(marker).toMatchObject({ markerId, label: "Clip that!", source: "user" });
    // The session started 90 seconds ago.
    expect(marker.at).toBeGreaterThanOrEqual(90);
    expect(marker.at).toBeLessThan(95);
    expect(world.log).toEqual([`marker ${tonight} user "Clip that!"`]);
    expect(world.contexts[0]?.cause).toEqual({ _tag: "User", userId: "u-member" });
  });

  it("keeps a label that was given", async () => {
    given("recording", 90);
    const marker = await call("member", (client) => client.live.clipThat({ payload: { label: "Spike!" } }));
    expect(marker.label).toBe("Spike!");
  });

  it("refuses a label that is too long", async () => {
    given("recording", 90);
    expect((await raw("member", "POST", "/api/live/markers", { label: "x".repeat(101) })).status).toBe(400);
    expect(world.log).toEqual([]);
  });

  it("answers 404 when nothing is being recorded", async () => {
    given("ready", 7200);
    expect(await failure("member", (client) => client.live.clipThat({ payload: {} }))).toBe("NotFound");
  });
});

describe("live.startMatch and live.endMatch", () => {
  it("starts a match now", async () => {
    const tonight = given("recording", 120);
    const match = await call("member", (client) => client.live.startMatch({ payload: { mode: "doubles" } }));
    expect(match).toMatchObject({ sessionId: tonight, mode: "doubles" });
    expect(match.startedAt).toBeGreaterThanOrEqual(120);
    expect(match.startedAt).toBeLessThan(125);
    expect(match.endedAt).toBeUndefined();
    expect(world.matches.get(match.id)).toMatchObject({ sessionId: tonight, startedAt: match.startedAt });
    expect(world.log).toEqual([`start match in ${tonight}`]);
  });

  it("ends the match in progress first, at the moment the new one starts", async () => {
    const tonight = given("recording", 120);
    const finished = givenMatch(tonight, 10, 50);
    const inProgress = givenMatch(tonight, 60);
    const match = await call("member", (client) => client.live.startMatch({ payload: {} }));
    expect(world.log).toEqual([`end match ${inProgress}`, `start match in ${tonight}`]);
    expect(world.matches.get(inProgress)?.endedAt).toBe(match.startedAt);
    // A match that was already over is left alone.
    expect(world.matches.get(finished)?.endedAt).toBe(50);
    expect(match).not.toHaveProperty("mode");
  });

  it("does not touch a match in progress in another session", async () => {
    const lastWeek = given("ready", 700000);
    const stale = givenMatch(lastWeek, 60);
    given("recording", 120);
    await call("member", (client) => client.live.startMatch({ payload: {} }));
    expect(world.matches.get(stale)?.endedAt).toBeUndefined();
  });

  it("ends a match now and answers with it", async () => {
    const tonight = given("recording", 120);
    const inProgress = givenMatch(tonight, 60);
    const match = await call("member", (client) => client.live.endMatch({ params: { matchId: inProgress } }));
    expect(match).toMatchObject({ id: inProgress, sessionId: tonight, startedAt: 60 });
    expect(match.endedAt).toBeGreaterThanOrEqual(120);
    expect(match.endedAt).toBeLessThan(125);
    expect(world.matches.get(inProgress)?.endedAt).toBe(match.endedAt);
  });

  it("answers 400 for a match that has already ended", async () => {
    const tonight = given("recording", 120);
    const finished = givenMatch(tonight, 10, 50);
    expect(await failure("member", (client) => client.live.endMatch({ params: { matchId: finished } }))).toBe("BadRequest");
    expect(world.matches.get(finished)?.endedAt).toBe(50);
  });

  it("answers 404 for a match that does not exist, or belongs to another session", async () => {
    given("recording", 120);
    const lastWeek = given("ready", 700000);
    const stale = givenMatch(lastWeek, 60);
    expect(await failure("member", (client) => client.live.endMatch({ params: { matchId: newId() } }))).toBe("NotFound");
    expect(await failure("member", (client) => client.live.endMatch({ params: { matchId: stale } }))).toBe("NotFound");
    expect(world.log).toEqual([]);
  });

  it("answers 404 to both when nothing is being recorded", async () => {
    const over = given("assembling", 120);
    const match = givenMatch(over, 60);
    expect(await failure("member", (client) => client.live.startMatch({ payload: {} }))).toBe("NotFound");
    expect(await failure("member", (client) => client.live.endMatch({ params: { matchId: match } }))).toBe("NotFound");
    expect(world.log).toEqual([]);
  });
});

describe("the LiveKit webhook route", () => {
  const room = newId();
  const trackPublished = JSON.stringify({
    event: "track_published",
    id: "EV_pub1",
    createdAt: 1796099985,
    room: { sid: "RM_1", name: room },
    participant: { sid: "PA_1", identity: "u-member", name: "Mel" },
    track: { sid: "TR_cam", type: "VIDEO", source: "CAMERA", name: "game:Switch", mimeType: "video/H264" },
  });

  it("accepts a signed body without any sign-in, and acts on it", async () => {
    const response = await postWebhook(trackPublished, await sign(trackPublished));
    expect(response.status).toBe(200);
    expect(world.log).toEqual([`start session ${room}`, `publish game "Switch" of u-member`]);
    expect(world.contexts.map((context) => context.cause)).toEqual([{ _tag: "System" }, { _tag: "System" }]);
    expect(world.contexts.map((context) => context.idempotencyKey)).toEqual([
      "livekit:EV_pub1:start",
      "livekit:EV_pub1:publish",
    ]);
    expect(world.sessions.get(room)?.status).toBe("recording");
  });

  it("makes the published session the one `live.status` reports", async () => {
    await postWebhook(trackPublished, await sign(trackPublished));
    expect((await call("member", (client) => client.live.status())).session?.id).toBe(room);
  });

  it("rejects a tampered body with 401 and sends no command", async () => {
    const authorization = await sign(trackPublished);
    const tampered = trackPublished.replace("u-member", "u-admin");
    const response = await postWebhook(tampered, authorization);
    expect(response.status).toBe(401);
    expect(world.log).toEqual([]);
    expect(world.sessions.size).toBe(0);
  });

  it("rejects a missing signature, and one made with another secret", async () => {
    expect((await postWebhook(trackPublished)).status).toBe(401);
    const forged = await sign(trackPublished, { apiKey: keys.apiKey, apiSecret: "attacker-secret-attacker-secret-1234" });
    expect((await postWebhook(trackPublished, forged)).status).toBe(401);
    expect(world.log).toEqual([]);
  });

  it("answers 200 to a signed event it has no use for", async () => {
    const joined = JSON.stringify({ event: "participant_joined", id: "EV_j", createdAt: 1, room: { name: room } });
    expect((await postWebhook(joined, await sign(joined))).status).toBe(200);
    expect(world.log).toEqual([]);
  });

  it("answers a bare 500 when the log is down, so LiveKit delivers the event again", async () => {
    world.failStore = true;
    const response = await postWebhook(trackPublished, await sign(trackPublished));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("hunter2");
    world.failStore = false;
    expect((await postWebhook(trackPublished, await sign(trackPublished))).status).toBe(200);
    expect(world.log).toEqual([`start session ${room}`, `publish game "Switch" of u-member`]);
  });

  it("only answers POST", async () => {
    const response = await fetch(`${baseUrl}${LIVEKIT_WEBHOOK_PATH}`);
    expect(response.status).toBe(404);
  });
});
