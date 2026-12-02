/**
 * What a LiveKit webhook does to a session: the decision (`commandsFor`) on
 * its own, then the handler around it against in-memory stand-ins.
 */
import { feedIdentity, Id, newId, obsFeedKey, type Id as IdType } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { feedIdFor, mimeTypeOfFile, roomToJoin, secondsInto, sessionTitle } from "../src/livekit/room.ts";
import { commandsFor, handleLiveKitEvent, type WebhookCommand, type WebhookFacts } from "../src/livekit/sessionWebhooks.ts";
import { NotFound, Rejected, SessionCommands, type CommandContext, type SessionCommandsShape } from "../src/services/Commands.ts";
import { EventStoreError } from "../src/services/EventStore.ts";
import { LiveKit, LiveKitUnavailable, type LiveKitEvent, type LiveKitShape } from "../src/services/LiveKit.ts";
import { ReadModels, type ReadModelsShape, type RecordedTrack, type SessionDetailRecord } from "../src/services/ReadModels.ts";
import { SessionAssembly } from "../src/services/SessionAssembly.ts";

const room = newId();
const NOW = Date.parse("2026-11-30T20:00:05.000Z");

const published = (sid: string, source: string, extra: { name?: string; id?: string; who?: string } = {}): LiveKitEvent => ({
  id: extra.id ?? `EV_pub_${sid}`,
  kind: "track_published",
  room,
  createdAtMs: NOW,
  participant: { identity: extra.who ?? "u-sam", name: "Sam" },
  track: { sid, source, name: extra.name ?? "", mimeType: "video/H264" },
});

const file = (sid: string, extension = "mp4") => `raw/${room}/u-sam/camera-${sid}-2026-11-30T200008.${extension}`;

const egressEnded = (sid: string, extra: { id?: string; extension?: string } = {}): LiveKitEvent => ({
  id: extra.id ?? `EV_end_${sid}`,
  kind: "egress_ended",
  room,
  createdAtMs: NOW + 60_000,
  recording: {
    trackSid: sid,
    complete: true,
    file: file(sid, extra.extension),
    startedAtMs: NOW + 3_000,
    endedAtMs: NOW + 59_000,
  },
});

const egressAborted = (sid: string): LiveKitEvent => ({
  id: `EV_abort_${sid}`,
  kind: "egress_ended",
  room,
  createdAtMs: NOW + 60_000,
  recording: { trackSid: sid, complete: false, error: "Stop called before pipeline could start" },
});

const roomFinished: LiveKitEvent = { id: "EV_fin", kind: "room_finished", room, createdAtMs: NOW + 61_000 };

const recorded = (sid: string): RecordedTrack => ({
  trackId: feedIdFor(room, sid),
  kind: "camera",
  label: "Sam",
  startedAt: "2026-11-30T20:00:08.000Z",
  endedAt: "2026-11-30T20:01:04.000Z",
  file: file(sid),
  mimeType: "video/mp4",
});

const facts = (
  status: SessionDetailRecord["status"] | undefined,
  extra: { tracks?: ReadonlyArray<RecordedTrack>; active?: number } = {},
): WebhookFacts => ({
  session: status === undefined ? undefined : { status, recordedTracks: extra.tracks ?? [] },
  activeRecordings: extra.active ?? 0,
  nowMs: NOW,
});

const tags = (commands: ReadonlyArray<WebhookCommand>) => commands.map((command) => command._tag);
/** What an event does to the session, leaving out the tidying of the room's ingresses. */
const sessionCommandsFor = (event: LiveKitEvent, known: WebhookFacts) =>
  commandsFor(event, known).filter((command) => command._tag !== "DeleteIngresses");
const keysOf = (commands: ReadonlyArray<WebhookCommand>) =>
  commands.map((command) => ("context" in command ? command.context.idempotencyKey : undefined));

describe("the ids of a LiveKit track", () => {
  it("are UUIDs, the same every time for the same room and track", () => {
    const id = feedIdFor(room, "TR_cam");
    expect(Schema.is(Id)(id)).toBe(true);
    expect(feedIdFor(room, "TR_cam")).toBe(id);
  });

  it("differ between tracks and between rooms", () => {
    expect(feedIdFor(room, "TR_cam")).not.toBe(feedIdFor(room, "TR_mic"));
    expect(feedIdFor(room, "TR_cam")).not.toBe(feedIdFor(newId(), "TR_cam"));
  });
});

describe("the room's small rules", () => {
  it("titles a session with the date it started, where the players are", () => {
    expect(sessionTitle(new Date("2026-11-30T20:00:05.000Z"), "UTC")).toBe("Game night, 30 Nov 2026");
    // Half past midnight in UTC is still the evening of the 30th in New York.
    expect(sessionTitle(new Date("2026-12-01T00:30:00.000Z"), "UTC")).toBe("Game night, 1 Dec 2026");
    expect(sessionTitle(new Date("2026-12-01T00:30:00.000Z"), "America/New_York")).toBe("Game night, 30 Nov 2026");
  });

  it("knows a raw file's MIME type from its extension", () => {
    expect(mimeTypeOfFile("raw/r/u/camera-TR_a-t.mp4")).toBe("video/mp4");
    expect(mimeTypeOfFile("raw/r/u/screen_share-TR_a-t.webm")).toBe("video/webm");
    expect(mimeTypeOfFile("raw/r/u/microphone-TR_a-t.ogg")).toBe("audio/ogg");
    expect(mimeTypeOfFile("raw/r/u/EG_abc.json")).toBeUndefined();
  });

  it("places a moment on the session's timeline in seconds, never before its start", () => {
    const session = { startedAt: "2026-11-30T20:00:00.000Z" };
    expect(secondsInto(session, Date.parse("2026-11-30T20:01:30.250Z"))).toBe(90.25);
    expect(secondsInto(session, Date.parse("2026-11-30T19:59:59.000Z"))).toBe(0);
  });

  it("joins the room being recorded, else a room with no session yet, and never one whose session ended", () => {
    expect(roomToJoin([{ room: "empty", status: undefined }, { room: "live", status: "recording" }])).toBe("live");
    expect(roomToJoin([{ room: "over", status: "assembling" }, { room: "empty", status: undefined }])).toBe("empty");
    expect(roomToJoin([{ room: "over", status: "assembling" }, { room: "old", status: "ready" }])).toBeUndefined();
    expect(roomToJoin([])).toBeUndefined();
  });
});

describe("commandsFor: publishing", () => {
  it("starts the session on the first published track, then publishes the feed", () => {
    const commands = commandsFor(published("TR_cam", "camera"), facts(undefined));
    expect(commands).toEqual([
      {
        _tag: "StartSession",
        sessionId: room,
        title: sessionTitle(new Date(NOW)),
        startedAt: new Date(NOW),
        context: { cause: { _tag: "System" }, idempotencyKey: "livekit:EV_pub_TR_cam:start" },
      },
      {
        _tag: "PublishFeed",
        sessionId: room,
        feed: { feedId: feedIdFor(room, "TR_cam"), kind: "camera", ownerUserId: "u-sam", ownerName: "Sam", label: "Sam" },
        context: { cause: { _tag: "System" }, idempotencyKey: "livekit:EV_pub_TR_cam:publish" },
      },
    ]);
  });

  it("only publishes the feed for a second track", () => {
    const commands = commandsFor(published("TR_mic", "microphone"), facts("recording"));
    expect(tags(commands)).toEqual(["PublishFeed"]);
    expect(commands[0]).toMatchObject({ feed: { feedId: feedIdFor(room, "TR_mic"), kind: "mic", label: "Sam" } });
  });

  it("takes a camera named as a game feed, and a screen share, as game feeds with their own labels", () => {
    const capture = commandsFor(published("TR_cap", "camera", { name: "game:Switch" }), facts("recording"));
    expect(capture[0]).toMatchObject({ feed: { kind: "game", label: "Switch" } });
    const screen = commandsFor(published("TR_scr", "screen_share"), facts("recording"));
    expect(screen[0]).toMatchObject({ feed: { kind: "game", label: "Sam's screen" } });
  });

  it("takes the tracks of a feed from OBS as the game and its sound, owned by the person who started it", () => {
    // As a real LiveKit publishes a WHIP stream: a camera and a microphone
    // with names of its own making (docs/DECISIONS.md, D29).
    const who = feedIdentity("u-sam", obsFeedKey("Factorio", "a1b2c3"));
    const video: LiveKitEvent = {
      ...published("TR_obs", "camera", { name: "synthesized-camera", who }),
      track: { sid: "TR_obs", source: "camera", name: "synthesized-camera", mimeType: "video/H264" },
    };
    const audio: LiveKitEvent = {
      ...published("TR_obs_a", "microphone", { name: "synthesized-microphone", who }),
      track: { sid: "TR_obs_a", source: "microphone", name: "synthesized-microphone", mimeType: "audio/opus" },
    };
    expect(commandsFor(video, facts("recording"))[0]).toMatchObject({
      feed: { feedId: feedIdFor(room, "TR_obs"), kind: "game", label: "Factorio", ownerUserId: "u-sam", ownerName: "Sam" },
    });
    expect(commandsFor(audio, facts("recording"))[0]).toMatchObject({
      feed: { kind: "game", label: "Factorio audio", ownerUserId: "u-sam" },
    });
    // The first thing published in a night may be a feed from OBS.
    expect(tags(commandsFor(video, facts(undefined)))).toEqual(["StartSession", "PublishFeed"]);
  });

  it("reads a feed from OBS by picture or sound alone, whatever source and name its tracks have", () => {
    const who = feedIdentity("u-sam", obsFeedKey("Factorio", "a1b2c3"));
    const track = (source: string, name: string, mimeType: string): LiveKitEvent => ({
      ...published("TR_x", source, { who }),
      track: { sid: "TR_x", source, name, mimeType },
    });
    const labelOf = (event: LiveKitEvent) => {
      const [command] = commandsFor(event, facts("recording"));
      return command?._tag === "PublishFeed" ? `${command.feed.kind}:${command.feed.label}` : undefined;
    };
    expect(labelOf(track("screen_share", "game:Other", "video/H264"))).toBe("game:Factorio");
    expect(labelOf(track("unknown", "", "video/VP8"))).toBe("game:Factorio");
    expect(labelOf(track("screen_share_audio", "", "audio/opus"))).toBe("game:Factorio audio");
    expect(labelOf(track("unknown", "", "audio/opus"))).toBe("game:Factorio audio");
    // Neither picture nor sound: nothing to record.
    expect(labelOf(track("unknown", "", ""))).toBeUndefined();
  });

  it("ignores a track of a kind that is not recorded as a feed, even as the first track", () => {
    expect(commandsFor(published("TR_x", "unknown"), facts(undefined))).toEqual([]);
    expect(commandsFor(published("TR_x", "unknown"), facts("recording"))).toEqual([]);
  });

  it("ignores a track published after the session ended", () => {
    expect(commandsFor(published("TR_late", "camera"), facts("assembling"))).toEqual([]);
    expect(commandsFor(published("TR_late", "camera"), facts("ready"))).toEqual([]);
  });

  it("ignores a room that is not named with a session id", () => {
    expect(commandsFor({ ...published("TR_cam", "camera"), room: "someone-elses-room" }, facts(undefined))).toEqual([]);
  });
});

describe("commandsFor: recordings", () => {
  it("records a completed recording under the id its feed was published with", () => {
    const feed = commandsFor(published("TR_cam", "camera"), facts("recording"))[0]!;
    const commands = commandsFor(egressEnded("TR_cam"), facts("recording", { active: 2 }));
    expect(commands).toEqual([
      {
        _tag: "RecordTrack",
        sessionId: room,
        track: {
          trackId: feed._tag === "PublishFeed" ? feed.feed.feedId : undefined,
          startedAt: new Date(NOW + 3_000),
          endedAt: new Date(NOW + 59_000),
          file: file("TR_cam"),
          mimeType: "video/mp4",
        },
        context: { cause: { _tag: "System" }, idempotencyKey: "livekit:EV_end_TR_cam:record" },
      },
    ]);
    // Kind and label are left to come from the feed.
    expect(commands[0]).not.toHaveProperty("track.kind");
    expect(commands[0]).not.toHaveProperty("track.label");
  });

  it("gives each container its MIME type", () => {
    const mime = (extension: string) => {
      const [command] = commandsFor(egressEnded("TR_a", { extension }), facts("recording"));
      return command?._tag === "RecordTrack" ? command.track.mimeType : undefined;
    };
    expect(mime("webm")).toBe("video/webm");
    expect(mime("ogg")).toBe("audio/ogg");
  });

  it("records nothing for an aborted recording", () => {
    expect(commandsFor(egressAborted("TR_silent"), facts("recording", { active: 1 }))).toEqual([]);
  });

  it("does not finish a session that is still recording, even with no recordings in progress", () => {
    // A lone track that was unpublished mid-night: the night goes on.
    expect(tags(commandsFor(egressEnded("TR_cam"), facts("recording", { active: 0 })))).toEqual(["RecordTrack"]);
  });

  it("records nothing for a session that is gone or already assembled", () => {
    expect(commandsFor(egressEnded("TR_cam"), facts(undefined))).toEqual([]);
    expect(commandsFor(egressEnded("TR_cam"), facts("ready", { tracks: [recorded("TR_a")] }))).toEqual([]);
  });
});

describe("commandsFor: the end of the night", () => {
  it("ends a recording session when the room finishes and, with nothing in progress, starts assembly", () => {
    const commands = sessionCommandsFor(roomFinished, facts("recording", { tracks: [recorded("TR_cam")], active: 0 }));
    expect(commands).toEqual([
      {
        _tag: "EndSession",
        sessionId: room,
        endedAt: new Date(NOW),
        context: { cause: { _tag: "System" }, idempotencyKey: "livekit:EV_fin:end" },
      },
      { _tag: "StartAssembly", sessionId: room },
    ]);
  });

  it("ends the session but does not start assembly while recordings are in progress", () => {
    const commands = sessionCommandsFor(roomFinished, facts("recording", { tracks: [recorded("TR_cam")], active: 2 }));
    expect(tags(commands)).toEqual(["EndSession"]);
  });

  it("does not end a session an admin already ended; it only checks for assembly", () => {
    expect(tags(sessionCommandsFor(roomFinished, facts("assembling", { tracks: [recorded("TR_cam")], active: 1 })))).toEqual([]);
    expect(tags(sessionCommandsFor(roomFinished, facts("assembling", { tracks: [recorded("TR_cam")], active: 0 })))).toEqual([
      "StartAssembly",
    ]);
  });

  it("waits through every recording but the last, and starts assembly on the last `egress_ended`", () => {
    const first = commandsFor(egressEnded("TR_cam"), facts("assembling", { active: 1 }));
    expect(tags(first)).toEqual(["RecordTrack"]);
    const last = commandsFor(egressEnded("TR_mic", { extension: "ogg" }), facts("assembling", { tracks: [recorded("TR_cam")], active: 0 }));
    expect(tags(last)).toEqual(["RecordTrack", "StartAssembly"]);
  });

  it("starts assembly when the last recording to end was aborted but others were recorded", () => {
    const commands = commandsFor(egressAborted("TR_silent"), facts("assembling", { tracks: [recorded("TR_cam")], active: 0 }));
    expect(tags(commands)).toEqual(["StartAssembly"]);
  });

  it("assembles a session whose only track is the one this event records", () => {
    expect(tags(commandsFor(egressEnded("TR_cam"), facts("assembling", { active: 0 })))).toEqual(["RecordTrack", "StartAssembly"]);
  });

  it("deletes a session that ends with no recorded tracks instead of assembling it", () => {
    const afterAbort = commandsFor(egressAborted("TR_silent"), facts("assembling", { active: 0 }));
    expect(afterAbort).toEqual([
      { _tag: "DeleteSession", sessionId: room, context: { cause: { _tag: "System" }, idempotencyKey: "livekit:EV_abort_TR_silent:delete" } },
    ]);
    const afterRoom = sessionCommandsFor(roomFinished, facts("recording", { active: 0 }));
    expect(tags(afterRoom)).toEqual(["EndSession", "DeleteSession"]);
    // Not while something may still produce a file.
    expect(tags(sessionCommandsFor(roomFinished, facts("recording", { active: 1 })))).toEqual(["EndSession"]);
  });

  it("deletes the room's ingresses whenever a room of ours finishes, before anything else", () => {
    const tidy = { _tag: "DeleteIngresses", room };
    expect(commandsFor(roomFinished, facts(undefined))).toEqual([tidy]);
    expect(commandsFor(roomFinished, facts("ready", { tracks: [recorded("TR_cam")] }))).toEqual([tidy]);
    expect(tags(commandsFor(roomFinished, facts("recording", { tracks: [recorded("TR_cam")] })))).toEqual([
      "DeleteIngresses",
      "EndSession",
      "StartAssembly",
    ]);
    expect(commandsFor({ ...roomFinished, room: "someone-elses-room" }, facts(undefined))).toEqual([]);
  });

  it("does nothing for a room with no session, or one already assembled", () => {
    expect(sessionCommandsFor(roomFinished, facts(undefined))).toEqual([]);
    expect(sessionCommandsFor(roomFinished, facts("ready", { tracks: [recorded("TR_cam")] }))).toEqual([]);
  });

  it("does nothing for events that change no session", () => {
    for (const kind of ["room_started", "participant_joined", "participant_left", "track_unpublished", "egress_started", "other"] as const) {
      expect(commandsFor({ id: "EV_x", kind, room, createdAtMs: NOW }, facts("recording"))).toEqual([]);
    }
  });
});

describe("commandsFor: the same event twice", () => {
  it("sends the same commands with the same idempotency keys", () => {
    const cases: Array<[LiveKitEvent, WebhookFacts]> = [
      [published("TR_cam", "camera"), facts(undefined)],
      [egressEnded("TR_cam"), facts("assembling", { active: 0 })],
      [roomFinished, facts("recording", { active: 0 })],
    ];
    for (const [event, known] of cases) {
      const first = commandsFor(event, known);
      const second = commandsFor(event, known);
      expect(second).toEqual(first);
      const keys = keysOf(first).filter((key) => key !== undefined);
      // Every key names the event, and no two commands of one event share one.
      expect(keys.every((key) => key.includes(event.id))).toBe(true);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it("uses different keys for different events", () => {
    const one = keysOf(commandsFor(published("TR_cam", "camera", { id: "EV_1" }), facts(undefined)));
    const two = keysOf(commandsFor(published("TR_cam", "camera", { id: "EV_2" }), facts(undefined)));
    expect(one.some((key) => two.includes(key))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The handler, against a small world that behaves like the real services:
// commands change the session the read models return, and a repeated
// idempotency key changes nothing.
// ---------------------------------------------------------------------------

const makeWorld = () => {
  const world = {
    sessions: new Map<IdType, SessionDetailRecord>(),
    feeds: new Map<string, { kind: RecordedTrack["kind"]; label: string }>(),
    usedKeys: new Set<string>(),
    /** Commands that changed something, in order. */
    applied: [] as string[],
    /** Every context a command arrived with, whether or not it changed anything. */
    contexts: [] as CommandContext[],
    assemblyStarted: [] as string[],
    /** The rooms whose ingresses were deleted, in order. */
    ingressesDeleted: [] as string[],
    /** Whose each published feed is: user id and name. */
    owners: [] as string[],
    /** The players the read models know, by user id. */
    players: new Map<string, string>(),
    active: 0,
    mediaServerGone: false,
    storeDown: false,
  };

  /** Runs a command once per idempotency key, as the real commands do. */
  const once = <E>(name: string, context: CommandContext, change: () => Effect.Effect<void, E>) =>
    Effect.gen(function* () {
      world.contexts.push(context);
      if (world.storeDown) return yield* Effect.fail(new EventStoreError({ message: "the log is unreachable" }));
      const key = context.idempotencyKey;
      if (key !== undefined && world.usedKeys.has(key)) return;
      yield* change();
      if (key !== undefined) world.usedKeys.add(key);
      world.applied.push(name);
    });

  const existing = (sessionId: IdType) => {
    const session = world.sessions.get(sessionId);
    return session === undefined ? Effect.fail(new NotFound({ kind: "session", id: sessionId })) : Effect.succeed(session);
  };

  const unused = () => Effect.die("not used by the webhook handler");

  const sessions: SessionCommandsShape = {
    start: (input, context) =>
      once("start", context, () =>
        Effect.gen(function* () {
          if (world.sessions.has(input.sessionId)) return yield* Effect.fail(new Rejected({ reason: "already started" }));
          world.sessions.set(input.sessionId, {
            id: input.sessionId,
            title: input.title,
            startedAt: input.startedAt.toISOString(),
            status: "recording",
            clipCount: 0,
            tracks: [],
            markers: [],
            matches: [],
            recordedTracks: [],
          });
        }),
      ),
    publishFeed: (sessionId, input, context) =>
      once(`publish ${input.kind} ${input.label}`, context, () =>
        Effect.gen(function* () {
          yield* existing(sessionId);
          world.feeds.set(input.feedId, { kind: input.kind, label: input.label });
          world.owners.push(`${input.ownerUserId} ${input.ownerName}`);
        }),
      ),
    recordTrack: (sessionId, input, context) =>
      once(`record ${input.file}`, context, () =>
        Effect.gen(function* () {
          const session = yield* existing(sessionId);
          const feed = world.feeds.get(input.trackId);
          if (feed === undefined) return yield* Effect.fail(new Rejected({ reason: "no feed with this id" }));
          world.sessions.set(sessionId, {
            ...session,
            recordedTracks: [
              ...session.recordedTracks,
              {
                trackId: input.trackId,
                kind: feed.kind,
                label: feed.label,
                startedAt: input.startedAt.toISOString(),
                endedAt: input.endedAt.toISOString(),
                file: input.file,
                mimeType: input.mimeType,
              },
            ],
          });
        }),
      ),
    end: (sessionId, _input, context) =>
      once("end", context, () =>
        Effect.gen(function* () {
          const session = yield* existing(sessionId);
          if (session.status !== "recording") return yield* Effect.fail(new Rejected({ reason: "already ended" }));
          world.sessions.set(sessionId, { ...session, status: "assembling" });
        }),
      ),
    delete: (sessionId, context) =>
      once("delete", context, () =>
        Effect.gen(function* () {
          yield* existing(sessionId);
          world.sessions.delete(sessionId);
        }),
      ),
    addMarker: unused,
    assemble: unused,
    reassemble: unused,
    rename: unused,
  };

  const readModels: ReadModelsShape = {
    getSession: (id) => Effect.sync(() => world.sessions.get(id)),
    listSessions: Effect.succeed([]),
    listSessionsWithStatus: () => Effect.succeed([]),
    getMatch: () => Effect.succeed(undefined),
    listClips: () => Effect.succeed([]),
    getClip: () => Effect.succeed(undefined),
    listClipsWithStatus: () => Effect.succeed([]),
    getPlayerByUser: (userId) =>
      Effect.sync(() => {
        const displayName = world.players.get(userId);
        return displayName === undefined ? undefined : { id: newId(), displayName, userId, onlineNames: [] };
      }),
    caughtUpTo: () => Effect.void,
    caughtUp: Effect.void,
  };

  const livekit: LiveKitShape = {
    publicUrl: undefined,
    available: Effect.succeed(true),
    listRooms: Effect.succeed([]),
    createRoom: () => Effect.void,
    deleteRoom: () => Effect.void,
    createFeedIngress: () => Effect.die("not used"),
    deleteIngress: () => Effect.die("not used"),
    deleteIngresses: (ofRoom) =>
      Effect.suspend(() =>
        world.mediaServerGone
          ? Effect.fail(new LiveKitUnavailable({ message: "the media server is off" }))
          : Effect.sync(() => void world.ingressesDeleted.push(ofRoom)),
      ),
    activeRecordings: () =>
      Effect.suspend(() =>
        world.mediaServerGone
          ? Effect.fail(new LiveKitUnavailable({ message: "the media server is off" }))
          : Effect.succeed(world.active),
      ),
    tokenFor: () => Effect.succeed("token"),
    readWebhook: () => Effect.die("not used"),
  };

  const layer = Layer.mergeAll(
    Layer.succeed(SessionCommands, sessions),
    Layer.succeed(ReadModels, readModels),
    Layer.succeed(LiveKit, livekit),
    Layer.succeed(SessionAssembly, {
      start: (sessionId: IdType) => Effect.sync(() => void world.assemblyStarted.push(sessionId)),
      reassemble: () => Effect.die("not used by the webhook handler"),
    }),
  );

  /** Handles an event with no settling wait, so each step's outcome can be checked at once. */
  const handle = (event: LiveKitEvent, settleMs = 0) =>
    Effect.runPromise(handleLiveKitEvent(event, { settleMs }).pipe(Effect.provide(layer)));

  return { world, handle };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("handleLiveKitEvent", () => {
  it("runs a whole night: start, feeds, recordings, end, assembly", async () => {
    const { world, handle } = makeWorld();
    await handle(published("TR_cam", "camera"));
    await handle(published("TR_mic", "microphone"));
    expect(world.applied).toEqual(["start", "publish camera Sam", "publish mic Sam"]);
    expect(world.sessions.get(room)).toMatchObject({ title: expect.stringMatching(/^Game night, \d{1,2} \w{3} \d{4}$/), status: "recording" });

    // Everyone leaves; LiveKit closes the room while both recordings finish.
    world.active = 2;
    await handle(roomFinished);
    expect(world.sessions.get(room)?.status).toBe("assembling");
    expect(world.assemblyStarted).toEqual([]);

    world.active = 1;
    await handle(egressEnded("TR_cam"));
    expect(world.assemblyStarted).toEqual([]);

    world.active = 0;
    await handle(egressEnded("TR_mic", { extension: "ogg" }));
    expect(world.assemblyStarted).toEqual([room]);
    // Each recording took its kind and label from the feed with the same id.
    expect(world.sessions.get(room)?.recordedTracks.map((track) => [track.kind, track.mimeType])).toEqual([
      ["camera", "video/mp4"],
      ["mic", "audio/ogg"],
    ]);
  });

  it("changes nothing when the same events are delivered again", async () => {
    const { world, handle } = makeWorld();
    const events = [published("TR_cam", "camera"), published("TR_mic", "microphone"), egressEnded("TR_cam")];
    for (const event of events) await handle(event);
    const applied = [...world.applied];
    const session = world.sessions.get(room);
    for (const event of events) await handle(event);
    expect(world.applied).toEqual(applied);
    expect(world.sessions.get(room)).toEqual(session);
    // Every command, both times round, was the system's and carried a key naming its event.
    expect(world.contexts.every((context) => context.cause._tag === "System")).toBe(true);
    expect(world.contexts.every((context) => /^livekit:EV_/.test(context.idempotencyKey ?? ""))).toBe(true);
  });

  it("deletes a night in which nothing was recorded", async () => {
    const { world, handle } = makeWorld();
    await handle(published("TR_silent", "camera"));
    world.active = 1;
    await handle(roomFinished);
    world.active = 0;
    await handle(egressAborted("TR_silent"));
    expect(world.sessions.has(room)).toBe(false);
    expect(world.assemblyStarted).toEqual([]);
    expect(world.applied.at(-1)).toBe("delete");
  });

  it("takes a media server that is already gone as nothing in progress", async () => {
    const { world, handle } = makeWorld();
    await handle(published("TR_cam", "camera"));
    await handle(egressEnded("TR_cam"));
    world.active = 3;
    world.mediaServerGone = true;
    await handle(roomFinished);
    expect(world.assemblyStarted).toEqual([room]);
  });

  it("deletes the room's ingresses when the room finishes", async () => {
    const { world, handle } = makeWorld();
    await handle(published("TR_cam", "camera"));
    expect(world.ingressesDeleted).toEqual([]);
    await handle(roomFinished);
    expect(world.ingressesDeleted).toEqual([room]);
  });

  it("names the owner of a feed from OBS after the player of the person who started it", async () => {
    const { world, handle } = makeWorld();
    world.players.set("u-sam", "Sammy");
    const who = feedIdentity("u-sam", obsFeedKey("Factorio", "a1b2c3"));
    // LiveKit's webhook carries the identity and no name.
    await handle({
      ...published("TR_obs", "camera", { who }),
      participant: { identity: who, name: "" },
    });
    expect(world.applied).toEqual(["start", "publish game Factorio"]);
    expect(world.owners).toEqual(["u-sam Sammy"]);
  });

  it("starts nothing for a room that only ever had a track of no recorded kind", async () => {
    const { world, handle } = makeWorld();
    await handle(published("TR_x", "unknown"));
    await handle(roomFinished);
    expect(world.applied).toEqual([]);
    expect(world.contexts).toEqual([]);
  });

  it("passes over a command the log refuses and carries on with the rest", async () => {
    const { world, handle } = makeWorld();
    await handle(published("TR_cam", "camera"));
    // A recording whose feed was never published is refused; the handler still succeeds.
    await handle(egressEnded("TR_unknown"));
    expect(world.sessions.get(room)?.recordedTracks).toEqual([]);
    await handle(egressEnded("TR_cam"));
    expect(world.sessions.get(room)?.recordedTracks).toHaveLength(1);
  });

  it("fails when the log itself is down, so the webhook is delivered again", async () => {
    const { world, handle } = makeWorld();
    world.storeDown = true;
    await expect(handle(published("TR_cam", "camera"))).rejects.toThrow();
    world.storeDown = false;
    await handle(published("TR_cam", "camera"));
    expect(world.applied).toEqual(["start", "publish camera Sam"]);
  });

  it("with a settling wait, finishes from what is true after the wait", async () => {
    const { world, handle } = makeWorld();
    await handle(published("TR_cam", "camera"));
    await handle(published("TR_mic", "microphone"));
    world.active = 2;
    await handle(roomFinished);

    // The camera's recording ends and LiveKit lists nothing in progress, but
    // the microphone's `egress_ended` is still on its way.
    world.active = 0;
    await handle(egressEnded("TR_cam"), 150);
    expect(world.assemblyStarted).toEqual([]);
    await handle(egressEnded("TR_mic", { extension: "ogg" }), 150);
    await sleep(400);
    // Assembly started only after both tracks were recorded.
    expect(world.sessions.get(room)?.recordedTracks).toHaveLength(2);
    expect(world.assemblyStarted.length).toBeGreaterThan(0);
    expect(new Set(world.assemblyStarted)).toEqual(new Set([room]));
  });

  it("with a settling wait, does not finish if a recording turns out to be in progress", async () => {
    const { world, handle } = makeWorld();
    await handle(published("TR_cam", "camera"));
    world.active = 0;
    await handle(roomFinished, 100);
    world.active = 1;
    await sleep(300);
    expect(world.sessions.get(room)?.status).toBe("assembling");
    expect(world.assemblyStarted).toEqual([]);
    expect(world.applied).not.toContain("delete");
  });
});
