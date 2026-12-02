// The browser side of the spike: mediasoup-client with the relay's JSON calls as
// signalling. Exposes `window.relay` for the test script and the console.
// Bundled into client.bundle.js by `pnpm --filter @smash-clips/relay bundle-page`.
import { Device, type types } from "mediasoup-client";

type RemoteTrack = { id: string; peer: string; kind: "audio" | "video"; source: string; label: string };

const token = new URLSearchParams(location.search).get("token") ?? "dev-token";
let room = "";
let me = "";
let device: Device;
let sendTransport: types.Transport | undefined;
let recvTransport: types.Transport | undefined;
const producers: types.Producer[] = [];
const consumers = new Map<string, types.Consumer>(); // by the remote track's id

const call = async (method: string, path: string, body?: unknown) => {
  const init: RequestInit = { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`/rooms/${room}${path}`, init);
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
};

const makeTransport = async (direction: "send" | "recv") => {
  const made = await call("POST", "/transports", { peer: me });
  const transport = direction === "send" ? device.createSendTransport(made) : device.createRecvTransport(made);
  transport.on("connect", ({ dtlsParameters }, done, failed) => {
    call("POST", `/transports/${transport.id}/connect`, { dtlsParameters }).then(done, failed);
  });
  if (direction === "send") {
    transport.on("produce", ({ kind, rtpParameters, appData }, done, failed) => {
      call("POST", `/transports/${transport.id}/produce`, { kind, rtpParameters, source: appData["source"], label: appData["label"] }).then(done, failed);
    });
  }
  return transport;
};

const relay = {
  async join(roomName: string, peer: string) {
    room = roomName;
    me = peer;
    device = new Device();
    await device.load({ routerRtpCapabilities: await call("GET", "/capabilities") });
    return { canSendVideo: device.canProduce("video"), handler: device.handlerName };
  },

  /** One upload per track: the camera as two H.264 simulcast layers, the microphone as Opus. */
  async publishCameraAndMic(options: { simulcast?: boolean; width?: number; height?: number } = {}) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: { width: options.width ?? 1280, height: options.height ?? 720, frameRate: 30 },
    });
    sendTransport ??= await makeTransport("send");
    const h264 = device.rtpCapabilities.codecs?.find((c) => c.mimeType.toLowerCase() === "video/h264");
    const camera = await sendTransport.produce({
      track: stream.getVideoTracks()[0]!,
      ...(h264 ? { codec: h264 } : {}),
      encodings:
        options.simulcast === false
          ? [{ maxBitrate: 2_500_000 }]
          : [
              { rid: "q", scaleResolutionDownBy: 4, maxBitrate: 200_000 },
              { rid: "f", scaleResolutionDownBy: 1, maxBitrate: 2_500_000 },
            ],
      appData: { source: "camera", label: `${me}'s camera` },
    });
    const mic = await sendTransport.produce({
      track: stream.getAudioTracks()[0]!,
      // Constant packets even in silence, so the recording has no holes.
      codecOptions: { opusDtx: false, opusStereo: false },
      appData: { source: "mic", label: `${me}'s microphone` },
    });
    producers.push(camera, mic);
    return { camera: camera.id, mic: mic.id, cameraEncodings: camera.rtpParameters.encodings?.length };
  },

  /** Changes what the camera sends mid-stream, as a browser does by itself under load. */
  async scaleCamera(scaleResolutionDownBy: number) {
    const camera = producers.find((p) => p.kind === "video");
    const sender = camera?.rtpSender;
    if (!sender) return;
    const parameters = sender.getParameters();
    const top = parameters.encodings[parameters.encodings.length - 1]!;
    top.scaleResolutionDownBy = scaleResolutionDownBy;
    await sender.setParameters(parameters);
  },

  async tracks(): Promise<RemoteTrack[]> {
    return call("GET", "/tracks");
  },

  /** Starts receiving one track. Nothing is received that was not asked for. */
  async watch(track: RemoteTrack) {
    if (consumers.has(track.id)) return;
    recvTransport ??= await makeTransport("recv");
    const made = await call("POST", `/transports/${recvTransport.id}/consume`, { producerId: track.id, rtpCapabilities: device.rtpCapabilities });
    const consumer = await recvTransport.consume(made);
    consumers.set(track.id, consumer);
    const element = document.createElement(track.kind === "video" ? "video" : "audio");
    element.srcObject = new MediaStream([consumer.track]);
    element.autoplay = true;
    element.muted = true; // let headless Chromium play without a gesture
    element.dataset["track"] = track.id;
    element.title = track.label;
    document.getElementById("videos")!.append(element);
    await call("POST", `/consumers/${consumer.id}/resume`, {});
  },

  /** Everyone's cameras and microphones, and the game feeds named in `games` (none by default). */
  async watchAll(games: string[] = []) {
    for (const track of await relay.tracks()) {
      if (track.peer === me) continue;
      const isGame = track.source.startsWith("game");
      if (isGame && !games.some((g) => track.label.startsWith(g))) continue;
      await relay.watch(track);
    }
    return consumers.size;
  },

  /** What is really arriving: decoded frames and sizes per watched video, packets per audio. */
  async received() {
    const out: Record<string, unknown>[] = [];
    for (const [id, consumer] of consumers) {
      const stats = await consumer.getStats();
      for (const report of stats.values()) {
        if (report.type !== "inbound-rtp") continue;
        out.push({ id, kind: consumer.kind, packets: report.packetsReceived, bytes: report.bytesReceived, frames: report.framesDecoded, width: report.frameWidth, height: report.frameHeight, lost: report.packetsLost });
      }
    }
    return out;
  },

  async sent() {
    const out: Record<string, unknown>[] = [];
    for (const producer of producers) {
      for (const report of (await producer.getStats()).values()) {
        if (report.type !== "outbound-rtp") continue;
        out.push({ kind: producer.kind, rid: report.rid, bytes: report.bytesSent, frames: report.framesEncoded, width: report.frameWidth, height: report.frameHeight, keyFrames: report.keyFramesEncoded, encoder: report.encoderImplementation, limited: report.qualityLimitationReason });
      }
    }
    return out;
  },

  leave() {
    sendTransport?.close();
    recvTransport?.close();
  },
};

(window as unknown as { relay: typeof relay }).relay = relay;
