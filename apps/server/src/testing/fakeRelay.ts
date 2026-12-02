/**
 * A stand-in for the media relay, for tests of the API's side of the
 * contract (`packages/core/src/relay.ts`). The real relay is built against
 * the same file; this one has no media in it at all.
 *
 * What it is:
 *
 * - an HTTP server with the contract's command endpoints (`/v1/health`,
 *   `/v1/rooms`, `PUT`/`GET /v1/rooms/<room>`, `POST …/close`,
 *   `DELETE …/peers/<peer>`), which checks every command's signature with
 *   the contract's own `verifyRelayRequest` and answers with the contract's
 *   statuses (400, 401, 404, 409, 503);
 * - a room list with peers and tracks, changed by methods that stand for
 *   what a page or OBS would do (`join`, `publish`, `whip`, `leave`), each
 *   of which checks the token the API signed with `verifyRelayToken`;
 * - signed callbacks to the API for everything that happens, in the
 *   contract's shapes and with its event ids (`relayEventIds`);
 * - the storage layout: a manifest per track, and at the close a file per
 *   track under `raw/<room>/files/` and `recorded.json`, written into a
 *   directory that the test's media store reads.
 *
 * What it is not: there is no socket, no signalling, no WHIP and no media;
 * a callback is sent once and its status noted, not retried on the
 * contract's schedule (a test sends it again itself); nothing is remembered
 * across `restart()` but what is in the directory, as with the real one.
 */
import {
  describeRelayTrack,
  isRelaySourceAllowed,
  mediaOfSource,
  newId,
  RELAY_AUDIO_MIME,
  RELAY_CALLBACK_PATH,
  RELAY_PROTOCOL_VERSION,
  RELAY_SIGNATURE_HEADER,
  RELAY_VIDEO_MIME,
  relayEventIds,
  relayKeys,
  relayPeerId,
  relayRunAt,
  relayTrackStorage,
  signRelayRequest,
  verifyRelayRequest,
  verifyRelayToken,
  type RelayCallback,
  type RelayOrigin,
  type RelayPeer,
  type RelayRecordedTrack,
  type RelayRoomState,
  type RelaySource,
  type RelayTrackEndReason,
  type RelayTrackFacts,
  type RelayTrackManifest,
  type RelayUnrecordedTrack,
} from "@smash-clips/core";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";

export interface FakeRelayOptions {
  readonly secret: string;
  /** The bucket, as a directory: where manifests, files and `recorded.json` are written. */
  readonly bucket: string;
  /**
   * The bytes of a track's file, written when its room is closed. Undefined
   * for a track that "never sent media": it is reported as unrecorded.
   * Default: a few placeholder bytes for every track.
   */
  readonly fileFor?: (track: RelayTrackFacts) => Uint8Array | undefined;
}

interface LiveTrack {
  readonly facts: RelayTrackFacts;
  readonly peerId: string;
}

interface Room {
  state: "open" | "closing";
  readonly openedAtMs: number;
  /** Peer id to the peer. */
  readonly peers: Map<string, { readonly userId: string; readonly name: string; readonly kind: "person" | "feed" }>;
  readonly tracks: Map<string, LiveTrack>;
  /** Feed ids the API removed: refused until the room closes. */
  readonly removedFeeds: Set<string>;
}

export interface SentCallback {
  readonly callback: RelayCallback;
  /** The API's answer, or undefined when it did not answer. */
  readonly status: number | undefined;
}

export class FakeRelay {
  /** Every command received, as `METHOD path -> status`. */
  readonly commands: Array<string> = [];
  /** Every callback sent, with the API's answer. */
  readonly sent: Array<SentCallback> = [];
  /** While true, callbacks are kept in `held` instead of being sent. */
  holdCallbacks = false;
  readonly held: Array<RelayCallback> = [];
  /** While true, every signed command is answered 503. */
  unavailable = false;
  /** While false, a close stops at `closing`: the relay "died while making its files". */
  finishCloses = true;
  /** How long after its publishing a track's first frame is recorded. A test changes it to see files made again. */
  firstFrameDelayMs = 40;
  /** The rooms whose files were asked to be made again (`POST …/files`). */
  readonly remakes: Array<string> = [];
  /** Where callbacks go: the API's origin. */
  apiUrl = "";
  /** Added to this machine's clock to make the relay's. */
  clockOffsetMs = 0;

  private readonly rooms = new Map<string, Room>();
  private server: http.Server | undefined;
  private startedAtMs = Date.now();
  private readonly options: FakeRelayOptions;

  constructor(options: FakeRelayOptions) {
    this.options = options;
  }

  // ---- The clock, the run and the server -------------------------------------

  now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  get run(): string {
    return relayRunAt(this.startedAtMs);
  }

  get url(): string {
    const address = this.server?.address() as AddressInfo | null;
    if (!address) throw new Error("the fake relay is not listening");
    return `http://127.0.0.1:${address.port}`;
  }

  async listen(): Promise<string> {
    this.server = http.createServer((request, response) => {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void this.answer(request, Buffer.concat(chunks).toString("utf8")).then(({ status, body }) => {
          this.commands.push(`${request.method} ${request.url} -> ${status}`);
          response.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
          response.end(body === undefined ? undefined : JSON.stringify(body));
        });
      });
    });
    // Port 0: whichever port is free.
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    return this.url;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = undefined;
  }

  /**
   * The process dies and a new one starts: a later run id, no rooms, no
   * memory of removed feeds. What was written to the bucket stays. Says
   * `relay-started` unless told not to.
   */
  async restart(options: { readonly announce?: boolean } = {}): Promise<void> {
    this.rooms.clear();
    this.held.length = 0;
    this.startedAtMs = Math.max(this.now(), this.startedAtMs + 1);
    if (options.announce !== false) await this.announce();
  }

  announce(): Promise<number | undefined> {
    return this.emit({
      version: RELAY_PROTOCOL_VERSION,
      id: relayEventIds.relayStarted(this.run),
      run: this.run,
      event: "relay-started",
      startedAtMs: this.startedAtMs,
    });
  }

  // ---- Commands ----------------------------------------------------------------

  private async answer(request: http.IncomingMessage, body: string): Promise<{ status: number; body?: unknown }> {
    const method = request.method ?? "GET";
    const path = request.url ?? "/";
    if (method === "GET" && path === "/v1/health") {
      return {
        status: 200,
        // `nowMs` as the real relay sends it: its own clock, which need not be this machine's.
        body: { nowMs: this.now(), version: RELAY_PROTOCOL_VERSION, run: this.run, startedAtMs: this.startedAtMs, rooms: this.rooms.size, recorder: "running" },
      };
    }
    const header = request.headers[RELAY_SIGNATURE_HEADER];
    const signed = await verifyRelayRequest(
      this.options.secret,
      { direction: "command", method, path, body },
      typeof header === "string" ? header : undefined,
      this.now(),
    );
    if (!signed) return { status: 401 };
    if (this.unavailable) return { status: 503 };
    if (method === "GET" && path === "/v1/rooms") {
      return { status: 200, body: { run: this.run, rooms: [...this.rooms.keys()].map((room) => this.stateOf(room)) } };
    }
    const match = /^\/v1\/rooms\/([^/]+)(\/close|\/files|\/peers\/([^/]+))?$/.exec(path);
    if (!match) return { status: 404 };
    const room = decodeURIComponent(match[1]!);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(room)) return { status: 400 };
    if (match[2] === undefined && method === "PUT") {
      const existing = this.rooms.get(room);
      // A night is never re-opened.
      if (existing?.state === "closing" || this.isFinished(room)) return { status: 409 };
      if (existing === undefined) {
        this.rooms.set(room, { state: "open", openedAtMs: this.now(), peers: new Map(), tracks: new Map(), removedFeeds: new Set() });
      }
      return { status: 200, body: this.stateOf(room) };
    }
    if (match[2] === undefined && method === "GET") {
      return this.rooms.has(room) ? { status: 200, body: this.stateOf(room) } : { status: 404 };
    }
    if (match[2] === "/close" && method === "POST") {
      const state = { room, run: this.run, state: "closing", openedAtMs: this.rooms.get(room)?.openedAtMs ?? this.now(), peers: [], tracks: [] };
      // In the background, as the contract says: the answer does not wait for the files.
      void this.closeRoom(room);
      return { status: 202, body: state };
    }
    if (match[2] === "/files" && method === "POST") {
      if (this.rooms.get(room)?.state === "open") return { status: 409 };
      this.remakes.push(room);
      const state = { room, run: this.run, state: "closing", openedAtMs: this.now(), peers: [], tracks: [] };
      void this.closeRoom(room, { again: true });
      return { status: 202, body: state };
    }
    if (match[3] !== undefined && method === "DELETE") {
      await this.removePeer(room, decodeURIComponent(match[3]));
      return { status: 204 };
    }
    return { status: 404 };
  }

  private stateOf(room: string): RelayRoomState {
    const found = this.rooms.get(room)!;
    const peers: Array<RelayPeer> = [...found.peers].map(([id, peer]) => ({
      id,
      userId: peer.userId,
      name: peer.name,
      kind: peer.kind,
      tracks: [...found.tracks.values()]
        .filter((track) => track.peerId === id)
        .map(({ facts }) => ({
          id: facts.id,
          peerId: id,
          source: facts.source,
          origin: facts.origin,
          ...(facts.feed === undefined ? {} : { feed: facts.feed }),
          label: facts.label,
          paused: false,
        })),
    }));
    return {
      room: room as RelayRoomState["room"],
      run: this.run,
      state: found.state,
      openedAtMs: found.openedAtMs,
      peers,
      tracks: [...found.tracks.values()].map(({ facts }) => ({ track: facts, storage: relayTrackStorage(facts) })),
    };
  }

  // ---- What a page or OBS would do ----------------------------------------------

  /** Whether the relay has the room open. */
  isOpen(room: string): boolean {
    return this.rooms.get(room)?.state === "open";
  }

  peersIn(room: string): ReadonlyArray<string> {
    return [...(this.rooms.get(room)?.peers.keys() ?? [])];
  }

  /**
   * The page's `join` with the token from `POST /api/live/join`. Returns the
   * peer id, or the contract's error code. A second join by the same user
   * takes the first one's place: its tracks end as `replaced`.
   */
  async join(token: string): Promise<{ readonly peerId: string } | { readonly error: string }> {
    const result = await verifyRelayToken(this.options.secret, token, "page", this.now());
    if (!result.ok) return { error: result.reason === "expired" ? "expired" : "unauthorized" };
    const room = this.rooms.get(result.claims.room);
    if (room === undefined || room.state !== "open") return { error: "no-room" };
    const peerId = relayPeerId(result.claims);
    if (room.peers.has(peerId)) await this.dropPeer(result.claims.room, peerId, "replaced", false);
    room.peers.set(peerId, { userId: result.claims.userId, name: result.claims.name, kind: "person" });
    this.allowed.set(`${result.claims.room}/${peerId}`, new Set(result.claims.publish));
    return { peerId };
  }

  private readonly allowed = new Map<string, Set<RelaySource>>();

  /** The page's `produce`. Returns the track's facts, or the contract's error code. Sends `track-started`. */
  async publish(
    room: string,
    peerId: string,
    what: { readonly source: RelaySource; readonly origin?: RelayOrigin; readonly label?: string; readonly startedAtMs?: number },
  ): Promise<RelayTrackFacts | { readonly error: string }> {
    const found = this.rooms.get(room);
    const peer = found?.peers.get(peerId);
    if (found === undefined || peer === undefined) return { error: "not-joined" };
    const origin = what.origin ?? "device";
    if (!isRelaySourceAllowed(what.source, origin) || origin === "obs") return { error: "invalid" };
    if (!this.allowed.get(`${room}/${peerId}`)?.has(what.source)) return { error: "forbidden" };
    return this.startTrack(room, peerId, peer, { ...what, origin });
  }

  private async startTrack(
    room: string,
    peerId: string,
    owner: { readonly userId: string; readonly name: string },
    what: { readonly source: RelaySource; readonly origin: RelayOrigin; readonly label?: string | undefined; readonly startedAtMs?: number | undefined },
  ): Promise<RelayTrackFacts> {
    const video = mediaOfSource(what.source) === "video";
    const facts: RelayTrackFacts = {
      id: newId(),
      room: room as RelayTrackFacts["room"],
      peerId,
      ownerUserId: owner.userId,
      ownerName: owner.name,
      source: what.source,
      origin: what.origin,
      ...describeRelayTrack({ source: what.source, origin: what.origin, ownerName: owner.name, label: what.label }),
      startedAtMs: what.startedAtMs ?? this.now(),
      codec: video
        ? { mimeType: "video/H264", clockRate: 90000, profileLevelId: "42e01f" }
        : { mimeType: "audio/opus", clockRate: 48000, channels: 2 },
      simulcastLayers: 1,
      run: this.run,
    };
    this.rooms.get(room)!.tracks.set(facts.id, { facts, peerId });
    this.writeManifest(facts, false);
    await this.emit({
      version: RELAY_PROTOCOL_VERSION,
      id: relayEventIds.trackStarted(facts.id),
      run: this.run,
      event: "track-started",
      room: facts.room,
      track: facts,
      storage: relayTrackStorage(facts),
    });
    return facts;
  }

  /**
   * OBS's WHIP `POST` with the companion's `streamKey` as the bearer. The
   * status is the contract's (201, 401, 403, 404); on 201 the feed is in the
   * room with a picture and a sound track.
   */
  async whip(streamKey: string): Promise<{ readonly status: number; readonly peerId?: string; readonly tracks?: ReadonlyArray<RelayTrackFacts> }> {
    const result = await verifyRelayToken(this.options.secret, streamKey, "whip", this.now());
    if (!result.ok) return { status: 401 };
    const claims = result.claims;
    const room = this.rooms.get(claims.room);
    if (room === undefined || room.state !== "open") return { status: 404 };
    if (room.removedFeeds.has(claims.feedId)) return { status: 403 };
    const peerId = relayPeerId(claims);
    // OBS reconnecting with the same key replaces what was there.
    if (room.peers.has(peerId)) await this.dropPeer(claims.room, peerId, "replaced", false);
    const owner = { userId: claims.userId, name: claims.name };
    room.peers.set(peerId, { ...owner, kind: "feed" });
    const tracks = [
      await this.startTrack(claims.room, peerId, owner, { source: "game", origin: "obs", label: claims.label }),
      await this.startTrack(claims.room, peerId, owner, { source: "game-audio", origin: "obs", label: claims.label }),
    ];
    return { status: 201, peerId, tracks };
  }

  /** The page's `leave` (or a closed tab, after the grace time). Sends `track-ended` for each track, and `room-emptied` when nobody is left. */
  leave(room: string, peerId: string, reason: RelayTrackEndReason = "left"): Promise<void> {
    return this.dropPeer(room, peerId, reason, true);
  }

  private async removePeer(room: string, peerId: string): Promise<void> {
    const found = this.rooms.get(room);
    if (found === undefined) return;
    const feedId = /^feed:.*:([^:]+)$/.exec(peerId)?.[1];
    if (feedId !== undefined) found.removedFeeds.add(feedId);
    await this.dropPeer(room, peerId, "removed", true);
  }

  private async dropPeer(room: string, peerId: string, reason: RelayTrackEndReason, mayEmpty: boolean): Promise<void> {
    const found = this.rooms.get(room);
    if (found === undefined || !found.peers.has(peerId)) return;
    found.peers.delete(peerId);
    for (const track of [...found.tracks.values()].filter((live) => live.peerId === peerId)) await this.endTrack(room, track.facts, reason);
    if (mayEmpty && found.peers.size === 0) {
      const emptiedAtMs = this.now();
      await this.emit({
        version: RELAY_PROTOCOL_VERSION,
        id: relayEventIds.roomEmptied(room, emptiedAtMs),
        run: this.run,
        event: "room-emptied",
        room: room as RelayTrackFacts["room"],
        emptiedAtMs,
      });
    }
  }

  private async endTrack(room: string, facts: RelayTrackFacts, reason: RelayTrackEndReason): Promise<void> {
    this.rooms.get(room)?.tracks.delete(facts.id);
    this.writeManifest(facts, true);
    await this.emit({
      version: RELAY_PROTOCOL_VERSION,
      id: relayEventIds.trackEnded(facts.id),
      run: this.run,
      event: "track-ended",
      room: facts.room,
      trackId: facts.id,
      endedAtMs: this.now(),
      reason,
    });
  }

  // ---- Storage and the close ------------------------------------------------------

  private path(key: string): string {
    return join(this.options.bucket, key);
  }

  private write(key: string, body: string | Uint8Array): void {
    mkdirSync(dirname(this.path(key)), { recursive: true });
    writeFileSync(this.path(key), body);
  }

  private isFinished(room: string): boolean {
    return existsSync(this.path(relayKeys.recorded(room)));
  }

  private writeManifest(facts: RelayTrackFacts, ended: boolean): void {
    const manifest: RelayTrackManifest = {
      version: RELAY_PROTOCOL_VERSION,
      track: facts,
      logPort: 40000,
      logged: { payloadType: 100 },
      startedAtMicros: facts.startedAtMs * 1000,
      endedAtMicros: this.now() * 1000,
      ended,
      packets: 100,
      lostPackets: 0,
      latePackets: 0,
    };
    this.write(relayKeys.manifest(facts.room, facts.id), JSON.stringify(manifest));
  }

  /** Every track the bucket has a manifest for in this room, whichever run wrote it. */
  private manifests(room: string): ReadonlyArray<RelayTrackManifest> {
    const directory = this.path(relayKeys.manifestPrefix(room));
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .sort()
      .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as RelayTrackManifest);
  }

  /**
   * What `POST …/close` sets going. Everyone is out, every track ends, each
   * manifest becomes a file, `recorded.json` is written and `room-closed` is
   * sent. For a finished room the report is sent again from `recorded.json`.
   * With `finishCloses` off it stops before the files.
   */
  async closeRoom(room: string, options: { readonly again?: boolean } = {}): Promise<void> {
    if (this.isFinished(room) && !options.again) {
      await this.emit(JSON.parse(readFileSync(this.path(relayKeys.recorded(room)), "utf8")) as RelayCallback);
      return;
    }
    const found = this.rooms.get(room);
    if (found !== undefined) {
      found.state = "closing";
      found.peers.clear();
      for (const track of [...found.tracks.values()]) await this.endTrack(room, track.facts, "room-closed");
    }
    if (!this.finishCloses) return;
    const recorded: Array<RelayRecordedTrack> = [];
    const unrecorded: Array<RelayUnrecordedTrack> = [];
    for (const manifest of this.manifests(room)) {
      const track = manifest.track;
      const body = this.options.fileFor === undefined ? new TextEncoder().encode("recording") : this.options.fileFor(track);
      if (body === undefined) {
        unrecorded.push({ track, reason: "the track never sent media" });
        continue;
      }
      const file = relayKeys.file(room, track.id);
      this.write(file, body);
      recorded.push({
        track,
        file,
        mimeType: mediaOfSource(track.source) === "video" ? RELAY_VIDEO_MIME : RELAY_AUDIO_MIME,
        // The recorder's first frame comes a moment after the track is published.
        firstFrameAtMs: track.startedAtMs + this.firstFrameDelayMs,
        lastFrameAtMs: Math.max(track.startedAtMs + this.firstFrameDelayMs, (manifest.endedAtMicros ?? track.startedAtMs * 1000) / 1000),
        bytes: statSync(this.path(file)).size,
      });
    }
    const callback: RelayCallback = {
      version: RELAY_PROTOCOL_VERSION,
      id: relayEventIds.roomClosed(room),
      run: this.run,
      event: "room-closed",
      room: room as RelayTrackFacts["room"],
      closedAtMs: this.now(),
      recorded,
      unrecorded,
    };
    // Written last: its presence means the room is finished.
    this.write(relayKeys.recorded(room), JSON.stringify(callback));
    this.rooms.delete(room);
    await this.emit(callback);
  }

  // ---- Callbacks ----------------------------------------------------------------------

  private emit(callback: RelayCallback): Promise<number | undefined> {
    if (this.holdCallbacks) {
      this.held.push(callback);
      return Promise.resolve(undefined);
    }
    return this.send(callback);
  }

  /**
   * Posts one callback to the API, signed as the contract says, and notes
   * the answer. A test calls it again to deliver a callback twice, or with
   * `held` entries in another order.
   */
  async send(callback: unknown, options: { readonly secret?: string; readonly signature?: string } = {}): Promise<number | undefined> {
    const body = typeof callback === "string" ? callback : JSON.stringify(callback);
    const signature =
      options.signature ??
      (await signRelayRequest(
        options.secret ?? this.options.secret,
        { direction: "callback", method: "POST", path: RELAY_CALLBACK_PATH, body },
        this.now(),
      ));
    let status: number | undefined;
    try {
      const response = await fetch(`${this.apiUrl}${RELAY_CALLBACK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", [RELAY_SIGNATURE_HEADER]: signature },
        body,
      });
      status = response.status;
    } catch {
      status = undefined;
    }
    if (typeof callback !== "string") this.sent.push({ callback: callback as RelayCallback, status });
    return status;
  }

  /** Sends everything held, in the order given (default: the order it happened), and stops holding. */
  async release(order: (held: ReadonlyArray<RelayCallback>) => ReadonlyArray<RelayCallback> = (held) => held): Promise<void> {
    this.holdCallbacks = false;
    const waiting = order(this.held.splice(0));
    for (const callback of waiting) await this.send(callback);
  }
}
