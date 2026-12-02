// The relay with a real mediasoup worker and nothing else real: storage in
// memory, no recorder, callbacks collected. No media flows; this is the
// signalling, the peers' lives and the rooms' lives.
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Id, type RelayCallback, type RelayRequest, type RelayServerMessage, type RelaySource, relayKeys, signRelayToken } from "@smash-clips/core";
import { CallbackQueue } from "../src/callbacks.ts";
import type { Config } from "../src/config.ts";
import { type Connection, Relay, RequestError } from "../src/relay.ts";
import type { Storage } from "../src/s3.ts";

const SECRET = "a-secret-of-at-least-thirty-two-characters";
const FEED = Id.make("77777777-7777-4777-8777-777777777777");
let roomNumber = 0;
const newRoom = () => Id.make(`${String(++roomNumber).padStart(8, "0")}-0000-4000-8000-000000000000`);

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const store = new Map<string, Buffer>();
const storage: Storage = {
  put: async (key, body) => void store.set(key, Buffer.from(body)),
  get: async (key) => store.get(key) ?? Promise.reject(new Error(`no ${key}`)),
  getIfThere: async (key) => store.get(key),
  list: async (prefix) => [...store.keys()].filter((key) => key.startsWith(prefix)).sort().map((key) => ({ key, size: store.get(key)!.length })),
  multipart: async () => Promise.reject(new Error("not used")),
  abortUploads: async () => 0,
};
const told: RelayCallback[] = [];
let relay: Relay;

beforeAll(async () => {
  const config: Config = {
    secret: SECRET,
    apiUrl: "http://api.invalid",
    httpPort: 0,
    mediaPort: await freePort(),
    listenIps: ["127.0.0.1"],
    announcedAddress: undefined,
    s3: { endpoint: "", region: "", bucket: "", accessKey: "", secretKey: "" },
    spoolDir: "",
    liveRecorder: false,
    recorderCommand: undefined,
    recorderBasePort: 47000,
    debug: false,
  };
  const callbacks = new CallbackQueue(async (callback) => (told.push(callback), 204), () => {});
  relay = await Relay.start(config, { storage, callbacks, recorder: undefined, onWorkerDied: () => {} });
});
afterAll(() => relay.shutdown());

/** A page's socket, as signal.ts would make it: what was sent to it, and whether the relay closed it. */
const socket = () => {
  const sent: RelayServerMessage[] = [];
  const state = { closed: false };
  const conn: Connection = { send: (message) => void sent.push(message), close: () => void (state.closed = true), lastHeardAtMs: Date.now() };
  let id = 0;
  const ask = async (method: RelayRequest["method"], data: Record<string, unknown> = {}) => {
    const { data: answer, after } = await relay.handle(conn, { type: "request", id: ++id, method, data } as RelayRequest);
    after?.();
    return answer as any;
  };
  const refused = (method: RelayRequest["method"], data: Record<string, unknown> = {}) =>
    ask(method, data).then(
      () => "accepted",
      (error) => (error instanceof RequestError ? error.code : `threw ${String(error)}`),
    );
  const events = () => sent.filter((m) => m.type === "notification").map((m) => (m.type === "notification" ? m.event : ""));
  const notifications = (event: string) => sent.filter((m): m is Extract<RelayServerMessage, { type: "notification" }> => m.type === "notification" && m.event === event);
  return { conn, sent, state, ask, refused, events, notifications };
};
const token = (room: string, user: string, options: { publish?: RelaySource[]; watch?: boolean; life?: number } = {}) =>
  signRelayToken(SECRET, { kind: "page", room, userId: user, name: user.toUpperCase(), publish: options.publish ?? ["camera", "mic"], watch: options.watch ?? true }, Date.now(), options.life);
const joined = async (room: string, user: string, options: Parameters<typeof token>[2] = {}) => {
  const s = socket();
  const answer = await s.ask("join", { version: 1, token: await token(room, user, options) });
  return { ...s, answer };
};
const settled = () => new Promise((r) => setTimeout(r, 20));

describe("rooms", () => {
  it("tells the API it started, and puts its clock in the health answer", () => {
    expect(told[0]).toMatchObject({ event: "relay-started", id: `relay:${relay.run}:started`, run: relay.run });
    const health = relay.health();
    expect(health).toMatchObject({ version: 1, run: relay.run, recorder: "off" });
    expect(Math.abs(health.nowMs - Date.now())).toBeLessThan(1000);
  });

  it("are opened only by the API, once", async () => {
    const room = newRoom();
    expect(await socket().refused("join", { version: 1, token: await token(room, "alice") })).toBe("no-room");
    expect(relay.roomState(room)).toBeUndefined();
    const opened = await relay.openRoom(room);
    expect(opened).toMatchObject({ status: 200, state: { room, run: relay.run, state: "open", peers: [], tracks: [] } });
    const again = await relay.openRoom(room);
    expect(again.status === 200 && opened.status === 200 && again.state.openedAtMs === opened.state.openedAtMs).toBe(true);
    expect(relay.listRooms().rooms.map((r) => r.room)).toContain(room);
  });

  it("cannot be opened once finished, and 503 says storage could not be asked", async () => {
    const finished = newRoom();
    store.set(relayKeys.recorded(finished), Buffer.from("{}"));
    expect((await relay.openRoom(finished)).status).toBe(409);
    const original = storage.getIfThere;
    storage.getIfThere = () => Promise.reject(new Error("down"));
    expect((await relay.openRoom(newRoom())).status).toBe(503);
    storage.getIfThere = original;
  });
});

describe("joining", () => {
  it("refuses what the contract says to refuse, with its codes", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const good = await token(room, "alice");
    expect(await socket().refused("ping")).toBe("not-joined");
    expect(await socket().refused("join", { version: 2, token: good })).toBe("version");
    expect(await socket().refused("join", { version: 1 })).toBe("invalid");
    expect(await socket().refused("join", { version: 1, token: good, resume: "x" })).toBe("invalid");
    expect(await socket().refused("join", { version: 1, token: `${good}x` })).toBe("unauthorized");
    expect(await socket().refused("join", { version: 1, token: await token(room, "alice", { life: -1 }) })).toBe("expired");
    expect(await socket().refused("join", { version: 1, token: await signRelayToken(SECRET, { kind: "whip", room, userId: "alice", name: "A", feedId: FEED, label: "x" }, Date.now()) })).toBe("unauthorized");
    expect(await socket().refused("join", { version: 1, resume: "never-issued" })).toBe("unauthorized");
    const alice = await joined(room, "alice");
    expect(await alice.refused("join", { version: 1, token: good })).toBe("not-joined");
  });

  it("answers with the room as it is, the joining peer included, and tells the others", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const alice = await joined(room, "alice", { publish: ["camera"], watch: false });
    expect(alice.answer).toMatchObject({ peerId: "alice", publish: ["camera"], watch: false, room: { peers: [{ id: "alice", userId: "alice", name: "ALICE", kind: "person", tracks: [] }], speaking: [] } });
    expect(typeof alice.answer.resume === "string" && alice.answer.resume.length >= 32).toBe(true);
    expect(alice.answer.routerRtpCapabilities.codecs.map((c: any) => c.mimeType)).toContain("video/H264");
    const bob = await joined(room, "bob");
    expect(bob.answer.room.peers.map((p: any) => p.id)).toEqual(["alice", "bob"]);
    expect(alice.notifications("peerJoined").map((n) => n.data)).toEqual([{ peer: { id: "bob", userId: "bob", name: "BOB", kind: "person", tracks: [] } }]);
    expect(bob.events()).toEqual([]);
    expect(relay.roomState(room)!.peers.map((p) => p.id)).toEqual(["alice", "bob"]);
  });

  it("holds a token to what it allows before anything else is looked at", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const watcher = await joined(room, "carol", { publish: [], watch: false });
    const produce = { transportId: "none", kind: "video", rtpParameters: {}, source: "camera", origin: "device" };
    expect(await watcher.refused("produce", produce)).toBe("forbidden");
    expect(await watcher.refused("produce", { ...produce, origin: "obs", source: "game" })).toBe("invalid");
    expect(await watcher.refused("consume", { transportId: "none", trackId: FEED, rtpCapabilities: {} })).toBe("forbidden");
    const alice = await joined(room, "alice");
    expect(await alice.refused("produce", produce)).toBe("not-found"); // allowed, but there is no such transport
    expect(await alice.refused("consume", { transportId: "none", trackId: FEED, rtpCapabilities: {} })).toBe("not-found");
    expect(await alice.refused("closeConsumer", { consumerId: "none" })).toBe("not-found");
    const made = await alice.ask("createTransport", { direction: "recv" });
    expect(made.iceCandidates.length).toBeGreaterThan(0);
    expect(await alice.refused("produce", { ...produce, transportId: made.transportId })).toBe("invalid"); // a receiving transport
    expect(await alice.ask("restartIce", { transportId: made.transportId })).toHaveProperty("iceParameters");
  });
});

describe("a peer's life", () => {
  it("survives its socket: a resume gives a fresh snapshot with itself in it, and nobody is told anything", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const bob = await joined(room, "bob");
    const alice = await joined(room, "alice");
    relay.socketClosed(alice.conn);
    const back = socket();
    const answer = await back.ask("join", { version: 1, resume: alice.answer.resume });
    expect(answer).toMatchObject({ peerId: "alice", resume: alice.answer.resume, publish: ["camera", "mic"], watch: true });
    expect(answer.room.peers.map((p: any) => p.id)).toEqual(["bob", "alice"]);
    expect(bob.events()).toEqual(["peerJoined"]);
    expect(await back.ask("ping")).toEqual({});
    // The key also takes over from a socket the relay had not yet noticed was dead; that socket is closed.
    const third = socket();
    await third.ask("join", { version: 1, resume: alice.answer.resume });
    expect(back.state.closed).toBe(true);
    expect(await back.refused("ping")).toBe("not-joined");
  });

  it("ends at once on leave, also when the socket closes right behind it", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const bob = await joined(room, "bob");
    const alice = await joined(room, "alice");
    await alice.ask("leave"); // signal.ts runs what the page sent before it handles the close
    relay.socketClosed(alice.conn);
    expect(alice.state.closed).toBe(true);
    expect(bob.notifications("peerLeft").map((n) => n.data)).toEqual([{ peerId: "alice" }]);
    expect(relay.roomState(room)!.peers.map((p) => p.id)).toEqual(["bob"]);
    expect(await socket().refused("join", { version: 1, resume: alice.answer.resume })).toBe("unauthorized");
  });

  it("gives way to a second join by the same user", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const bob = await joined(room, "bob");
    const first = await joined(room, "alice");
    const second = await joined(room, "alice");
    expect(first.notifications("ended").map((n) => n.data)).toEqual([{ reason: "elsewhere" }]);
    expect(first.state.closed).toBe(true);
    expect(bob.events()).toEqual(["peerJoined", "peerLeft", "peerJoined"]);
    expect(second.answer.room.peers.map((p: any) => p.id)).toEqual(["bob", "alice"]);
    expect(second.answer.resume).not.toBe(first.answer.resume);
    expect(await socket().refused("join", { version: 1, resume: first.answer.resume })).toBe("unauthorized");
  });

  it("can be ended by the API, and the room's emptying is reported each time", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const alice = await joined(room, "alice");
    relay.removePeer(room, "alice");
    relay.removePeer(room, "nobody");
    expect(alice.notifications("ended").map((n) => n.data)).toEqual([{ reason: "removed" }]);
    expect(alice.state.closed).toBe(true);
    await settled();
    const emptied = told.filter((c) => c.event === "room-emptied" && c.room === room);
    expect(emptied).toHaveLength(1);
    expect(emptied[0]!.id).toBe(`room:${room}:emptied:${emptied[0]!.event === "room-emptied" ? emptied[0]!.emptiedAtMs : 0}`);
    expect(relay.roomState(room)).toMatchObject({ state: "open", peers: [] });
    const again = await joined(room, "alice");
    await again.ask("leave");
    await settled();
    expect(told.filter((c) => c.event === "room-emptied" && c.room === room)).toHaveLength(2);
  });
});

describe("closing a room", () => {
  it("tells everyone, finishes from the bucket, and answers a later resume with no-room", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const alice = await joined(room, "alice");
    const away = await joined(room, "bob");
    relay.socketClosed(away.conn); // bob's network is down when the night ends
    expect(relay.closeRoom(room)).toMatchObject({ room, state: "closing" });
    expect(relay.closeRoom(room).state).toBe("closing"); // twice: nothing starts twice
    expect((await relay.openRoom(room)).status).toBe(409);
    expect(alice.notifications("ended").map((n) => n.data)).toEqual([{ reason: "closed" }]);
    expect(alice.state.closed).toBe(true);
    // The night is over, which is not the same as "ask for a new token".
    expect(await socket().refused("join", { version: 1, resume: away.answer.resume })).toBe("no-room");
    expect(await socket().refused("join", { version: 1, resume: alice.answer.resume })).toBe("no-room");
    expect(await socket().refused("join", { version: 1, token: await token(room, "alice") })).toBe("no-room");
    await settled();
    const closed = told.filter((c) => c.event === "room-closed" && c.room === room);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ id: `room:${room}:closed`, run: relay.run, recorded: [], unrecorded: [] });
    expect(JSON.parse(store.get(relayKeys.recorded(room))!.toString())).toEqual(closed[0]);
    expect(told.some((c) => c.event === "room-emptied" && c.room === room)).toBe(false);
    expect(relay.roomState(room)).toBeUndefined();
    expect((await relay.openRoom(room)).status).toBe(409);
    // Closed again: the same fact is sent again, from the record.
    relay.closeRoom(room);
    await settled();
    expect(told.filter((c) => c.event === "room-closed" && c.room === room)).toHaveLength(2);
  });

  it("finishes a room this run never had", async () => {
    const room = newRoom();
    expect(relay.closeRoom(room)).toMatchObject({ room, state: "closing", peers: [], tracks: [] });
    await settled();
    expect(told.filter((c) => c.event === "room-closed" && c.room === room)).toHaveLength(1);
  });
});

describe("WHIP's answers before any media", () => {
  const whip = (room: string, feedId = FEED) => signRelayToken(SECRET, { kind: "whip", room, userId: "alice", name: "Alice", feedId, label: "Switch" }, Date.now());
  const offer = "v=0\r\na=ice-ufrag:a\r\na=ice-pwd:b\r\na=fingerprint:sha-256 AA\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=rtpmap:96 VP8/90000\r\n";

  it("401 without a good stream key, 404 for a room that is not open, 400 for an offer it cannot take, 403 for a removed feed", async () => {
    const room = newRoom();
    expect((await relay.whipPost(undefined, offer, undefined)).status).toBe(401);
    expect((await relay.whipPost(`Bearer ${await token(room, "alice")}`, offer, undefined)).status).toBe(401);
    expect((await relay.whipPost(`Bearer ${await whip(room)}`, offer, undefined)).status).toBe(404);
    await relay.openRoom(room);
    expect((await relay.whipPost(`Bearer ${await whip(room)}`, offer, undefined)).status).toBe(400);
    expect((await relay.whipPost(`Bearer ${await whip(room)}`, "nonsense", undefined)).status).toBe(400);
    expect(relay.roomState(room)!.peers).toEqual([]); // a refused offer leaves no peer behind
    relay.removePeer(room, `feed:alice:${FEED}`);
    expect((await relay.whipPost(`Bearer ${await whip(room)}`, offer, undefined)).status).toBe(403);
    const other = Id.make("88888888-8888-4888-8888-888888888888");
    expect((await relay.whipPost(`Bearer ${await whip(room, other)}`, offer, undefined)).status).toBe(400); // another feed is not refused
    expect((await relay.whipDelete(`Bearer ${await whip(room)}`, "gone")).status).toBe(200);
    expect((await relay.whipDelete(undefined, "gone")).status).toBe(401);
  });

  // ffmpeg's WHIP output declares x264's baseline as plain baseline (42001f),
  // where OBS and browsers say constrained baseline (42e01f). The first joined
  // run refused it: the router had no codec for that profile (D45).
  const ffmpegOffer = (profile: string) =>
    [
      "v=0",
      "o=FFmpeg 4489045141692799359 2 IN IP4 127.0.0.1",
      "s=FFmpegPublishSession",
      "t=0 0",
      "a=group:BUNDLE 0 1",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "c=IN IP4 0.0.0.0",
      "a=ice-ufrag:1d79b4aa",
      "a=ice-pwd:84c050a62be5ac8b2de36fa75bdaf049",
      "a=fingerprint:sha-256 B4:AC:60:6D:F5:DF:6C:0B:16:04:9D:B3:D5:79:86:FB:81:4E:B0:4D:CF:9A:57:19:18:73:B0:5D:4F:12:C6:99",
      "a=setup:passive",
      "a=mid:0",
      "a=sendonly",
      "a=rtcp-mux",
      "a=rtpmap:111 opus/48000/2",
      "a=ssrc:461072690 cname:FFmpeg",
      "m=video 9 UDP/TLS/RTP/SAVPF 106 105",
      "c=IN IP4 0.0.0.0",
      "a=ice-ufrag:1d79b4aa",
      "a=ice-pwd:84c050a62be5ac8b2de36fa75bdaf049",
      "a=fingerprint:sha-256 B4:AC:60:6D:F5:DF:6C:0B:16:04:9D:B3:D5:79:86:FB:81:4E:B0:4D:CF:9A:57:19:18:73:B0:5D:4F:12:C6:99",
      "a=setup:passive",
      "a=mid:1",
      "a=sendonly",
      "a=rtcp-mux",
      "a=rtcp-rsize",
      "a=rtpmap:106 H264/90000",
      `a=fmtp:106 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`,
      "a=rtcp-fb:106 nack",
      "a=rtpmap:105 rtx/90000",
      "a=fmtp:105 apt=106",
      "a=ssrc-group:FID 461072691 461072692",
      "a=ssrc:461072691 cname:FFmpeg",
      "a=ssrc:461072692 cname:FFmpeg",
      "",
    ].join("\r\n");

  it.each(["42001f", "42e01f", "4d001f", "64001f", "640032"])("takes a feed that declares H.264 profile %s, picture and sound", async (profile) => {
    const room = newRoom();
    await relay.openRoom(room);
    const answer = await relay.whipPost(`Bearer ${await whip(room)}`, ffmpegOffer(profile), "127.0.0.1");
    expect(answer.status).toBe(201);
    expect(relay.roomState(room)!.tracks.map(({ track }) => `${track.source}/${track.origin} ${track.label}`).sort()).toEqual(["game-audio/obs Switch audio", "game/obs Switch"]);
    relay.closeRoom(room);
  });
});

describe("a local reader of a track (D47)", () => {
  const h264 = {
    codecs: [{ mimeType: "video/H264", payloadType: 102, clockRate: 90000, parameters: { "packetization-mode": 1, "profile-level-id": "42e01f", "level-asymmetry-allowed": 1 }, rtcpFeedback: [] }],
    encodings: [{ ssrc: 11111111 }],
    headerExtensions: [],
    rtcp: { cname: "reader-test" },
  };

  it("gets a copy of a live track at a local port, the same answer twice, until the track ends", async () => {
    const room = newRoom();
    await relay.openRoom(room);
    const alice = await joined(room, "alice", { publish: ["game"] });
    const sending = await alice.ask("createTransport", { direction: "send" });
    const { track: { id: trackId } } = await alice.ask("produce", { transportId: sending.transportId, kind: "video", rtpParameters: h264, source: "game", origin: "device", label: "Switch" });
    const port = await freePort();

    expect(await relay.setReader(room, FEED, { port })).toMatchObject({ status: 404 });
    expect(await relay.setReader(newRoom(), trackId, { port })).toMatchObject({ status: 404 });
    const first = await relay.setReader(room, trackId, { port, keyframeEveryMs: 1000 });
    expect(first).toMatchObject({ status: 200, reader: { trackId, port, kind: "video", mimeType: "video/H264", clockRate: 90000 } });
    expect(await relay.setReader(room, trackId, { port })).toEqual(first);
    // Another port moves the copy; the old one is closed.
    const other = await freePort();
    expect(await relay.setReader(room, trackId, { port: other })).toMatchObject({ status: 200, reader: { port: other } });

    await alice.ask("closeTrack", { trackId });
    await settled();
    expect(await relay.setReader(room, trackId, { port })).toMatchObject({ status: 404 });
    // Removing what is not there is fine.
    relay.removeReader(room, trackId);
  });
});
