/**
 * The plain decisions of the relay backend, each on its own: what a callback
 * leads to, how a callback's body is read, which room tonight uses, when a
 * closed room counts as reported, what a look at the relay calls for, where
 * a session's media is, the settings, and the companion's feed token.
 */
import {
  newId,
  RELAY_PROTOCOL_VERSION,
  relayEventIds,
  relayIdempotencyKey,
  relayKeys,
  relayRunAt,
  relayTrackOffsetSeconds,
  relayTrackStorage,
  type Id,
  type RelayCallback,
  type RelayRoomState,
  type RelaySource,
  type RelayTrackFacts,
} from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/app/config.ts";
import { offsetOf } from "../src/assembly/plan.ts";
import { readFeedToken, signFeedToken } from "../src/companion/codes.ts";
import { commandsForCallback, readRelayCallback, type CallbackFacts } from "../src/relay/callbacks.ts";
import { tokenName } from "../src/relay/client.ts";
import {
  afterLookingAtRelay,
  CLOCK_SAMPLE_MAX_ROUND_TRIP_MS,
  clockOffsetFrom,
  relayMediaPrefixes,
  relayRoomToJoin,
  roomClosedReported,
} from "../src/relay/night.ts";
import type { RecordedTrack } from "../src/services/ReadModels.ts";

const room = newId();
const run = relayRunAt(1_796_169_600_000);
const T0 = 1_796_169_600_000;

const track = (source: RelaySource, startedAtMs: number, extra: Partial<RelayTrackFacts> = {}): RelayTrackFacts => ({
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

const started = (facts: RelayTrackFacts): Extract<RelayCallback, { event: "track-started" }> => ({
  version: RELAY_PROTOCOL_VERSION,
  id: relayEventIds.trackStarted(facts.id),
  run,
  event: "track-started",
  room: facts.room,
  track: facts,
  storage: relayTrackStorage(facts),
});

const closed = (
  recorded: ReadonlyArray<RelayTrackFacts>,
  unrecorded: ReadonlyArray<RelayTrackFacts> = [],
  closedAtMs = T0 + 60_000,
): Extract<RelayCallback, { event: "room-closed" }> => ({
  version: RELAY_PROTOCOL_VERSION,
  id: relayEventIds.roomClosed(room),
  run,
  event: "room-closed",
  room,
  closedAtMs,
  recorded: recorded.map((facts) => ({
    track: facts,
    file: relayKeys.file(room, facts.id),
    mimeType: facts.codec.mimeType.startsWith("video/") ? "video/mp4" : "audio/mp4",
    firstFrameAtMs: facts.startedAtMs + 500,
    lastFrameAtMs: facts.startedAtMs + 30_000,
    bytes: 1000,
  })),
  unrecorded: unrecorded.map((facts) => ({ track: facts, reason: "the track never sent media" })),
});

const session = (status: "recording" | "assembling" | "ready", recordedTracks: ReadonlyArray<Partial<RecordedTrack>> = []): CallbackFacts => ({
  session: { status, startedAt: new Date(T0).toISOString(), recordedTracks: recordedTracks as ReadonlyArray<RecordedTrack> },
});
const noSession: CallbackFacts = { session: undefined };

const tags = (callback: RelayCallback, facts: CallbackFacts) => commandsForCallback(callback, facts).map((command) => command._tag);

describe("commandsForCallback", () => {
  it("track-started: the first one starts the session at the track's start on the relay's clock, and publishes the feed", () => {
    const camera = track("camera", T0 + 1234);
    const commands = commandsForCallback(started(camera), noSession);
    expect(commands).toEqual([
      {
        _tag: "StartSession",
        sessionId: room,
        title: expect.stringMatching(/^Game night, /),
        startedAt: new Date(T0 + 1234),
        context: { cause: { _tag: "System" }, idempotencyKey: `relay:track:${camera.id}:started:start` },
      },
      {
        _tag: "PublishFeed",
        sessionId: room,
        feed: { feedId: camera.id, kind: "camera", ownerUserId: "u-mel", ownerName: "Mel", label: "Mel" },
        context: { cause: { _tag: "System" }, idempotencyKey: relayIdempotencyKey(relayEventIds.trackStarted(camera.id), "publish") },
      },
    ]);
  });

  it("track-started: into a night being recorded only publishes; into one that is over does nothing", () => {
    const mic = track("mic", T0 + 5000);
    expect(tags(started(mic), session("recording"))).toEqual(["PublishFeed"]);
    expect(tags(started(mic), session("assembling"))).toEqual([]);
    expect(tags(started(mic), session("ready"))).toEqual([]);
  });

  it("track-started: a feed is filed with the kind, owner and label the relay worked out", () => {
    const feed = track("game-audio", T0, { origin: "obs", peerId: `feed:u-sam:${newId()}`, ownerUserId: "u-sam", ownerName: "Sam", feed: "Melee", label: "Melee audio" });
    const [publish] = commandsForCallback(started(feed), session("recording"));
    // Both halves of a game feed are `game`, and belong to the owner, not the feed's peer.
    expect(publish).toMatchObject({ _tag: "PublishFeed", feed: { kind: "game", ownerUserId: "u-sam", ownerName: "Sam", label: "Melee audio" } });
  });

  it("track-started: a callback whose track is for another room is not acted on", () => {
    expect(tags({ ...started(track("camera", T0)), room: newId() }, noSession)).toEqual([]);
  });

  it("track-ended changes nothing, whether or not the track is known", () => {
    const ended: RelayCallback = { version: 1, id: relayEventIds.trackEnded(room), run, event: "track-ended", room, trackId: newId(), endedAtMs: T0, reason: "lost" };
    expect(tags(ended, noSession)).toEqual([]);
    expect(tags(ended, session("recording"))).toEqual([]);
  });

  it("room-emptied starts the wait, named after the fact so that twice is once", () => {
    const emptied: RelayCallback = { version: 1, id: relayEventIds.roomEmptied(room, T0 + 9), run, event: "room-emptied", room, emptiedAtMs: T0 + 9 };
    expect(commandsForCallback(emptied, session("recording"))).toEqual([{ _tag: "WaitForEmptyRoom", room, since: `room:${room}:emptied:${T0 + 9}` }]);
    // Also for a room with no session: it is closed the same way.
    expect(tags(emptied, noSession)).toEqual(["WaitForEmptyRoom"]);
  });

  it("relay-started has the API look at every night again", () => {
    const callback: RelayCallback = { version: 1, id: relayEventIds.relayStarted(run), run, event: "relay-started", startedAtMs: T0 };
    expect(commandsForCallback(callback, noSession)).toEqual([{ _tag: "Reconcile" }]);
  });

  it("room-closed after an admin's stop records every file and starts assembly", () => {
    const game = track("game", T0, { label: "Switch", feed: "Switch" });
    const mic = track("mic", T0 + 2000);
    const silent = track("camera", T0 + 3000);
    const commands = commandsForCallback(closed([game, mic], [silent]), session("assembling"));
    expect(commands.map((command) => command._tag)).toEqual(["RecordTrack", "RecordTrack", "StartAssembly"]);
    expect(commands[1]).toEqual({
      _tag: "RecordTrack",
      sessionId: room,
      track: {
        trackId: mic.id,
        kind: "mic",
        label: "Mel",
        ownerUserId: "u-mel",
        startedAt: new Date(T0 + 2500),
        endedAt: new Date(T0 + 32_000),
        file: `raw/${room}/files/${mic.id}.mp4`,
        mimeType: "audio/mp4",
      },
      context: { cause: { _tag: "System" }, idempotencyKey: `relay:room:${room}:closed:record:${mic.id}` },
    });
  });

  it("room-closed for a night nobody stopped also ends it, at the relay's time", () => {
    const camera = track("camera", T0);
    const commands = commandsForCallback(closed([camera]), session("recording"));
    expect(commands.map((command) => command._tag)).toEqual(["PublishFeed", "RecordTrack", "EndSession", "StartAssembly"]);
    expect(commands[2]).toMatchObject({ endedAt: new Date(T0 + 60_000), context: { idempotencyKey: `relay:room:${room}:closed:end` } });
    // The feed's key is its own `track-started`'s, so the two tellings of one feed are one command.
    expect(commands[0]).toMatchObject({ context: { idempotencyKey: `relay:track:${camera.id}:started:publish` } });
  });

  it("room-closed alone makes the night: it starts at its earliest track, recorded or not", () => {
    const late = track("camera", T0 + 9000);
    const early = track("mic", T0 + 1000);
    const silent = track("game", T0 + 400);
    const commands = commandsForCallback(closed([late, early], [silent]), noSession);
    expect(commands.map((command) => command._tag)).toEqual([
      "StartSession",
      "PublishFeed",
      "PublishFeed",
      "PublishFeed",
      "RecordTrack",
      "RecordTrack",
      "EndSession",
      "StartAssembly",
    ]);
    expect(commands[0]).toMatchObject({ startedAt: new Date(T0 + 400), context: { idempotencyKey: `relay:room:${room}:closed:start` } });
  });

  it("room-closed: a night that recorded nothing is ended and left to assembly, which deletes it", () => {
    const silent = track("camera", T0);
    expect(tags(closed([], [silent]), session("recording"))).toEqual(["PublishFeed", "EndSession", "StartAssembly"]);
    expect(tags(closed([], []), session("assembling"))).toEqual(["StartAssembly"]);
  });

  it("room-closed: a room nobody published in leaves nothing, and an assembled night takes nothing", () => {
    expect(tags(closed([]), noSession)).toEqual([]);
    expect(tags(closed([track("camera", T0)]), session("ready"))).toEqual([]);
  });

  it("room-closed: a track already recorded is not recorded again, and a file outside the room's folder never is", () => {
    const camera = track("camera", T0);
    const mic = track("mic", T0);
    expect(tags(closed([camera, mic]), session("assembling", [{ trackId: camera.id as Id }]))).toEqual(["RecordTrack", "StartAssembly"]);
    const report = closed([camera]);
    const elsewhere = { ...report, recorded: [{ ...report.recorded[0]!, file: `sessions/${room}/preview/x.mp4` }] };
    expect(tags(elsewhere, session("assembling"))).toEqual(["StartAssembly"]);
  });

  it("room-closed: the end is never before the session's start, and a one-frame file has a length of zero, not less", () => {
    const camera = track("camera", T0);
    const report = closed([camera], [], T0 - 5000);
    const odd = { ...report, recorded: [{ ...report.recorded[0]!, lastFrameAtMs: T0 }] };
    const commands = commandsForCallback(odd, session("recording"));
    expect(commands.find((command) => command._tag === "EndSession")).toMatchObject({ endedAt: new Date(T0) });
    expect(commands.find((command) => command._tag === "RecordTrack")).toMatchObject({ track: { startedAt: new Date(T0 + 500), endedAt: new Date(T0 + 500) } });
  });

  it("the same callback decided twice gives the same commands and keys", () => {
    const report = closed([track("camera", T0), track("mic", T0 + 10)]);
    expect(commandsForCallback(report, noSession)).toEqual(commandsForCallback(report, noSession));
  });
});

describe("a track's place on the timeline", () => {
  it("assembly's offset is the contract's: first frame after the session's zero, never below it", () => {
    for (const [zero, first] of [
      [T0, T0 + 2040],
      [T0, T0],
      [T0 + 3000, T0],
    ] as const) {
      expect(offsetOf(new Date(zero).toISOString(), new Date(first).toISOString())).toBe(relayTrackOffsetSeconds(zero, first));
    }
  });
});

describe("the relay's clock against ours", () => {
  it("is measured from a health answer, taken as read half-way through the round trip", () => {
    expect(clockOffsetFrom({ sentAtMs: 1000, answeredAtMs: 1010, relayNowMs: 1005 })).toBe(0);
    expect(clockOffsetFrom({ sentAtMs: 1000, answeredAtMs: 1010, relayNowMs: 91_005 })).toBe(90_000);
    expect(clockOffsetFrom({ sentAtMs: 1000, answeredAtMs: 1010, relayNowMs: 505 })).toBe(-500);
  });

  it("is not measured from a relay that sends no clock, or from an answer that was long on its way", () => {
    expect(clockOffsetFrom({ sentAtMs: 1000, answeredAtMs: 1010, relayNowMs: undefined })).toBeUndefined();
    expect(clockOffsetFrom({ sentAtMs: 1000, answeredAtMs: 1001 + CLOCK_SAMPLE_MAX_ROUND_TRIP_MS, relayNowMs: 1200 })).toBeUndefined();
    expect(clockOffsetFrom({ sentAtMs: 1000, answeredAtMs: 990, relayNowMs: 1000 })).toBeUndefined(); // our own clock stepped back meanwhile
  });
});

describe("readRelayCallback", () => {
  const good = JSON.stringify(started(track("camera", T0)));

  it("reads a callback of the contract's shape", () => {
    expect(readRelayCallback(good)).toMatchObject({ _tag: "Callback", callback: { event: "track-started" } });
  });

  it("400 for what is not JSON, not an object, or another protocol version", () => {
    expect(readRelayCallback("{")).toMatchObject({ _tag: "Unreadable", status: 400 });
    expect(readRelayCallback("[1]")).toMatchObject({ _tag: "Unreadable", status: 400 });
    expect(readRelayCallback(JSON.stringify({ ...JSON.parse(good), version: 2 }))).toMatchObject({ _tag: "Unreadable", status: 400 });
    expect(readRelayCallback(JSON.stringify({ event: "track-started" }))).toMatchObject({ _tag: "Unreadable", status: 400 });
  });

  it("422 for a known event that does not fit its shape", () => {
    const { track: _, ...withoutTrack } = JSON.parse(good) as Record<string, unknown>;
    expect(readRelayCallback(JSON.stringify(withoutTrack))).toMatchObject({ _tag: "Unreadable", status: 422 });
    expect(readRelayCallback(JSON.stringify({ ...JSON.parse(good), room: "not-a-uuid" }))).toMatchObject({ _tag: "Unreadable", status: 422 });
    expect(readRelayCallback(JSON.stringify({ version: 1 }))).toMatchObject({ _tag: "Unreadable", status: 422 });
  });

  it("ignores an event it does not know, and fields it does not know", () => {
    expect(readRelayCallback(JSON.stringify({ version: 1, id: "x", run, event: "something-new" }))).toEqual({ _tag: "Ignored", event: "something-new" });
    expect(readRelayCallback(JSON.stringify({ ...JSON.parse(good), extra: true }))).toMatchObject({ _tag: "Callback" });
  });
});

describe("relayRoomToJoin", () => {
  const other = newId();
  it("the night being recorded keeps its room, whatever the relay remembers", () => {
    expect(relayRoomToJoin({ recording: room, rooms: [] })).toBe(room);
    expect(relayRoomToJoin({ recording: room, rooms: [{ room: other, state: "open", status: undefined }] })).toBe(room);
  });
  it("otherwise a room that is open and has no session yet", () => {
    expect(relayRoomToJoin({ recording: undefined, rooms: [{ room: other, state: "open", status: undefined }] })).toBe(other);
  });
  it("never a closing room, one whose night has ended, or one that is not ours", () => {
    expect(
      relayRoomToJoin({
        recording: undefined,
        rooms: [
          { room, state: "closing", status: undefined },
          { room: other, state: "open", status: "assembling" },
          { room: newId(), state: "open", status: "ready" },
          { room: "lobby", state: "open", status: undefined },
        ],
      }),
    ).toBeUndefined();
  });
});

describe("roomClosedReported", () => {
  const files = [relayKeys.file(room, "a"), relayKeys.file(room, "b")];
  const recorded = (...names: string[]) => names.map((name) => ({ file: relayKeys.file(room, name) }) as RecordedTrack);
  it("not while the relay has not finished the room", () => {
    expect(roomClosedReported({ finished: false, files: [], session: { status: "assembling", recordedTracks: [] } })).toBe(false);
    expect(roomClosedReported({ finished: false, files: [], session: undefined })).toBe(false);
  });
  it("a finished room with no files has nothing to report", () => {
    expect(roomClosedReported({ finished: true, files: [], session: { status: "assembling", recordedTracks: [] } })).toBe(true);
    expect(roomClosedReported({ finished: true, files: [], session: undefined })).toBe(true);
  });
  it("with files, once every one is a recorded track of an ended session", () => {
    expect(roomClosedReported({ finished: true, files, session: { status: "assembling", recordedTracks: recorded("a") } })).toBe(false);
    expect(roomClosedReported({ finished: true, files, session: { status: "assembling", recordedTracks: recorded("a", "b") } })).toBe(true);
    // The report also ends the session and makes one where there is none: until then it has not been handled.
    expect(roomClosedReported({ finished: true, files, session: { status: "recording", recordedTracks: recorded("a", "b") } })).toBe(false);
    expect(roomClosedReported({ finished: true, files, session: undefined })).toBe(false);
  });
  it("an assembled session needs nothing more", () => {
    expect(roomClosedReported({ finished: false, files, session: { status: "ready", recordedTracks: [] } })).toBe(true);
  });
});

describe("afterLookingAtRelay", () => {
  const state = (id: string, peers: number, kind: "open" | "closing" = "open"): RelayRoomState => ({
    room: id as Id,
    run,
    state: kind,
    openedAtMs: T0,
    peers: Array.from({ length: peers }, (_, index) => ({ id: `u-${index}`, userId: `u-${index}`, name: "P", kind: "person" as const, tracks: [] })),
    tracks: [],
  });
  it("a night with people in its room needs nothing; an empty one starts the wait", () => {
    expect(afterLookingAtRelay({ nights: [{ room, state: state(room, 2) }], rooms: [{ state: state(room, 2), status: "recording" }] })).toEqual([]);
    expect(afterLookingAtRelay({ nights: [{ room, state: state(room, 0) }], rooms: [] })).toEqual([{ _tag: "WaitForEmptyRoom", room }]);
  });
  it("a night whose room the relay will not open again is seen through to closed", () => {
    expect(afterLookingAtRelay({ nights: [{ room, state: "finished" }], rooms: [] })).toEqual([{ _tag: "Close", room }]);
    expect(afterLookingAtRelay({ nights: [{ room, state: state(room, 0, "closing") }], rooms: [] })).toEqual([{ _tag: "Close", room }]);
  });
  it("other rooms: an ended night's is closed, an empty one nobody published in waits, and the rest are left", () => {
    const [ended, empty, busy, done, foreign] = [newId(), newId(), newId(), newId(), "lobby"];
    expect(
      afterLookingAtRelay({
        nights: [],
        rooms: [
          { state: state(ended, 1), status: "assembling" },
          { state: state(empty, 0), status: undefined },
          { state: state(busy, 1), status: undefined },
          { state: state(done, 0), status: "ready" },
          { state: state(foreign, 0), status: undefined },
        ],
      }),
    ).toEqual([
      { _tag: "Close", room: ended },
      { _tag: "WaitForEmptyRoom", room: empty },
    ]);
  });
});

describe("relayMediaPrefixes", () => {
  it("a session whose files are the relay's has the room's two folders", () => {
    expect(relayMediaPrefixes(room, { relayIsBackend: false, assembled: true, files: [relayKeys.file(room, "t")] })).toEqual([
      `raw/${room}/`,
      `live/${room}/`,
    ]);
  });
  it("a session LiveKit recorded keeps its raw files, whichever backend runs now", () => {
    const files = [`raw/${room}/u-mel/camera-TR_x-1.mp4`];
    expect(relayMediaPrefixes(room, { relayIsBackend: true, assembled: true, files })).toEqual([]);
    expect(relayMediaPrefixes(room, { relayIsBackend: false, assembled: false, files })).toEqual([]);
  });
  it("a night on the relay that is not assembled yet has them even with nothing recorded", () => {
    expect(relayMediaPrefixes(room, { relayIsBackend: true, assembled: false, files: [] })).toEqual([`raw/${room}/`, `live/${room}/`]);
  });
});

describe("the settings", () => {
  const env = {
    DATABASE_URL: "postgres://x",
    BASE_URL: "https://clips.example.com/",
    AUTH_SECRET: "x".repeat(32),
    S3_ENDPOINT: "https://s3.example.com",
    S3_REGION: "us-east-1",
    S3_BUCKET: "b",
    S3_ACCESS_KEY: "k",
    S3_SECRET_KEY: "s",
  };
  const relay = { LIVE_BACKEND: "relay", RELAY_PUBLIC_URL: "https://relay.example.com/", RELAY_SECRET: "r".repeat(32) };

  it("LiveKit runs the room unless LIVE_BACKEND says relay, and the relay's settings are then not looked at", () => {
    expect(readConfig(env)).toMatchObject({ liveBackend: "livekit" });
    expect(readConfig(env).relay).toBeUndefined();
    expect(readConfig({ ...env, LIVE_BACKEND: "" }).liveBackend).toBe("livekit");
    expect(readConfig({ ...env, LIVE_BACKEND: "LiveKit", RELAY_SECRET: "short" }).relay).toBeUndefined();
  });

  it("reads the relay's settings, the internal address defaulting to the public one", () => {
    expect(readConfig({ ...env, ...relay })).toMatchObject({
      liveBackend: "relay",
      relay: { publicUrl: "https://relay.example.com", internalUrl: "https://relay.example.com", secret: "r".repeat(32) },
    });
    expect(readConfig({ ...env, ...relay, RELAY_INTERNAL_URL: "http://relay:8787" }).relay?.internalUrl).toBe("http://relay:8787");
  });

  it("takes a shorter wait for an empty room, for trying the rule out, and refuses one that is not a time", () => {
    expect(readConfig({ ...env, ...relay }).relay?.emptyRoomSeconds).toBeUndefined();
    expect(readConfig({ ...env, ...relay, RELAY_EMPTY_ROOM_SECONDS: "" }).relay?.emptyRoomSeconds).toBeUndefined();
    expect(readConfig({ ...env, ...relay, RELAY_EMPTY_ROOM_SECONDS: "20" }).relay?.emptyRoomSeconds).toBe(20);
    for (const bad of ["0", "-5", "soon"]) {
      expect(() => readConfig({ ...env, ...relay, RELAY_EMPTY_ROOM_SECONDS: bad })).toThrow(/RELAY_EMPTY_ROOM_SECONDS must be a number of seconds above zero/);
    }
  });

  it("refuses to start on an unknown backend, a missing or short secret, or an address that is not an origin", () => {
    expect(() => readConfig({ ...env, LIVE_BACKEND: "mediasoup" })).toThrow(/LIVE_BACKEND must be livekit or relay/);
    expect(() => readConfig({ ...env, ...relay, RELAY_SECRET: undefined })).toThrow(/missing environment variable RELAY_SECRET/);
    expect(() => readConfig({ ...env, ...relay, RELAY_PUBLIC_URL: undefined })).toThrow(/missing environment variable RELAY_PUBLIC_URL/);
    const short = () => readConfig({ ...env, ...relay, RELAY_SECRET: "only-31-characters-long-secret!!".slice(0, 31) });
    expect(short).toThrow(/RELAY_SECRET must be at least 32 characters/);
    // The message names the variable and never a value.
    expect(short).not.toThrow(/only-31/);
    for (const url of ["relay.example.com", "wss://relay.example.com", "https://relay.example.com/v1", "https://user:pw@relay.example.com"]) {
      expect(() => readConfig({ ...env, ...relay, RELAY_PUBLIC_URL: url })).toThrow(/RELAY_PUBLIC_URL must be an http\(s\) address with no path/);
      expect(() => readConfig({ ...env, ...relay, RELAY_INTERNAL_URL: url })).toThrow(/RELAY_INTERNAL_URL must be an http\(s\) address with no path/);
    }
  });
});

describe("the companion's feed token", () => {
  const SECRET = "a-test-secret-for-companion-links-123456";
  const NOW = 1_800_000_000_000;
  it("names the feed as its media server knows it: an ingress, or the relay's feed id", () => {
    const feedId = newId();
    expect(readFeedToken(SECRET, signFeedToken(SECRET, { feedId, room, userId: "u-sam" }, NOW), NOW)).toEqual({ feedId, room, userId: "u-sam" });
    expect(readFeedToken(SECRET, signFeedToken(SECRET, { ingressId: "IN_1", room, userId: "u-sam" }, NOW), NOW)).toEqual({
      ingressId: "IN_1",
      room,
      userId: "u-sam",
    });
  });
  it("is refused when it names its feed both ways, or neither", () => {
    expect(readFeedToken(SECRET, signFeedToken(SECRET, { room, userId: "u-sam" }, NOW), NOW)).toBeUndefined();
    expect(readFeedToken(SECRET, signFeedToken(SECRET, { ingressId: "IN_1", feedId: newId(), room, userId: "u-sam" }, NOW), NOW)).toBeUndefined();
  });
});

describe("tokenName", () => {
  it("is never empty and never over the contract's 200 characters", () => {
    expect(tokenName("  ", "Someone")).toBe("Someone");
    expect(tokenName("Mel", "Someone")).toBe("Mel");
    expect(tokenName("x".repeat(500), "Someone")).toHaveLength(200);
  });
});
