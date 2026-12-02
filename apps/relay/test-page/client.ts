// A test client only: the least a browser needs to speak the contract's
// WebSocket protocol with mediasoup-client. The real room page lives in
// apps/web; this one exists so the relay can be tested by itself. It exposes
// `window.relay` for the scripts in ../scripts and for the console.
// Bundled into client.bundle.js by `pnpm --filter @smash-clips/relay bundle-page`.
import { Device, type types } from "mediasoup-client";

type Track = { id: string; peerId: string; source: string; origin: string; feed?: string; label: string; paused: boolean };
type Peer = { id: string; userId: string; name: string; kind: string; tracks: Track[] };
type Notification = { type: "notification"; event: string; data: Record<string, unknown> };

let socket: WebSocket | undefined;
let url = "";
let resumeKey = "";
let peerId = "";
let nextId = 1;
const waiting = new Map<number, { resolve: (data: unknown) => void; reject: (error: Error) => void }>();
let device: Device;
let sendTransport: types.Transport | undefined;
let recvTransport: types.Transport | undefined;
const producers = new Map<string, types.Producer>(); // by track id
const consumers = new Map<string, types.Consumer>(); // by track id
let pingTimer: ReturnType<typeof setInterval> | undefined;

/** The page's picture of the room: the snapshot with every notification applied. */
const peers = new Map<string, Peer>();
let speaking: string[] = [];
/** Everything the relay said without being asked, in order, and when the socket closed. */
const events: { at: number; event: string; data: unknown }[] = [];

const apply = (n: Notification) => {
  events.push({ at: Date.now(), event: n.event, data: n.data });
  if (n.event === "peerJoined") {
    const peer = n.data["peer"] as Peer;
    peers.set(peer.id, { ...peer, tracks: [...peer.tracks] });
  } else if (n.event === "peerLeft") {
    const gone = peers.get(n.data["peerId"] as string);
    for (const track of gone?.tracks ?? []) dropConsumer(track.id);
    peers.delete(n.data["peerId"] as string);
  } else if (n.event === "trackStarted") {
    const track = n.data["track"] as Track;
    peers.get(track.peerId)?.tracks.push(track);
  } else if (n.event === "trackEnded") {
    const peer = peers.get(n.data["peerId"] as string);
    if (peer) peer.tracks = peer.tracks.filter((t) => t.id !== n.data["trackId"]);
    dropConsumer(n.data["trackId"] as string);
  } else if (n.event === "trackPaused") {
    for (const peer of peers.values()) for (const track of peer.tracks) if (track.id === n.data["trackId"]) track.paused = n.data["paused"] as boolean;
  } else if (n.event === "speaking") {
    speaking = n.data["peerIds"] as string[];
  }
};

const dropConsumer = (trackId: string) => {
  consumers.get(trackId)?.close();
  consumers.delete(trackId);
  document.querySelector(`[data-track="${trackId}"]`)?.remove();
};

const open = (address: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(address);
    socket = ws;
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("the socket could not be opened"));
    ws.onclose = (event) => {
      events.push({ at: Date.now(), event: "socket-closed", data: { code: event.code } });
      if (socket === ws) socket = undefined;
      for (const { reject: fail } of waiting.values()) fail(new Error("the socket closed"));
      waiting.clear();
    };
    ws.onmessage = (message) => {
      const parsed = JSON.parse(message.data as string);
      if (parsed.type === "response") {
        const entry = waiting.get(parsed.id);
        waiting.delete(parsed.id);
        if (parsed.ok) entry?.resolve(parsed.data);
        else entry?.reject(Object.assign(new Error(`${parsed.error.code}: ${parsed.error.message}`), { code: parsed.error.code }));
      } else if (parsed.type === "notification") apply(parsed);
    };
  });

const request = <T = Record<string, unknown>>(method: string, data: Record<string, unknown> = {}): Promise<T> =>
  new Promise((resolve, reject) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return reject(new Error("no socket"));
    const id = nextId++;
    waiting.set(id, { resolve: resolve as (data: unknown) => void, reject });
    socket.send(JSON.stringify({ type: "request", id, method, data }));
  });

/** A refused request as `{ refused: code }` instead of an exception, for the scripts. */
const attempt = async (method: string, data: Record<string, unknown> = {}) => {
  try {
    return { ok: await request(method, data) };
  } catch (error) {
    return { refused: (error as { code?: string }).code ?? String(error) };
  }
};

type Joined = { peerId: string; resume: string; routerRtpCapabilities: types.RtpCapabilities; publish: string[]; watch: boolean; room: { peers: Peer[]; speaking: string[] } };

const takeSnapshot = (joined: Joined) => {
  peers.clear();
  for (const peer of joined.room.peers) peers.set(peer.id, { ...peer, tracks: [...peer.tracks] });
  speaking = joined.room.speaking;
};

const makeTransport = async (direction: "send" | "recv") => {
  const made = await request<{ transportId: string; iceParameters: types.IceParameters; iceCandidates: types.IceCandidate[]; dtlsParameters: types.DtlsParameters }>("createTransport", { direction });
  const options = { id: made.transportId, iceParameters: made.iceParameters, iceCandidates: made.iceCandidates, dtlsParameters: made.dtlsParameters };
  const transport = direction === "send" ? device.createSendTransport(options) : device.createRecvTransport(options);
  transport.on("connect", ({ dtlsParameters }, done, failed) => {
    request("connectTransport", { transportId: transport.id, dtlsParameters }).then(() => done(), failed);
  });
  if (direction === "send") {
    transport.on("produce", ({ kind, rtpParameters, appData }, done, failed) => {
      request<{ track: Track }>("produce", { transportId: transport.id, kind, rtpParameters, source: appData["source"], origin: appData["origin"], ...(appData["label"] ? { label: appData["label"] } : {}) }).then(
        ({ track }) => done({ id: track.id }),
        failed,
      );
    });
  }
  return transport;
};

const relay = {
  /** Opens the socket and joins with a page token from the API. */
  async connect(address: string, token: string, version = 1) {
    url = address;
    // A join after an earlier stay in this page starts from nothing, as a reloaded page would.
    sendTransport?.close();
    recvTransport?.close();
    sendTransport = recvTransport = undefined;
    producers.clear();
    consumers.clear();
    events.length = 0;
    await open(address);
    const joined = await request<Joined>("join", { version, token });
    resumeKey = joined.resume;
    peerId = joined.peerId;
    takeSnapshot(joined);
    device = new Device();
    await device.load({ routerRtpCapabilities: joined.routerRtpCapabilities });
    pingTimer = setInterval(() => void request("ping").catch(() => {}), 10_000);
    return { peerId, publish: joined.publish, watch: joined.watch, peers: joined.room.peers.length, canSendVideo: device.canProduce("video") };
  },

  /** A join that is expected to be refused: answers the error code. */
  async tryJoin(address: string, data: Record<string, unknown>) {
    await open(address);
    const result = await attempt("join", data);
    socket?.close();
    return result;
  },

  /** Some other request as a socket's first: answers the error code. */
  async tryFirst(address: string, method: string) {
    await open(address);
    const result = await attempt(method, {});
    socket?.close();
    return result;
  },

  /** Loses the socket without saying goodbye, as a dropped network would. */
  dropSocket() {
    clearInterval(pingTimer);
    socket?.close();
  },

  /**
   * A new socket for the same peer, with the key from the first join, as the
   * room page does it: tries at 250 ms doubling to 2 s until a socket opens.
   * Answers the refusal's code when the key no longer works.
   */
  async resume() {
    for (let wait = 250, tries = 0; ; wait = Math.min(2000, wait * 2), tries++) {
      try {
        await open(url);
        break;
      } catch (error) {
        if (tries >= 8) throw error;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    const result = await attempt("join", { version: 1, resume: resumeKey });
    if ("ok" in result) {
      takeSnapshot(result.ok as unknown as Joined);
      pingTimer = setInterval(() => void request("ping").catch(() => {}), 10_000);
      return { resumed: true, peers: peers.size };
    }
    return { resumed: false, refused: result.refused };
  },

  /**
   * One upload per track: the camera as two H.264 simulcast layers (a quarter-size
   * one at 200 kbit/s and the full one at 1.7 Mbit/s, as the room page sends it),
   * the microphone as Opus.
   */
  async publishCameraAndMic(options: { simulcast?: boolean; width?: number; height?: number; maxBitrate?: number } = {}) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: options.width ?? 1280, height: options.height ?? 720, frameRate: 30 } });
    sendTransport ??= await makeTransport("send");
    const h264 = device.rtpCapabilities.codecs?.find((c) => c.mimeType.toLowerCase() === "video/h264");
    const camera = await sendTransport.produce({
      track: stream.getVideoTracks()[0]!,
      ...(h264 ? { codec: h264 } : {}),
      encodings:
        options.simulcast === false
          ? [{ maxBitrate: options.maxBitrate ?? 1_700_000 }]
          : [
              { rid: "q", scaleResolutionDownBy: 4, maxBitrate: 200_000 },
              { rid: "f", scaleResolutionDownBy: 1, maxBitrate: options.maxBitrate ?? 1_700_000 },
            ],
      appData: { source: "camera", origin: "device" },
    });
    // Constant packets even in silence, so the recording has no holes.
    const mic = await sendTransport.produce({ track: stream.getAudioTracks()[0]!, codecOptions: { opusDtx: false, opusStereo: false }, appData: { source: "mic", origin: "device" } });
    producers.set(camera.id, camera);
    producers.set(mic.id, mic);
    return { camera: camera.id, mic: mic.id, cameraEncodings: camera.rtpParameters.encodings?.length };
  },

  /** Publishes one more picture as a game feed from a "capture card" (the fake camera again), with the label the person typed. */
  async publishCaptureCard(label: string) {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720, frameRate: 30 } });
    sendTransport ??= await makeTransport("send");
    const h264 = device.rtpCapabilities.codecs?.find((c) => c.mimeType.toLowerCase() === "video/h264");
    const game = await sendTransport.produce({ track: stream.getVideoTracks()[0]!, ...(h264 ? { codec: h264 } : {}), encodings: [{ maxBitrate: 2_500_000 }], appData: { source: "game", origin: "device", label } });
    producers.set(game.id, game);
    return game.id;
  },

  /** A `produce` that is expected to be refused: answers the error code without touching the camera. */
  async tryProduce(source: string, origin: string, kind: "audio" | "video") {
    sendTransport ??= await makeTransport("send");
    return attempt("produce", { transportId: sendTransport.id, kind, rtpParameters: { codecs: [], encodings: [] }, source, origin });
  },

  async pause(trackId: string) {
    producers.get(trackId)?.pause();
    await request("pauseTrack", { trackId });
  },
  async unpause(trackId: string) {
    producers.get(trackId)?.resume();
    await request("resumeTrack", { trackId });
  },
  async stop(trackId: string) {
    producers.get(trackId)?.close();
    producers.delete(trackId);
    await request("closeTrack", { trackId });
  },

  /** Changes what the camera sends mid-stream, as a browser does by itself under load. */
  async scaleCamera(scaleResolutionDownBy: number) {
    const camera = [...producers.values()].find((p) => p.kind === "video");
    const sender = camera?.rtpSender;
    if (!sender) return;
    const parameters = sender.getParameters();
    parameters.encodings[parameters.encodings.length - 1]!.scaleResolutionDownBy = scaleResolutionDownBy;
    await sender.setParameters(parameters);
  },

  /** Starts receiving one track. Nothing is received that was not asked for. */
  async watch(track: Track) {
    if (consumers.has(track.id)) return;
    recvTransport ??= await makeTransport("recv");
    const made = await request<{ consumerId: string; trackId: string; kind: "audio" | "video"; rtpParameters: types.RtpParameters }>("consume", { transportId: recvTransport.id, trackId: track.id, rtpCapabilities: device.rtpCapabilities });
    const consumer = await recvTransport.consume({ id: made.consumerId, producerId: made.trackId, kind: made.kind, rtpParameters: made.rtpParameters });
    consumers.set(track.id, consumer);
    const element = document.createElement(made.kind === "video" ? "video" : "audio");
    element.srcObject = new MediaStream([consumer.track]);
    element.autoplay = true;
    element.muted = true; // let headless Chromium play without a gesture
    element.dataset["track"] = track.id;
    element.title = track.label;
    document.getElementById("videos")!.append(element);
    await request("resumeConsumer", { consumerId: consumer.id });
  },

  /** Everyone else's cameras and microphones, and the game feeds whose label starts with one of `games`. */
  async watchAll(games: string[] = []) {
    for (const peer of peers.values()) {
      if (peer.id === peerId) continue;
      for (const track of peer.tracks) {
        const isGame = track.source.startsWith("game");
        if (isGame && !games.some((g) => track.label.startsWith(g))) continue;
        await relay.watch(track);
      }
    }
    return consumers.size;
  },

  /** A `consume` that is expected to be refused. */
  async tryWatch(trackId: string) {
    recvTransport ??= await makeTransport("recv");
    return attempt("consume", { transportId: recvTransport.id, trackId, rtpCapabilities: device.rtpCapabilities });
  },

  async preferLayer(trackId: string, spatialLayer: number) {
    const consumer = consumers.get(trackId);
    if (consumer) await request("setPreferredLayers", { consumerId: consumer.id, spatialLayer });
  },

  /** Any request, for the scripts' odd cases. */
  raw: attempt,

  state() {
    return { peerId, socketOpen: socket?.readyState === WebSocket.OPEN, peers: [...peers.values()], speaking, consumers: [...consumers.keys()] };
  },
  events() {
    return events;
  },

  /** What is really arriving: decoded frames and sizes per watched video, packets per audio. */
  async received() {
    const out: Record<string, unknown>[] = [];
    for (const [id, consumer] of consumers) {
      for (const report of (await consumer.getStats()).values()) {
        if (report.type !== "inbound-rtp") continue;
        out.push({ id, kind: consumer.kind, packets: report.packetsReceived, bytes: report.bytesReceived, frames: report.framesDecoded, width: report.frameWidth, height: report.frameHeight, lost: report.packetsLost });
      }
    }
    return out;
  },

  async sent() {
    const out: Record<string, unknown>[] = [];
    for (const producer of producers.values()) {
      for (const report of (await producer.getStats()).values()) {
        if (report.type !== "outbound-rtp") continue;
        out.push({ kind: producer.kind, rid: report.rid, bytes: report.bytesSent, frames: report.framesEncoded, width: report.frameWidth, height: report.frameHeight, keyFrames: report.keyFramesEncoded });
      }
    }
    return out;
  },

  /** `leave` and the socket closed at once, without waiting for the answer: what a closing tab does. */
  leaveAbruptly() {
    clearInterval(pingTimer);
    socket?.send(JSON.stringify({ type: "request", id: nextId++, method: "leave", data: {} }));
    socket?.close();
  },

  async leave() {
    clearInterval(pingTimer);
    await request("leave").catch(() => {});
    sendTransport?.close();
    recvTransport?.close();
  },
};

// As the room page does: say goodbye when the page is hidden for good, without waiting for the answer.
window.addEventListener("pagehide", () => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "request", id: nextId++, method: "leave", data: {} }));
});

(window as unknown as { relay: typeof relay }).relay = relay;
