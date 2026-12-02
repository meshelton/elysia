// The relay: a mediasoup router per room, a tiny HTTP API in front of it, and
// two recorders behind it.
//
//   browsers   mediasoup-client, with the JSON calls below as signalling
//   OBS/ffmpeg WHIP: POST /whip/<room> with an SDP offer (src/sdp.ts)
//   recording  (1) live: mediasoup sends each track's RTP to the GStreamer
//                  recorder process over local UDP (src/liveRecorder.ts)
//              (2) packet log: each track is also tapped in this process and
//                  appended to pcap pieces in the bucket (src/packetLog.ts)
//
// Spike quality: one shared token, no rooms API, no presence. The site's API
// would own those and call this process; see docs/spikes/mediasoup-relay.md.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as mediasoup from "mediasoup";
import type { types } from "mediasoup";
import { LiveRecorder } from "./liveRecorder.ts";
import { GapWatcher, nowMicros, PacketLog } from "./packetLog.ts";
import { createBucket, putObject, s3ConfigFromEnv } from "./s3.ts";
import { accept, buildAnswer, dtlsRoles, parseOffer, produceParameters } from "./sdp.ts";

const HTTP_PORT = Number(process.env["RELAY_HTTP_PORT"] ?? 8787);
const MEDIA_PORT = Number(process.env["RELAY_MEDIA_PORT"] ?? 44444);
/** Addresses to listen on and offer to clients, e.g. "127.0.0.1,172.17.0.1". */
const LISTEN_IPS = (process.env["RELAY_LISTEN_IPS"] ?? "127.0.0.1").split(",");
/** Test hook: clients are told this UDP port instead of the real one, to put scripts/bad-network.ts in the way. */
const WHIP_CANDIDATE_PORT = Number(process.env["RELAY_WHIP_CANDIDATE_PORT"] ?? 0);
const TOKEN = process.env["RELAY_TOKEN"] ?? "dev-token";
/** "live", "pcap", "live,pcap" or "none". */
const RECORD = (process.env["RELAY_RECORD"] ?? "live,pcap").split(",");
const PCAP_INTERVAL_MS = Number(process.env["RELAY_PCAP_INTERVAL_MS"] ?? 2000);
/** How often the recorder asks a browser publisher for a keyframe; 0 never. Pieces can only start on keyframes. */
const KEYFRAME_EVERY_MS = Number(process.env["RELAY_KEYFRAME_EVERY_MS"] ?? 2000);
const RECORDER_COMMAND: string[] = JSON.parse(
  process.env["RELAY_RECORDER_CMD"] ?? JSON.stringify([new URL("../recorder/run.sh", import.meta.url).pathname]),
);

const s3 = s3ConfigFromEnv();
const upload = (key: string, body: Uint8Array) => putObject(s3, key, body);

// H.264 only for video, so that recordings never need re-encoding. Three
// profiles, because a publisher's profile must match one exactly: browsers send
// constrained baseline, OBS's x264 defaults to high.
const h264 = (profile: string): types.RouterRtpCodecCapability => ({
  kind: "video",
  mimeType: "video/H264",
  clockRate: 90000,
  parameters: { "packetization-mode": 1, "profile-level-id": profile, "level-asymmetry-allowed": 1 },
});
const MEDIA_CODECS: types.RouterRtpCodecCapability[] = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  h264("42e01f"),
  h264("4d001f"),
  h264("64001f"),
];

// A copy of a track sent to another process on this machine. mediasoup would
// otherwise estimate the "link" (default on, starting at 600 kbit/s), hear no
// feedback from GStreamer, and step a simulcast camera down to its smallest
// layer and then to nothing.
const LOCAL_COPY: types.PlainTransportOptions = { listenInfo: { protocol: "udp", ip: "127.0.0.1" }, rtcpMux: false, comedia: false, enableBwe: false };

type Track = {
  id: string; // the producer's id
  peer: string;
  kind: "audio" | "video";
  source: string; // "camera", "mic", "game", ...
  label: string;
  producer: types.Producer;
  /** The track's port in the packet log, and its RTP port at the live recorder. */
  logPort: number;
  livePort: number;
  startedAtMicros?: number;
  endedAtMicros?: number;
  packets: number;
  gaps: GapWatcher;
  closers: (() => void)[];
};

type Room = {
  name: string;
  router: types.Router;
  tap: types.DirectTransport;
  log: PacketLog | undefined;
  tracks: Map<string, Track>;
  transports: Map<string, { transport: types.WebRtcTransport; peer: string }>;
  consumers: Map<string, types.Consumer>;
};

const worker = await mediasoup.createWorker({ logLevel: "warn" });
worker.on("died", () => {
  console.error("mediasoup worker died");
  process.exit(1);
});
// Single-port mode: every WebRTC transport shares one UDP (and TCP) port per address.
const webRtcServer = await worker.createWebRtcServer({
  listenInfos: LISTEN_IPS.flatMap((ip) => [
    { protocol: "udp" as const, ip, port: MEDIA_PORT },
    { protocol: "tcp" as const, ip, port: MEDIA_PORT },
  ]),
});
if (RECORD.includes("live") || RECORD.includes("pcap")) await createBucket(s3);
const liveRecorder = RECORD.includes("live") ? new LiveRecorder(RECORDER_COMMAND, upload) : undefined;

const rooms = new Map<string, Room>();
let nextLogPort = 5000;
let nextLivePort = Number(process.env["RELAY_RECORDER_BASE_PORT"] ?? 47000);

const roomNamed = async (name: string): Promise<Room> => {
  const existing = rooms.get(name);
  if (existing) return existing;
  const router = await worker.createRouter({ mediaCodecs: MEDIA_CODECS });
  const room: Room = {
    name,
    router,
    tap: await router.createDirectTransport(),
    log: RECORD.includes("pcap") ? new PacketLog(`raw/${name}`, upload, PCAP_INTERVAL_MS) : undefined,
    tracks: new Map(),
    transports: new Map(),
    consumers: new Map(),
  };
  rooms.set(name, room);
  return room;
};

/** What the bucket says about a track: written when it starts and again when it ends. */
const trackManifest = (room: Room, track: Track, consumer?: types.Consumer) => ({
  id: track.id,
  room: room.name,
  peer: track.peer,
  kind: track.kind,
  source: track.source,
  label: track.label,
  logPort: track.logPort,
  codec: track.producer.rtpParameters.codecs[0],
  simulcastLayers: track.producer.rtpParameters.encodings?.length ?? 1,
  // The payload type and SSRC of the packets in the log (mediasoup's, not the publisher's).
  logged: consumer ? { payloadType: consumer.rtpParameters.codecs[0]?.payloadType, ssrc: consumer.rtpParameters.encodings?.[0]?.ssrc } : undefined,
  startedAtMicros: track.startedAtMicros,
  endedAtMicros: track.endedAtMicros,
  packets: track.packets,
  lostPackets: track.gaps.lost,
  latePackets: track.gaps.late,
});

/** Everything that happens when a publisher's track appears, however it was published. */
const onProducer = async (room: Room, peer: string, producer: types.Producer, source: string, label: string) => {
  const track: Track = {
    id: producer.id,
    peer,
    kind: producer.kind,
    source,
    label,
    producer,
    logPort: (nextLogPort += 2),
    livePort: (nextLivePort += 2),
    packets: 0,
    gaps: new GapWatcher(),
    closers: [],
  };
  room.tracks.set(track.id, track);
  console.log(`track started: ${room.name} ${peer} ${source} ${track.kind} "${label}" ${producer.type}`);

  // For debugging keyframes: RELAY_TRACE=1 logs every keyframe and keyframe request of a camera.
  if (process.env["RELAY_TRACE"] && track.kind === "video") {
    await producer.enableTraceEvent(["keyframe", "pli", "sr"]);
    const t0 = Date.now();
    producer.on("trace", (trace) => {
      if (trace.type === "sr") return;
      const info = trace.info as { rid?: string; ssrc?: number };
      console.log(`trace ${peer} +${((Date.now() - t0) / 1000).toFixed(1)}s ${trace.type} ${info.rid ?? info.ssrc ?? ""}`);
    });
  }

  // (2) The packet log: tap the track inside this process.
  if (room.log) {
    const log = room.log;
    const tapConsumer = await room.tap.consume({ producerId: producer.id, rtpCapabilities: room.router.rtpCapabilities });
    tapConsumer.on("rtp", (packet) => {
      const micros = nowMicros();
      track.startedAtMicros ??= micros;
      track.endedAtMicros = micros;
      track.packets++;
      log.append(track.logPort, packet, micros);
      if (track.kind === "video" && track.gaps.add(packet.readUInt16BE(2), micros / 1000)) {
        void tapConsumer.requestKeyFrame().catch(() => {});
      }
    });
    // The publisher's RTCP sender reports say what its clock read at an RTP
    // timestamp. mediasoup does not forward RTCP, but it reports each one.
    if (!process.env["RELAY_TRACE"]) await producer.enableTraceEvent(["sr"]);
    producer.on("trace", (trace) => {
      if (trace.type !== "sr") return;
      const info = trace.info as { ssrc: number; ntpSec: number; ntpFrac: number; rtpTs: number; packetCount: number; octetCount: number };
      log.appendSenderReport(track.logPort, info);
    });
    void upload(`raw/${room.name}/tracks/${track.id}.json`, Buffer.from(JSON.stringify(trackManifest(room, track, tapConsumer))));
    track.closers.push(() => {
      void upload(`raw/${room.name}/tracks/${track.id}.json`, Buffer.from(JSON.stringify(trackManifest(room, track, tapConsumer))));
    });
  }

  // (1) The live recorder: mediasoup sends this track's RTP to the recorder's port.
  if (liveRecorder) {
    const plain = await room.router.createPlainTransport(LOCAL_COPY);
    await plain.connect({ ip: "127.0.0.1", port: track.livePort, rtcpPort: track.livePort + 1 });
    const liveConsumer = await plain.consume({ producerId: producer.id, rtpCapabilities: room.router.rtpCapabilities, paused: true });
    liveRecorder.add({
      id: track.id,
      kind: track.kind,
      port: track.livePort,
      payloadType: liveConsumer.rtpParameters.codecs[0]!.payloadType,
      prefix: `live/${room.name}/${track.id}`,
      ...(label.includes("[stall]") ? { endpoint: process.env["RELAY_STALL_ENDPOINT"] ?? "http://127.0.0.1:9" } : {}),
      onListening: () => {
        if (liveConsumer.closed) return;
        void liveConsumer.resume().then(() => (track.kind === "video" ? liveConsumer.requestKeyFrame() : undefined)).catch(() => {});
      },
    });
    // A piece of the recording can only start on a keyframe. OBS sends one every
    // second or two; a browser sends one only when asked, so ask.
    if (track.kind === "video" && KEYFRAME_EVERY_MS > 0 && source !== "game") {
      const timer = setInterval(() => {
        if (process.env["RELAY_TRACE"]) console.log(`trace ${peer} asking for a keyframe; consumer closed=${liveConsumer.closed} paused=${liveConsumer.paused} layers=${JSON.stringify(liveConsumer.currentLayers)}`);
        void liveConsumer.requestKeyFrame().catch((error) => console.error("keyframe request failed:", error));
      }, KEYFRAME_EVERY_MS);
      track.closers.push(() => clearInterval(timer));
    }
    track.closers.push(() => {
      liveRecorder.remove(track.id);
      plain.close();
    });
  }

  producer.observer.on("close", () => {
    console.log(`track ended: ${room.name} ${peer} ${source} ${track.kind} after ${track.packets} packets`);
    room.tracks.delete(track.id);
    for (const close of track.closers) close();
  });
};

const newWebRtcTransport = async (room: Room, peer: string) => {
  const transport = await room.router.createWebRtcTransport({ webRtcServer, enableUdp: true, enableTcp: true, preferUdp: true, iceConsentTimeout: 10 });
  room.transports.set(transport.id, { transport, peer });
  // A publisher that vanishes: the browser closes DTLS, or ICE consent runs out.
  const gone = () => {
    if (!transport.closed) transport.close();
  };
  transport.on("dtlsstatechange", (state) => (state === "closed" || state === "failed") && gone());
  transport.on("icestatechange", (state) => state === "disconnected" && gone());
  transport.observer.on("close", () => room.transports.delete(transport.id));
  return transport;
};

// ---- HTTP -------------------------------------------------------------------

const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

const sendJson = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  response.end(JSON.stringify(body));
};

const pageFile = (name: string) => readFileSync(new URL(`../page/${name}`, import.meta.url));

const handle = async (request: IncomingMessage, response: ServerResponse) => {
  const url = new URL(request.url ?? "/", "http://relay");
  const parts = url.pathname.split("/").filter(Boolean);
  const method = request.method ?? "GET";

  if (method === "GET" && parts.length === 0) {
    response.writeHead(200, { "content-type": "text/html" });
    return response.end(pageFile("index.html"));
  }
  if (method === "GET" && parts[0] === "client.bundle.js") {
    response.writeHead(200, { "content-type": "text/javascript" });
    return response.end(pageFile("client.bundle.js"));
  }

  const bearer = request.headers.authorization?.replace(/^Bearer /, "");
  if ((bearer ?? url.searchParams.get("token")) !== TOKEN) return sendJson(response, 401, { error: "bad token" });

  // What the test scripts read: process ids and counters.
  if (method === "GET" && parts[0] === "stats") {
    return sendJson(response, 200, {
      pid: process.pid,
      workerPid: worker.pid,
      recorder: liveRecorder ? { pid: liveRecorder.pid, restarts: liveRecorder.restarts, stats: liveRecorder.lastStats, log: liveRecorder.log } : null,
      rooms: [...rooms.values()].map((room) => ({
        name: room.name,
        log: room.log ? { packets: room.log.packets, bytes: room.log.bytes, failedUploads: room.log.failedUploads } : null,
        consumers: room.consumers.size,
        tracks: [...room.tracks.values()].map((t) => ({ id: t.id, peer: t.peer, kind: t.kind, source: t.source, label: t.label, packets: t.packets, lost: t.gaps.lost, late: t.gaps.late })),
      })),
    });
  }

  // WHIP: POST /whip/<room>?peer=<name>&label=<label> with an SDP offer.
  if (parts[0] === "whip" && parts[1]) {
    const room = await roomNamed(parts[1]);
    if (method === "POST") {
      const offer = parseOffer(await readBody(request));
      const accepted = offer.media.map(accept);
      if (!accepted.some(Boolean)) return sendJson(response, 400, { error: "offer has neither Opus nor H.264 (packetization-mode 1)" });
      const peer = url.searchParams.get("peer") ?? `whip-${Date.now()}`;
      const label = url.searchParams.get("label") ?? "Game";
      const transport = await newWebRtcTransport(room, peer);
      try {
        await transport.connect({ dtlsParameters: { role: dtlsRoles(offer.setup).publisher, fingerprints: [offer.fingerprint as types.DtlsFingerprint] } });
        for (const a of accepted) {
          if (!a) continue;
          const producer = await transport.produce({ kind: a.kind, rtpParameters: produceParameters(a) as types.RtpParameters });
          await onProducer(room, peer, producer, a.kind === "video" ? "game" : "game-audio", a.kind === "video" ? label : `${label} audio`);
        }
      } catch (error) {
        transport.close();
        return sendJson(response, 400, { error: String(error) });
      }
      const fingerprint = transport.dtlsParameters.fingerprints.find((f) => f.algorithm === "sha-256")!;
      const answer = buildAnswer(offer, accepted, {
        iceUfrag: transport.iceParameters.usernameFragment,
        icePwd: transport.iceParameters.password,
        fingerprint,
        // ffmpeg tries only the first candidate: put the address the request came in on first.
        candidates: transport.iceCandidates
          .filter((c) => !WHIP_CANDIDATE_PORT || c.protocol === "udp")
          .map((c) => ({ foundation: c.foundation, priority: c.priority, address: c.address, port: WHIP_CANDIDATE_PORT || c.port, protocol: c.protocol }))
          .sort((a, b) => Number(b.address === request.socket.localAddress) - Number(a.address === request.socket.localAddress)),
      });
      response.writeHead(201, { "content-type": "application/sdp", location: `/whip/${room.name}/${transport.id}` });
      return response.end(answer);
    }
    if (method === "DELETE" && parts[2]) {
      room.transports.get(parts[2])?.transport.close();
      response.writeHead(200);
      return response.end();
    }
    if (method === "PATCH") {
      // Trickle ICE: nothing to do, mediasoup is ICE-lite and the answer had every candidate.
      response.writeHead(204);
      return response.end();
    }
  }

  // The JSON signalling for mediasoup-client.
  if (parts[0] === "rooms" && parts[1]) {
    const room = await roomNamed(parts[1]);
    const body = method === "POST" ? JSON.parse((await readBody(request)) || "{}") : {};
    const [, , what, id, action] = parts;

    if (method === "GET" && what === "capabilities") return sendJson(response, 200, room.router.rtpCapabilities);
    if (method === "GET" && what === "tracks") {
      return sendJson(response, 200, [...room.tracks.values()].map((t) => ({ id: t.id, peer: t.peer, kind: t.kind, source: t.source, label: t.label })));
    }
    if (method === "POST" && what === "transports" && !id) {
      const transport = await newWebRtcTransport(room, body.peer);
      const iceCandidates = WHIP_CANDIDATE_PORT ? transport.iceCandidates.filter((c) => c.protocol === "udp").map((c) => ({ ...c, port: WHIP_CANDIDATE_PORT })) : transport.iceCandidates;
      return sendJson(response, 200, { id: transport.id, iceParameters: transport.iceParameters, iceCandidates, dtlsParameters: transport.dtlsParameters });
    }
    const entry = id ? room.transports.get(id) : undefined;
    if (method === "POST" && what === "transports" && entry) {
      if (action === "connect") {
        await entry.transport.connect({ dtlsParameters: body.dtlsParameters });
        return sendJson(response, 200, {});
      }
      if (action === "produce") {
        const producer = await entry.transport.produce({ kind: body.kind, rtpParameters: body.rtpParameters });
        await onProducer(room, entry.peer, producer, body.source ?? "camera", body.label ?? entry.peer);
        return sendJson(response, 200, { id: producer.id });
      }
      if (action === "consume") {
        // Watching is opt-in per track: the page asks for exactly the tracks it wants.
        if (!room.router.canConsume({ producerId: body.producerId, rtpCapabilities: body.rtpCapabilities })) return sendJson(response, 400, { error: "cannot consume" });
        const consumer = await entry.transport.consume({ producerId: body.producerId, rtpCapabilities: body.rtpCapabilities, paused: true });
        room.consumers.set(consumer.id, consumer);
        consumer.observer.on("close", () => room.consumers.delete(consumer.id));
        consumer.on("producerclose", () => consumer.close());
        return sendJson(response, 200, { id: consumer.id, producerId: consumer.producerId, kind: consumer.kind, rtpParameters: consumer.rtpParameters });
      }
      if (action === "close") {
        entry.transport.close();
        return sendJson(response, 200, {});
      }
    }
    if (method === "POST" && what === "consumers" && id) {
      const consumer = room.consumers.get(id);
      if (!consumer) return sendJson(response, 404, { error: "no such consumer" });
      if (action === "resume") await consumer.resume();
      if (action === "close") consumer.close();
      return sendJson(response, 200, {});
    }
    // A second, live reader of one track in another process (the detector's stand-in):
    // mediasoup sends a copy of the track to a local UDP port.
    if (method === "POST" && what === "taps") {
      const plain = await room.router.createPlainTransport(LOCAL_COPY);
      await plain.connect({ ip: "127.0.0.1", port: body.port, rtcpPort: body.port + 1 });
      const consumer = await plain.consume({ producerId: body.producerId, rtpCapabilities: room.router.rtpCapabilities });
      if (body.keyframeEveryMs) {
        const timer = setInterval(() => void consumer.requestKeyFrame().catch(() => {}), body.keyframeEveryMs);
        consumer.observer.on("close", () => clearInterval(timer));
      }
      return sendJson(response, 200, { payloadType: consumer.rtpParameters.codecs[0]!.payloadType });
    }
    // For measuring without browsers: `count` stand-in viewers. Each gets what a
    // person would (every camera and microphone but one person's, and one game
    // feed), encrypted with SRTP as for a browser, and sent to a port nobody
    // listens on. What is missing is a browser's feedback (retransmission
    // requests, bandwidth estimation).
    if (method === "POST" && what === "stand-in-viewers") {
      const tracks = [...room.tracks.values()];
      const people = [...new Set(tracks.filter((t) => !t.label.startsWith(body.game)).map((t) => t.peer))];
      let consumers = 0;
      for (let i = 0; i < body.count; i++) {
        const plain = await room.router.createPlainTransport({ listenInfo: { protocol: "udp", ip: "127.0.0.1" }, rtcpMux: true, comedia: false, enableSrtp: true, srtpCryptoSuite: "AEAD_AES_128_GCM", enableBwe: false });
        await plain.connect({ ip: "127.0.0.1", port: 9, srtpParameters: { cryptoSuite: "AEAD_AES_128_GCM", keyBase64: Buffer.alloc(28, i + 1).toString("base64") } });
        for (const track of tracks) {
          if (track.peer === people[i % people.length]) continue;
          await plain.consume({ producerId: track.id, rtpCapabilities: room.router.rtpCapabilities });
          consumers++;
        }
      }
      return sendJson(response, 200, { consumers });
    }
    // End of the night: flush the packet log.
    if (method === "POST" && what === "close") {
      for (const { transport } of room.transports.values()) transport.close();
      await room.log?.close();
      room.router.close();
      rooms.delete(room.name);
      return sendJson(response, 200, {});
    }
  }
  sendJson(response, 404, { error: "not found" });
};

createServer((request, response) => {
  handle(request, response).catch((error) => {
    console.error(error);
    if (!response.headersSent) sendJson(response, 500, { error: String(error) });
  });
}).listen(HTTP_PORT, "0.0.0.0", () => console.log(`relay: http ${HTTP_PORT}, media ${MEDIA_PORT} on ${LISTEN_IPS.join(", ")}, recording ${RECORD.join("+")}`));

const shutdown = () => {
  liveRecorder?.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
