// A relay for `relay-media.mjs`: the page's side of the contract
// (`packages/core/src/relay.ts`, "The page's signalling") on a real
// mediasoup router, so the room page's mediasoup-client code can be tried
// with real media before the real relay (`apps/relay`) speaks the contract.
//
// It is a test tool and nothing more: one room, no recording, no WHIP, no
// callbacks to the API, no grace timer (a dropped peer is kept until the
// script says otherwise). Where it and the contract disagree, the contract
// is right and this file is wrong.
//
// mediasoup is the relay's dependency, not the web app's, so it is loaded
// from `apps/relay` (run `pnpm install` once; it downloads the worker).
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { WebSocketServer } from "ws";
import {
  describeRelayTrack,
  isRelaySourceAllowed,
  mediaOfSource,
  RELAY_PROTOCOL_VERSION,
  RELAY_SIGNAL_PATH,
  RelayRequest,
  signRelayToken,
  verifyRelayToken,
} from "../../../../packages/core/src/relay.ts";
import * as Schema from "effect/Schema";

const mediasoup = createRequire(new URL("../../../relay/package.json", import.meta.url))("mediasoup");

const SECRET = "a-secret-for-the-media-harness-only";
const decodeRequest = Schema.decodeUnknownOption(RelayRequest);

// The router's codecs as the relay spike had them (D38): Opus, and H.264 only.
const h264 = (profile) => ({
  kind: "video",
  mimeType: "video/H264",
  clockRate: 90000,
  parameters: { "packetization-mode": 1, "profile-level-id": profile, "level-asymmetry-allowed": 1 },
});
const MEDIA_CODECS = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  h264("42e01f"),
  h264("4d001f"),
  h264("64001f"),
];

/** Ports other programs on this machine are known to use. */
const taken = (port) =>
  (port >= 3000 && port <= 3200) || port === 8787 || port === 44444 || (port >= 54329 && port <= 54400) || (port >= 9009 && port <= 9030);

/** A port that is free right now, for TCP on 127.0.0.1. */
const freePort = async () => {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const { port: found } = probe.address();
        probe.close(() => resolve(found));
      });
    });
    if (!taken(port)) return port;
  }
};

class Refused extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

export const startMediaRelay = async () => {
  const worker = await mediasoup.createWorker({ logLevel: "warn" });
  const mediaPort = await freePort();
  const webRtcServer = await worker.createWebRtcServer({
    listenInfos: [
      { protocol: "udp", ip: "127.0.0.1", port: mediaPort },
      { protocol: "tcp", ip: "127.0.0.1", port: mediaPort },
    ],
  });
  const router = await worker.createRouter({ mediaCodecs: MEDIA_CODECS });
  // Who is speaking, from the microphones' own audio levels.
  const levels = await router.createAudioLevelObserver({ maxEntries: 8, threshold: -70, interval: 400 });

  const room = randomUUID();
  /** By peer id: { id, userId, name, kind, claims, resume, socket, tracks, transports, producers, consumers }. */
  const peers = new Map();
  const bySocket = new Map();
  /** What happened, for the script to read. */
  const log = [];
  let speaking = [];

  const describePeer = (peer) => ({ id: peer.id, userId: peer.userId, name: peer.name, kind: peer.kind, tracks: [...peer.tracks.values()] });
  const send = (peer, message) => {
    if (peer.socket?.readyState === 1) peer.socket.send(JSON.stringify(message));
  };
  const broadcast = (event, data, except) => {
    for (const peer of peers.values()) if (peer !== except) send(peer, { type: "notification", event, data });
  };

  const setSpeaking = (peerIds) => {
    if (peerIds.join() === speaking.join()) return;
    speaking = peerIds;
    broadcast("speaking", { peerIds });
  };
  levels.on("volumes", (volumes) => {
    setSpeaking([...new Set(volumes.map(({ producer }) => producer.appData.peerId))].filter((id) => peers.has(id)));
  });
  levels.on("silence", () => setSpeaking([]));

  const closeTrack = (peer, trackId, tell) => {
    const producer = peer.producers.get(trackId);
    if (!producer) return;
    peer.producers.delete(trackId);
    peer.tracks.delete(trackId);
    // Closing the producer closes every consumer of it (`producerclose` below).
    producer.close();
    if (tell) broadcast("trackEnded", { peerId: peer.id, trackId }, tell === "others" ? peer : undefined);
  };

  const removePeer = (peer) => {
    if (peers.get(peer.id) !== peer) return;
    peers.delete(peer.id);
    for (const transport of peer.transports.values()) transport.close();
    setSpeaking(speaking.filter((id) => id !== peer.id));
    broadcast("peerLeft", { peerId: peer.id });
  };

  const join = async (socket, data) => {
    if (bySocket.has(socket)) throw new Refused("not-joined", "join was sent twice");
    if (data.version !== RELAY_PROTOCOL_VERSION) throw new Refused("version");
    if ((data.token === undefined) === (data.resume === undefined)) throw new Refused("invalid", "exactly one of token and resume");
    let peer;
    if (data.resume !== undefined) {
      peer = [...peers.values()].find((candidate) => candidate.resume === data.resume);
      if (!peer) throw new Refused("unauthorized", "unknown resume key");
      peer.socket?.terminate();
      log.push({ event: "resumed", peerId: peer.id });
    } else {
      const checked = await verifyRelayToken(SECRET, data.token, "page", Date.now());
      if (!checked.ok) throw new Refused(checked.reason === "expired" ? "expired" : "unauthorized", checked.reason);
      if (checked.claims.room !== room) throw new Refused("no-room");
      const older = peers.get(checked.claims.userId);
      if (older) {
        send(older, { type: "notification", event: "ended", data: { reason: "elsewhere" } });
        const socketBefore = older.socket;
        removePeer(older);
        socketBefore?.close();
      }
      peer = {
        id: checked.claims.userId,
        userId: checked.claims.userId,
        name: checked.claims.name,
        kind: "person",
        claims: checked.claims,
        resume: randomUUID(),
        tracks: new Map(),
        transports: new Map(),
        producers: new Map(),
        consumers: new Map(),
      };
      peers.set(peer.id, peer);
      broadcast("peerJoined", { peer: describePeer(peer) }, peer);
    }
    peer.socket = socket;
    bySocket.set(socket, peer);
    return {
      peerId: peer.id,
      resume: peer.resume,
      routerRtpCapabilities: router.rtpCapabilities,
      publish: peer.claims.publish,
      watch: peer.claims.watch,
      room: { peers: [...peers.values()].map(describePeer), speaking },
    };
  };

  const handle = async (socket, request) => {
    if (request.method === "join") return join(socket, request.data);
    const peer = bySocket.get(socket);
    if (!peer) throw new Refused("not-joined", "join first");
    const { data } = request;
    const transport = () => peer.transports.get(data.transportId) ?? fail("not-found", "no such transport");
    const producer = () => peer.producers.get(data.trackId) ?? fail("not-found", "no such track");
    const consumer = () => peer.consumers.get(data.consumerId) ?? fail("not-found", "no such consumer");
    const fail = (code, message) => {
      throw new Refused(code, message);
    };

    switch (request.method) {
      case "ping":
        return {};
      case "createTransport": {
        const made = await router.createWebRtcTransport({ webRtcServer, enableUdp: true, enableTcp: true, preferUdp: true });
        peer.transports.set(made.id, made);
        return {
          transportId: made.id,
          iceParameters: made.iceParameters,
          iceCandidates: made.iceCandidates,
          dtlsParameters: made.dtlsParameters,
        };
      }
      case "connectTransport":
        await transport().connect({ dtlsParameters: data.dtlsParameters });
        return {};
      case "restartIce":
        return { iceParameters: await transport().restartIce() };
      case "produce": {
        const { source, origin, kind } = data;
        if (kind !== mediaOfSource(source) || origin === "obs" || !isRelaySourceAllowed(source, origin)) fail("invalid");
        if (!peer.claims.publish.includes(source)) fail("forbidden");
        let made;
        try {
          made = await transport().produce({ kind, rtpParameters: data.rtpParameters, appData: { peerId: peer.id } });
        } catch (error) {
          fail("invalid", String(error));
        }
        const track = {
          id: made.id,
          peerId: peer.id,
          source,
          origin,
          ...describeRelayTrack({ source, origin, ownerName: peer.name, label: data.label }),
          paused: false,
        };
        peer.producers.set(made.id, made);
        peer.tracks.set(made.id, track);
        if (source === "mic") await levels.addProducer({ producerId: made.id }).catch(() => {});
        log.push({
          event: "produced",
          peerId: peer.id,
          source,
          codec: made.rtpParameters.codecs[0]?.mimeType,
          encodings: made.rtpParameters.encodings.length,
          rids: made.rtpParameters.encodings.map((encoding) => encoding.rid).filter(Boolean),
        });
        broadcast("trackStarted", { track }, peer);
        return { track };
      }
      case "pauseTrack":
      case "resumeTrack": {
        const paused = request.method === "pauseTrack";
        await (paused ? producer().pause() : producer().resume());
        peer.tracks.set(data.trackId, { ...peer.tracks.get(data.trackId), paused });
        broadcast("trackPaused", { trackId: data.trackId, paused }, peer);
        return {};
      }
      case "closeTrack":
        producer();
        closeTrack(peer, data.trackId, "others");
        return {};
      case "consume": {
        if (!peer.claims.watch) fail("forbidden");
        if (!router.canConsume({ producerId: data.trackId, rtpCapabilities: data.rtpCapabilities })) {
          fail([...peers.values()].some((each) => each.producers.has(data.trackId)) ? "invalid" : "not-found");
        }
        const made = await transport().consume({ producerId: data.trackId, rtpCapabilities: data.rtpCapabilities, paused: true });
        peer.consumers.set(made.id, made);
        made.observer.on("close", () => peer.consumers.delete(made.id));
        made.on("producerclose", () => made.close());
        made.on("layerschange", (layers) => log.push({ event: "layers", peerId: peer.id, consumerId: made.id, layers }));
        return { consumerId: made.id, trackId: data.trackId, kind: made.kind, rtpParameters: made.rtpParameters };
      }
      case "resumeConsumer":
        await consumer().resume();
        return {};
      case "pauseConsumer":
        await consumer().pause();
        return {};
      case "closeConsumer":
        consumer().close();
        return {};
      case "setPreferredLayers":
        await consumer().setPreferredLayers({
          spatialLayer: data.spatialLayer,
          ...(data.temporalLayer !== undefined ? { temporalLayer: data.temporalLayer } : {}),
        });
        log.push({ event: "preferred", peerId: peer.id, consumerId: data.consumerId, spatialLayer: data.spatialLayer });
        return {};
      case "leave":
        removePeer(peer);
        return {};
    }
  };

  const signalPort = await freePort();
  const sockets = new WebSocketServer({ host: "127.0.0.1", port: signalPort, path: RELAY_SIGNAL_PATH });
  await new Promise((resolve) => sockets.once("listening", resolve));
  sockets.on("connection", (socket) => {
    socket.on("message", async (raw) => {
      let json;
      try {
        json = JSON.parse(String(raw));
      } catch {
        return;
      }
      const answer = (body) => socket.send(JSON.stringify({ type: "response", id: json?.id, ...body }));
      const decoded = decodeRequest(json);
      if (decoded._tag === "None") {
        if (typeof json?.id === "number") answer({ ok: false, error: { code: "invalid", message: "not a request" } });
        return;
      }
      try {
        const data = await handle(socket, decoded.value);
        answer({ ok: true, data });
        if (decoded.value.method === "leave") socket.close();
      } catch (error) {
        const code = error instanceof Refused ? error.code : "internal";
        answer({ ok: false, error: { code, message: String(error.message ?? error) } });
      }
    });
    socket.on("close", () => {
      const peer = bySocket.get(socket);
      bySocket.delete(socket);
      // No `leave`: the socket dropped, and the peer keeps its place.
      if (peer?.socket === socket) peer.socket = undefined;
    });
  });

  return {
    room,
    url: `ws://127.0.0.1:${signalPort}${RELAY_SIGNAL_PATH}`,
    mediaPort,
    log,
    /** A page token, as the API would sign it. */
    token: (userId, name) =>
      signRelayToken(SECRET, { kind: "page", room, userId, name, publish: ["camera", "mic", "game", "game-audio"], watch: true }, Date.now()),
    /** A peer's socket dies without a word. */
    drop: (peerId) => peers.get(peerId)?.socket?.terminate(),
    /** The night is stopped. */
    closeRoom: () => {
      for (const peer of [...peers.values()]) {
        send(peer, { type: "notification", event: "ended", data: { reason: "closed" } });
        const socket = peer.socket;
        removePeer(peer);
        socket?.close();
      }
    },
    peers: () => [...peers.values()].map(describePeer),
    /** What a producer is really receiving, per simulcast layer. */
    producerStats: async (trackId) => {
      for (const peer of peers.values()) {
        const producer = peer.producers.get(trackId);
        if (producer) return (await producer.getStats()).map(({ rid, bitrate, mimeType }) => ({ rid, bitrate, mimeType }));
      }
      return [];
    },
    /** The layer each of a peer's consumers is being sent. */
    consumerLayers: (peerId) =>
      [...(peers.get(peerId)?.consumers.values() ?? [])].map((consumer) => ({
        trackId: consumer.producerId,
        kind: consumer.kind,
        type: consumer.type,
        preferred: consumer.preferredLayers?.spatialLayer,
        current: consumer.currentLayers?.spatialLayer,
        paused: consumer.paused,
      })),
    stop: async () => {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise((resolve) => sockets.close(resolve));
      worker.close();
    },
  };
};
