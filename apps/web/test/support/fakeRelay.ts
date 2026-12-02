/**
 * A stand-in for the relay, for tests of the room page: a real WebSocket
 * server that speaks the contract in `packages/core/src/relay.ts` (tokens
 * signed and checked with the contract's own functions, requests decoded
 * with its schemas) and keeps a room's peers and tracks, with no media
 * behind any of it. Transports, consumers and RTP parameters are made up.
 *
 * Tests play everyone else in the room through the methods at the bottom
 * (`enter`, `publish`, `obsFeed`, `closeRoom`, `drop`, ...).
 */
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  describeRelayTrack,
  feedIdentity,
  isRelaySourceAllowed,
  mediaOfSource,
  RELAY_PROTOCOL_VERSION,
  RELAY_SIGNAL_PATH,
  type RelayEndedReason,
  type RelayErrorCode,
  type RelayMethod,
  type RelayNotification,
  type RelayOrigin,
  type RelayPageClaims,
  type RelayPeer,
  RelayRequest,
  type RelaySource,
  type RelayTrack,
  signRelayToken,
  verifyRelayToken,
} from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { type WebSocket as ServerSocket, WebSocketServer } from "ws";

const SECRET = "a-secret-for-tests-that-is-long-enough";
const decodeRequest = Schema.decodeUnknownOption(RelayRequest);

type TrackId = RelayTrack["id"];
const newId = () => randomUUID() as TrackId;

interface Consumer {
  readonly trackId: string;
  paused: boolean;
  /** The layer last asked for with `setPreferredLayers`. */
  spatialLayer?: number;
}

interface Peer {
  id: string;
  userId: string;
  name: string;
  kind: "person" | "feed";
  tracks: RelayTrack[];
  /** Absent for a peer the test plays, and for one whose socket dropped. */
  socket?: ServerSocket | undefined;
  claims?: RelayPageClaims;
  resume: string;
  readonly transports: Map<string, "send" | "recv">;
  readonly consumers: Map<string, Consumer>;
}

export interface LoggedRequest {
  readonly peerId: string | undefined;
  readonly method: RelayMethod;
  readonly data: Record<string, unknown>;
}

class Refused extends Error {
  constructor(readonly code: RelayErrorCode) {
    super(code);
  }
}

export class FakeRelay {
  /** The one room this relay has, open from the start. */
  readonly room = randomUUID();
  /** Every request received, in order. */
  readonly requests: LoggedRequest[] = [];
  private readonly peers = new Map<string, Peer>();
  private readonly bySocket = new Map<ServerSocket, Peer>();
  private readonly failing = new Map<RelayMethod, RelayErrorCode[]>();
  private speakingNow: string[] = [];
  private roomOpen = true;
  private restarts = 0;

  private constructor(private readonly server: WebSocketServer) {
    server.on("connection", (socket) => {
      socket.on("message", (data) => void this.received(socket, String(data)));
      socket.on("close", () => {
        const peer = this.bySocket.get(socket);
        this.bySocket.delete(socket);
        // A socket that closes without `leave` has dropped: the peer is kept.
        if (peer && peer.socket === socket) peer.socket = undefined;
      });
    });
  }

  static start(): Promise<FakeRelay> {
    return new Promise((resolve) => {
      // Port 0: the system picks a free one.
      const server: WebSocketServer = new WebSocketServer({ host: "127.0.0.1", port: 0, path: RELAY_SIGNAL_PATH }, () =>
        resolve(new FakeRelay(server)),
      );
    });
  }

  /** `RelayJoin.url`. */
  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}${RELAY_SIGNAL_PATH}`;
  }

  async stop(): Promise<void> {
    for (const socket of this.server.clients) socket.terminate();
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** A page token, as the API would sign it. */
  token(
    who: { userId: string; name: string },
    more: { publish?: ReadonlyArray<RelaySource>; watch?: boolean; room?: string; lifeSeconds?: number } = {},
  ): Promise<string> {
    return signRelayToken(
      SECRET,
      {
        kind: "page",
        room: more.room ?? this.room,
        userId: who.userId,
        name: who.name,
        publish: more.publish ?? ["camera", "mic", "game", "game-audio"],
        watch: more.watch ?? true,
      },
      Date.now(),
      more.lifeSeconds,
    );
  }

  // ---- The protocol ---------------------------------------------------------------

  private async received(socket: ServerSocket, text: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return;
    }
    const id = typeof json === "object" && json !== null && "id" in json ? (json as { id: unknown }).id : undefined;
    const answer = (body: Record<string, unknown>) => socket.send(JSON.stringify({ type: "response", id, ...body }));
    const decoded = decodeRequest(json);
    if (decoded._tag === "None") {
      if (typeof id === "number") answer({ ok: false, error: { code: "invalid", message: "not a request" } });
      return;
    }
    const request = decoded.value;
    this.requests.push({
      peerId: this.bySocket.get(socket)?.id,
      method: request.method,
      data: request.data as Record<string, unknown>,
    });
    try {
      const code = this.failing.get(request.method)?.shift();
      if (code) throw new Refused(code);
      const data = await this.handle(socket, request);
      answer({ ok: true, data });
      // The relay closes the socket of a peer that left.
      if (request.method === "leave") socket.close();
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      answer({ ok: false, error: { code: error.code, message: `refused: ${error.code}` } });
    }
  }

  private async handle(socket: ServerSocket, request: RelayRequest): Promise<unknown> {
    if (request.method === "join") return this.join(socket, request.data);
    const peer = this.bySocket.get(socket);
    if (peer === undefined) throw new Refused("not-joined");
    const ownTrack = (trackId: string): RelayTrack => {
      const track = peer.tracks.find((candidate) => candidate.id === trackId);
      if (track === undefined) throw new Refused("not-found");
      return track;
    };
    const consumer = (consumerId: string): Consumer => {
      const found = peer.consumers.get(consumerId);
      if (found === undefined) throw new Refused("not-found");
      return found;
    };
    const transport = (transportId: string) => {
      if (!peer.transports.has(transportId)) throw new Refused("not-found");
    };

    switch (request.method) {
      case "ping":
        return {};
      case "createTransport": {
        const transportId = randomUUID();
        peer.transports.set(transportId, request.data.direction);
        return {
          transportId,
          iceParameters: { usernameFragment: "fake", password: "fake", iceLite: true },
          iceCandidates: [{ foundation: "udpcandidate", address: "127.0.0.1", port: 1, protocol: "udp", type: "host" }],
          dtlsParameters: { role: "auto", fingerprints: [] },
        };
      }
      case "connectTransport":
        transport(request.data.transportId);
        return {};
      case "restartIce":
        transport(request.data.transportId);
        this.restarts += 1;
        return { iceParameters: { usernameFragment: `restart-${this.restarts}`, password: "fake", iceLite: true } };
      case "produce": {
        const { source, origin, kind, label } = request.data;
        transport(request.data.transportId);
        if (kind !== mediaOfSource(source) || origin === "obs" || !isRelaySourceAllowed(source, origin)) {
          throw new Refused("invalid");
        }
        if (!peer.claims?.publish.includes(source)) throw new Refused("forbidden");
        return { track: this.addTrack(peer, { source, origin, label }, peer) };
      }
      case "pauseTrack":
      case "resumeTrack":
        this.setPaused(ownTrack(request.data.trackId).id, request.method === "pauseTrack", peer);
        return {};
      case "closeTrack":
        this.removeTrack(ownTrack(request.data.trackId).id, peer);
        return {};
      case "consume": {
        transport(request.data.transportId);
        if (!peer.claims?.watch) throw new Refused("forbidden");
        const track = this.findTrack(request.data.trackId);
        if (track === undefined) throw new Refused("not-found");
        const consumerId = randomUUID();
        // Consumers start paused, as the contract says.
        peer.consumers.set(consumerId, { trackId: track.id, paused: true });
        return { consumerId, trackId: track.id, kind: mediaOfSource(track.source), rtpParameters: { fake: true } };
      }
      case "resumeConsumer":
        consumer(request.data.consumerId).paused = false;
        return {};
      case "pauseConsumer":
        consumer(request.data.consumerId).paused = true;
        return {};
      case "closeConsumer":
        consumer(request.data.consumerId);
        peer.consumers.delete(request.data.consumerId);
        return {};
      case "setPreferredLayers":
        consumer(request.data.consumerId).spatialLayer = request.data.spatialLayer;
        return {};
      case "leave":
        this.removePeer(peer.id, socket);
        return {};
    }
  }

  private async join(socket: ServerSocket, data: { version: number; token?: string; resume?: string }): Promise<unknown> {
    if (this.bySocket.has(socket)) throw new Refused("not-joined");
    if (data.version !== RELAY_PROTOCOL_VERSION) throw new Refused("version");
    if ((data.token === undefined) === (data.resume === undefined)) throw new Refused("invalid");

    let peer: Peer;
    if (data.resume !== undefined) {
      const found = [...this.peers.values()].find((candidate) => candidate.resume === data.resume);
      if (found === undefined) throw new Refused("unauthorized");
      found.socket?.terminate();
      peer = found;
      // A new key each time, so a test can tell that the page uses the latest.
      peer.resume = randomUUID();
    } else {
      const checked = await verifyRelayToken(SECRET, data.token ?? "", "page", Date.now());
      if (!checked.ok) throw new Refused(checked.reason === "expired" ? "expired" : "unauthorized");
      if (!this.roomOpen || checked.claims.room !== this.room) throw new Refused("no-room");
      // A user is in a room once: the older connection gives way.
      const older = this.peers.get(checked.claims.userId);
      if (older) {
        this.sendTo(older, { type: "notification", event: "ended", data: { reason: "elsewhere" } });
        this.removePeer(older.id);
        older.socket?.close();
      }
      peer = {
        id: checked.claims.userId,
        userId: checked.claims.userId,
        name: checked.claims.name,
        kind: "person",
        tracks: [],
        claims: checked.claims,
        resume: randomUUID(),
        transports: new Map(),
        consumers: new Map(),
      };
      this.peers.set(peer.id, peer);
      this.broadcast({ type: "notification", event: "peerJoined", data: { peer: this.describe(peer) } }, peer);
    }
    peer.socket = socket;
    this.bySocket.set(socket, peer);
    return {
      peerId: peer.id,
      resume: peer.resume,
      routerRtpCapabilities: { codecs: [{ mimeType: "video/H264" }, { mimeType: "audio/opus" }] },
      publish: peer.claims?.publish ?? [],
      watch: peer.claims?.watch ?? false,
      room: { peers: [...this.peers.values()].map((each) => this.describe(each)), speaking: this.speakingNow },
    };
  }

  // ---- The room ---------------------------------------------------------------------

  private describe(peer: Peer): RelayPeer {
    return { id: peer.id, userId: peer.userId, name: peer.name, kind: peer.kind, tracks: [...peer.tracks] };
  }

  private sendTo(peer: Peer, message: RelayNotification | Record<string, unknown>): void {
    if (peer.socket?.readyState === 1) peer.socket.send(JSON.stringify(message));
  }

  /** Tell everyone, except the peer whose own request caused it. */
  private broadcast(message: RelayNotification, except?: Peer): void {
    for (const peer of this.peers.values()) if (peer !== except) this.sendTo(peer, message);
  }

  private findTrack(trackId: string): RelayTrack | undefined {
    for (const peer of this.peers.values()) {
      const track = peer.tracks.find((candidate) => candidate.id === trackId);
      if (track) return track;
    }
    return undefined;
  }

  private addTrack(
    peer: Peer,
    what: { source: RelaySource; origin: RelayOrigin; label?: string | undefined },
    except?: Peer,
  ): RelayTrack {
    const track: RelayTrack = {
      id: newId(),
      peerId: peer.id,
      source: what.source,
      origin: what.origin,
      ...describeRelayTrack({ ...what, ownerName: peer.name }),
      paused: false,
    };
    peer.tracks.push(track);
    this.broadcast({ type: "notification", event: "trackStarted", data: { track } }, except);
    return track;
  }

  private setPaused(trackId: string, paused: boolean, except?: Peer): void {
    for (const peer of this.peers.values()) {
      peer.tracks = peer.tracks.map((track) => (track.id === trackId ? { ...track, paused } : track));
    }
    this.broadcast({ type: "notification", event: "trackPaused", data: { trackId: trackId as TrackId, paused } }, except);
  }

  /** A track ends: the relay closes every consumer of it, then says so. */
  private removeTrack(trackId: string, except?: Peer): void {
    for (const peer of this.peers.values()) {
      if (!peer.tracks.some((track) => track.id === trackId)) continue;
      peer.tracks = peer.tracks.filter((track) => track.id !== trackId);
      this.closeConsumersOf([trackId]);
      const data = { peerId: peer.id, trackId: trackId as TrackId };
      this.broadcast({ type: "notification", event: "trackEnded", data }, except);
    }
  }

  private closeConsumersOf(trackIds: ReadonlyArray<string>): void {
    for (const peer of this.peers.values()) {
      for (const [consumerId, consumer] of peer.consumers) {
        if (trackIds.includes(consumer.trackId)) peer.consumers.delete(consumerId);
      }
    }
  }

  /** A peer goes: its tracks end with it, and one `peerLeft` says it all. */
  private removePeer(peerId: string, socket?: ServerSocket): void {
    const peer = this.peers.get(peerId);
    if (peer === undefined) return;
    this.peers.delete(peerId);
    if (socket) this.bySocket.delete(socket);
    this.closeConsumersOf(peer.tracks.map((track) => track.id));
    this.speakingNow = this.speakingNow.filter((id) => id !== peerId);
    this.broadcast({ type: "notification", event: "peerLeft", data: { peerId } });
  }

  private end(peer: Peer, reason: RelayEndedReason): void {
    this.sendTo(peer, { type: "notification", event: "ended", data: { reason } });
    const socket = peer.socket;
    this.removePeer(peer.id, socket);
    socket?.close();
  }

  // ---- What tests do ---------------------------------------------------------------------

  /** Someone else comes in, played by the test: a peer with no socket. */
  enter(userId: string, name: string): string {
    const peer: Peer = {
      id: userId,
      userId,
      name,
      kind: "person",
      tracks: [],
      resume: randomUUID(),
      transports: new Map(),
      consumers: new Map(),
    };
    this.peers.set(peer.id, peer);
    this.broadcast({ type: "notification", event: "peerJoined", data: { peer: this.describe(peer) } });
    return peer.id;
  }

  /** Someone publishes a track. */
  publish(peerId: string, what: { source: RelaySource; origin?: RelayOrigin; label?: string }): RelayTrack {
    const peer = this.peers.get(peerId);
    if (peer === undefined) throw new Error(`FakeRelay: nobody called ${peerId} is in the room`);
    return this.addTrack(peer, { origin: "device", ...what });
  }

  /** OBS starts streaming a feed for `ownerId`: a peer of its own, with a picture and its sound. */
  obsFeed(ownerId: string, ownerName: string, label: string): { peerId: string; video: RelayTrack; audio: RelayTrack } {
    const peer: Peer = {
      id: feedIdentity(ownerId, randomUUID()),
      userId: ownerId,
      name: ownerName,
      kind: "feed",
      tracks: [],
      resume: randomUUID(),
      transports: new Map(),
      consumers: new Map(),
    };
    this.peers.set(peer.id, peer);
    this.broadcast({ type: "notification", event: "peerJoined", data: { peer: this.describe(peer) } });
    return {
      peerId: peer.id,
      video: this.addTrack(peer, { source: "game", origin: "obs", label }),
      audio: this.addTrack(peer, { source: "game-audio", origin: "obs", label }),
    };
  }

  pause(trackId: string, paused: boolean): void {
    this.setPaused(trackId, paused);
  }

  endTrack(trackId: string): void {
    this.removeTrack(trackId);
  }

  /** Someone leaves, or their grace time runs out. */
  leave(peerId: string): void {
    this.removePeer(peerId, this.peers.get(peerId)?.socket);
  }

  speaking(peerIds: string[]): void {
    this.speakingNow = peerIds;
    this.broadcast({ type: "notification", event: "speaking", data: { peerIds } });
  }

  /** The night is stopped: everyone is told and disconnected, and nobody gets back in. */
  closeRoom(): void {
    this.roomOpen = false;
    for (const peer of [...this.peers.values()]) this.end(peer, "closed");
  }

  /** The API removes someone. */
  remove(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (peer) this.end(peer, "removed");
  }

  /** A page's socket dies without a word. The peer is kept, as in the grace time. */
  drop(peerId: string): void {
    this.peers.get(peerId)?.socket?.terminate();
  }

  /** Stop taking new sockets (and start again): the network is down for a while. */
  refuseSockets(refuse: boolean): void {
    this.server.shouldHandle = () => !refuse;
  }

  /** Make the next request of a method fail with this code. Queue several for several failures. */
  failNext(method: RelayMethod, code: RelayErrorCode): void {
    this.failing.set(method, [...(this.failing.get(method) ?? []), code]);
  }

  /** Send a peer anything at all, as text. */
  sendRaw(peerId: string, text: string): void {
    this.peers.get(peerId)?.socket?.send(text);
  }

  // ---- What tests look at -----------------------------------------------------------------

  requestsOf<M extends RelayMethod>(method: M): Array<Record<string, unknown>> {
    return this.requests.filter((request) => request.method === method).map((request) => request.data);
  }

  /** What a peer is receiving: one entry per consumer. */
  consumersOf(peerId: string): Consumer[] {
    return [...(this.peers.get(peerId)?.consumers.values() ?? [])];
  }

  tracksOf(peerId: string): RelayTrack[] {
    return [...(this.peers.get(peerId)?.tracks ?? [])];
  }

  has(peerId: string): boolean {
    return this.peers.has(peerId);
  }
}
