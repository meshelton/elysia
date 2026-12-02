import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { feedIdentity, isFeedIdentity, ownerOfIdentity } from "../src/companion.ts";
import { feedOfTrack, LiveJoin, liveBackendOf, obsFeedKey } from "../src/live.ts";
import {
  ALL_RELAY_SOURCES,
  describeRelayTrack,
  isRelaySourceAllowed,
  joinLiveIndexes,
  liveIndexFilesFor,
  liveKitTrackOf,
  livePiecesInRange,
  mediaOfSource,
  parseLiveBackend,
  parseLiveIndexKey,
  parsePacketLogKey,
  RELAY_CALLBACK_PATH,
  RELAY_COMMAND_PATHS,
  RELAY_LIVE_INDEX_SLACK_MS,
  RELAY_PAGE_TOKEN_SECONDS,
  RELAY_PROTOCOL_VERSION,
  RELAY_SIGNATURE_TOLERANCE_SECONDS,
  RELAY_WHIP_TOKEN_SECONDS,
  RelayCallback,
  relayCallbackDelayMs,
  relayCallbackOutcome,
  relayEventIds,
  relayIdempotencyKey,
  relayKeys,
  RelayLiveIndex,
  RelayMethods,
  RelayNotification,
  relayPeerId,
  RelayRequest,
  RelayRoomState,
  RelayRun,
  relayRunAt,
  RelayServerMessage,
  relaySignalUrl,
  type RelayOrigin,
  type RelaySource,
  type RelayTrackFacts,
  RelayTrackManifest,
  relayTrackOffsetSeconds,
  relayTrackStorage,
  relayWhipUrl,
  signRelayRequest,
  signRelayToken,
  trackKindOfSource,
  verifyRelayRequest,
  verifyRelayToken,
  whipResourcePath,
} from "../src/relay.ts";

const SECRET = "a-shared-secret-of-at-least-32-characters";
const ROOM = "0193f1a0-0000-4000-8000-000000000001";
const TRACK = "0193f1a0-0000-4000-8000-000000000002";
const FEED = "0193f1a0-0000-4000-8000-000000000003";
const NOW = 1_796_189_542_049;
const RUN = relayRunAt(NOW - 60_000);

const page = { kind: "page", room: ROOM, userId: "user-1", name: "Sam", publish: ALL_RELAY_SOURCES, watch: true } as const;
const whip = { kind: "whip", room: ROOM, userId: "user-1", name: "Sam", feedId: FEED, label: "Factorio" } as const;

/** Decodes, encodes and decodes again: the value must survive JSON unchanged. */
const roundTrip = <S extends Schema.Top>(schema: S, value: unknown): unknown => {
  const decoded = Schema.decodeUnknownSync(schema as never)(value);
  const wire = JSON.parse(JSON.stringify(Schema.encodeUnknownSync(schema as never)(decoded)));
  expect(Schema.decodeUnknownSync(schema as never)(wire)).toEqual(decoded);
  return decoded;
};
const refuses = <S extends Schema.Top>(schema: S, value: unknown) =>
  expect(Schema.decodeUnknownOption(schema as never)(value)._tag).toBe("None");

const facts: RelayTrackFacts = {
  id: TRACK as RelayTrackFacts["id"],
  room: ROOM as RelayTrackFacts["room"],
  peerId: "user-1",
  ownerUserId: "user-1",
  ownerName: "Sam",
  source: "camera",
  origin: "device",
  label: "Sam",
  startedAtMs: NOW,
  codec: { mimeType: "video/H264", clockRate: 90000, profileLevelId: "42e01f" },
  simulcastLayers: 1,
  run: RUN,
};

describe("relay tokens", () => {
  it("round-trips a page token", async () => {
    const token = await signRelayToken(SECRET, page, NOW);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const result = await verifyRelayToken(SECRET, token, "page", NOW);
    expect(result).toEqual({
      ok: true,
      claims: { ...page, v: RELAY_PROTOCOL_VERSION, exp: Math.floor(NOW / 1000) + RELAY_PAGE_TOKEN_SECONDS },
    });
  });

  it("round-trips a WHIP token, with the owner and the label", async () => {
    const result = await verifyRelayToken(SECRET, await signRelayToken(SECRET, whip, NOW), "whip", NOW);
    expect(result.ok && result.claims).toMatchObject({ userId: "user-1", name: "Sam", feedId: FEED, label: "Factorio" });
    expect(result.ok && result.claims.exp).toBe(Math.floor(NOW / 1000) + RELAY_WHIP_TOKEN_SECONDS);
  });

  it("keeps names that are not ASCII", async () => {
    const token = await signRelayToken(SECRET, { ...page, name: "Zoë 🎮" }, NOW);
    const result = await verifyRelayToken(SECRET, token, "page", NOW);
    expect(result.ok && result.claims.name).toBe("Zoë 🎮");
  });

  it("refuses a token whose time has run out, and takes it a second before", async () => {
    const token = await signRelayToken(SECRET, page, NOW, 60);
    const exp = (Math.floor(NOW / 1000) + 60) * 1000;
    expect((await verifyRelayToken(SECRET, token, "page", exp - 1)).ok).toBe(true);
    expect(await verifyRelayToken(SECRET, token, "page", exp)).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses a token of the other kind", async () => {
    expect(await verifyRelayToken(SECRET, await signRelayToken(SECRET, page, NOW), "whip", NOW)).toEqual({ ok: false, reason: "wrong-kind" });
    expect(await verifyRelayToken(SECRET, await signRelayToken(SECRET, whip, NOW), "page", NOW)).toEqual({ ok: false, reason: "wrong-kind" });
  });

  it("refuses changed claims, a changed signature and another secret", async () => {
    const token = await signRelayToken(SECRET, { ...page, publish: [] }, NOW);
    const [body, signature] = token.split(".") as [string, string];
    const claims = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/")));
    const forged = btoa(JSON.stringify({ ...claims, publish: ["game"] })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await verifyRelayToken(SECRET, `${forged}.${signature}`, "page", NOW)).toEqual({ ok: false, reason: "bad-signature" });
    const flipped = signature.slice(0, -2) + (signature.at(-2) === "A" ? "B" : "A") + signature.at(-1);
    expect(await verifyRelayToken(SECRET, `${body}.${flipped}`, "page", NOW)).toEqual({ ok: false, reason: "bad-signature" });
    expect(await verifyRelayToken(`${SECRET}!`, token, "page", NOW)).toEqual({ ok: false, reason: "bad-signature" });
    expect(await verifyRelayToken(SECRET, `${body}.${signature.slice(0, 10)}`, "page", NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it.each(["", "nodot", ".sig", "a.b.c"])("calls %j malformed", async (token) => {
    expect(await verifyRelayToken(SECRET, token, "page", NOW)).toEqual({ ok: false, reason: "malformed" });
  });

  it("will not sign claims that would not verify", async () => {
    await expect(signRelayToken(SECRET, { ...page, room: "not-a-uuid" }, NOW)).rejects.toThrow();
    await expect(signRelayToken(SECRET, { ...whip, label: "" }, NOW)).rejects.toThrow();
  });
});

describe("signed requests", () => {
  const request = { direction: "callback", method: "POST", path: RELAY_CALLBACK_PATH, body: '{"a":1}' } as const;

  it("accepts its own signature", async () => {
    const header = await signRelayRequest(SECRET, request, NOW);
    expect(header).toMatch(/^t=\d+,v1=[A-Za-z0-9_-]{43}$/);
    expect(await verifyRelayRequest(SECRET, request, header, NOW + 1000)).toBe(true);
    expect(await verifyRelayRequest(SECRET, { ...request, method: "post" }, header, NOW)).toBe(true);
  });

  it("refuses a changed body, path, method, direction or secret", async () => {
    const header = await signRelayRequest(SECRET, request, NOW);
    expect(await verifyRelayRequest(SECRET, { ...request, body: '{"a":2}' }, header, NOW)).toBe(false);
    expect(await verifyRelayRequest(SECRET, { ...request, path: "/api/other" }, header, NOW)).toBe(false);
    expect(await verifyRelayRequest(SECRET, { ...request, method: "PUT" }, header, NOW)).toBe(false);
    expect(await verifyRelayRequest(SECRET, { ...request, direction: "command" }, header, NOW)).toBe(false);
    expect(await verifyRelayRequest("another-secret-of-at-least-32-characters", request, header, NOW)).toBe(false);
  });

  it("refuses a changed time, an old one, and a missing or broken header", async () => {
    const header = await signRelayRequest(SECRET, request, NOW);
    expect(await verifyRelayRequest(SECRET, request, header.replace(`t=${NOW}`, `t=${NOW + 1}`), NOW)).toBe(false);
    const late = NOW + RELAY_SIGNATURE_TOLERANCE_SECONDS * 1000;
    expect(await verifyRelayRequest(SECRET, request, header, late)).toBe(true);
    expect(await verifyRelayRequest(SECRET, request, header, late + 1)).toBe(false);
    expect(await verifyRelayRequest(SECRET, request, header, NOW - RELAY_SIGNATURE_TOLERANCE_SECONDS * 1000 - 1)).toBe(false);
    expect(await verifyRelayRequest(SECRET, request, undefined, NOW)).toBe(false);
    expect(await verifyRelayRequest(SECRET, request, "v1=abc", NOW)).toBe(false);
    expect(await verifyRelayRequest(SECRET, request, `t=${NOW},v1=`, NOW)).toBe(false);
  });
});

describe("the join answer", () => {
  it("still reads LiveKit's answer, with and without a backend", () => {
    const old = { url: "wss://live.example.com", token: "jwt", room: ROOM };
    expect(liveBackendOf(roundTrip(LiveJoin, old) as LiveJoin)).toBe("livekit");
    expect(liveBackendOf(roundTrip(LiveJoin, { ...old, backend: "livekit" }) as LiveJoin)).toBe("livekit");
  });

  it("reads the relay's answer", () => {
    const join = roundTrip(LiveJoin, {
      backend: "relay",
      version: RELAY_PROTOCOL_VERSION,
      url: relaySignalUrl("https://relay.example.com/"),
      token: "claims.signature",
      room: ROOM,
      expiresInSeconds: RELAY_PAGE_TOKEN_SECONDS,
    }) as LiveJoin;
    expect(liveBackendOf(join)).toBe("relay");
    expect(join.url).toBe("wss://relay.example.com/v1/signal");
  });

  it("refuses a relay answer with parts missing, and an unknown backend", () => {
    refuses(LiveJoin, { backend: "relay", url: "wss://x", token: "t", room: ROOM });
    refuses(LiveJoin, { backend: "janus", url: "wss://x", token: "t", room: ROOM });
    refuses(LiveJoin, { backend: "relay", version: 1, token: "t", room: ROOM, expiresInSeconds: 1 });
  });

  it("builds addresses and reads the setting", () => {
    expect(relaySignalUrl("http://localhost:8787")).toBe("ws://localhost:8787/v1/signal");
    expect(relayWhipUrl("https://relay.example.com")).toBe("https://relay.example.com/v1/whip");
    expect(whipResourcePath("a b")).toBe("/v1/whip/a%20b");
    expect(parseLiveBackend(undefined)).toBe("livekit");
    expect(parseLiveBackend("")).toBe("livekit");
    expect(parseLiveBackend(" Relay ")).toBe("relay");
    expect(parseLiveBackend("janus")).toBeUndefined();
  });
});

describe("the source vocabulary", () => {
  const every: ReadonlyArray<readonly [RelaySource, RelayOrigin, string | undefined, string]> = [
    ["camera", "device", undefined, "Sam"],
    ["mic", "device", undefined, "Sam"],
    ["game", "device", "Switch", "Switch"],
    ["game", "device", "  ", "Game"],
    ["game", "screen", undefined, "Sam's screen"],
    ["game-audio", "screen", undefined, "Sam's screen audio"],
    ["game", "obs", "Factorio", "Factorio"],
    ["game-audio", "obs", "Factorio", "Factorio audio"],
  ];

  it.each(every)("labels %s from %s (%s) as %s, the same as the LiveKit rules", (source, origin, typed, label) => {
    expect(isRelaySourceAllowed(source, origin)).toBe(true);
    const described = describeRelayTrack({ source, origin, ownerName: "Sam", label: typed });
    expect(described.label).toBe(label);
    expect(described.feed === undefined).toBe(source === "camera" || source === "mic");
    // The page builds its `RoomTrack` with `liveKitTrackOf`; the existing rules must then agree.
    const identity = origin === "obs" ? relayPeerId({ userId: "user-1", feedId: FEED }) : relayPeerId({ userId: "user-1" });
    expect(feedOfTrack(identity, liveKitTrackOf({ source, origin, feed: described.feed }), "Sam")).toEqual({
      kind: trackKindOfSource(source),
      label,
    });
  });

  it("knows picture from sound, and which pairs exist", () => {
    expect(ALL_RELAY_SOURCES.map(mediaOfSource)).toEqual(["video", "audio", "video", "audio"]);
    expect(ALL_RELAY_SOURCES.map(trackKindOfSource)).toEqual(["camera", "mic", "game", "game"]);
    expect(isRelaySourceAllowed("camera", "screen")).toBe(false);
    expect(isRelaySourceAllowed("mic", "obs")).toBe(false);
    expect(isRelaySourceAllowed("game-audio", "device")).toBe(false);
  });

  it("gives a feed from OBS an identity the page already understands", () => {
    const peer = relayPeerId({ userId: "user-1", feedId: FEED });
    expect(peer).toBe(feedIdentity("user-1", FEED));
    expect(isFeedIdentity(peer)).toBe(true);
    expect(ownerOfIdentity(peer)).toBe("user-1");
    expect(relayPeerId({ userId: "user-1" })).toBe("user-1");
  });

  it("leaves LiveKit's feeds from OBS as they were", () => {
    const identity = feedIdentity("user-1", obsFeedKey("Factorio", "n1"));
    expect(feedOfTrack(identity, { source: "camera", name: "synthesized-camera" }, "Sam")).toEqual({ kind: "game", label: "Factorio" });
    expect(feedOfTrack(identity, { source: "microphone", name: "synthesized-microphone" }, "Sam")).toEqual({ kind: "game", label: "Factorio audio" });
  });
});

describe("signalling messages", () => {
  const track = { id: TRACK, peerId: "user-1", source: "game", origin: "device", feed: "Switch", label: "Switch", paused: false };
  const peer = { id: "user-1", userId: "user-1", name: "Sam", kind: "person", tracks: [track] };

  it.each([
    { method: "join", data: { version: 1, token: "a.b" } },
    { method: "join", data: { version: 1, resume: "key" } },
    { method: "ping", data: {} },
    { method: "createTransport", data: { direction: "send" } },
    { method: "connectTransport", data: { transportId: "t1", dtlsParameters: { role: "client", fingerprints: [] } } },
    { method: "restartIce", data: { transportId: "t1" } },
    { method: "produce", data: { transportId: "t1", kind: "video", rtpParameters: { codecs: [] }, source: "game", origin: "device", label: "Switch" } },
    { method: "pauseTrack", data: { trackId: TRACK } },
    { method: "resumeTrack", data: { trackId: TRACK } },
    { method: "closeTrack", data: { trackId: TRACK } },
    { method: "consume", data: { transportId: "t2", trackId: TRACK, rtpCapabilities: { codecs: [] } } },
    { method: "resumeConsumer", data: { consumerId: "c1" } },
    { method: "pauseConsumer", data: { consumerId: "c1" } },
    { method: "closeConsumer", data: { consumerId: "c1" } },
    { method: "setPreferredLayers", data: { consumerId: "c1", spatialLayer: 1 } },
    { method: "leave", data: {} },
  ])("round-trips the $method request", (request) => {
    const decoded = roundTrip(RelayRequest, { type: "request", id: 7, ...request }) as RelayRequest;
    expect(decoded.method).toBe(request.method);
    expect(decoded.data).toEqual(request.data);
  });

  it("has a request schema for every method", () => {
    const inUnion = RelayRequest.members.map((member) => member.fields.method.literal);
    expect([...inUnion].sort()).toEqual(Object.keys(RelayMethods).sort());
  });

  it("refuses malformed requests", () => {
    refuses(RelayRequest, { type: "request", id: 1, method: "explode", data: {} });
    refuses(RelayRequest, { type: "request", method: "ping", data: {} });
    refuses(RelayRequest, { type: "request", id: 1.5, method: "ping", data: {} });
    refuses(RelayRequest, { type: "request", id: 1, method: "produce", data: { transportId: "t", kind: "video", rtpParameters: {}, source: "screen", origin: "device" } });
    refuses(RelayRequest, { type: "request", id: 1, method: "closeTrack", data: { trackId: "TR_abc" } });
    refuses(RelayRequest, { type: "request", id: 1, method: "createTransport", data: { direction: "both" } });
    refuses(RelayRequest, "ping");
  });

  it("round-trips the join answer", () => {
    const result = roundTrip(RelayMethods.join.result, {
      peerId: "user-1",
      resume: "key",
      routerRtpCapabilities: { codecs: [{ mimeType: "video/H264" }] },
      publish: ["camera", "mic"],
      watch: true,
      room: { peers: [peer], speaking: ["user-1"] },
    }) as typeof RelayMethods.join.result.Type;
    expect(result.room.peers[0]?.tracks[0]?.label).toBe("Switch");
    refuses(RelayMethods.join.result, { peerId: "user-1" });
  });

  it.each([
    { type: "response", id: 7, ok: true, data: { anything: 1 } },
    { type: "response", id: 7, ok: false, error: { code: "forbidden", message: "may not publish game" } },
    { type: "notification", event: "peerJoined", data: { peer } },
    { type: "notification", event: "peerLeft", data: { peerId: "user-1" } },
    { type: "notification", event: "trackStarted", data: { track } },
    { type: "notification", event: "trackEnded", data: { peerId: "user-1", trackId: TRACK } },
    { type: "notification", event: "trackPaused", data: { trackId: TRACK, paused: true } },
    { type: "notification", event: "speaking", data: { peerIds: [] } },
    { type: "notification", event: "ended", data: { reason: "closed" } },
  ])("round-trips a $type from the relay ($event)", (message) => {
    expect(roundTrip(RelayServerMessage, message)).toEqual(message);
  });

  it("refuses malformed messages from the relay, and drops fields it does not know", () => {
    refuses(RelayServerMessage, { type: "response", id: 7, ok: false, error: { code: "teapot", message: "" } });
    refuses(RelayServerMessage, { type: "notification", event: "ended", data: { reason: "bored" } });
    refuses(RelayNotification, { type: "notification", event: "confetti", data: {} });
    refuses(RelayNotification, { type: "notification", event: "trackStarted", data: { track: { ...track, source: "screen" } } });
    const extra = { type: "notification", event: "peerLeft", data: { peerId: "user-1", newField: 1 }, also: true };
    expect(Schema.decodeUnknownSync(RelayNotification)(extra)).toEqual({ type: "notification", event: "peerLeft", data: { peerId: "user-1" } });
  });
});

describe("callbacks", () => {
  const storage = relayTrackStorage(facts);
  const envelope = { version: RELAY_PROTOCOL_VERSION, run: RUN };
  const recorded = { track: facts, file: relayKeys.file(ROOM, TRACK), mimeType: "video/mp4", firstFrameAtMs: NOW + 40, lastFrameAtMs: NOW + 60_000, bytes: 1234 };

  it.each([
    { ...envelope, id: relayEventIds.relayStarted(RUN), event: "relay-started", startedAtMs: NOW },
    { ...envelope, id: relayEventIds.trackStarted(TRACK), event: "track-started", room: ROOM, track: facts, storage },
    {
      ...envelope,
      id: relayEventIds.trackStarted(TRACK),
      event: "track-started",
      room: ROOM,
      track: { ...facts, source: "game", origin: "obs", feed: "Factorio", label: "Factorio", peerId: feedIdentity("user-1", FEED), size: { width: 1920, height: 1080 } },
      storage,
    },
    { ...envelope, id: relayEventIds.trackEnded(TRACK), event: "track-ended", room: ROOM, trackId: TRACK, endedAtMs: NOW + 5, reason: "left" },
    { ...envelope, id: relayEventIds.roomEmptied(ROOM, NOW), event: "room-emptied", room: ROOM, emptiedAtMs: NOW },
    { ...envelope, id: relayEventIds.roomClosed(ROOM), event: "room-closed", room: ROOM, closedAtMs: NOW, recorded: [recorded], unrecorded: [{ track: facts, reason: "no media" }] },
  ])("round-trips $event", (callback) => {
    expect(roundTrip(RelayCallback, callback)).toEqual(callback);
  });

  it("refuses malformed callbacks", () => {
    refuses(RelayCallback, { ...envelope, id: "x", event: "track-ended", room: ROOM, trackId: TRACK, endedAtMs: NOW, reason: "bored" });
    refuses(RelayCallback, { ...envelope, id: "x", event: "track-ended", room: "main", trackId: TRACK, endedAtMs: NOW, reason: "left" });
    refuses(RelayCallback, { ...envelope, id: "x", event: "track-started", room: ROOM, track: { ...facts, startedAtMs: -1 }, storage });
    refuses(RelayCallback, { ...envelope, id: "", event: "relay-started", startedAtMs: NOW });
    refuses(RelayCallback, { ...envelope, run: "yesterday", id: "x", event: "relay-started", startedAtMs: NOW });
    refuses(RelayCallback, { ...envelope, id: "x", event: "room-exploded", room: ROOM });
    refuses(RelayCallback, { id: "x", run: RUN, event: "relay-started", startedAtMs: NOW });
  });

  it("names each fact the same every time", () => {
    expect(relayEventIds.trackStarted(TRACK)).toBe(`track:${TRACK}:started`);
    expect(relayEventIds.trackEnded(TRACK)).toBe(`track:${TRACK}:ended`);
    expect(relayEventIds.roomEmptied(ROOM, NOW + 0.4)).toBe(`room:${ROOM}:emptied:${NOW}`);
    expect(relayEventIds.roomClosed(ROOM)).toBe(`room:${ROOM}:closed`);
    expect(relayEventIds.relayStarted(RUN)).toBe(`relay:${RUN}:started`);
    expect(relayIdempotencyKey(relayEventIds.trackStarted(TRACK), "publish")).toBe(`relay:track:${TRACK}:started:publish`);
  });

  it("knows what an answer means for retrying", () => {
    expect([200, 204].map(relayCallbackOutcome)).toEqual(["acknowledged", "acknowledged"]);
    expect([400, 422].map(relayCallbackOutcome)).toEqual(["drop", "drop"]);
    expect([401, 404, 429, 500, 503, undefined].map(relayCallbackOutcome)).toEqual(Array(6).fill("retry"));
    expect([1, 2, 3, 6, 50].map(relayCallbackDelayMs)).toEqual([1000, 2000, 4000, 30_000, 30_000]);
  });
});

describe("commands", () => {
  it("builds the paths, with ids escaped", () => {
    expect(RELAY_COMMAND_PATHS.room(ROOM)).toBe(`/v1/rooms/${ROOM}`);
    expect(RELAY_COMMAND_PATHS.closeRoom(ROOM)).toBe(`/v1/rooms/${ROOM}/close`);
    expect(RELAY_COMMAND_PATHS.peer(ROOM, feedIdentity("user-1", FEED))).toBe(`/v1/rooms/${ROOM}/peers/feed%3Auser-1%3A${FEED}`);
  });

  it("round-trips a room's state", () => {
    const state = {
      room: ROOM,
      run: RUN,
      state: "open",
      openedAtMs: NOW,
      peers: [{ id: "user-1", userId: "user-1", name: "Sam", kind: "person", tracks: [] }],
      tracks: [{ track: facts, storage: relayTrackStorage(facts) }],
    };
    expect(roundTrip(RelayRoomState, state)).toEqual(state);
    refuses(RelayRoomState, { ...state, state: "closed" });
  });
});

describe("storage layout", () => {
  it("files everything under the session's prefixes", () => {
    expect(relayKeys.roomPrefixes(ROOM)).toEqual([`raw/${ROOM}/`, `live/${ROOM}/`]);
    expect(relayKeys.packetLogPiece(ROOM, RUN, 1)).toBe(`raw/${ROOM}/pcap/${RUN}/000001.pcap`);
    expect(relayKeys.packetLogPiece(ROOM, RUN, 1).startsWith(relayKeys.packetLogRunPrefix(ROOM, RUN))).toBe(true);
    expect(relayKeys.manifest(ROOM, TRACK)).toBe(`raw/${ROOM}/tracks/${TRACK}.json`);
    expect(relayKeys.file(ROOM, TRACK)).toBe(`raw/${ROOM}/files/${TRACK}.mp4`);
    expect(relayKeys.recorded(ROOM)).toBe(`raw/${ROOM}/recorded.json`);
    expect(relayKeys.liveIndexPrefix(ROOM, TRACK)).toBe(`live/${ROOM}/${TRACK}/index/`);
    expect(relayKeys.liveIndexFile(ROOM, TRACK, NOW + 0.7)).toBe(`live/${ROOM}/${TRACK}/index/${String(NOW).padStart(13, "0")}.json`);
    expect(relayKeys.liveIndexFile(ROOM, TRACK, NOW).startsWith(relayKeys.liveIndexPrefix(ROOM, TRACK))).toBe(true);
    expect(relayKeys.liveIndexFile(ROOM, TRACK, NOW).startsWith(relayKeys.liveTrackPrefix(ROOM, TRACK))).toBe(true);
    expect(relayKeys.livePiece(ROOM, TRACK, 2, 0)).toBe(`live/${ROOM}/${TRACK}/2/00000.m4s`);
    expect(relayKeys.livePiece(ROOM, TRACK, 1, 12)).toBe(`live/${ROOM}/${TRACK}/1/00012.m4s`);
    expect(relayTrackStorage(facts)).toEqual({
      manifest: `raw/${ROOM}/tracks/${TRACK}.json`,
      packetLogPrefix: `raw/${ROOM}/pcap/${RUN}/`,
      livePrefix: `live/${ROOM}/${TRACK}/`,
      liveIndex: `live/${ROOM}/${TRACK}/index/`,
    });
  });

  it("orders runs and pieces as text", () => {
    expect(Schema.is(RelayRun)(RUN)).toBe(true);
    expect(relayRunAt(5)).toBe("0000000000005");
    const later = relayRunAt(NOW);
    const keys = [relayKeys.packetLogPiece(ROOM, later, 1), relayKeys.packetLogPiece(ROOM, RUN, 10), relayKeys.packetLogPiece(ROOM, RUN, 9)];
    expect([...keys].sort()).toEqual([keys[2], keys[1], keys[0]]);
    expect(parsePacketLogKey(keys[1]!)).toEqual({ room: ROOM, run: RUN, piece: 10 });
    expect(parsePacketLogKey(`raw/${ROOM}/pcap/000001.pcap`)).toBeUndefined();
    expect(parsePacketLogKey(relayKeys.manifest(ROOM, TRACK))).toBeUndefined();
  });

  it("round-trips a manifest and a live index", () => {
    const manifest = { version: 1, track: facts, logPort: 5002, logged: { payloadType: 101, ssrc: 12345 }, startedAtMicros: NOW * 1000, ended: false, packets: 10, lostPackets: 0, latePackets: 1 };
    expect(roundTrip(RelayTrackManifest, manifest)).toEqual(manifest);
    refuses(RelayTrackManifest, { ...manifest, logged: {} });
    const index = { track: TRACK, kind: "video", pieces: [{ key: relayKeys.livePiece(ROOM, TRACK, 1, 0), init: true, pts: null, duration: 0, bytes: 700 }] };
    expect(roundTrip(RelayLiveIndex, index)).toEqual(index);
    refuses(RelayLiveIndex, { ...index, kind: "smell" });
  });

  // D45: one index.json per track, rewritten whole, grew without bound. The index is now files of five minutes.
  it("reads a track's index from its files: which ones a range needs, and their pieces as one list", () => {
    const at = (minutes: number) => NOW + minutes * 60_000;
    const file = (minutes: number) => relayKeys.liveIndexFile(ROOM, TRACK, at(minutes));
    expect(parseLiveIndexKey(file(5))).toEqual({ room: ROOM, trackId: TRACK, firstPieceAtMs: at(5) });
    expect(parseLiveIndexKey(relayKeys.livePiece(ROOM, TRACK, 1, 1))).toBeUndefined();
    expect(parseLiveIndexKey(`live/${ROOM}/${TRACK}/index.json`)).toBeUndefined();

    // Files starting at 0, 5, 10, 15 and 20 minutes, listed in no order, with a stray key among them.
    const keys = [file(10), file(0), relayKeys.livePiece(ROOM, TRACK, 1, 0), file(20), file(5), file(15)];
    // A range inside one file: that file, and the newest (how far the track has got).
    expect(liveIndexFilesFor(keys, at(6), at(7))).toEqual([file(5), file(20)]);
    // A range across a boundary takes both sides.
    expect(liveIndexFilesFor(keys, at(9), at(11))).toEqual([file(5), file(10), file(20)]);
    // Close to a boundary, the neighbour comes too: a piece may sit a few seconds from where its time says.
    expect(liveIndexFilesFor(keys, at(10) + RELAY_LIVE_INDEX_SLACK_MS / 2, at(11))).toEqual([file(5), file(10), file(20)]);
    expect(liveIndexFilesFor(keys, at(10) + 2 * RELAY_LIVE_INDEX_SLACK_MS, at(11))).toEqual([file(10), file(20)]);
    // Before everything and after everything: the newest only, or with the first.
    expect(liveIndexFilesFor(keys, at(40), at(41))).toEqual([file(20)]);
    expect(liveIndexFilesFor(keys, at(-9), at(-8))).toEqual([file(20)]);
    expect(liveIndexFilesFor([], at(0), at(1))).toEqual([]);

    const piece = (part: number, n: number, atMs: number | null) => ({
      key: relayKeys.livePiece(ROOM, TRACK, part, n),
      init: atMs === null,
      pts: atMs === null ? null : atMs * 1e6,
      duration: atMs === null ? 0 : 2e9,
      bytes: 1,
    });
    // Two files, the second holding a piece of part 1 that was uploaded late, and one piece listed in both.
    const joined = joinLiveIndexes([
      { pieces: [piece(2, 0, null), piece(2, 1, NOW + 9000), piece(1, 3, NOW + 4000), piece(1, 2, NOW + 2000)] },
      { pieces: [piece(1, 0, null), piece(1, 1, NOW), piece(1, 2, NOW + 2000)] },
    ]);
    expect(joined.map((p) => p.key.split("/").slice(-2).join("/"))).toEqual(["1/00000.m4s", "1/00001.m4s", "1/00002.m4s", "1/00003.m4s", "2/00000.m4s", "2/00001.m4s"]);
    expect(livePiecesInRange(joined, NOW + 4500, NOW + 9500).map((p) => p.key.split("/").slice(-2).join("/"))).toEqual(["1/00003.m4s", "2/00001.m4s"]);
  });

  it("finds the live pieces of a time range", () => {
    const piece = (part: number, n: number, atMs: number | null, durationMs = 2000) => ({
      key: relayKeys.livePiece(ROOM, TRACK, part, n),
      init: atMs === null,
      pts: atMs === null ? null : atMs * 1e6,
      duration: durationMs * 1e6,
      bytes: 1,
    });
    const pieces = [
      piece(1, 0, null),
      piece(1, 1, NOW),
      piece(1, 2, NOW + 2000),
      // The recorder restarted: part 2 begins after a hole.
      piece(2, 0, null),
      piece(2, 1, NOW + 9000),
      piece(2, 2, NOW + 11_000),
    ];
    const keys = (from: number, to: number) => livePiecesInRange(pieces, NOW + from, NOW + to).map((p) => p.key.slice(-11));
    expect(keys(0, 1000)).toEqual(["1/00001.m4s"]);
    expect(keys(1999, 2001)).toEqual(["1/00001.m4s", "1/00002.m4s"]);
    // The last piece of a part ends by its own duration, not at the next part.
    expect(keys(4500, 8500)).toEqual([]);
    expect(keys(3999, 9001)).toEqual(["1/00002.m4s", "2/00001.m4s"]);
    expect(keys(12_999, 20_000)).toEqual(["2/00002.m4s"]);
    expect(keys(13_000, 20_000)).toEqual([]);
  });

  it("places a track on the session's timeline", () => {
    expect(relayTrackOffsetSeconds(NOW, NOW)).toBe(0);
    expect(relayTrackOffsetSeconds(NOW, NOW + 3_600_000)).toBe(3600);
    expect(relayTrackOffsetSeconds(NOW, NOW + 1500)).toBe(1.5);
    expect(relayTrackOffsetSeconds(NOW, NOW - 200)).toBe(0);
  });
});
