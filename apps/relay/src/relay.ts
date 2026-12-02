// The relay itself: rooms on mediasoup, the peers in them, their tracks and
// both recorders' wiring. Everything the contract (packages/core/src/relay.ts)
// asks of the relay ends up in a method here; the HTTP and WebSocket fronts
// (http.ts, signal.ts) only decode, check signatures and call in.
//
// The rules live in plain functions elsewhere (room.ts, tracks.ts, sdp.ts,
// callbacks.ts, packets.ts); this file holds the mediasoup objects and does
// what those functions say.
import { randomBytes } from "node:crypto";
import * as Schema from "effect/Schema";
import * as mediasoup from "mediasoup";
import type { types } from "mediasoup";
import {
  Id,
  RELAY_PEER_GRACE_SECONDS,
  RELAY_PING_SECONDS,
  RELAY_PROTOCOL_VERSION,
  type RelayCallback,
  type RelayEndedReason,
  type RelayErrorCode,
  relayEventIds,
  type RelayHealth,
  relayKeys,
  type RelayPageClaims,
  type RelayReader,
  type RelayReaderRequest,
  relayPeerId,
  type RelayRequest,
  type RelayRoomList,
  type RelayRoomState,
  relayRunAt,
  type RelayServerMessage,
  type RelaySource,
  type RelayOrigin,
  type RelayTrackEndReason,
  type RelayTrackFacts,
  relayTrackStorage,
  type RelayTrackStorage,
  type RelayWhipClaims,
  verifyRelayToken,
  whipResourcePath,
} from "@smash-clips/core";
import type { CallbackQueue } from "./callbacks.ts";
import type { Config } from "./config.ts";
import { gstFileSink } from "./convert.ts";
import { finishRoom, readRecorded } from "./finish.ts";
import type { LiveRecorder } from "./liveRecorder.ts";
import { GapWatcher, nowMicros, PacketLog } from "./packetLog.ts";
import { type Broadcast, overdue, RoomModel } from "./room.ts";
import type { Storage } from "./s3.ts";
import { accept, buildAnswer, dtlsRoles, parseOffer, produceParameters } from "./sdp.ts";
import { consumeRefusal, describeTrack, feedOfPeerId, FullSizeGate, produceRefusal, type TrackCounters, trackManifest } from "./tracks.ts";

/** A refused request: what the page is told. */
export class RequestError extends Error {
  readonly code: RelayErrorCode;
  constructor(code: RelayErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** One page's socket, as this file sees it. signal.ts makes them. */
export type Connection = {
  send: (message: RelayServerMessage) => void;
  /** Closes the socket. The relay is not told again (`socketClosed` is for sockets that close by themselves). */
  close: () => void;
  lastHeardAtMs: number;
  /** Set once the connection has joined. */
  binding?: { room: Room; peer: Peer } | undefined;
};

type Track = {
  id: Id;
  facts: RelayTrackFacts;
  storage: RelayTrackStorage;
  peer: Peer;
  producer: types.Producer;
  /** The track's made-up port in the packet log. */
  logPort: number;
  logged: { payloadType: number; ssrc?: number | undefined };
  counters: TrackCounters;
  gaps: GapWatcher;
  closers: (() => void)[];
  ended: boolean;
  /** RTP bytes of this track in the packet log, for the measurements. */
  loggedBytes: number;
};

type Peer = {
  id: string;
  userId: string;
  name: string;
  kind: "person" | "feed";
  /** A person's token; undefined for a feed. */
  claims: RelayPageClaims | undefined;
  resumeKey: string | undefined;
  whipResource: string | undefined;
  conn: Connection | undefined;
  detachedAtMs: number | undefined;
  transports: Map<string, types.WebRtcTransport>;
  consumers: Map<string, types.Consumer>;
  tracks: Map<string, Track>;
  gone: boolean;
};

type Room = {
  id: Id;
  state: "open" | "closing";
  openedAtMs: number;
  /** Absent for a room this run never had open (it is being finished from the bucket). */
  media: { router: types.Router; tap: types.DirectTransport; audioLevels: types.AudioLevelObserver; log: PacketLog } | undefined;
  model: RoomModel;
  peers: Map<string, Peer>;
  tracks: Map<string, Track>;
  /** Feeds the API removed: their stream keys are refused until the room closes. */
  removedFeeds: Set<string>;
  /** Uploads and recorder work that a close must wait for. */
  work: Set<Promise<unknown>>;
};

// H.264 only for video, so that recordings never need re-encoding. Four
// profiles, because a publisher's profile must match one exactly: browsers and
// OBS declare constrained baseline (42e0), ffmpeg's WHIP output declares plain
// baseline (4200) for the same x264 stream, and x264's own defaults are main
// and high. Constrained baseline stays first: it is what a browser is asked
// to send.
const h264 = (profile: string): types.RouterRtpCodecCapability => ({
  kind: "video",
  mimeType: "video/H264",
  clockRate: 90000,
  parameters: { "packetization-mode": 1, "profile-level-id": profile, "level-asymmetry-allowed": 1 },
});
export const MEDIA_CODECS: types.RouterRtpCodecCapability[] = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  h264("42e01f"),
  h264("4d001f"),
  h264("64001f"),
  h264("42001f"),
];

// A copy of a track sent to another process on this machine. mediasoup would
// otherwise estimate the "link" (default on, starting at 600 kbit/s), hear no
// feedback from GStreamer, and step a simulcast camera down to its smallest
// layer and then to nothing.
const LOCAL_COPY: types.PlainTransportOptions = { listenInfo: { protocol: "udp", ip: "127.0.0.1" }, rtcpMux: false, comedia: false, enableBwe: false };

/** How often the live copy asks the publisher for a keyframe: a live reader of a game feed gets about one a second; a camera's pieces can start every two. */
const KEYFRAME_EVERY_MS = { game: 1000, camera: 2000 } as const;
const MANIFEST_EVERY_MS = 30_000;
/** How long a closed room's resume keys are remembered, so that a page that was away is told the night is over. */
const CLOSED_KEY_MEMORY_MS = 6 * 60 * 60 * 1000;
/** A publisher that vanishes is noticed when ICE consent runs out. */
const ICE_CONSENT_SECONDS = 10;

const isId = Schema.is(Id);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A copy of one track sent to a program on this machine (the game detector). */
type Reader = { port: number; answer: RelayReader; ready: Promise<void>; close: () => void };

export type WhipAnswer = { status: number; headers?: Record<string, string>; body?: string };

export class Relay {
  readonly startedAtMs: number;
  readonly run: string;
  private rooms = new Map<string, Room>();
  /** Rooms known to be finished (their `recorded.json` exists). */
  private finished = new Set<string>();
  private resumeKeys = new Map<string, { room: Room; peer: Peer }>();
  private whipResources = new Map<string, { room: Room; peer: Peer }>();
  /** Resume keys of peers whose room was closed, and until when each is remembered: such a key is answered `no-room` (the night is over), not `unauthorized`. */
  private closedRoomKeys = new Map<string, number>();
  private nextLogPort = 5000;
  private nextLivePort: number;
  private livePortsInUse = new Set<number>();
  private sweepTimer: NodeJS.Timeout;
  private stopping = false;
  /** Local readers of a track (`relayReaderPath`, D47), by track id: one each, closed with the track. */
  private readers = new Map<string, Reader>();

  private readonly config: Config;
  private readonly worker: types.Worker;
  private readonly webRtcServer: types.WebRtcServer;
  private readonly storage: Storage;
  private readonly callbacks: CallbackQueue;
  private readonly recorder: LiveRecorder | undefined;

  private constructor(config: Config, worker: types.Worker, webRtcServer: types.WebRtcServer, storage: Storage, callbacks: CallbackQueue, recorder: LiveRecorder | undefined, startedAtMs: number) {
    this.config = config;
    this.worker = worker;
    this.webRtcServer = webRtcServer;
    this.storage = storage;
    this.callbacks = callbacks;
    this.recorder = recorder;
    this.startedAtMs = startedAtMs;
    this.run = relayRunAt(startedAtMs);
    this.nextLivePort = config.recorderBasePort;
    this.sweepTimer = setInterval(() => this.sweep(Date.now()), 1000);
  }

  static async start(config: Config, deps: { storage: Storage; callbacks: CallbackQueue; recorder: LiveRecorder | undefined; onWorkerDied: () => void }): Promise<Relay> {
    const startedAtMs = Date.now();
    const worker = await mediasoup.createWorker({ logLevel: "warn" });
    worker.on("died", deps.onWorkerDied);
    // Single-port mode: every WebRTC transport shares one UDP (and TCP) port per address.
    const webRtcServer = await worker.createWebRtcServer({
      listenInfos: config.listenIps.flatMap((ip) =>
        (["udp", "tcp"] as const).map((protocol) => ({ protocol, ip, port: config.mediaPort, ...(config.announcedAddress ? { announcedAddress: config.announcedAddress } : {}) })),
      ),
    });
    const relay = new Relay(config, worker, webRtcServer, deps.storage, deps.callbacks, deps.recorder, startedAtMs);
    relay.tell({ version: RELAY_PROTOCOL_VERSION, id: relayEventIds.relayStarted(relay.run), run: relay.run, event: "relay-started", startedAtMs });
    return relay;
  }

  // ---- small helpers ------------------------------------------------------------

  private tell(callback: RelayCallback) {
    if (!this.stopping) this.callbacks.push(callback);
  }

  private broadcast(room: Room, broadcasts: readonly Broadcast[]) {
    for (const { except, message } of broadcasts) {
      for (const peer of room.peers.values()) if (peer.id !== except && peer.conn) peer.conn.send(message);
    }
  }

  /** Something a close of the room has to wait for. */
  private track<T>(room: Room, work: Promise<T>): Promise<T> {
    room.work.add(work);
    void work.then(
      () => room.work.delete(work),
      () => room.work.delete(work),
    );
    return work;
  }

  private putWithRetries(room: Room, key: string, body: string) {
    const attempt = async () => {
      for (let n = 1; ; n++) {
        try {
          return await this.storage.put(key, body);
        } catch (error) {
          if (n >= 4) return console.error(`relay: could not write ${key}: ${errorText(error)}`);
          await new Promise((r) => setTimeout(r, 500 * 2 ** (n - 1)));
        }
      }
    };
    return this.track(room, attempt());
  }

  private stateOf(room: Room): RelayRoomState {
    return {
      room: room.id,
      run: this.run,
      state: room.state,
      openedAtMs: room.openedAtMs,
      peers: room.model.peers(),
      tracks: [...room.tracks.values()].map((track) => ({ track: track.facts, storage: track.storage })),
    };
  }

  private writeManifest(room: Room, track: Track, ended: boolean) {
    const manifest = trackManifest({ facts: track.facts, logPort: track.logPort, logged: track.logged, counters: { ...track.counters, lostPackets: track.gaps.lost, latePackets: track.gaps.late }, ended });
    return this.putWithRetries(room, track.storage.manifest, JSON.stringify(manifest));
  }

  private livePort(): number {
    for (let tries = 0; tries < 10_000; tries++) {
      const port = this.nextLivePort;
      this.nextLivePort += 2;
      if (this.nextLivePort >= this.config.recorderBasePort + 16_000) this.nextLivePort = this.config.recorderBasePort;
      if (!this.livePortsInUse.has(port)) {
        this.livePortsInUse.add(port);
        return port;
      }
    }
    throw new Error("no free port for the live recorder");
  }

  // ---- commands from the API -------------------------------------------------------

  /** `nowMs` is beyond the contract's fields (readers ignore what they do not know): the relay's clock, so the API can measure how far its own is off. */
  health(): RelayHealth & { nowMs: number } {
    return { nowMs: Date.now(), version: RELAY_PROTOCOL_VERSION, run: this.run, startedAtMs: this.startedAtMs, rooms: this.rooms.size, recorder: this.recorder ? this.recorder.state : "off" };
  }

  listRooms(): RelayRoomList {
    return { run: this.run, rooms: [...this.rooms.values()].map((room) => this.stateOf(room)) };
  }

  roomState(roomId: string): RelayRoomState | undefined {
    const room = this.rooms.get(roomId);
    return room ? this.stateOf(room) : undefined;
  }

  /** `PUT /v1/rooms/<room>`. 200 with the state, 409 for a room that is closing or finished, 503 when storage cannot be asked. */
  async openRoom(roomId: Id): Promise<{ status: 200; state: RelayRoomState } | { status: 409 | 503; message: string }> {
    const existing = this.rooms.get(roomId);
    if (existing) return existing.state === "open" ? { status: 200, state: this.stateOf(existing) } : { status: 409, message: "the room is closing" };
    if (this.finished.has(roomId)) return { status: 409, message: "the room is finished" };
    if (this.stopping) return { status: 503, message: "the relay is stopping" };
    try {
      if (await this.storage.getIfThere(relayKeys.recorded(roomId))) {
        this.finished.add(roomId);
        return { status: 409, message: "the room is finished" };
      }
    } catch (error) {
      console.error(`relay: storage could not be asked about room ${roomId}: ${errorText(error)}`);
      return { status: 503, message: "storage is unavailable" };
    }
    // Two PUTs at once: the first one to get here made the room.
    const raced = this.rooms.get(roomId);
    if (raced) return raced.state === "open" ? { status: 200, state: this.stateOf(raced) } : { status: 409, message: "the room is closing" };

    const router = await this.worker.createRouter({ mediaCodecs: MEDIA_CODECS });
    const tap = await router.createDirectTransport();
    const audioLevels = await router.createAudioLevelObserver({ maxEntries: 8, threshold: -55, interval: 500 });
    const room: Room = {
      id: roomId,
      state: "open",
      openedAtMs: Date.now(),
      media: { router, tap, audioLevels, log: new PacketLog(roomId, this.run, (key, body) => this.storage.put(key, body)) },
      model: new RoomModel(),
      peers: new Map(),
      tracks: new Map(),
      removedFeeds: new Set(),
      work: new Set(),
    };
    audioLevels.on("volumes", (volumes) => {
      const speaking = volumes.map(({ producer }) => room.tracks.get(producer.id)?.peer.id).filter((id): id is string => id !== undefined);
      this.broadcast(room, room.model.setSpeaking(speaking));
    });
    audioLevels.on("silence", () => this.broadcast(room, room.model.setSpeaking([])));
    this.rooms.set(roomId, room);
    console.log(`room ${roomId}: opened`);
    return { status: 200, state: this.stateOf(room) };
  }

  /**
   * `POST /v1/rooms/<room>/close`. Answers at once with the room as `closing`;
   * the files are made in the background and `room-closed` follows. For a room
   * this run does not have, the room is finished from the bucket.
   */
  closeRoom(roomId: Id): RelayRoomState {
    let room = this.rooms.get(roomId);
    if (room?.state === "closing") return this.stateOf(room);
    const closedAtMs = Date.now();
    if (room) room.state = "closing";
    else {
      room = { id: roomId, state: "closing", openedAtMs: closedAtMs, media: undefined, model: new RoomModel(), peers: new Map(), tracks: new Map(), removedFeeds: new Set(), work: new Set() };
      this.rooms.set(roomId, room);
    }
    const answer = this.stateOf(room);
    void this.finish(room, closedAtMs);
    return answer;
  }

  /**
   * `POST /v1/rooms/<room>/files`: makes a room's files again from its
   * packet log, as a close does, whatever `recorded.json` says. 409 for a
   * room that is open; for one whose files are being made already, its
   * state, and nothing new is started.
   */
  remakeFiles(roomId: Id): { status: 202; state: RelayRoomState } | { status: 409; message: string } {
    const existing = this.rooms.get(roomId);
    if (existing?.state === "open") return { status: 409, message: "the room is open: close it, and its files are made" };
    if (existing?.state === "closing") return { status: 202, state: this.stateOf(existing) };
    const now = Date.now();
    const room: Room = { id: roomId, state: "closing", openedAtMs: now, media: undefined, model: new RoomModel(), peers: new Map(), tracks: new Map(), removedFeeds: new Set(), work: new Set() };
    this.rooms.set(roomId, room);
    console.log(`room ${roomId}: making its files again from the packet log`);
    void this.finish(room, now, { again: true });
    return { status: 202, state: this.stateOf(room) };
  }

  private async finish(room: Room, closedAtMs: number, options: { readonly again?: boolean } = {}) {
    try {
      console.log(`room ${room.id}: closing`);
      for (const peer of [...room.peers.values()]) this.dropPeer(room, peer, "room-closed", "closed");
      if (room.media) {
        // The last manifests, the recorder's last pieces, then the log's last piece.
        await Promise.allSettled([...room.work]);
        await room.media.log.close();
        room.media.router.close();
      }
      const closed = await finishRoom(
        { storage: this.storage, openSink: gstFileSink(this.storage), run: this.run, now: Date.now, note: (message) => console.log(`relay: ${message}`) },
        room.id,
        closedAtMs,
        options,
      );
      this.finished.add(room.id);
      this.tell(closed);
      console.log(`room ${room.id}: closed, ${closed.recorded.length} files, ${closed.unrecorded.length} tracks without one`);
    } catch (error) {
      // Nothing is lost: the API sends the close again and the room is finished from the bucket.
      console.error(`room ${room.id}: could not be finished: ${errorText(error)}`);
    } finally {
      this.rooms.delete(room.id);
    }
  }

  /** `DELETE /v1/rooms/<room>/peers/<peer>`. */
  /**
   * Sends a copy of a live track to `127.0.0.1:<port>` (RTCP to the port
   * after it) for a reader on this machine, until the track ends or the
   * reader is removed (`relayReaderPath` in the contract). The same port
   * again changes nothing; another port moves the copy.
   */
  async setReader(roomId: string, trackId: string, request: RelayReaderRequest): Promise<{ status: 200; reader: RelayReader } | { status: 404 | 500; message: string }> {
    const room = this.rooms.get(roomId);
    const track = room?.tracks.get(trackId);
    if (room === undefined || room.state !== "open" || room.media === undefined || track === undefined || track.ended) {
      return { status: 404, message: "that track is not live in that room" };
    }
    const existing = this.readers.get(trackId);
    if (existing !== undefined && existing.port === request.port) {
      await existing.ready;
      return { status: 200, reader: existing.answer };
    }
    existing?.close();
    const video = track.producer.kind === "video";
    let plain: types.PlainTransport | undefined;
    let timer: NodeJS.Timeout | undefined;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      plain?.close();
      if (this.readers.get(trackId) === reader) this.readers.delete(trackId);
      console.log(`room ${roomId}: track ${trackId}: reader on port ${request.port} removed`);
    };
    let answer: RelayReader | undefined;
    const ready = (async () => {
      plain = await room.media!.router.createPlainTransport(LOCAL_COPY);
      await plain.connect({ ip: "127.0.0.1", port: request.port, rtcpPort: request.port + 1 });
      // Without header extensions, as for the recorder: GStreamer's depayloaders have aborted on them.
      const consumer = await plain.consume({ producerId: track.producer.id, rtpCapabilities: { ...room.media!.router.rtpCapabilities, headerExtensions: [] } });
      const codec = consumer.rtpParameters.codecs[0]!;
      answer = {
        trackId: track.id,
        port: request.port,
        kind: video ? "video" : "audio",
        mimeType: codec.mimeType,
        payloadType: codec.payloadType,
        clockRate: codec.clockRate,
        ...(codec.channels === undefined ? {} : { channels: codec.channels }),
        ...(consumer.rtpParameters.encodings?.[0]?.ssrc === undefined ? {} : { ssrc: consumer.rtpParameters.encodings[0].ssrc }),
      };
      if (video) {
        // A reader that decodes keyframes only gets one about every second whatever the publisher would send.
        void consumer.requestKeyFrame().catch(() => {});
        timer = setInterval(() => void consumer.requestKeyFrame().catch(() => {}), request.keyframeEveryMs ?? 1000);
      }
    })();
    const reader: Reader = {
      port: request.port,
      get answer() {
        return answer!;
      },
      ready,
      close,
    };
    this.readers.set(trackId, reader);
    track.closers.push(close);
    try {
      await ready;
    } catch (error) {
      close();
      return { status: 500, message: `the copy could not be set up: ${errorText(error)}` };
    }
    if (closed) return { status: 404, message: "the track ended" };
    console.log(`room ${roomId}: track ${trackId}: a copy goes to a reader on port ${request.port}`);
    return { status: 200, reader: answer! };
  }

  /** Stops a track's copy to its local reader, if it has one. */
  removeReader(roomId: string, trackId: string) {
    const reader = this.readers.get(trackId);
    if (reader !== undefined && this.rooms.get(roomId)?.tracks.has(trackId)) reader.close();
  }

  removePeer(roomId: string, peerId: string) {
    const room = this.rooms.get(roomId);
    if (!room || room.state !== "open") return;
    const feed = feedOfPeerId(peerId);
    if (feed) room.removedFeeds.add(feed.feedId);
    const peer = room.peers.get(peerId);
    if (peer) this.dropPeer(room, peer, "removed", "removed");
  }

  // ---- peers ---------------------------------------------------------------------

  private newPeer(room: Room, fields: Pick<Peer, "id" | "userId" | "name" | "kind" | "claims">): Peer {
    const peer: Peer = { ...fields, resumeKey: undefined, whipResource: undefined, conn: undefined, detachedAtMs: undefined, transports: new Map(), consumers: new Map(), tracks: new Map(), gone: false };
    room.peers.set(peer.id, peer);
    this.broadcast(room, room.model.join({ id: peer.id, userId: peer.userId, name: peer.name, kind: peer.kind }));
    console.log(`room ${room.id}: ${peer.kind} ${peer.id} joined`);
    return peer;
  }

  /**
   * A peer goes, for whatever reason: its tracks end with `reason`, everyone
   * else is told it left, and if it was the last one the API is told the room
   * emptied. `ended` is what its own page is told before its socket is closed.
   */
  private dropPeer(room: Room, peer: Peer, reason: RelayTrackEndReason, ended?: RelayEndedReason) {
    if (peer.gone) return;
    peer.gone = true;
    const conn = peer.conn;
    if (conn) {
      peer.conn = undefined;
      conn.binding = undefined;
      if (ended) conn.send({ type: "notification", event: "ended", data: { reason: ended } });
      conn.close();
    }
    for (const track of [...peer.tracks.values()]) this.endTrack(room, track, reason, { quiet: true });
    for (const transport of [...peer.transports.values()]) transport.close();
    if (peer.resumeKey) {
      this.resumeKeys.delete(peer.resumeKey);
      if (reason === "room-closed") this.closedRoomKeys.set(peer.resumeKey, Date.now() + CLOSED_KEY_MEMORY_MS);
    }
    if (peer.whipResource) this.whipResources.delete(peer.whipResource);
    room.peers.delete(peer.id);
    this.broadcast(room, room.model.leave(peer.id));
    console.log(`room ${room.id}: ${peer.kind} ${peer.id} gone (${reason})`);
    if (room.peers.size === 0 && room.state === "open") {
      const emptiedAtMs = Date.now();
      this.tell({ version: RELAY_PROTOCOL_VERSION, id: relayEventIds.roomEmptied(room.id, emptiedAtMs), run: this.run, event: "room-emptied", room: room.id, emptiedAtMs });
    }
  }

  /** A socket closed without `leave`: the peer is kept for the grace time. */
  socketClosed(conn: Connection) {
    const binding = conn.binding;
    if (!binding) return;
    conn.binding = undefined;
    if (binding.peer.conn === conn) {
      binding.peer.conn = undefined;
      binding.peer.detachedAtMs = Date.now();
    }
  }

  private sweep(nowMs: number) {
    for (const [key, until] of this.closedRoomKeys) if (until < nowMs) this.closedRoomKeys.delete(key);
    for (const room of this.rooms.values()) {
      if (room.state !== "open") continue;
      const people = [...room.peers.values()].filter((peer) => peer.kind === "person");
      const due = overdue(
        people.map((peer) => ({ id: peer.id, lastHeardAtMs: peer.conn?.lastHeardAtMs ?? 0, detachedAtMs: peer.detachedAtMs, hasSocket: peer.conn !== undefined })),
        nowMs,
        { silentMs: 3 * RELAY_PING_SECONDS * 1000, graceMs: RELAY_PEER_GRACE_SECONDS * 1000 },
      );
      for (const id of due.silent) {
        // A socket that has said nothing for three pings is treated as dropped: the grace time starts now.
        const peer = room.peers.get(id);
        const conn = peer?.conn;
        if (!peer || !conn) continue;
        this.socketClosed(conn);
        conn.close();
      }
      for (const id of due.lost) {
        const peer = room.peers.get(id);
        if (peer) this.dropPeer(room, peer, "lost");
      }
    }
  }

  // ---- the page's requests ---------------------------------------------------------

  /** Carries out one request. Returns the answer's data, and what to do once the answer has been sent. */
  async handle(conn: Connection, request: RelayRequest): Promise<{ data: unknown; after?: () => void }> {
    if (request.method === "join") return { data: await this.join(conn, request.data) };
    const binding = conn.binding;
    if (!binding) throw new RequestError("not-joined", "join first");
    const { room, peer } = binding;
    if (room.state !== "open" || !room.media) throw new RequestError("no-room", "the room is closed");
    const { router } = room.media;

    const ownTransport = (id: string, direction?: "send" | "recv"): types.WebRtcTransport => {
      const transport = peer.transports.get(id);
      if (!transport) throw new RequestError("not-found", "no such transport");
      if (direction && transport.appData["direction"] !== direction) throw new RequestError("invalid", `that transport is not for ${direction === "send" ? "sending" : "receiving"}`);
      return transport;
    };
    const ownTrack = (id: string): Track => {
      const track = peer.tracks.get(id);
      if (!track) throw new RequestError("not-found", "no such track of yours");
      return track;
    };
    const ownConsumer = (id: string): types.Consumer => {
      const consumer = peer.consumers.get(id);
      if (!consumer) throw new RequestError("not-found", "no such consumer");
      return consumer;
    };
    /** mediasoup refuses parameters by throwing; that is the page's mistake, not ours. */
    const media = async <T>(what: () => Promise<T>): Promise<T> => {
      try {
        return await what();
      } catch (error) {
        throw new RequestError("invalid", errorText(error));
      }
    };

    switch (request.method) {
      case "ping":
        return { data: {} };

      case "createTransport": {
        const transport = await this.newTransport(room, peer, request.data.direction);
        return { data: { transportId: transport.id, iceParameters: transport.iceParameters, iceCandidates: transport.iceCandidates, dtlsParameters: transport.dtlsParameters } };
      }

      case "connectTransport": {
        const transport = ownTransport(request.data.transportId);
        await media(() => transport.connect({ dtlsParameters: request.data.dtlsParameters as unknown as types.DtlsParameters }));
        return { data: {} };
      }

      case "restartIce": {
        const transport = ownTransport(request.data.transportId);
        return { data: { iceParameters: await transport.restartIce() } };
      }

      case "produce": {
        const { kind, source, origin, label } = request.data;
        const refusal = produceRefusal(peer.claims ?? { publish: [] }, { kind, source, origin });
        if (refusal) throw new RequestError(refusal.code, refusal.message);
        const transport = ownTransport(request.data.transportId, "send");
        const producer = await media(() => transport.produce({ kind, rtpParameters: request.data.rtpParameters as unknown as types.RtpParameters }));
        const track = await this.onProducer(room, peer, producer, source, origin, label, true);
        return { data: { track: room.model.track(track.id) } };
      }

      case "pauseTrack":
      case "resumeTrack": {
        const track = ownTrack(request.data.trackId);
        const paused = request.method === "pauseTrack";
        await (paused ? track.producer.pause() : track.producer.resume());
        this.broadcast(room, room.model.setPaused(track.id, paused));
        return { data: {} };
      }

      case "closeTrack": {
        this.endTrack(room, ownTrack(request.data.trackId), "stopped", { byRequest: true });
        return { data: {} };
      }

      case "consume": {
        const refusal = consumeRefusal(peer.claims ?? { watch: false });
        if (refusal) throw new RequestError(refusal.code, refusal.message);
        const track = room.tracks.get(request.data.trackId);
        if (!track) throw new RequestError("not-found", "no such track");
        const transport = ownTransport(request.data.transportId, "recv");
        const rtpCapabilities = request.data.rtpCapabilities as unknown as types.RtpCapabilities;
        // Watching is opt-in per track: the page asks for exactly the tracks it wants.
        let can = false;
        try {
          can = router.canConsume({ producerId: track.id, rtpCapabilities });
        } catch {
          can = false;
        }
        if (!can) throw new RequestError("invalid", "this browser cannot receive that track's codec");
        const consumer = await media(() => transport.consume({ producerId: track.id, rtpCapabilities, paused: true }));
        peer.consumers.set(consumer.id, consumer);
        consumer.observer.on("close", () => peer.consumers.delete(consumer.id));
        return { data: { consumerId: consumer.id, trackId: track.id, kind: consumer.kind, rtpParameters: consumer.rtpParameters } };
      }

      case "resumeConsumer":
        await ownConsumer(request.data.consumerId).resume();
        return { data: {} };

      case "pauseConsumer":
        await ownConsumer(request.data.consumerId).pause();
        return { data: {} };

      case "closeConsumer":
        ownConsumer(request.data.consumerId).close();
        return { data: {} };

      case "setPreferredLayers": {
        const consumer = ownConsumer(request.data.consumerId);
        // Ignored for a track sent in one size.
        if (consumer.type === "simulcast" || consumer.type === "svc") {
          const { spatialLayer, temporalLayer } = request.data;
          await media(() => consumer.setPreferredLayers({ spatialLayer, ...(temporalLayer !== undefined ? { temporalLayer } : {}) }));
        }
        return { data: {} };
      }

      case "leave":
        return { data: {}, after: () => this.dropPeer(room, peer, "left") };
    }
  }

  private async join(conn: Connection, data: Extract<RelayRequest, { method: "join" }>["data"]) {
    if (conn.binding) throw new RequestError("not-joined", "this socket has already joined");
    if (data.version !== RELAY_PROTOCOL_VERSION) throw new RequestError("version", `the relay speaks version ${RELAY_PROTOCOL_VERSION}, not ${data.version}; reload the page`);
    if ((data.token === undefined) === (data.resume === undefined)) throw new RequestError("invalid", "send exactly one of token and resume");

    let room: Room;
    let peer: Peer;
    if (data.resume !== undefined) {
      if (this.closedRoomKeys.has(data.resume)) throw new RequestError("no-room", "the room was closed");
      const found = this.resumeKeys.get(data.resume);
      if (found && found.room.state !== "open") throw new RequestError("no-room", "the room was closed");
      if (!found || found.peer.gone || found.room.state !== "open") throw new RequestError("unauthorized", "that key no longer works; ask for a new token");
      ({ room, peer } = found);
      const old = peer.conn;
      if (old && old !== conn) {
        old.binding = undefined;
        old.close();
      }
    } else {
      const verified = await verifyRelayToken(this.config.secret, data.token!, "page", Date.now());
      if (!verified.ok) throw new RequestError(verified.reason === "expired" ? "expired" : "unauthorized", `the token was refused (${verified.reason})`);
      const claims = verified.claims;
      const found = this.rooms.get(claims.room);
      if (!found || found.state !== "open" || !found.media) throw new RequestError("no-room", "the room is not open");
      room = found;
      // A user is in a room once: a second join takes the first one's place.
      const before = room.peers.get(relayPeerId(claims));
      if (before) this.dropPeer(room, before, "replaced", "elsewhere");
      peer = this.newPeer(room, { id: relayPeerId(claims), userId: claims.userId, name: claims.name, kind: "person", claims });
      peer.resumeKey = randomBytes(32).toString("base64url");
      this.resumeKeys.set(peer.resumeKey, { room, peer });
    }
    peer.conn = conn;
    peer.detachedAtMs = undefined;
    conn.binding = { room, peer };
    return {
      peerId: peer.id,
      resume: peer.resumeKey!,
      routerRtpCapabilities: room.media!.router.rtpCapabilities,
      publish: peer.claims?.publish ?? [],
      watch: peer.claims?.watch ?? false,
      room: room.model.snapshot(),
    };
  }

  private async newTransport(room: Room, peer: Peer, direction: "send" | "recv" | "whip"): Promise<types.WebRtcTransport> {
    const transport = await room.media!.router.createWebRtcTransport({
      webRtcServer: this.webRtcServer,
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
      iceConsentTimeout: ICE_CONSENT_SECONDS,
      appData: { direction },
    });
    if (peer.gone) {
      transport.close();
      throw new RequestError("no-room", "you are no longer in the room");
    }
    peer.transports.set(transport.id, transport);
    const gone = () => {
      if (transport.closed) return;
      // OBS does not come back on the same connection; it posts again. A page can restart ICE, so its peer is only
      // given up when its socket is gone too (the sweep). The transport itself is of no more use either way.
      if (direction === "whip") this.dropPeer(room, peer, "lost");
      else transport.close();
    };
    let disconnected: NodeJS.Timeout | undefined;
    transport.on("dtlsstatechange", (state) => (state === "closed" || state === "failed") && gone());
    transport.on("icestatechange", (state) => {
      clearTimeout(disconnected);
      if (state !== "disconnected") return;
      // A changed network: the page may send `restartIce`. OBS gets no such chance.
      if (direction === "whip") gone();
      else disconnected = setTimeout(gone, RELAY_PEER_GRACE_SECONDS * 1000);
    });
    transport.observer.on("close", () => {
      clearTimeout(disconnected);
      peer.transports.delete(transport.id);
    });
    return transport;
  }

  // ---- tracks ---------------------------------------------------------------------

  /** Everything that happens when a publisher's track appears, however it was published. */
  private async onProducer(room: Room, peer: Peer, producer: types.Producer, source: RelaySource, origin: RelayOrigin, typedLabel: string | undefined, byRequest: boolean): Promise<Track> {
    const media = room.media!;
    if (!isId(producer.id)) {
      producer.close();
      throw new RequestError("internal", "mediasoup gave the track an id that is not a UUID");
    }
    const { track: view, facts } = describeTrack({
      id: producer.id,
      room: room.id,
      owner: { peerId: peer.id, userId: peer.userId, name: peer.name },
      source,
      origin,
      label: typedLabel,
      rtpParameters: producer.rtpParameters,
      startedAtMs: Date.now(),
      run: this.run,
    });
    const track: Track = {
      id: producer.id,
      facts,
      storage: relayTrackStorage({ room: room.id, id: producer.id, run: this.run }),
      peer,
      producer,
      logPort: (this.nextLogPort += 2),
      logged: { payloadType: 0 },
      counters: { startedAtMicros: undefined, endedAtMicros: undefined, packets: 0, lostPackets: 0, latePackets: 0 },
      gaps: new GapWatcher(),
      closers: [],
      ended: false,
      loggedBytes: 0,
    };
    if (this.nextLogPort > 65_000) this.nextLogPort = 5000; // the SSRC still tells tracks of one port apart
    const video = producer.kind === "video";

    try {
      // The packet log: tap the track inside this process.
      const tapConsumer = await media.tap.consume({ producerId: producer.id, rtpCapabilities: media.router.rtpCapabilities });
      const tapCodec = tapConsumer.rtpParameters.codecs[0];
      track.logged = { payloadType: tapCodec?.payloadType ?? 0, ssrc: tapConsumer.rtpParameters.encodings?.[0]?.ssrc };
      // A camera in several sizes is logged from its full size on (`FullSizeGate`).
      const gate = new FullSizeGate(facts.simulcastLayers, Date.now());
      gate.layer(tapConsumer.currentLayers?.spatialLayer);
      tapConsumer.on("layerschange", (layers) => gate.layer(layers?.spatialLayer));
      tapConsumer.on("rtp", (packet) => {
        const micros = nowMicros();
        const pass = gate.passes(micros / 1000);
        if (pass.gaveUp) void tapConsumer.requestKeyFrame().catch(() => {});
        if (!pass.logged) return;
        track.counters.startedAtMicros ??= micros;
        track.counters.endedAtMicros = micros;
        track.counters.packets++;
        track.loggedBytes += packet.length;
        media.log.append(track.logPort, packet, micros);
        // A packet that never came damages every frame until the next keyframe: ask for one.
        if (video && track.gaps.add(packet.readUInt16BE(2), micros / 1000)) void tapConsumer.requestKeyFrame().catch(() => {});
      });
      // The publisher's RTCP sender reports say what its clock read at an RTP
      // timestamp. mediasoup does not forward RTCP, but it reports each one.
      await producer.enableTraceEvent(["sr"]);
      producer.on("trace", (trace) => {
        if (trace.type !== "sr") return;
        media.log.appendSenderReport(track.logPort, trace.info as { ssrc: number; ntpSec: number; ntpFrac: number; rtpTs: number; packetCount: number; octetCount: number });
      });
      const manifestTimer = setInterval(() => void this.writeManifest(room, track, false), MANIFEST_EVERY_MS);
      track.closers.push(() => clearInterval(manifestTimer));

      // The live recorder: mediasoup sends this track's RTP to the recorder's port.
      if (this.recorder) {
        const recorder = this.recorder;
        const port = this.livePort();
        const plain = await media.router.createPlainTransport(LOCAL_COPY);
        await plain.connect({ ip: "127.0.0.1", port, rtcpPort: port + 1 });
        // No RTP header extensions on this copy: the recorder has no use for them, and GStreamer 1.26's depayloaders
        // can abort the whole recorder process on a packet that carries one (an assertion in rtpbasedepayload's
        // header-extension cache, seen in a real run).
        const liveConsumer = await plain.consume({ producerId: producer.id, rtpCapabilities: { ...media.router.rtpCapabilities, headerExtensions: [] }, paused: true });
        recorder.add({
          id: track.id,
          room: room.id,
          kind: producer.kind,
          port,
          payloadType: liveConsumer.rtpParameters.codecs[0]!.payloadType,
          onListening: () => {
            if (liveConsumer.closed) return;
            void liveConsumer.resume().then(() => (video ? liveConsumer.requestKeyFrame() : undefined)).catch(() => {});
          },
        });
        // A piece of the recording can only start on a keyframe, and a browser sends one only when asked.
        if (video) {
          const timer = setInterval(() => void liveConsumer.requestKeyFrame().catch(() => {}), source === "game" ? KEYFRAME_EVERY_MS.game : KEYFRAME_EVERY_MS.camera);
          track.closers.push(() => clearInterval(timer));
        }
        track.closers.push(() => {
          void this.track(room, recorder.remove(track.id).finally(() => this.livePortsInUse.delete(port)));
          plain.close();
        });
      }
      if (source === "mic") await media.audioLevels.addProducer({ producerId: producer.id }).catch(() => {});
    } catch (error) {
      for (const close of track.closers) close();
      producer.close();
      throw new RequestError("internal", `the track could not be set up: ${errorText(error)}`);
    }

    // The peer may have gone while this was being set up.
    if (peer.gone || producer.closed || room.state !== "open") {
      for (const close of track.closers) close();
      if (!producer.closed) producer.close();
      throw new RequestError("no-room", "you are no longer in the room");
    }

    room.tracks.set(track.id, track);
    peer.tracks.set(track.id, track);
    // A producer that closes without us having ended its track: its transport died.
    producer.observer.on("close", () => this.endTrack(room, track, "lost"));
    void this.writeManifest(room, track, false);
    this.broadcast(room, room.model.addTrack(view, byRequest));
    this.tell({ version: RELAY_PROTOCOL_VERSION, id: relayEventIds.trackStarted(track.id), run: this.run, event: "track-started", room: room.id, track: facts, storage: track.storage });
    console.log(`room ${room.id}: track ${track.id} started: ${peer.id} ${source}/${origin} "${facts.label}" ${producer.type}`);
    return track;
  }

  /**
   * A track ends. `quiet`: its peer is going too, and `peerLeft` says it all.
   * `byRequest`: its owner asked on its socket and is told by the answer.
   */
  private endTrack(room: Room, track: Track, reason: RelayTrackEndReason, options: { quiet?: boolean; byRequest?: boolean } = {}) {
    if (track.ended) return;
    track.ended = true;
    room.tracks.delete(track.id);
    track.peer.tracks.delete(track.id);
    for (const close of track.closers) close();
    if (!track.producer.closed) track.producer.close();
    void this.writeManifest(room, track, true);
    const broadcasts = room.model.removeTrack(track.id, options.byRequest === true);
    if (!options.quiet) this.broadcast(room, broadcasts);
    this.tell({ version: RELAY_PROTOCOL_VERSION, id: relayEventIds.trackEnded(track.id), run: this.run, event: "track-ended", room: room.id, trackId: track.id, endedAtMs: Date.now(), reason });
    console.log(`room ${room.id}: track ${track.id} ended (${reason}) after ${track.counters.packets} packets`);
  }

  // ---- OBS: WHIP -------------------------------------------------------------------

  private async whipClaims(authorization: string | undefined): Promise<RelayWhipClaims | undefined> {
    const token = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? "")?.[1];
    if (!token) return undefined;
    const verified = await verifyRelayToken(this.config.secret, token, "whip", Date.now());
    return verified.ok ? verified.claims : undefined;
  }

  /** `POST /v1/whip`: a feed from OBS (or ffmpeg) starts, or starts again. */
  async whipPost(authorization: string | undefined, sdp: string, cameInOn: string | undefined): Promise<WhipAnswer> {
    const claims = await this.whipClaims(authorization);
    if (!claims) return { status: 401, body: "the stream key is not good" };
    const room = this.rooms.get(claims.room);
    if (!room || room.state !== "open" || !room.media) return { status: 404, body: "the room is not open" };
    if (room.removedFeeds.has(claims.feedId)) return { status: 403, body: "this feed was removed" };

    let offer: ReturnType<typeof parseOffer>;
    try {
      offer = parseOffer(sdp);
    } catch (error) {
      return { status: 400, body: errorText(error) };
    }
    const accepted = offer.media.map(accept);
    if (!accepted.some(Boolean)) return { status: 400, body: "the offer has neither Opus nor H.264 (packetization-mode 1)" };

    // OBS reconnecting with the same key: the new connection replaces the old.
    const peerId = relayPeerId(claims);
    const before = room.peers.get(peerId);
    if (before) this.dropPeer(room, before, "replaced");

    const peer = this.newPeer(room, { id: peerId, userId: claims.userId, name: claims.name, kind: "feed", claims: undefined });
    let transport: types.WebRtcTransport;
    try {
      transport = await this.newTransport(room, peer, "whip");
      await transport.connect({ dtlsParameters: { role: dtlsRoles(offer.setup).publisher, fingerprints: [offer.fingerprint as types.DtlsFingerprint] } });
      for (const a of accepted) {
        if (!a) continue;
        const producer = await transport.produce({ kind: a.kind, rtpParameters: produceParameters(a) as types.RtpParameters });
        await this.onProducer(room, peer, producer, a.kind === "video" ? "game" : "game-audio", "obs", claims.label, false);
      }
    } catch (error) {
      this.dropPeer(room, peer, "stopped");
      return error instanceof RequestError && error.code === "no-room" ? { status: 404, body: "the room is not open" } : { status: 400, body: errorText(error) };
    }
    peer.whipResource = transport.id;
    this.whipResources.set(transport.id, { room, peer });
    // A publisher that was answered and never connects is not a feed.
    const connected = transport;
    setTimeout(() => {
      if (!connected.closed && connected.iceState === "new") this.dropPeer(room, peer, "lost");
    }, 3 * ICE_CONSENT_SECONDS * 1000).unref();

    const fingerprint = transport.dtlsParameters.fingerprints.find((f) => f.algorithm === "sha-256") ?? transport.dtlsParameters.fingerprints[0]!;
    const answer = buildAnswer(offer, accepted, {
      iceUfrag: transport.iceParameters.usernameFragment,
      icePwd: transport.iceParameters.password,
      fingerprint,
      // ffmpeg tries only the first candidate: put the address the request came in on first.
      candidates: transport.iceCandidates
        .map((c) => ({ foundation: c.foundation, priority: c.priority, address: c.address, port: c.port, protocol: c.protocol }))
        .sort((a, b) => Number(b.address === cameInOn) - Number(a.address === cameInOn)),
    });
    return { status: 201, headers: { "content-type": "application/sdp", location: whipResourcePath(transport.id) }, body: answer };
  }

  /** `DELETE /v1/whip/<resource>`: OBS stopped. 200 also when the feed is already gone; 401 without a good key. */
  async whipDelete(authorization: string | undefined, resource: string): Promise<WhipAnswer> {
    const claims = await this.whipClaims(authorization);
    if (!claims) return { status: 401, body: "the stream key is not good" };
    const found = this.whipResources.get(resource);
    if (found && found.peer.id === relayPeerId(claims)) this.dropPeer(found.room, found.peer, "stopped");
    return { status: 200 };
  }

  // ---- for the tests and the end ---------------------------------------------------

  async debugStats() {
    const producers = new Map<string, unknown>();
    for (const room of this.rooms.values()) {
      for (const track of room.tracks.values()) {
        const stats = await track.producer.getStats().catch(() => []);
        producers.set(track.id, stats.map((s) => ({ rid: s.rid, bitrate: s.bitrate, packets: s.packetCount, bytes: s.byteCount, lost: s.packetsLost, score: s.score })));
      }
    }
    return {
      pid: process.pid,
      workerPid: this.worker.pid,
      run: this.run,
      recorder: this.recorder
        ? { pid: this.recorder.pid, state: this.recorder.state, restarts: this.recorder.restarts, uploadedPieces: this.recorder.uploadedPieces, failedUploads: this.recorder.failedUploads, stats: this.recorder.lastStats }
        : null,
      callbacks: { pending: this.callbacks.pending, acknowledged: this.callbacks.acknowledged, dropped: this.callbacks.dropped, retries: this.callbacks.retries },
      rooms: [...this.rooms.values()].map((room) => ({
        room: room.id,
        state: room.state,
        log: room.media ? { packets: room.media.log.packets, bytes: room.media.log.bytes, uploadedPieces: room.media.log.uploadedPieces, failedUploads: room.media.log.failedUploads, backlog: room.media.log.backlog } : null,
        consumers: [...room.peers.values()].reduce((n, peer) => n + peer.consumers.size, 0),
        tracks: [...room.tracks.values()].map((t) => ({ id: t.id, peerId: t.peer.id, source: t.facts.source, packets: t.counters.packets, loggedBytes: t.loggedBytes, lost: t.gaps.lost, late: t.gaps.late, layers: producers.get(t.id) })),
      })),
    };
  }

  /**
   * The process is ending (SIGTERM): every track's manifest is written a last
   * time, the recorder writes its last pieces and the packet logs are flushed.
   * The rooms are not closed: the night goes on when the relay is back, and
   * its files are made when the API closes it.
   */
  async shutdown() {
    if (this.stopping) return;
    this.stopping = true;
    clearInterval(this.sweepTimer);
    const open = [...this.rooms.values()].filter((room) => room.media);
    for (const room of open) {
      for (const track of [...room.tracks.values()]) {
        track.ended = true;
        for (const close of track.closers) close();
        // No more packets after this, so that the manifest's last word matches the log's.
        if (!track.producer.closed) track.producer.close();
        void this.writeManifest(room, track, true);
      }
    }
    await Promise.all(
      open.map(async (room) => {
        await Promise.race([Promise.allSettled([...room.work]), new Promise((r) => setTimeout(r, 6000))]);
        await Promise.race([room.media!.log.close(), new Promise((r) => setTimeout(r, 8000))]);
      }),
    );
    await this.recorder?.stop(1000);
    this.callbacks.stop();
    this.worker.close();
  }
}
