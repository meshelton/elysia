import { describe, expect, it } from "vitest";
import { Id, type RelayPageClaims, type RelayTrack } from "@smash-clips/core";
import { parseConfig } from "../src/config.ts";
import { parseRoomPath } from "../src/http.ts";
import { overdue, RoomModel } from "../src/room.ts";
import { readIncoming, responseError, responseOk } from "../src/signal.ts";
import { codecOf, consumeRefusal, describeTrack, feedOfPeerId, FULL_SIZE_WAIT_MS, FullSizeGate, produceRefusal, trackManifest } from "../src/tracks.ts";

const T1 = Id.make("11111111-1111-4111-8111-111111111111");
const T2 = Id.make("22222222-2222-4222-8222-222222222222");
const ROOM = Id.make("99999999-9999-4999-8999-999999999999");
const alice = { id: "alice", userId: "alice", name: "Alice", kind: "person" as const };
const bob = { id: "bob", userId: "bob", name: "Bob", kind: "person" as const };
const camera = (id: Id, peerId: string): RelayTrack => ({ id, peerId, source: "camera", origin: "device", label: "Alice", paused: false });
const events = (broadcasts: ReturnType<RoomModel["join"]>) => broadcasts.map((b) => [b.message.event, b.except]);

describe("who is in a room", () => {
  it("tells everyone else when a peer joins, and nobody twice", () => {
    const room = new RoomModel();
    const joined = room.join(alice);
    expect(events(joined)).toEqual([["peerJoined", "alice"]]);
    expect(room.join(alice)).toEqual([]);
    expect(room.size).toBe(1);
  });

  it("gives a snapshot with the asking peer in it, tracks included", () => {
    const room = new RoomModel();
    room.join(alice);
    room.join(bob);
    room.addTrack(camera(T1, "alice"), true);
    expect(room.snapshot()).toEqual({
      peers: [
        { ...alice, tracks: [camera(T1, "alice")] },
        { ...bob, tracks: [] },
      ],
      speaking: [],
    });
  });

  it("tells the others of a track its owner asked for, and everyone of one that came by WHIP", () => {
    const room = new RoomModel();
    room.join(alice);
    expect(events(room.addTrack(camera(T1, "alice"), true))).toEqual([["trackStarted", "alice"]]);
    expect(events(room.addTrack(camera(T2, "alice"), false))).toEqual([["trackStarted", undefined]]);
    expect(room.addTrack(camera(T2, "alice"), false)).toEqual([]); // told twice
    expect(room.addTrack(camera(T1, "nobody"), false)).toEqual([]); // no such peer
  });

  it("says a track ended: to the others when its owner stopped it, to everyone when it died", () => {
    const room = new RoomModel();
    room.join(alice);
    room.addTrack(camera(T1, "alice"), true);
    room.addTrack(camera(T2, "alice"), true);
    const stopped = room.removeTrack(T1, true);
    expect(stopped).toEqual([{ except: "alice", message: { type: "notification", event: "trackEnded", data: { peerId: "alice", trackId: T1 } } }]);
    expect(events(room.removeTrack(T2, false))).toEqual([["trackEnded", undefined]]);
    expect(room.removeTrack(T2, false)).toEqual([]);
    expect(room.track(T1)).toBeUndefined();
  });

  it("says one peerLeft for a peer and its tracks, and takes it out of the speakers first", () => {
    const room = new RoomModel();
    room.join(alice);
    room.join(bob);
    room.addTrack(camera(T1, "alice"), true);
    room.setSpeaking(["alice", "bob"]);
    const left = room.leave("alice");
    expect(left.map((b) => b.message)).toEqual([
      { type: "notification", event: "speaking", data: { peerIds: ["bob"] } },
      { type: "notification", event: "peerLeft", data: { peerId: "alice" } },
    ]);
    expect(room.track(T1)).toBeUndefined();
    expect(room.leave("alice")).toEqual([]);
    expect(room.snapshot().peers.map((p) => p.id)).toEqual(["bob"]);
  });

  it("says a track is paused or on again only when that changed, and never to its owner", () => {
    const room = new RoomModel();
    room.join(alice);
    room.addTrack(camera(T1, "alice"), true);
    expect(room.setPaused(T1, true)).toEqual([{ except: "alice", message: { type: "notification", event: "trackPaused", data: { trackId: T1, paused: true } } }]);
    expect(room.setPaused(T1, true)).toEqual([]);
    expect(room.track(T1)?.paused).toBe(true);
    expect(events(room.setPaused(T1, false))).toEqual([["trackPaused", "alice"]]);
    expect(room.setPaused(T2, true)).toEqual([]);
  });

  it("sends the whole list of speakers when it changes, without strangers or repeats", () => {
    const room = new RoomModel();
    room.join(alice);
    room.join(bob);
    expect(room.setSpeaking(["bob", "alice", "bob", "ghost"]).map((b) => b.message.data)).toEqual([{ peerIds: ["alice", "bob"] }]);
    expect(room.setSpeaking(["alice", "bob"])).toEqual([]);
    expect(room.setSpeaking([]).map((b) => b.message.data)).toEqual([{ peerIds: [] }]);
    expect(room.setSpeaking([])).toEqual([]);
  });
});

describe("sockets that go quiet, and peers without one", () => {
  const limits = { silentMs: 30_000, graceMs: 15_000 };
  it("drops a socket after three pings of silence, and a peer after the grace time without a socket", () => {
    const peers = [
      { id: "talking", lastHeardAtMs: 95_000, detachedAtMs: undefined, hasSocket: true },
      { id: "silent", lastHeardAtMs: 69_000, detachedAtMs: undefined, hasSocket: true },
      { id: "just-dropped", lastHeardAtMs: 0, detachedAtMs: 90_000, hasSocket: false },
      { id: "long-gone", lastHeardAtMs: 0, detachedAtMs: 85_000, hasSocket: false },
    ];
    expect(overdue(peers, 100_000, limits)).toEqual({ silent: ["silent"], lost: ["long-gone"] });
  });
  it("leaves a peer that got a new socket in time", () => {
    expect(overdue([{ id: "resumed", lastHeardAtMs: 99_000, detachedAtMs: undefined, hasSocket: true }], 100_000, limits)).toEqual({ silent: [], lost: [] });
  });
});

describe("what a token allows", () => {
  const all: Pick<RelayPageClaims, "publish"> = { publish: ["camera", "mic", "game", "game-audio"] };
  it("lets a page publish the sources its token names", () => {
    expect(produceRefusal(all, { kind: "video", source: "camera", origin: "device" })).toBeUndefined();
    expect(produceRefusal(all, { kind: "audio", source: "game-audio", origin: "screen" })).toBeUndefined();
    expect(produceRefusal({ publish: ["mic"] }, { kind: "audio", source: "mic", origin: "device" })).toBeUndefined();
  });
  it("refuses a source the token does not name as forbidden", () => {
    expect(produceRefusal({ publish: [] }, { kind: "video", source: "camera", origin: "device" })?.code).toBe("forbidden");
    expect(produceRefusal({ publish: ["mic"] }, { kind: "video", source: "game", origin: "screen" })?.code).toBe("forbidden");
  });
  it("refuses what no token could allow as invalid", () => {
    expect(produceRefusal(all, { kind: "video", source: "game", origin: "obs" })?.code).toBe("invalid"); // only WHIP is obs
    expect(produceRefusal(all, { kind: "audio", source: "game-audio", origin: "device" })?.code).toBe("invalid"); // a capture card's sound
    expect(produceRefusal(all, { kind: "video", source: "camera", origin: "screen" })?.code).toBe("invalid");
    expect(produceRefusal(all, { kind: "audio", source: "camera", origin: "device" })?.code).toBe("invalid"); // kind and source disagree
  });
  it("lets only a token with watch receive", () => {
    expect(consumeRefusal({ watch: true })).toBeUndefined();
    expect(consumeRefusal({ watch: false })?.code).toBe("forbidden");
  });
});

describe("what the relay knows of a track", () => {
  const h264 = { codecs: [{ mimeType: "video/h264", clockRate: 90000, parameters: { "profile-level-id": "42E01F", "packetization-mode": 1 } }, { mimeType: "video/rtx", clockRate: 90000 }], encodings: [{}, {}] };
  const opus = { codecs: [{ mimeType: "audio/OPUS", clockRate: 48000, channels: 2 }], encodings: [{}] };

  it("reads the codec as the contract writes it", () => {
    expect(codecOf(h264)).toEqual({ mimeType: "video/H264", clockRate: 90000, profileLevelId: "42e01f" });
    expect(codecOf(opus)).toEqual({ mimeType: "audio/opus", clockRate: 48000, channels: 2 });
    expect(codecOf({ codecs: [{ mimeType: "video/rtx", clockRate: 90000 }, { mimeType: "video/H264", clockRate: 90000 }] }).mimeType).toBe("video/H264");
  });

  it("describes a camera by its owner's name, with its layers", () => {
    const { track, facts } = describeTrack({ id: T1, room: ROOM, owner: { peerId: "alice", userId: "alice", name: "Alice" }, source: "camera", origin: "device", label: "ignored", rtpParameters: h264, startedAtMs: 5, run: "1796000000000" });
    expect(track).toEqual({ id: T1, peerId: "alice", source: "camera", origin: "device", label: "Alice", paused: false });
    expect(facts).toEqual({ id: T1, room: ROOM, peerId: "alice", ownerUserId: "alice", ownerName: "Alice", source: "camera", origin: "device", label: "Alice", startedAtMs: 5, codec: { mimeType: "video/H264", clockRate: 90000, profileLevelId: "42e01f" }, simulcastLayers: 2, run: "1796000000000" });
  });

  it("describes a feed from OBS by the token's label, picture and sound", () => {
    const owner = { peerId: "feed:alice:f", userId: "alice", name: "Alice" };
    const base = { room: ROOM, owner, origin: "obs" as const, label: "Switch", startedAtMs: 5, run: "1796000000000" };
    expect(describeTrack({ ...base, id: T1, source: "game", rtpParameters: h264 }).track).toMatchObject({ feed: "Switch", label: "Switch", peerId: "feed:alice:f" });
    expect(describeTrack({ ...base, id: T2, source: "game-audio", rtpParameters: opus }).facts).toMatchObject({ feed: "Switch", label: "Switch audio", ownerUserId: "alice", simulcastLayers: 1 });
    expect(describeTrack({ ...base, id: T1, source: "game", origin: "screen", rtpParameters: h264 }).track.label).toBe("Alice's screen");
  });

  it("writes a manifest, with the first and latest packet only once there is one", () => {
    const { facts } = describeTrack({ id: T1, room: ROOM, owner: { peerId: "alice", userId: "alice", name: "Alice" }, source: "mic", origin: "device", rtpParameters: opus, startedAtMs: 5, run: "1796000000000" });
    const empty = trackManifest({ facts, logPort: 5002, logged: { payloadType: 100, ssrc: undefined }, counters: { startedAtMicros: undefined, endedAtMicros: undefined, packets: 0, lostPackets: 0, latePackets: 0 }, ended: false });
    expect(empty).toEqual({ version: 1, track: facts, logPort: 5002, logged: { payloadType: 100 }, ended: false, packets: 0, lostPackets: 0, latePackets: 0 });
    const done = trackManifest({ facts, logPort: 5002, logged: { payloadType: 100, ssrc: 77 }, counters: { startedAtMicros: 10, endedAtMicros: 20, packets: 3, lostPackets: 1, latePackets: 2 }, ended: true });
    expect(done).toMatchObject({ logged: { payloadType: 100, ssrc: 77 }, startedAtMicros: 10, endedAtMicros: 20, ended: true, packets: 3, lostPackets: 1, latePackets: 2 });
  });

  it("finds the feed in a feed's peer id, also when the user id has a colon", () => {
    expect(feedOfPeerId("feed:alice:1234")).toEqual({ userId: "alice", feedId: "1234" });
    expect(feedOfPeerId("feed:discord:42:1234")).toEqual({ userId: "discord:42", feedId: "1234" });
    expect(feedOfPeerId("alice")).toBeUndefined();
    expect(feedOfPeerId("feed:alice")).toBeUndefined();
  });

  // The first joined night's camera files opened at 320x180 and changed size a
  // second in, and the site took the camera for a 320x180 one (D45).
  it("logs a camera sent in two sizes from its full size on, and a track in one size from its first packet", () => {
    const single = new FullSizeGate(1, 1000);
    expect(single.passes(1000)).toEqual({ logged: true, gaveUp: false });

    const camera = new FullSizeGate(2, 1000);
    camera.layer(undefined);
    expect(camera.passes(1100).logged).toBe(false);
    camera.layer(0); // the small copy is flowing
    expect(camera.passes(1500).logged).toBe(false);
    camera.layer(1); // mediasoup says this before the full copy's keyframe
    expect(camera.passes(1600)).toEqual({ logged: true, gaveUp: false });
    camera.layer(0); // a publisher that later drops its full size is still recorded
    expect(camera.passes(9000).logged).toBe(true);
  });

  it("stops waiting for a full size that never comes, once, so the caller can ask for a keyframe", () => {
    const camera = new FullSizeGate(2, 1000);
    camera.layer(0);
    expect(camera.passes(1000 + FULL_SIZE_WAIT_MS - 1)).toEqual({ logged: false, gaveUp: false });
    expect(camera.passes(1000 + FULL_SIZE_WAIT_MS)).toEqual({ logged: false, gaveUp: true });
    expect(camera.passes(1000 + FULL_SIZE_WAIT_MS + 1)).toEqual({ logged: true, gaveUp: false });
  });
});

describe("what comes in over the socket and over HTTP", () => {
  it("reads a well-formed request", () => {
    expect(readIncoming(JSON.stringify({ type: "request", id: 3, method: "ping", data: {} }))).toEqual({ kind: "request", request: { type: "request", id: 3, method: "ping", data: {} } });
  });
  it("refuses a request that is not well formed, with its id", () => {
    expect(readIncoming(JSON.stringify({ type: "request", id: 4, method: "produce", data: { kind: "smell" } }))).toMatchObject({ kind: "refuse", id: 4 });
    expect(readIncoming(JSON.stringify({ type: "request", id: 5, method: "fly", data: {} }))).toMatchObject({ kind: "refuse", id: 5 });
    expect(readIncoming(JSON.stringify({ type: "request", id: 6, method: "pauseTrack", data: { trackId: "not-a-uuid" } }))).toMatchObject({ kind: "refuse", id: 6 });
  });
  it("ignores what is not a request at all", () => {
    expect(readIncoming("not json")).toEqual({ kind: "ignore" });
    expect(readIncoming(JSON.stringify({ type: "response", id: 1, ok: true, data: {} }))).toEqual({ kind: "ignore" });
    expect(readIncoming(JSON.stringify({ type: "request", method: "ping", data: {} }))).toEqual({ kind: "ignore" });
  });
  it("shapes answers as the contract has them", () => {
    expect(responseOk(1, { a: 1 })).toEqual({ type: "response", id: 1, ok: true, data: { a: 1 } });
    expect(responseError(2, "forbidden", "no")).toEqual({ type: "response", id: 2, ok: false, error: { code: "forbidden", message: "no" } });
  });

  it("takes a command's path apart", () => {
    expect(parseRoomPath(`/v1/rooms/${ROOM}`)).toEqual({ room: ROOM, rest: "" });
    expect(parseRoomPath(`/v1/rooms/${ROOM}/close`)).toEqual({ room: ROOM, rest: "close" });
    expect(parseRoomPath(`/v1/rooms/${ROOM}/files`)).toEqual({ room: ROOM, rest: "files" });
    expect(parseRoomPath(`/v1/rooms/${ROOM}/peers/feed%3Aalice%3A1234`)).toEqual({ room: ROOM, rest: "peer", peer: "feed:alice:1234" });
    expect(parseRoomPath(`/v1/rooms/${ROOM}/peers/a%2Fb`)).toEqual({ room: ROOM, rest: "peer", peer: "a/b" });
    expect(parseRoomPath(`/v1/rooms/${ROOM}/peers/`)).toBeUndefined();
    expect(parseRoomPath(`/v1/rooms/${ROOM}/open`)).toBeUndefined();
    expect(parseRoomPath(`/v1/rooms/${ROOM}/peers/%E0%A4%A`)).toBeUndefined();
    expect(parseRoomPath("/v1/rooms")).toBeUndefined();
  });
});

describe("the settings", () => {
  const good = {
    RELAY_SECRET: "s".repeat(32),
    RELAY_API_URL: "http://api:3000/",
    RELAY_S3_ENDPOINT: "http://minio:9000",
    RELAY_S3_BUCKET: "media",
    RELAY_S3_ACCESS_KEY: "key",
    RELAY_S3_SECRET_KEY: "secret",
  };
  it("reads the contract's variables, with its defaults", () => {
    const parsed = parseConfig(good);
    expect(parsed.ok && parsed.config).toMatchObject({ apiUrl: "http://api:3000", httpPort: 8787, mediaPort: 44444, listenIps: ["127.0.0.1"], announcedAddress: undefined, s3: { region: "us-east-1", bucket: "media" }, liveRecorder: true, debug: false });
    const set = parseConfig({ ...good, RELAY_HTTP_PORT: "9000", RELAY_MEDIA_PORT: "40000", RELAY_LISTEN_IPS: "0.0.0.0, 10.0.0.2", RELAY_ANNOUNCED_ADDRESS: "203.0.113.5", RELAY_S3_REGION: "nyc3", RELAY_RECORDER: "off" });
    expect(set.ok && set.config).toMatchObject({ httpPort: 9000, mediaPort: 40000, listenIps: ["0.0.0.0", "10.0.0.2"], announcedAddress: "203.0.113.5", s3: { region: "nyc3" }, liveRecorder: false });
  });
  it("says everything that is wrong at once, and never starts on a short secret", () => {
    const parsed = parseConfig({ RELAY_SECRET: "short", RELAY_HTTP_PORT: "http", RELAY_LISTEN_IPS: "0.0.0.0" });
    expect(parsed.ok).toBe(false);
    const problems = parsed.ok ? [] : parsed.problems;
    expect(problems.some((p) => p.includes("RELAY_SECRET"))).toBe(true);
    expect(problems.some((p) => p.includes("RELAY_API_URL"))).toBe(true);
    expect(problems.some((p) => p.includes("RELAY_HTTP_PORT"))).toBe(true);
    expect(problems.some((p) => p.includes("RELAY_ANNOUNCED_ADDRESS"))).toBe(true);
    expect(problems.some((p) => p.includes("RELAY_S3_BUCKET"))).toBe(true);
    expect(problems.join(" ")).not.toContain("short");
  });
});
