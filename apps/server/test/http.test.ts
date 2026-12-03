/**
 * The HTTP server, tested over real HTTP: the application is served on a
 * free port with in-memory stand-ins for every service, and called with the
 * typed client the web app uses, or with plain `fetch` where the test needs
 * the raw status, headers or body.
 */
import {
  Api,
  newId,
  type AssembledTrack,
  type Id,
  type Invite,
  type Marker,
  Timestamp,
  type Role,
  type User,
} from "@smash-clips/core";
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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveHttpApp } from "../src/http/app.ts";
import { RunActionRefused, WorkflowRuns, type RunSummary } from "../src/workflows/runs.ts";
import { WorkflowTriggers } from "../src/workflows/triggers.ts";
import { Auth, AuthError, InviteNotFound, UserNotFound, type AuthShape } from "../src/services/Auth.ts";
import { ClipRendering } from "../src/services/Clipper.ts";
import { CompanionLive } from "../src/services/Companion.ts";
import { MatchCommands } from "../src/services/Commands.ts";
import { SessionAssembly } from "../src/services/SessionAssembly.ts";
import { LiveKitLive } from "../src/livekit/LiveKitLive.ts";
import {
  ClipCommands,
  NotFound,
  Rejected,
  SessionCommands,
  type ClipCommandsShape,
  type CommandContext,
  type SessionCommandsShape,
} from "../src/services/Commands.ts";
import { MediaStore, MediaStoreError, type MediaStoreShape } from "../src/services/MediaStore.ts";
import {
  ReadModelError,
  ReadModels,
  type ClipRecord,
  type ReadModelsShape,
  type SessionDetailRecord,
} from "../src/services/ReadModels.ts";

// ---------------------------------------------------------------------------
// The stand-ins. One mutable world, reset before every test.
// ---------------------------------------------------------------------------

const ids = {
  ready: newId(),
  recording: newId(),
  game: newId(),
  cam: newId(),
  mic: newId(),
  marker: newId(),
  privateClip: newId(),
  publicClip: newId(),
  renderingClip: newId(),
};

const users: Record<string, User> = {
  admin: { id: "u-admin", name: "Ada", email: "ada@example.test", role: "admin" },
  member: { id: "u-member", name: "Mel", email: "mel@example.test", role: "member" },
  guest: { id: "u-guest", name: "Gus", email: "gus@example.test", role: "guest" },
};

/** A secret-looking detail that internal failures carry and no response may show. */
const SECRET = "postgres://app:hunter2@db.internal/clips";

const freshWorld = () => {
  const tracks: AssembledTrack[] = [
    {
      trackId: ids.game,
      kind: "game",
      label: "Switch",
      ownerUserId: "u-admin",
      offset: 0,
      original: `sessions/${ids.ready}/original/${ids.game}.mp4`,
      preview: `sessions/${ids.ready}/preview/${ids.game}.mp4`,
      width: 1920,
      height: 1080,
      fps: 60,
      hasAudio: true,
    },
    {
      trackId: ids.cam,
      kind: "camera",
      label: "Mel",
      offset: 0.25,
      original: `sessions/${ids.ready}/original/${ids.cam}.mp4`,
      preview: `sessions/${ids.ready}/preview/${ids.cam}.mp4`,
      hasAudio: false,
    },
    {
      trackId: ids.mic,
      kind: "mic",
      label: "Mel",
      offset: 0,
      original: `sessions/${ids.ready}/original/${ids.mic}.ogg`,
      hasAudio: true,
    },
  ];
  const markers: Marker[] = [{ markerId: ids.marker, at: 12, label: "Clip that!", source: "user" }];
  const clip = (id: Id, extra: Partial<ClipRecord>): ClipRecord => ({
    id,
    sessionId: ids.ready,
    title: "Triple KO",
    status: "ready",
    start: 10,
    end: 20,
    layout: { gameTrackId: ids.game, cams: [], audioTrackIds: [ids.game] },
    public: false,
    createdAt: "2026-11-29T21:00:00.000Z",
    createdByUserId: "u-member",
    file: `clips/${id}/triple-ko.mp4`,
    sizeBytes: 400,
    ...extra,
  });
  const { file: _file, sizeBytes: _size, ...unrendered } = clip(ids.renderingClip, { status: "rendering" });
  return {
    sessions: new Map<Id, SessionDetailRecord>([
      [
        ids.ready,
        {
          id: ids.ready,
          title: "Friday night",
          startedAt: "2026-11-27T20:00:00.000Z",
          status: "ready",
          duration: 3600,
          moduleId: "smash",
          clipCount: 3,
          tracks,
          markers,
          matches: [],
          recordedTracks: [],
        },
      ],
      [
        ids.recording,
        {
          id: ids.recording,
          title: "Tonight",
          startedAt: "2026-11-30T20:00:00.000Z",
          status: "recording",
          clipCount: 0,
          tracks: [],
          markers: [],
          matches: [],
          recordedTracks: [],
        },
      ],
    ]),
    clips: new Map<Id, ClipRecord>([
      [ids.privateClip, clip(ids.privateClip, {})],
      [ids.publicClip, clip(ids.publicClip, { public: true, title: "Spike" })],
      [ids.renderingClip, unrendered],
    ]),
    media: new Map<string, number>([
      [`sessions/${ids.ready}/original/${ids.game}.mp4`, 1000],
      [`sessions/${ids.ready}/preview/${ids.game}.mp4`, 100],
      [`sessions/${ids.ready}/original/${ids.cam}.mp4`, 500],
      [`clips/${ids.privateClip}/triple-ko.mp4`, 400],
      [`clips/${ids.publicClip}/spike.mp4`, 300],
      [`sessions/${ids.recording}/original/x.mp4`, 7],
    ]),
    users: new Map<string, User>(Object.values(users).map((user) => [user.id, user])),
    invites: new Map<string, Invite>([
      [
        "inv-1",
        {
          id: "inv-1",
          role: "member",
          createdAt: Timestamp.make("2026-11-01T00:00:00.000Z"),
          expiresAt: Timestamp.make("2026-12-01T00:00:00.000Z"),
        },
      ],
    ]),
    /** Every command and bucket change, in the order it happened. */
    log: [] as string[],
    /** The context each command was sent with. */
    contexts: [] as CommandContext[],
    /** Clips whose rendering was started and has not finished. */
    renderingStarted: [] as string[],
    /** When false, commands succeed but the read models do not change: a projection that is behind. */
    projectionsKeepUp: true,
    /** Failures to inject. */
    failReads: false,
    failAuth: false,
    throwInRename: false,
    authRequests: [] as Array<{ method: string; url: string; headers: Record<string, string>; body: string }>,
    authResponse: () => new Response(null, { status: 204 }),
  };
};

let world = freshWorld();

const authFake: AuthShape = {
  signInOptions: { discord: false },
  handler: async (request) => {
    world.authRequests.push({
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
    });
    return world.authResponse();
  },
  // The test's "session cookie" is simply the user's id.
  userFromHeaders: (headers) =>
    world.failAuth
      ? Effect.fail(new AuthError({ message: SECRET }))
      : Effect.sync(() => world.users.get(/session=([\w-]+)/.exec(headers.get("cookie") ?? "")?.[1] ?? "")),
  listUsers: Effect.sync(() => [...world.users.values()]),
  setRole: (userId, role) =>
    Effect.gen(function* () {
      const user = world.users.get(userId);
      if (user === undefined) return yield* Effect.fail(new UserNotFound({ userId }));
      const changed = { ...user, role };
      world.users.set(userId, changed);
      return changed;
    }),
  listInvites: Effect.sync(() => [...world.invites.values()]),
  createInvite: ({ role, createdByUserId }) =>
    Effect.sync(() => {
      const invite: Invite = {
        id: "inv-new",
        role,
        createdAt: Timestamp.make("2026-11-30T00:00:00.000Z"),
        expiresAt: Timestamp.make("2026-12-07T00:00:00.000Z"),
      };
      world.invites.set(invite.id, invite);
      world.log.push(`invite by ${createdByUserId}`);
      return { invite, url: "https://clips.test/join?token=one-time" };
    }),
  revokeInvite: (inviteId) =>
    world.invites.delete(inviteId) ? Effect.void : Effect.fail(new InviteNotFound({ inviteId })),
  bootstrapAdmin: () => Effect.void,
};

const noted = (entry: string, context: CommandContext) => {
  world.log.push(entry);
  world.contexts.push(context);
};

const session = (id: Id) => {
  const found = world.sessions.get(id);
  return found === undefined ? Effect.fail(new NotFound({ kind: "session", id })) : Effect.succeed(found);
};

const clipOf = (id: Id) => {
  const found = world.clips.get(id);
  return found === undefined ? Effect.fail(new NotFound({ kind: "clip", id })) : Effect.succeed(found);
};

const unused = () => Effect.die("not used by the HTTP server");

const sessionCommandsFake: SessionCommandsShape = {
  start: unused,
  publishFeed: unused,
  recordTrack: unused,
  end: unused,
  assemble: unused,
  reassemble: unused,
  addMarker: (sessionId, input, context) =>
    Effect.gen(function* () {
      const found = yield* session(sessionId);
      if (input.at > (found.duration ?? 0)) return yield* Effect.fail(new Rejected({ reason: "past the end" }));
      noted(`marker ${sessionId} ${input.source}`, context);
      return ids.marker;
    }),
  rename: (sessionId, input, context) =>
    Effect.gen(function* () {
      if (world.throwInRename) throw new Error(SECRET);
      const found = yield* session(sessionId);
      noted(`rename session ${sessionId}`, context);
      if (world.projectionsKeepUp) world.sessions.set(sessionId, { ...found, title: input.title });
    }),
  delete: (sessionId, context) =>
    Effect.gen(function* () {
      yield* session(sessionId);
      noted(`delete session ${sessionId}`, context);
      world.sessions.delete(sessionId);
    }),
};

const clipCommandsFake: ClipCommandsShape = {
  complete: unused,
  fail: unused,
  request: (input, context) =>
    Effect.gen(function* () {
      if (input.end <= input.start) return yield* Effect.fail(new Rejected({ reason: "out before in" }));
      noted(`request clip ${input.clipId} for ${input.requestedByUserId}`, context);
    }),
  rename: (clipId, input, context) =>
    Effect.gen(function* () {
      const found = yield* clipOf(clipId);
      noted(`rename clip ${clipId}`, context);
      if (world.projectionsKeepUp) world.clips.set(clipId, { ...found, title: input.title });
    }),
  setVisibility: (clipId, input, context) =>
    Effect.gen(function* () {
      const found = yield* clipOf(clipId);
      if (found.status !== "ready") return yield* Effect.fail(new Rejected({ reason: "not rendered" }));
      noted(`visibility ${clipId} ${input.public}`, context);
      if (world.projectionsKeepUp) world.clips.set(clipId, { ...found, public: input.public });
    }),
  delete: (clipId, context) =>
    Effect.gen(function* () {
      yield* clipOf(clipId);
      noted(`delete clip ${clipId}`, context);
      world.clips.delete(clipId);
    }),
};

const reading = <A>(read: () => A) =>
  world.failReads ? Effect.fail(new ReadModelError({ message: SECRET })) : Effect.sync(read);

const readModelsFake: ReadModelsShape = {
  listSessions: Effect.suspend(() =>
    reading(() => [...world.sessions.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt))),
  ),
  getSession: (id) => reading(() => world.sessions.get(id)),
  listSessionsWithStatus: () => Effect.succeed([]),
  getMatch: () => Effect.succeed(undefined),
  listClips: (sessionId) => reading(() => [...world.clips.values()].filter((clip) => clip.sessionId === sessionId)),
  getClip: (id) => reading(() => world.clips.get(id)),
  listClipsWithStatus: () => Effect.succeed([]),
  getPlayerByUser: () => Effect.succeed(undefined),
  caughtUpTo: () => Effect.void,
  caughtUp: Effect.void,
};

/** What the fake bucket's links look like. Nothing a real key would be mistaken for. */
const linkTo = (key: string, downloadAs?: string) =>
  `https://media.test/signed/${encodeURIComponent(key)}${downloadAs === undefined ? "" : `?download=${encodeURIComponent(downloadAs)}`}`;

const mediaFake: MediaStoreShape = {
  urlFor: (key, options) => Effect.succeed(linkTo(key, options?.downloadAs)),
  uploadUrlFor: () => Effect.fail(new MediaStoreError({ message: "not used" })),
  putFile: () => Effect.fail(new MediaStoreError({ message: "not used" })),
  list: (prefix) =>
    Effect.sync(() =>
      [...world.media].filter(([key]) => key.startsWith(prefix)).map(([key, sizeBytes]) => ({ key, sizeBytes })),
    ),
  deletePrefix: (prefix) =>
    Effect.sync(() => {
      world.log.push(`delete media ${prefix}`);
      for (const key of [...world.media.keys()]) if (key.startsWith(prefix)) world.media.delete(key);
    }),
};

/** Rendering that starts and then never finishes on its own, like a long ffmpeg run. */
const renderingFake = {
  start: (clipId: string) => Effect.sync(() => void world.renderingStarted.push(clipId)),
};

/** One failed run, and a record of what the admin's endpoints asked to be done to it. */
const failedRun: RunSummary = {
  workflow: "SessionAssembly",
  executionId: "run-1",
  subject: '{"sessionId":"s"}',
  status: "failed",
  detail: "preview/t: MediaStoreError: bucket is down",
  lastStep: "preview/t",
  startedAt: "2026-11-30T20:00:00.000Z" as RunSummary["startedAt"],
  updatedAt: "2026-11-30T20:05:00.000Z" as RunSummary["updatedAt"],
};
const runsAsked: string[] = [];
const actOn = (action: string) => (workflow: string, executionId: string) =>
  Effect.suspend(() => {
    runsAsked.push(`${action} ${workflow} ${executionId}`);
    return executionId === failedRun.executionId
      ? Effect.succeed({ ...failedRun, status: "running" as const })
      : Effect.fail(new RunActionRefused({ message: "there is no such run" }));
  });
const workflowsFake = Layer.mergeAll(
  Layer.succeed(WorkflowRuns, {
    list: () => Effect.succeed([failedRun]),
    get: () => Effect.succeed(failedRun),
    resume: actOn("resume"),
    abandon: actOn("abandon"),
    restart: actOn("restart"),
    start: (_definition, payload) => actOn("start")("SessionDetection", JSON.stringify(payload)),
  }),
  Layer.succeed(WorkflowTriggers, {
    status: Effect.succeed([{ name: "clip-render", eventType: "ClipRequested", position: 41, head: 42 }]),
    catchUp: Effect.void,
  }),
);

/** What the server logged, so tests can check a failure was recorded there and only there. */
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
      Layer.succeed(ReadModels, readModelsFake),
      Layer.succeed(MediaStore, mediaFake),
      CompanionLive({ secret: "a-test-secret-for-companion-links-123456", baseUrl: "https://clips.example.test" }),
      Layer.succeed(ClipRendering, renderingFake),
      workflowsFake,
      // The live room has its own tests (liveHttp.test.ts); here it is off.
      LiveKitLive({ apiKey: "unused", apiSecret: "x".repeat(32) }),
      Layer.succeed(MatchCommands, { start: () => Effect.die("unused"), end: () => Effect.die("unused"), recordCut: () => Effect.die("unused") }),
      Layer.succeed(SessionAssembly, { start: () => Effect.void, reassemble: () => Effect.die("unused") }),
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

/** The typed client, signed in as someone. */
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

/** A JSON body, loosely typed: these tests look at the raw shape on purpose. */
const json = (response: Response): Promise<any> => response.json();

/** True when a bucket key, or a field that holds one, appears anywhere in an answer. */
const leaksBucketKeys = (answer: unknown): boolean => {
  if (Array.isArray(answer)) return answer.some(leaksBucketKeys);
  if (typeof answer === "string") return answer.startsWith("sessions/") || answer.startsWith("clips/");
  if (typeof answer !== "object" || answer === null) return false;
  return Object.entries(answer).some(
    ([key, value]) => ["original", "preview", "file", "layout", "ownerUserId"].includes(key) || leaksBucketKeys(value),
  );
};

const layout = { gameTrackId: ids.game, cams: [{ trackId: ids.cam, x: 0, y: 0, w: 0.25 }], audioTrackIds: [ids.mic] };
const clipRequest = { title: "Clutch", start: 30, end: 45, layout };

// ---------------------------------------------------------------------------

describe("account", () => {
  it("returns the signed-in user", async () => {
    expect(await call("member", (client) => client.account.me())).toEqual(users.member);
  });
});

describe("sessions", () => {
  it("lists sessions newest first, as summaries", async () => {
    const list = await call("member", (client) => client.sessions.list());
    expect(list).toEqual([
      { id: ids.recording, title: "Tonight", startedAt: "2026-11-30T20:00:00.000Z", status: "recording", clipCount: 0 },
      {
        id: ids.ready,
        title: "Friday night",
        startedAt: "2026-11-27T20:00:00.000Z",
        status: "ready",
        duration: 3600,
        moduleId: "smash",
        clipCount: 3,
      },
    ]);
  });

  it("returns a session with links in place of bucket keys", async () => {
    const response = await raw("member", "GET", `/api/sessions/${ids.ready}`);
    expect(response.status).toBe(200);
    const detail = await json(response);

    expect(detail.tracks).toEqual([
      {
        trackId: ids.game,
        kind: "game",
        label: "Switch",
        offset: 0,
        previewUrl: linkTo(`sessions/${ids.ready}/preview/${ids.game}.mp4`),
        width: 1920,
        height: 1080,
        fps: 60,
        hasAudio: true,
      },
      {
        trackId: ids.cam,
        kind: "camera",
        label: "Mel",
        offset: 0.25,
        previewUrl: linkTo(`sessions/${ids.ready}/preview/${ids.cam}.mp4`),
        hasAudio: false,
      },
      // A mic has no preview, so no link.
      { trackId: ids.mic, kind: "mic", label: "Mel", offset: 0, hasAudio: true },
    ]);
    expect(detail.markers).toEqual([{ markerId: ids.marker, at: 12, label: "Clip that!", source: "user" }]);
    expect(detail.clips.map((clip: { id: string; url?: string }) => [clip.id, clip.url])).toEqual([
      [ids.privateClip, linkTo(`clips/${ids.privateClip}/triple-ko.mp4`)],
      [ids.publicClip, linkTo(`clips/${ids.publicClip}/triple-ko.mp4`)],
      // Not rendered yet: nothing to link to.
      [ids.renderingClip, undefined],
    ]);
    expect(detail).toMatchObject({ id: ids.ready, title: "Friday night", status: "ready", duration: 3600 });
    expect(leaksBucketKeys(detail)).toBe(false);
  });

  it("decodes a session through the typed client", async () => {
    const detail = await call("admin", (client) => client.sessions.get({ params: { sessionId: ids.ready } }));
    expect(detail.tracks).toHaveLength(3);
    expect(detail.clips).toHaveLength(3);
  });

  it("is not found for a session that does not exist", async () => {
    expect(await failure("member", (client) => client.sessions.get({ params: { sessionId: newId() } }))).toBe("NotFound");
    expect((await raw("member", "GET", `/api/sessions/${newId()}`)).status).toBe(404);
  });

  it("adds a marker as the user and returns it", async () => {
    const marker = await call("member", (client) =>
      client.sessions.addMarker({ params: { sessionId: ids.ready }, payload: { at: 99.5, label: "wow" } }),
    );
    expect(marker).toEqual({ markerId: ids.marker, at: 99.5, label: "wow", source: "user" });
    expect(world.log).toEqual([`marker ${ids.ready} user`]);
    expect(world.contexts).toEqual([{ cause: { _tag: "User", userId: "u-member" } }]);
  });

  it("answers 404 for a marker on a missing session and 400 for one the session rejects", async () => {
    const add = (sessionId: Id, at: number) => raw("member", "POST", `/api/sessions/${sessionId}/markers`, { at, label: "" });
    expect((await add(newId(), 1)).status).toBe(404);
    // Past the end of the session: well-formed, but the command rejects it.
    expect((await add(ids.ready, 99_999)).status).toBe(400);
    expect(world.log).toEqual([]);
  });
});

describe("clips", () => {
  it("answers a clip request at once, as rendering, and starts the render with the new id", async () => {
    const clip = await call("member", (client) =>
      client.clips.create({ params: { sessionId: ids.ready }, payload: clipRequest }),
    );

    expect(clip).toMatchObject({
      sessionId: ids.ready,
      title: "Clutch",
      status: "rendering",
      start: 30,
      end: 45,
      public: false,
      createdByUserId: "u-member",
    });
    expect(clip.url).toBeUndefined();
    expect(Math.abs(Date.parse(clip.createdAt) - Date.now())).toBeLessThan(60_000);
    // The id is new, not one the client or the read models supplied.
    expect(world.clips.has(clip.id)).toBe(false);
    // We have our answer, the render was started for that id, and it has not
    // finished: the fake never finishes one.
    expect(world.renderingStarted).toEqual([clip.id]);
    expect(world.log).toEqual([`request clip ${clip.id} for u-member`]);
    expect(world.contexts).toEqual([{ cause: { _tag: "User", userId: "u-member" } }]);
  });

  it("refuses a clip on a missing session, on one that is not ready, and for a track outside the session", async () => {
    const create = (sessionId: Id, body: unknown) => raw("member", "POST", `/api/sessions/${sessionId}/clips`, body);
    const cameraOnly = { ...clipRequest, layout: { cams: [], audioTrackIds: [] } };

    expect((await create(newId(), clipRequest)).status).toBe(404);
    expect((await create(ids.recording, cameraOnly)).status).toBe(400);
    for (const bad of [
      { ...layout, gameTrackId: newId() },
      { ...layout, cams: [{ trackId: newId(), x: 0, y: 0, w: 0.2 }] },
      { ...layout, audioTrackIds: [ids.game, newId()] },
    ]) {
      expect((await create(ids.ready, { ...clipRequest, layout: bad })).status).toBe(400);
    }
    // Nothing was recorded and nothing started rendering.
    expect(world.log).toEqual([]);
    expect(world.renderingStarted).toEqual([]);
  });

  it("answers 400 when the command rejects the clip, and does not start a render", async () => {
    const response = await raw("member", "POST", `/api/sessions/${ids.ready}/clips`, { ...clipRequest, start: 45, end: 30 });
    expect(response.status).toBe(400);
    expect(world.renderingStarted).toEqual([]);
    expect(
      await failure("member", (client) =>
        client.clips.create({ params: { sessionId: ids.ready }, payload: { ...clipRequest, start: 45, end: 30 } }),
      ),
    ).toBe("BadRequest");
  });

  it("refuses a malformed clip request before any handler runs", async () => {
    const create = (body: unknown) => raw("member", "POST", `/api/sessions/${ids.ready}/clips`, body);
    const tooManyBoxes = Array.from({ length: 9 }, () => ({ trackId: ids.cam, x: 0, y: 0, w: 0.1 }));

    // Five cameras is the limit, and is accepted.
    expect((await create({ ...clipRequest, layout: { ...layout, cams: tooManyBoxes.slice(0, 8) } })).status).toBe(200);
    world.log.length = 0;

    expect((await create({ ...clipRequest, layout: { ...layout, cams: tooManyBoxes } })).status).toBe(400);
    expect((await create({ ...clipRequest, title: "x".repeat(101) })).status).toBe(400);
    expect((await create({ ...clipRequest, title: "" })).status).toBe(400);
    expect((await create({ ...clipRequest, start: -1 })).status).toBe(400);
    expect((await raw("member", "GET", "/api/sessions/not-a-uuid")).status).toBe(400);
    expect(world.log).toEqual([]);
  });

  it("returns a clip, with a link once it is ready", async () => {
    const ready = await call("member", (client) => client.clips.get({ params: { clipId: ids.privateClip } }));
    expect(ready).toEqual({
      id: ids.privateClip,
      sessionId: ids.ready,
      title: "Triple KO",
      status: "ready",
      start: 10,
      end: 20,
      public: false,
      createdAt: "2026-11-29T21:00:00.000Z",
      createdByUserId: "u-member",
      url: linkTo(`clips/${ids.privateClip}/triple-ko.mp4`),
      // A second link that saves the file under the clip's title.
      downloadUrl: linkTo(`clips/${ids.privateClip}/triple-ko.mp4`, "Triple KO.mp4"),
      sizeBytes: 400,
    });

    const rendering = await json(await raw("member", "GET", `/api/clips/${ids.renderingClip}`));
    expect(rendering.status).toBe("rendering");
    expect("url" in rendering).toBe(false);
    expect("downloadUrl" in rendering).toBe(false);
    expect(leaksBucketKeys(rendering)).toBe(false);
    expect(leaksBucketKeys(await (await raw("member", "GET", `/api/clips/${ids.privateClip}`)).json())).toBe(false);
  });

  it("shows why a failed clip failed", async () => {
    const failed = world.clips.get(ids.renderingClip)!;
    world.clips.set(ids.renderingClip, { ...failed, status: "failed", failure: "ffmpeg exited with 1" });
    const clip = await call("member", (client) => client.clips.get({ params: { clipId: ids.renderingClip } }));
    expect(clip).toMatchObject({ status: "failed", failure: "ffmpeg exited with 1" });
  });

  it("is not found for a clip that does not exist", async () => {
    expect(await failure("member", (client) => client.clips.get({ params: { clipId: newId() } }))).toBe("NotFound");
  });

  it("changes a clip's visibility and returns the clip", async () => {
    const clip = await call("member", (client) =>
      client.clips.setVisibility({ params: { clipId: ids.privateClip }, payload: { public: true } }),
    );
    expect(clip).toMatchObject({ id: ids.privateClip, public: true, url: linkTo(`clips/${ids.privateClip}/triple-ko.mp4`) });
    expect(world.log).toEqual([`visibility ${ids.privateClip} true`]);
    expect(world.contexts).toEqual([{ cause: { _tag: "User", userId: "u-member" } }]);
  });

  it("answers with the new visibility even when the projection is behind", async () => {
    world.projectionsKeepUp = false;
    const clip = await call("member", (client) =>
      client.clips.setVisibility({ params: { clipId: ids.privateClip }, payload: { public: true } }),
    );
    expect(world.clips.get(ids.privateClip)!.public).toBe(false);
    expect(clip.public).toBe(true);
  });

  it("answers 404 for visibility on a missing clip and 400 when the command rejects it", async () => {
    const set = (clipId: Id) => raw("member", "PATCH", `/api/clips/${clipId}/visibility`, { public: true });
    expect((await set(newId())).status).toBe(404);
    // Not rendered yet, so the command rejects sharing it.
    expect((await set(ids.renderingClip)).status).toBe(400);
  });
});

describe("public clip links", () => {
  it("serves a public clip to someone who is not signed in", async () => {
    const response = await raw("nobody", "GET", `/api/public/clips/${ids.publicClip}`);
    expect(response.status).toBe(200);
    const clip = await json(response);
    // Enough to watch and download it, and nothing about who or where it came from.
    expect(clip).toEqual({
      id: ids.publicClip,
      title: "Spike",
      status: "ready",
      url: linkTo(`clips/${ids.publicClip}/triple-ko.mp4`),
      downloadUrl: linkTo(`clips/${ids.publicClip}/triple-ko.mp4`, "Spike.mp4"),
    });
    expect(leaksBucketKeys(clip)).toBe(false);

    const typed = await call("nobody", (client) => client.public.clip({ params: { clipId: ids.publicClip } }));
    expect(typed.id).toBe(ids.publicClip);
  });

  it("answers a private clip exactly as it answers a missing one, even to an admin", async () => {
    const missing = await raw("nobody", "GET", `/api/public/clips/${newId()}`);
    const hidden = await raw("nobody", "GET", `/api/public/clips/${ids.privateClip}`);
    expect(missing.status).toBe(404);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toBe(await missing.text());
    expect((await raw("admin", "GET", `/api/public/clips/${ids.privateClip}`)).status).toBe(404);
  });
});

describe("who may call what", () => {
  const memberEndpoints: Array<[string, string, unknown?]> = [
    ["GET", "/api/me"],
    ["GET", "/api/sessions"],
    ["GET", `/api/sessions/${ids.ready}`],
    ["POST", `/api/sessions/${ids.ready}/markers`, { at: 1, label: "x" }],
    ["POST", `/api/sessions/${ids.ready}/clips`, clipRequest],
    ["GET", `/api/clips/${ids.privateClip}`],
    ["PATCH", `/api/clips/${ids.privateClip}/visibility`, { public: true }],
  ];
  const adminEndpoints: Array<[string, string, unknown?]> = [
    ["GET", "/api/admin/overview"],
    ["PATCH", `/api/admin/sessions/${ids.ready}`, { title: "x" }],
    ["DELETE", `/api/admin/sessions/${ids.ready}`],
    ["PATCH", `/api/admin/clips/${ids.privateClip}`, { title: "x" }],
    ["DELETE", `/api/admin/clips/${ids.privateClip}`],
    ["GET", "/api/admin/users"],
    ["PATCH", "/api/admin/users/u-member", { role: "admin" }],
    ["GET", "/api/admin/invites"],
    ["POST", "/api/admin/invites", { role: "member" }],
    ["DELETE", "/api/admin/invites/inv-1"],
    ["GET", "/api/admin/workflows"],
    ["POST", "/api/admin/workflows/SessionAssembly/run-1/resume"],
    ["POST", "/api/admin/workflows/SessionAssembly/run-1/abandon"],
    ["POST", "/api/admin/workflows/SessionAssembly/run-1/restart"],
  ];
  const statuses = async (who: Who, endpoints: Array<[string, string, unknown?]>) =>
    Promise.all(endpoints.map(async ([method, path, body]) => (await raw(who, method, path, body)).status));

  it("answers 401 to everyone who is not signed in", async () => {
    const all = [...memberEndpoints, ...adminEndpoints];
    expect(await statuses("nobody", all)).toEqual(all.map(() => 401));
    expect(world.log).toEqual([]);
  });

  it("answers 403 to a guest everywhere", async () => {
    const all = [...memberEndpoints, ...adminEndpoints];
    expect(await statuses("guest", all)).toEqual(all.map(() => 403));
    expect(world.log).toEqual([]);
  });

  it("answers 403 to a member on every admin endpoint, and changes nothing", async () => {
    expect(await statuses("member", adminEndpoints)).toEqual(adminEndpoints.map(() => 403));
    expect(world.log).toEqual([]);
    expect(world.users.get("u-member")!.role).toBe("member");
  });

  it("lets a member into every member endpoint and an admin into both sets", async () => {
    for (const status of await statuses("member", memberEndpoints)) expect(status).toBe(200);
    world = freshWorld();
    for (const status of await statuses("admin", memberEndpoints)) expect(status).toBe(200);
    // One at a time: some of these delete what others rename.
    for (const endpoint of adminEndpoints) {
      world = freshWorld();
      expect([200, 204]).toContain((await statuses("admin", [endpoint]))[0]);
    }
  });

  it("gives the typed client the declared errors", async () => {
    expect(await failure("nobody", (client) => client.account.me())).toBe("Unauthorized");
    expect(await failure("guest", (client) => client.sessions.list())).toBe("Forbidden");
    expect(await failure("member", (client) => client.admin.overview())).toBe("Forbidden");
  });
});

describe("durable work, for the admin", () => {
  it("lists the runs and how far the triggers have read the log", async () => {
    expect(await call("admin", (client) => client.workflows.overview())).toEqual({
      runs: [failedRun],
      triggers: [{ name: "clip-render", eventType: "ClipRequested", position: 41, head: 42 }],
    });
  });

  it("continues, abandons and restarts a run, and says so when there is no such run", async () => {
    runsAsked.length = 0;
    const params = { workflow: "SessionAssembly", executionId: "run-1" };
    expect(await call("admin", (client) => client.workflows.resume({ params }))).toMatchObject({ ok: true, run: { status: "running" } });
    expect(await call("admin", (client) => client.workflows.abandon({ params }))).toMatchObject({ ok: true });
    expect(await call("admin", (client) => client.workflows.restart({ params }))).toMatchObject({ ok: true });
    expect(await call("admin", (client) => client.workflows.resume({ params: { ...params, executionId: "nope" } }))).toEqual({
      ok: false,
      message: "there is no such run",
    });
    expect(runsAsked).toEqual([
      "resume SessionAssembly run-1",
      "abandon SessionAssembly run-1",
      "restart SessionAssembly run-1",
      "resume SessionAssembly nope",
    ]);
  });
});

describe("admin", () => {
  it("adds up storage per session and clip", async () => {
    const overview = await call("admin", (client) => client.admin.overview());
    expect(overview).toEqual({
      totalBytes: 7 + 1600 + 400 + 300,
      sessions: [
        { id: ids.recording, title: "Tonight", startedAt: "2026-11-30T20:00:00.000Z", sizeBytes: 7, clips: [] },
        {
          id: ids.ready,
          title: "Friday night",
          startedAt: "2026-11-27T20:00:00.000Z",
          sizeBytes: 1600,
          clips: [
            { id: ids.privateClip, title: "Triple KO", sizeBytes: 400 },
            { id: ids.publicClip, title: "Spike", sizeBytes: 300 },
            // Still rendering: nothing in the bucket yet.
            { id: ids.renderingClip, title: "Triple KO", sizeBytes: 0 },
          ],
        },
      ],
    });
  });

  it("renames a session through the command and returns the summary", async () => {
    const summary = await call("admin", (client) =>
      client.admin.renameSession({ params: { sessionId: ids.ready }, payload: { title: "Grand finals" } }),
    );
    expect(summary).toEqual({
      id: ids.ready,
      title: "Grand finals",
      startedAt: "2026-11-27T20:00:00.000Z",
      status: "ready",
      duration: 3600,
      moduleId: "smash",
      clipCount: 3,
    });
    expect(world.log).toEqual([`rename session ${ids.ready}`]);
    expect(world.contexts).toEqual([{ cause: { _tag: "User", userId: "u-admin" } }]);
  });

  it("renames a clip through the command and returns the clip", async () => {
    const clip = await call("admin", (client) =>
      client.admin.renameClip({ params: { clipId: ids.privateClip }, payload: { title: "Zero to death" } }),
    );
    expect(clip).toMatchObject({ id: ids.privateClip, title: "Zero to death", status: "ready" });
    expect(world.log).toEqual([`rename clip ${ids.privateClip}`]);
  });

  it("answers renames with the new title even when the projection is behind", async () => {
    world.projectionsKeepUp = false;
    const summary = await call("admin", (client) =>
      client.admin.renameSession({ params: { sessionId: ids.ready }, payload: { title: "New" } }),
    );
    const clip = await call("admin", (client) =>
      client.admin.renameClip({ params: { clipId: ids.privateClip }, payload: { title: "Newer" } }),
    );
    expect([summary.title, clip.title]).toEqual(["New", "Newer"]);
  });

  it("answers 404 when renaming or deleting something that does not exist", async () => {
    expect((await raw("admin", "PATCH", `/api/admin/sessions/${newId()}`, { title: "x" })).status).toBe(404);
    expect((await raw("admin", "PATCH", `/api/admin/clips/${newId()}`, { title: "x" })).status).toBe(404);
    expect((await raw("admin", "DELETE", `/api/admin/sessions/${newId()}`)).status).toBe(404);
    expect((await raw("admin", "DELETE", `/api/admin/clips/${newId()}`)).status).toBe(404);
    expect(world.log).toEqual([]);
  });

  it("deletes a session's clip files, clips, media and then the session, each step safe to repeat", async () => {
    const response = await raw("admin", "DELETE", `/api/admin/sessions/${ids.ready}`);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");

    // Files go while the clips are still listed, and the session's own
    // record goes last, so a failure part-way can always be retried.
    expect(world.log).toEqual([
      `delete media clips/${ids.privateClip}/`,
      `delete media clips/${ids.publicClip}/`,
      `delete media clips/${ids.renderingClip}/`,
      `delete clip ${ids.privateClip}`,
      `delete clip ${ids.publicClip}`,
      `delete clip ${ids.renderingClip}`,
      `delete media sessions/${ids.ready}/`,
      `delete session ${ids.ready}`,
    ]);
    expect(world.contexts).toEqual(Array.from({ length: 4 }, () => ({ cause: { _tag: "User", userId: "u-admin" } })));
    // The other session's media is untouched.
    expect([...world.media.keys()]).toEqual([`sessions/${ids.recording}/original/x.mp4`]);
  });

  it("deletes a clip's file, then the clip", async () => {
    await call("admin", (client) => client.admin.deleteClip({ params: { clipId: ids.publicClip } }));
    expect(world.log).toEqual([`delete media clips/${ids.publicClip}/`, `delete clip ${ids.publicClip}`]);
    expect(world.media.has(`clips/${ids.publicClip}/spike.mp4`)).toBe(false);
    expect(world.media.has(`clips/${ids.privateClip}/triple-ko.mp4`)).toBe(true);
  });

  it("lists users and changes a role", async () => {
    expect(await call("admin", (client) => client.admin.listUsers())).toEqual(Object.values(users));
    const changed = await call("admin", (client) =>
      client.admin.setRole({ params: { userId: "u-member" }, payload: { role: "admin" } }),
    );
    expect(changed).toEqual({ ...users.member, role: "admin" });
    expect(await failure("admin", (client) => client.admin.setRole({ params: { userId: "nobody" }, payload: { role: "member" } }))).toBe(
      "NotFound",
    );
  });

  it("refuses an admin removing their own admin role", async () => {
    for (const role of ["member", "guest"] satisfies Role[]) {
      const response = await raw("admin", "PATCH", "/api/admin/users/u-admin", { role });
      expect(response.status).toBe(400);
    }
    expect(world.users.get("u-admin")!.role).toBe("admin");
    // Keeping the role, and demoting another admin, are both fine.
    expect((await raw("admin", "PATCH", "/api/admin/users/u-admin", { role: "admin" })).status).toBe(200);
    world.users.set("u-member", { ...users.member!, role: "admin" });
    expect((await raw("admin", "PATCH", "/api/admin/users/u-member", { role: "member" })).status).toBe(200);
  });

  it("lists, creates and revokes invites", async () => {
    expect(await call("admin", (client) => client.admin.listInvites())).toEqual([...freshWorld().invites.values()]);

    const created = await call("admin", (client) => client.admin.createInvite({ payload: { role: "guest" } }));
    expect(created).toEqual({
      invite: { id: "inv-new", role: "guest", createdAt: "2026-11-30T00:00:00.000Z", expiresAt: "2026-12-07T00:00:00.000Z" },
      url: "https://clips.test/join?token=one-time",
    });
    expect(world.log).toEqual(["invite by u-admin"]);

    expect((await raw("admin", "DELETE", "/api/admin/invites/inv-1")).status).toBe(204);
    expect(world.invites.has("inv-1")).toBe(false);
    expect((await raw("admin", "DELETE", "/api/admin/invites/inv-1")).status).toBe(404);
  });
});

describe("unexpected failures", () => {
  const expectBare500 = async (response: Response) => {
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).not.toContain("hunter2");
    expect(body).not.toContain("db.internal");
    // The reason is kept, on the server.
    expect(serverLog.join("\n")).toContain("hunter2");
  };

  it("answers 500 without the reason when a read fails", async () => {
    world.failReads = true;
    await expectBare500(await raw("member", "GET", "/api/sessions"));
    serverLog.length = 0;
    await expectBare500(await raw("nobody", "GET", `/api/public/clips/${ids.publicClip}`));
  });

  it("answers 500 without the reason when a command throws", async () => {
    world.throwInRename = true;
    await expectBare500(await raw("admin", "PATCH", `/api/admin/sessions/${ids.ready}`, { title: "x" }));
  });

  it("answers 500, not 401, when the accounts cannot be read", async () => {
    world.failAuth = true;
    await expectBare500(await raw("member", "GET", "/api/me"));
  });
});

describe("the sign-in endpoints", () => {
  it("hands BetterAuth the request as sent and returns its response as given", async () => {
    world.authResponse = () => {
      const headers = new Headers({ "content-type": "application/json", "x-auth-extra": "kept" });
      headers.append("set-cookie", "better-auth.session_token=abc.def; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax");
      headers.append("set-cookie", "better-auth.session_data=xyz; Max-Age=300; Path=/; HttpOnly; SameSite=Lax");
      return new Response(JSON.stringify({ token: "abc", user: { id: "u-new" } }), { status: 201, headers });
    };
    const body = JSON.stringify({ email: "new@example.test", password: "correct horse", "  spacing ": [1, 2] });

    const response = await fetch(`${baseUrl}/api/auth/sign-up/email?callbackURL=%2Fhome`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-invite-token": "one-time", cookie: "a=1; b=2" },
      body,
    });

    expect(world.authRequests).toHaveLength(1);
    const seen = world.authRequests[0]!;
    expect(seen.method).toBe("POST");
    expect(new URL(seen.url).pathname).toBe("/api/auth/sign-up/email");
    expect(new URL(seen.url).search).toBe("?callbackURL=%2Fhome");
    expect(seen.headers).toMatchObject({
      "content-type": "application/json",
      "x-invite-token": "one-time",
      cookie: "a=1; b=2",
    });
    // Byte for byte, not parsed and written out again.
    expect(seen.body).toBe(body);

    expect(response.status).toBe(201);
    expect(response.headers.get("x-auth-extra")).toBe("kept");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.getSetCookie()).toEqual([
      "better-auth.session_token=abc.def; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax",
      "better-auth.session_data=xyz; Max-Age=300; Path=/; HttpOnly; SameSite=Lax",
    ]);
    expect(await response.json()).toEqual({ token: "abc", user: { id: "u-new" } });
  });

  it("passes on every method and BetterAuth's own error statuses, with no sign-in needed", async () => {
    world.authResponse = () => Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 });
    const refused = await fetch(`${baseUrl}/api/auth/sign-in/email`, { method: "POST", body: "{}" });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ code: "INVALID_EMAIL_OR_PASSWORD" });

    world.authResponse = () => Response.json({ session: null });
    const got = await fetch(`${baseUrl}/api/auth/get-session`);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({ session: null });

    expect(world.authRequests.map((request) => [request.method, new URL(request.url).pathname])).toEqual([
      ["POST", "/api/auth/sign-in/email"],
      ["GET", "/api/auth/get-session"],
    ]);
  });

  it("answers a bare 500 if BetterAuth throws", async () => {
    world.authResponse = () => {
      throw new Error(SECRET);
    };
    const response = await fetch(`${baseUrl}/api/auth/sign-in/email`, { method: "POST", body: "{}" });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("hunter2");
  });

  it("does not send other paths to BetterAuth", async () => {
    expect((await fetch(`${baseUrl}/api/authentic`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/nowhere`)).status).toBe(404);
    expect(world.authRequests).toEqual([]);
  });
});

describe("changes the contract now declares", () => {
  it("answers a declared 400 when an admin tries to remove their own admin role", async () => {
    const tag = await failure("admin", (client) =>
      client.admin.setRole({ params: { userId: "u-admin" }, payload: { role: "member" } }),
    );
    // The typed client recognises it as the endpoint's own error.
    expect(tag).toBe("BadRequest");
  });

  it("names the download after the clip's title, safely", async () => {
    const { downloadName } = await import("../src/http/views.ts");
    expect(downloadName("Triple KO")).toBe("Triple KO.mp4");
    expect(downloadName('a/b\\c: "quoted"\n<x>')).toBe("a b c quoted x.mp4");
    expect(downloadName("???")).toBe("clip.mp4");
    expect(downloadName("x".repeat(200))).toHaveLength(84);
  });
});

describe("after the review", () => {
  it("refuses a clip that runs past the end of the session", async () => {
    const layout = { cams: [], audioTrackIds: [] };
    const tag = await failure("member", (client) =>
      client.clips.create({
        params: { sessionId: ids.ready },
        // The session is 3600 seconds long.
        payload: { title: "Too late", start: 3590, end: 3601, layout },
      }),
    );
    expect(tag).toBe("BadRequest");
    expect(world.renderingStarted).toEqual([]);
  });

  it("answers 404 for deleting a session that does not exist, and touches nothing", async () => {
    const tag = await failure("admin", (client) => client.admin.deleteSession({ params: { sessionId: newId() } }));
    expect(tag).toBe("NotFound");
    expect(world.log).toEqual([]);
  });
});
